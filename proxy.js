import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createHash, timingSafeEqual } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import express from 'express';
import puppeteer from 'puppeteer';
import { config, ROOT } from './config/env.js';
import { Pacer, PacingQueueFull } from './pacer.js';
import { ProxyPool } from './proxy-pool.js';
import { Telemetry } from './telemetry.js';
import { BlockBackoff, parseRetryAfter } from './session.js';
import { CookieStore, clearanceInfo, isExpired, pickCookie } from './persist.js';
import { cookieForHosts, endpointPathUnder, targetHosts } from './target.js';
import { SocketLog } from './websocket.js';
import { FeedState, isSiteMenu, openFeedSocket, sportsRequest, summarizeSnapshot } from './feed.js';
import { ResultsBook, finishedQuery } from './results.js';
import { NetworkWatch, NETWORK_ERROR, probeTargets } from './netwatch.js';

const execFileAsync = promisify(execFile);

// ---------------------------------------------------------------------------
// Settings - config/env.js reads proxy.env / environment variables and validates them
// ---------------------------------------------------------------------------

const {
    PORT, HOST, PROXY_TOKEN, TARGET_ORIGIN, TARGET_HOME_URL, TARGET_API_BASE, CHROME_PATH, CHROME_EXTRA_ARGS, REQUEST_TIMEOUT_MS,
    MAX_CONCURRENT_PAGES, MAX_QUEUE, BREAKER_THRESHOLD, BREAKER_OPEN_MS, PROXY_MODE,
    SESSION_MAX_AGE_MS, BROWSER_MAX_AGE_MS, WATCHDOG_INTERVAL_MS, PROBE_TIMEOUT_MS,
    CACHE_MAX_BYTES, CACHE_TTL_SCALE, PAUSE_STALE_MAX_MS,
} = config;
// /api/fetch?endpoint=/path calls TARGET_API_BASE + /path, and never anything outside it.
const underApiBase = (url) => endpointPathUnder(url, TARGET_API_BASE) !== null;
const TARGET_HOSTS = targetHosts(config); // saved cookies of other hosts (an earlier target) are never put back
const SUPERVISED = typeof process.send === 'function'; // started by start.js (IPC channel present)
// Tags our Chrome so copies orphaned by a crashed run can be found and killed. Chrome ignores unknown switches.
const INSTANCE_MARKER = `--mr-hulu1-proxy=port${String(PORT).padStart(5, '0')}`;
const IDLE_ROUTE_MS = 10 * 60_000; // sessions of routes nobody used for this long are closed

// ---------------------------------------------------------------------------
// Logging and helpers
// ---------------------------------------------------------------------------

const startedAt = Date.now();
const stamp = () => new Date().toISOString();
const log = (...args) => console.log(stamp(), ...args);
const logWarn = (...args) => console.warn(stamp(), 'WARN', ...args);
const logError = (...args) => console.error(stamp(), ...args);
const logCritical = (...args) => console.error(stamp(), 'CRITICAL', ...args);
const logger = { info: log, warn: logWarn, error: logError, critical: logCritical };
const iso = (ms) => (ms ? new Date(ms).toISOString() : null);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const retryAfter = (ms) => ({ 'Retry-After': String(Math.max(1, Math.ceil(ms / 1000))) });
const relative = (file) => path.relative(ROOT, file) || file;

const lastLogged = new Map();
/** log(), but at most once per `ms` for the same `key` - for things that repeat on every request. */
function logEvery(ms, key, write, ...args) {
    if (Date.now() - (lastLogged.get(key) || 0) < ms) return;
    lastLogged.set(key, Date.now());
    write(...args);
}

class HttpError extends Error {
    constructor(status, message, extra = {}, headers = {}) {
        super(message);
        this.status = status;
        this.extra = extra;     // merged into the JSON error body
        this.headers = headers; // e.g. Retry-After
    }
}

/** Upstream calls are held back after 403/429 answers (see session.js). */
class UpstreamPausedError extends HttpError {
    constructor(gate) {
        const secs = Math.ceil(gate.retryInMs / 1000);
        super(503, gate.paused
            ? `upstream paused for ${secs}s after ${gate.blocks} blocked answers (403/429) in a row`
            : `upstream backing off for ${secs}s after a blocked answer (403/429)`,
        { backoff: { consecutiveBlocks: gate.blocks, paused: gate.paused, retryInSec: secs } }, retryAfter(gate.retryInMs));
        this.gateClosed = true;
    }
}

const timeoutError = () => new HttpError(504, `timed out after ${REQUEST_TIMEOUT_MS / 1000}s`);

/** Upstream work waits while this server's network is down (netwatch.js); cached data and the results book still answer. */
const networkDownError = () => Object.assign(new HttpError(503,
    `this server's network is down (${network.reason ?? 'the target is unreachable'}) - waiting for it to come back`,
    { network: 'down' }, retryAfter(config.NET_PROBE_MS)), { networkDown: true });

/** Rejects with `message` if `promise` hasn't settled within `ms`. */
function withTimeout(promise, ms, message) {
    let timer;
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function killProcessTree(pid) {
    if (!pid) return;
    if (process.platform === 'win32') {
        execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {});
    } else {
        try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    }
}

// ---------------------------------------------------------------------------
// Operational modules - each one is tested on its own (test/*.test.js)
// ---------------------------------------------------------------------------

const pacer = new Pacer({ jitterMs: config.REQUEST_JITTER_MS, minIntervalMs: config.REQUEST_MIN_INTERVAL_MS });
const telemetry = new Telemetry({
    windowMs: config.BLOCK_WARN_WINDOW_MS, warnPct: config.BLOCK_WARN_PCT, minSamples: config.BLOCK_WARN_MIN_SAMPLES, logger,
});
const backoff = new BlockBackoff({
    stepsMs: config.BLOCK_BACKOFF_STEPS_MS, pauseMs: config.BLOCK_PAUSE_MS, resetAfterOk: config.BLOCK_RESET_AFTER_OK, logger,
});
const proxyPool = new ProxyPool({ mode: PROXY_MODE, benchMs: config.PROXY_BENCH_MS, failThreshold: config.PROXY_FAIL_THRESHOLD });
const cookieStore = new CookieStore({
    file: config.COOKIES_FILE, legacyFiles: [path.join(config.STATE_DIR, `cookies-${PORT}.json`)], logger,
});
const cookiesOnDisk = cookieStore.load();
const feed = new FeedState({ refreshMs: config.FEED_REFRESH_MS, timeoutMs: config.FEED_TIMEOUT_MS, staleMs: config.FEED_STALE_MS });
const results = new ResultsBook({
    sports: config.RESULTS_SPORTS, keepMs: config.RESULTS_KEEP_MS, hotMs: config.RESULTS_REFRESH_MS, staleMs: config.RESULTS_STALE_MS,
    path: config.RESULTS_PATH, file: config.RESULTS_FILE, logger,
});
const resultsOnDisk = config.RESULTS_ENABLED ? results.load() : null;
// The target's hosts, probed (a TCP connection, no request) when the network may be down - netwatch.js.
const network = new NetworkWatch({
    hosts: config.NET_WATCH ? probeTargets([TARGET_ORIGIN, TARGET_API_BASE, config.FEED_SOCKET_URL]) : [],
    probeEveryMs: config.NET_PROBE_MS,
    quietMs: config.NET_CHECK_MS,
    activity: () => {
        const route = primaryRoute();
        return hasLiveSession(route) ? route.session.socketLog.lastActivityAt : 0;
    },
    onUp: (downMs) => onNetworkUp(downMs),
    logger,
});

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const pool = {
    browser: null,          // the browser new work goes to
    browsers: new Set(),    // every browser launched and not yet closed (all closed on shutdown)
    generation: 0,          // bumped whenever pool.browser is replaced
    replacing: null,        // the running replaceBrowser() launch, shared by all callers
    launchedAt: 0,
    relaunches: 0,
    userAgent: null,
    everWarm: false,
    activePages: 0,
    waiters: [],            // callers queued for a page slot
    observed: new Map(),    // XHR/fetch calls the site itself made, keyed by "METHOD url"
    shuttingDown: false,
};
const routes = new Map(); // "direct" / "proxy:host:port" -> route
let server = null;
let watchdogTimer = null;
let cookieTimer = null;
let feedTimer = null;
let resultsTimer = null;
let resultsSaveTimer = null;
let networkTimer = null;
let orphanSweep = Promise.resolve(); // browsers launch only after leftover Chrome processes are gone

// ---------------------------------------------------------------------------
// Process-level safety nets
// ---------------------------------------------------------------------------

process.on('uncaughtException', (err) => {
    logError('=== UNCAUGHT EXCEPTION ===', err.stack || err.message);
    // Under start.js a clean restart beats running on in an unknown state; standalone, keep serving.
    if (SUPERVISED) shutdown('uncaught exception', 1);
});
process.on('unhandledRejection', (reason) => {
    logError('=== UNHANDLED REJECTION ===', reason?.stack || reason); // Puppeteer emits some harmless ones
});
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGHUP', () => shutdown('SIGHUP'));                 // console window closed (Windows)
process.on('message', (msg) => { if (msg?.cmd === 'shutdown') shutdown('stop requested by start.js'); });
process.on('disconnect', () => shutdown('start.js went away')); // never outlive the supervisor

// ---------------------------------------------------------------------------
// Routes: how upstream calls leave this server - "direct", or through one proxy from proxies.txt.
// Each route has its own browser context, so its own cookies (a Cloudflare clearance only works
// from the IP that earned it), and its own warmed-up session page.
// ---------------------------------------------------------------------------

const routeKeyFor = (entry) => (entry ? `proxy:${entry.id}` : 'direct');
const hasLiveSession = (route) => Boolean(route?.session && !route.session.dead && route.session.browser.connected);

function routeFor(entry) {
    const key = routeKeyFor(entry);
    let route = routes.get(key);
    if (!route) {
        const label = entry ? entry.id : 'direct';
        const saved = cookieStore.usableFor(key);
        if (saved.reason && saved.reason !== 'no saved cookies') {
            log(`[cookies] ${label}: not restoring saved cookies - ${saved.reason}`);
        }
        // Only the target's own cookies, and only with a clearance among them. After TARGET_ORIGIN changed, the old
        // site's clearance would otherwise show as valid in /session/status and hold off clearance-expiry refreshes.
        const ours = saved.cookies.filter((c) => cookieForHosts(c, TARGET_HOSTS));
        const cookies = clearanceInfo(ours).present ? ours : [];
        const foreign = saved.cookies.find((c) => c.name === 'cf_clearance' && !cookieForHosts(c, TARGET_HOSTS));
        if (foreign) {
            log(`[cookies] ${label}: not restoring the saved clearance of ${String(foreign.domain).replace(/^\./, '')} `
                + `- the target is ${TARGET_HOSTS.join(', ')}`);
        }
        route = {
            key,
            label,
            proxy: entry,
            removed: false,
            context: null,           // its browser context (proxy routes; direct uses the default context)
            contextBrowser: null,
            restoredContext: null,   // the context saved cookies were last put into
            session: null,           // { id, route, page, browser, createdAt, lastVerifiedAt, challengeSolved, inflight, dead, retired }
            refreshing: null,
            wantNewBrowser: false,
            refreshes: 0,
            refreshFailures: 0,      // in a row
            browserFailures: 0,      // of them, those not caused by the network (only these replace Chrome)
            nextRefreshAt: 0,        // backoff after failed warmups
            lastRefresh: null,
            cookies,                 // latest known cookies of this route
            cookiesAt: 0,
            restoredFromDisk: cookies.length > 0,
            lastUsedAt: 0,
            usesSockets: false,      // its pages got data over WebSockets (the watchdog then expects them to keep doing so)
        };
        routes.set(key, route);
    } else if (entry) {
        route.proxy = entry; // latest entry after a proxies.txt reload
    }
    return route;
}

const directRoute = routeFor(null);

/** Routes that should have a warm session right now. */
function wantedRoutes() {
    if (PROXY_MODE === 'direct') return [directRoute];
    const healthy = proxyPool.entries.filter((e) => !proxyPool.isBenched(e));
    if (!healthy.length) return [directRoute]; // every proxy benched: calls fall back to direct
    return PROXY_MODE === 'pool' ? [routeFor(healthy[0])] : healthy.map(routeFor);
}

const primaryRoute = () => wantedRoutes()[0];

function loadProxyFile() {
    let text = '';
    try {
        text = fs.readFileSync(config.PROXY_FILE, 'utf8');
    } catch (err) {
        logWarn(`[proxies] cannot read ${config.PROXY_FILE}: ${err.code || err.message}`);
    }
    const result = proxyPool.load(text);
    const fileName = path.basename(config.PROXY_FILE);
    for (const e of result.errors) logWarn(`[proxies] ${fileName} line ${e.line}: ${e.message}`);
    // Proxies that were removed, or whose address or credentials changed, start over.
    for (const id of [...result.removed, ...result.changed]) {
        const route = routes.get(`proxy:${id}`);
        if (!route) continue;
        const removed = result.removed.includes(id);
        route.removed = removed;
        retireRoute(route, removed ? `removed from ${fileName}` : `changed in ${fileName}`);
        if (removed) routes.delete(route.key);
    }
    for (const entry of proxyPool.entries) routeFor(entry);
    log(`[proxies] mode ${PROXY_MODE}: ${proxyPool.size} proxies in ${fileName}`
        + (result.added.length || result.removed.length ? ` (${result.added.length} added, ${result.removed.length} removed)` : ''));
    if (!proxyPool.size) logWarn(`[proxies] PROXY_MODE=${PROXY_MODE} but ${fileName} has no usable proxies - calls go direct (X-Proxy: fallback)`);
    return result;
}
if (PROXY_MODE !== 'direct') loadProxyFile();

// ---------------------------------------------------------------------------
// Browser - one Chrome shared by all routes
// ---------------------------------------------------------------------------

async function launchBrowser() {
    log('[browser] launching Chrome...');
    const browser = await puppeteer.launch({
        headless: true,
        executablePath: fs.existsSync(CHROME_PATH) ? CHROME_PATH : undefined, // fall back to Puppeteer's Chrome
        args: [
            '--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage',
            // Session pages run for an hour: Chrome must not slow down their timers (e.g. a socket's heartbeat)
            // while another page is in front or they count as hidden.
            '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
            INSTANCE_MARKER, ...CHROME_EXTRA_ARGS,
        ],
        protocolTimeout: 60_000, // a stuck DevTools call fails after 60s instead of Puppeteer's default 180s
    });
    pool.browsers.add(browser);
    browser.on('disconnected', () => onBrowserGone(browser));
    try {
        // Keep the UA consistent with the Chrome actually running, minus the "Headless" marker.
        pool.userAgent = (await browser.userAgent()).replace('HeadlessChrome', 'Chrome');
        log(`[browser] ready (pid ${browser.process()?.pid}, ${await browser.version()})`);
    } catch (err) {
        await closeBrowser(browser);
        throw err;
    }
    return browser;
}

const closing = new WeakSet(); // browsers this process closes itself: their disconnect is expected

function onBrowserGone(browser) {
    pool.browsers.delete(browser);
    if (closing.has(browser) || pool.shuttingDown) return;
    const current = browser === pool.browser;
    const serving = [...routes.values()].filter((route) => route.session?.browser === browser);
    if (!current && !serving.length) return; // a replaced browser nothing used any more
    logError(`[browser] disconnected (crash?) - ${current ? 'replacing it' : `a replaced browser that still served ${serving.map((r) => r.label).join(', ')}`}`);
    if (current) pool.browser = null;
    for (const route of routes.values()) {
        if (route.contextBrowser === browser) {
            route.context = null;
            route.contextBrowser = null;
        }
    }
    for (const route of serving) {
        route.session.dead = true;
        refreshRoute(route, 'browser disconnected', { newBrowser: current }).catch(() => {});
    }
}

async function closeBrowser(browser) {
    closing.add(browser);
    const pid = browser.process()?.pid;
    try {
        await withTimeout(browser.close(), 10_000, 'browser.close() timed out');
    } catch {
        killProcessTree(pid); // unresponsive: kill it outright
    }
    pool.browsers.delete(browser);
}

/**
 * Closes a replaced browser once nothing needs it. Requests still running on it get until their deadline, and a
 * session that has not moved to the new browser yet (its warmup there failed) keeps it open: that session is still
 * serving, and closing its browser would turn a failed planned refresh into an outage.
 */
function retireBrowser(browser) {
    const notBefore = Date.now() + REQUEST_TIMEOUT_MS + 5_000;
    const timer = setInterval(() => {
        if (!browser.connected) return clearInterval(timer);
        if (Date.now() < notBefore || [...routes.values()].some((r) => r.session?.browser === browser && !r.session.dead)) return;
        clearInterval(timer);
        closeBrowser(browser);
    }, 5_000);
    timer.unref();
}

/**
 * Launches a browser to replace the current one - once, however many routes ask at the same time.
 * `seenGeneration` is the generation the caller saw: if it was replaced since, that one is used.
 */
function replaceBrowser(seenGeneration) {
    if (pool.generation !== seenGeneration && pool.browser?.connected) return Promise.resolve(pool.browser);
    pool.replacing ??= (async () => {
        await orphanSweep;
        const browser = await launchBrowser();
        const old = pool.browser;
        pool.browser = browser;
        pool.generation++;
        if (pool.launchedAt) pool.relaunches++;
        pool.launchedAt = Date.now();
        if (old) retireBrowser(old);
        return browser;
    })().finally(() => { pool.replacing = null; });
    return pool.replacing;
}

const ensureBrowser = () => (pool.browser?.connected ? Promise.resolve(pool.browser) : replaceBrowser(pool.generation));

/** Planned or forced browser replacement: new browser first, then every route with a session moves over. */
async function rotateBrowser(reason) {
    log(`[browser] replacing Chrome (${reason})`);
    await replaceBrowser(pool.generation);
    for (const route of routes.values()) {
        if (route.session && route.session.browser !== pool.browser) await refreshRoute(route, 'browser replaced').catch(() => {});
    }
}

/** Kills Chrome processes that a crashed earlier run of this proxy (same port) left behind. */
async function killOrphanedChrome() {
    try {
        let pids;
        if (process.platform === 'win32') {
            const script = `Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | `
                + `Where-Object { $_.CommandLine -like '*${INSTANCE_MARKER}*' } | ForEach-Object { $_.ProcessId }`;
            const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
                { timeout: 30_000, windowsHide: true });
            pids = stdout.split(/\s+/).filter(Boolean).map(Number);
        } else {
            const { stdout } = await execFileAsync('ps', ['-eo', 'pid=,args='], { timeout: 10_000 });
            pids = stdout.split('\n').filter((line) => line.includes(INSTANCE_MARKER)).map((line) => Number.parseInt(line, 10));
        }
        pids = pids.filter((pid) => pid > 0 && pid !== process.pid);
        pids.forEach(killProcessTree);
        if (pids.length) log(`[startup] killed ${pids.length} Chrome process(es) left over from a previous run`);
    } catch (err) {
        logError('[startup] could not check for leftover Chrome processes:', err.message);
    }
}

async function contextFor(route, browser) {
    if (!route.proxy) return browser.defaultBrowserContext();
    if (route.context && route.contextBrowser === browser) return route.context;
    route.context = await browser.createBrowserContext({ proxyServer: route.proxy.server });
    route.contextBrowser = browser;
    return route.context;
}

async function acquireSlot() {
    if (pool.activePages < MAX_CONCURRENT_PAGES) { pool.activePages++; return; }
    await new Promise((resolve) => pool.waiters.push(resolve)); // slot is handed over by releaseSlot
}

function releaseSlot() {
    const next = pool.waiters.shift();
    if (next) next();
    else pool.activePages--;
}

/**
 * A new page on `route` (legacy /fetch). Always pair with `await release()`,
 * which closes the page and frees its concurrency slot.
 */
async function getPage(route) {
    await acquireSlot();
    try {
        const browser = await ensureBrowser();
        const page = await (await contextFor(route, browser)).newPage();
        if (route.proxy?.username) await page.authenticate({ username: route.proxy.username, password: route.proxy.password });
        await page.setUserAgent(pool.userAgent);
        let released = false;
        const release = async () => {
            if (released) return;
            released = true;
            releaseSlot();
            await page.close().catch(() => {});
        };
        return { page, release };
    } catch (err) {
        releaseSlot();
        throw err;
    }
}

// ---------------------------------------------------------------------------
// Observed API traffic: the real API host/paths/headers, visible at /api/observed
// ---------------------------------------------------------------------------

const MAX_OBSERVED = 200;
const SENSITIVE_HEADER = /^(cookie|authorization|x-.*token.*|x-.*auth.*)$/i;

function watchApiTraffic(page) {
    page.on('response', (res) => {
        const req = res.request();
        const type = req.resourceType();
        if (type !== 'xhr' && type !== 'fetch') return;
        if (req.url().includes('/cdn-cgi/')) return; // Cloudflare's own beacon/challenge traffic
        const headers = {};
        for (const [k, v] of Object.entries(req.headers())) {
            if (k.startsWith(':')) continue; // HTTP/2 pseudo-headers
            headers[k] = SENSITIVE_HEADER.test(k) ? `<${v.length} chars>` : v;
        }
        const key = `${req.method()} ${req.url()}`;
        pool.observed.delete(key);
        pool.observed.set(key, {
            method: req.method(),
            url: req.url(),
            status: res.status(),
            contentType: res.headers()['content-type'] || '',
            requestHeaders: headers,
            at: new Date().toISOString(),
        });
        if (pool.observed.size > MAX_OBSERVED) pool.observed.delete(pool.observed.keys().next().value);
    });
}

function apiBaseSeen() {
    for (const call of pool.observed.values()) if (underApiBase(call.url)) return true;
    return false;
}

let apiBaseWarned = false;
function warnIfApiBaseUnseen() {
    if (apiBaseWarned || pool.observed.size === 0 || apiBaseSeen()) return;
    apiBaseWarned = true;
    const hosts = [...new Set([...pool.observed.values()].map((c) => new URL(c.url).host))];
    logWarn(`[session] the site made no calls under ${TARGET_API_BASE} while loading - it called ${hosts.join(', ')}. `
        + 'If its API lives elsewhere, set TARGET_API_BASE (details: GET /api/observed, node scripts/discover.js).');
}

/**
 * Records what the page's own WebSockets receive, for GET /api/ws/messages - through a DevTools session of its
 * own, so nothing is injected into the page and nothing is sent on the sockets.
 */
async function watchSockets(page, socketLog) {
    const safely = (record) => (event) => {
        try {
            record(event);
        } catch (err) {
            logEvery(60_000, 'ws-record', logWarn, `[session] could not record a WebSocket message: ${err.message}`);
        }
    };
    // A socket the site refuses (HTTP 403/429 instead of the switch to WebSocket) is a refusal like an API call's: every
    // route backs off. Chrome reports it as the handshake's answer, or only as a frame error naming the code.
    const refused = (requestId, status, retryAfterValue) => backoff.record(status, {
        retryAfterMs: parseRetryAfter(retryAfterValue), detail: `WebSocket ${socketLog.sockets.get(requestId)?.url ?? 'handshake'}`,
    });
    try {
        const cdp = await page.createCDPSession();
        cdp.on('Network.webSocketCreated', safely(({ requestId, url }) => socketLog.opened(requestId, url)));
        cdp.on('Network.webSocketFrameReceived', safely(({ requestId, response }) => socketLog.received(requestId, response)));
        cdp.on('Network.webSocketClosed', safely(({ requestId }) => socketLog.closed(requestId)));
        cdp.on('Network.webSocketHandshakeResponseReceived', safely(({ requestId, response }) => {
            if (response?.status !== 403 && response?.status !== 429) return;
            const headers = Object.entries(response.headers ?? {});
            refused(requestId, response.status, headers.find(([name]) => name.toLowerCase() === 'retry-after')?.[1]);
        }));
        cdp.on('Network.webSocketFrameError', safely(({ requestId, errorMessage }) => {
            const code = /handshake.*response code:?\s*(403|429)\b/i.exec(errorMessage ?? '')?.[1];
            if (code) refused(requestId, Number(code));
        }));
        await cdp.send('Network.enable');
    } catch (err) {
        logWarn(`[session] not recording this page's WebSocket messages: ${err.message}`);
    }
}

// ---------------------------------------------------------------------------
// Sessions: one long-lived page on TARGET_HOME_URL per route. API calls run inside it, so they carry the
// site's origin, cookies and request style. Rebuilt blue/green - the old page keeps serving until the
// new one is ready - when it breaks, when Cloudflare challenges again, and on a schedule.
// ---------------------------------------------------------------------------

const isChallengeTitle = (title) => /just a moment|attention required|checking your browser/i.test(title || '');
// Pages that keep connections open (WebSockets, server-sent events, polling) never go network-idle: navigations
// wait for the document only, then give the page's own calls up to SETTLE_MS to finish - without failing on it.
const SETTLE_MS = 10_000;
const settle = (page, ms = SETTLE_MS) => page.waitForNetworkIdle({ idleTime: 500, concurrency: 2, timeout: Math.max(1, ms) }).catch(() => {});
// Warmup errors that point at the proxy rather than at the site.
const PROXY_FAULT = /ERR_(PROXY|TUNNEL|EMPTY_RESPONSE|CONNECTION_(RESET|CLOSED|REFUSED|FAILED|TIMED_OUT)|TIMED_OUT|INVALID_AUTH_CREDENTIALS|SOCKS)|Navigation timeout|answered HTTP 5\d\d/i;
// How long a new page waits for the site's menu on its socket before its first feed snapshot (firstFeedSnapshot).
const FEED_MENU_WAIT_MS = 10_000;
// How long a whole warmup may take (buildSession): the page load, a challenge, settling, TARGET_THEN_PATHS and the
// feed's first snapshot - each bounded on its own - plus a minute for cookies and to spare.
const SESSION_BUILD_LIMIT_MS = REQUEST_TIMEOUT_MS + 30_000 + SETTLE_MS
    + config.TARGET_THEN_PATHS.length * (config.TARGET_THEN_WAIT_MS + PROBE_TIMEOUT_MS)
    + (config.FEED_ENABLED ? FEED_MENU_WAIT_MS + config.FEED_TIMEOUT_MS + PROBE_TIMEOUT_MS : 0) + 60_000;

async function waitForChallengeToClear(page, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const title = await page.title().catch(() => '');
        if (!isChallengeTitle(title)) return true;
        await sleep(1000);
    }
    return false;
}

let sessionSeq = 0;

async function createSession(route, browser) {
    const context = await contextFor(route, browser);
    if (route.restoredContext !== context) {
        // A fresh context: put this route's saved cookies back before navigating, so a valid clearance skips the challenge.
        route.restoredContext = context;
        const cookies = route.cookies.filter((c) => !isExpired(c));
        if (cookies.length) {
            try {
                await context.setCookie(...cookies);
                const clearance = clearanceInfo(cookies);
                log(`[browser] restored ${cookies.length} saved cookies${route.proxy ? ` for ${route.label}` : ''}`
                    + (clearance.present ? ` (cf_clearance valid until ${iso(clearance.expiresAt) ?? 'the session ends'})` : ''));
            } catch (err) {
                logError(`[browser] could not restore saved cookies for ${route.label}:`, err.message);
            }
        }
    }
    const page = await context.newPage();
    const session = {
        id: ++sessionSeq, route, page, browser, createdAt: Date.now(), lastVerifiedAt: 0, challengeSolved: false,
        inflight: 0, dead: false, retired: false, socketLog: new SocketLog({ maxBytes: config.WS_BUFFER_BYTES }),
        feed: null, // the sports feed on this page (watchFeed)
    };
    watchFeed(session); // before the page loads: the site's menu is the first thing its socket receives
    try {
        if (route.proxy?.username) await page.authenticate({ username: route.proxy.username, password: route.proxy.password });
        await page.setUserAgent(pool.userAgent);
        if (config.PAGE_VIEWPORT) await page.setViewport(config.PAGE_VIEWPORT);
        watchApiTraffic(page);
        await watchSockets(page, session.socketLog); // before the page loads, so its sockets are seen from the start
        page.on('error', (err) => markSessionBroken(session, `page crashed: ${err.message}`));
        page.on('close', () => markSessionBroken(session, 'page closed'));
        const res = await page.goto(TARGET_HOME_URL, { waitUntil: 'domcontentloaded', timeout: REQUEST_TIMEOUT_MS });
        const status = res?.status() ?? 0;
        if (status >= 500) throw new Error(`warmup page answered HTTP ${status}`);
        const title = await page.title().catch(() => '');
        session.challengeSolved = isChallengeTitle(title);
        if ((status === 403 || status === 429) && !session.challengeSolved) {
            // The site refuses this client right now: back off as for an API refusal, and keep the session that still
            // works (its feed keeps running). With none left, this page is tried anyway - calls decide.
            backoff.record(status, {
                retryAfterMs: parseRetryAfter(res.headers()['retry-after']),
                detail: `warmup ${new URL(TARGET_HOME_URL).pathname}: ${title ? `"${title.replace(/\s+/g, ' ').trim().slice(0, 100)}"` : 'no title'}`,
            });
            if (hasLiveSession(route)) {
                throw Object.assign(new Error(`warmup page answered HTTP ${status} - the current session keeps serving`), { refused: true });
            }
        }
        if (!(await waitForChallengeToClear(page, 30_000))) throw new Error('challenge page still showing after 30s');
        await settle(page); // the page's API calls, cookies and sockets
        await visitThenPaths(session);
        // Before the session goes live: readers that start over with it (reset: true) find every match at once.
        await firstFeedSnapshot(session);
        session.lastVerifiedAt = Date.now();
        pool.everWarm = true;
        await snapshotCookies(route, { browser, force: true });
        cookieStore.save();
        warnIfApiBaseUnseen();
        log(`[session] #${session.id} ready${route.proxy ? ` via ${route.label}` : ''} (status ${res?.status()}, `
            + `${session.challengeSolved ? 'challenge solved' : 'no challenge shown'}, ${route.cookies.length} cookies, `
            + `${pool.observed.size} API calls observed)`);
        return session;
    } catch (err) {
        session.retired = true; // closing it below is not a breakage
        stopFeed(session);
        await page.close().catch(() => {});
        throw err;
    }
}

/**
 * createSession, bounded as a whole: a warmup that hangs (a renderer that stops answering between Puppeteer's own
 * timeouts) must never hold the route's refresh - and so every later refresh - forever. A session that comes in
 * after the limit is closed.
 */
async function buildSession(route, browser) {
    const building = createSession(route, browser);
    try {
        return await withTimeout(building, SESSION_BUILD_LIMIT_MS, `session warmup took longer than ${Math.round(SESSION_BUILD_LIMIT_MS / 1000)}s`);
    } catch (err) {
        building.then((late) => {
            late.retired = true;
            stopFeed(late);
            late.page.close().catch(() => {});
        }, () => {});
        throw err;
    }
}

// TARGET_THEN_PATHS: after the home page, the session page moves on to these pages one after another inside the site,
// as a visitor does - by the page's own link when it shows one, else through the app's router (pushState, popstate) -
// so the single-page app keeps its socket and subscribes to each page's data, which GET /api/ws/messages records like
// the home page's. Some pages subscribe only when reached this way, not when loaded directly. The page stays on the
// last one. A step that fails is logged and skipped; it never fails the session.
async function visitThenPaths(session) {
    for (const path of config.TARGET_THEN_PATHS) {
        try {
            const how = await withTimeout(session.page.evaluate((p) => {
                const link = [...document.querySelectorAll('a[href]')].find((a) => a.getAttribute('href') === p);
                if (link) {
                    link.click();
                    return 'its link';
                }
                history.pushState({}, '', p);
                dispatchEvent(new PopStateEvent('popstate', { state: {} }));
                return 'the router';
            }, path), PROBE_TIMEOUT_MS, 'page did not answer');
            await sleep(config.TARGET_THEN_WAIT_MS);
            const at = await session.page.evaluate(() => location.pathname).catch(() => '?');
            log(`[session] #${session.id} moved on to ${path} by ${how}${at === path ? '' : ` - but the page is at ${at}`}`);
        } catch (err) {
            logWarn(`[session] #${session.id} could not move on to ${path}: ${err.message}`);
        }
    }
}

function markSessionBroken(session, reason) {
    if (session.dead || session.retired) return;
    session.dead = true;
    session.retired = true;
    stopFeed(session);
    session.page.close().catch(() => {}); // frees a hung renderer right away; calls on it fail over to the next session
    const { route } = session;
    if (session !== route.session || route.removed || pool.shuttingDown) return;
    logError(`[session] ${route.label}: session #${session.id} broken: ${reason}`);
    refreshRoute(route, reason).catch(() => {});
}

async function retireSession(session) {
    session.retired = true;
    stopFeed(session);
    const until = Date.now() + REQUEST_TIMEOUT_MS;
    while (session.inflight > 0 && !session.dead && Date.now() < until) await sleep(250); // let running calls finish
    await session.page.close().catch(() => {});
}

/** Closes a route's session and context (its cookies stay saved for next time). */
async function retireRoute(route, reason) {
    const session = route.session;
    if (session) {
        await snapshotCookies(route, { force: true }).catch(() => {});
        log(`[session] ${route.label}: closing its session (${reason})`);
        route.session = null;
        retireSession(session);
    }
    const context = route.context;
    route.context = null;
    route.contextBrowser = null;
    route.restoredContext = null;
    if (context) setTimeout(() => context.close().catch(() => {}), REQUEST_TIMEOUT_MS + 5_000).unref();
}

/**
 * Builds a new session for `route` (in a new browser if asked or needed) and swaps it in. One at a
 * time per route; concurrent callers share it. After a failure it backs off (2s, doubling to 2 min).
 * Automatic refreshes wait while the 403/429 gate is closed (a warmup is a whole page load for a site that is
 * refusing us, and the current page keeps serving meanwhile); `manual` (operator) ones do not.
 */
function refreshRoute(route, reason, { newBrowser = false, manual = false } = {}) {
    if (pool.shuttingDown) return Promise.reject(new HttpError(503, 'shutting down'));
    if (route.removed) return Promise.reject(new HttpError(503, `${route.label} is no longer in the proxy list`));
    if (route.refreshing) {
        if (newBrowser) route.wantNewBrowser = true;
        return route.refreshing;
    }
    if (!manual) {
        const gate = backoff.check();
        if (!gate.open) return Promise.reject(new UpstreamPausedError(gate)); // no traffic to the site while it refuses us
        if (network.down) return Promise.reject(networkDownError()); // a page load can't work; the current page keeps its data
        const waitMs = route.nextRefreshAt - Date.now();
        if (waitMs > 0) {
            return Promise.reject(Object.assign(new HttpError(503,
                `session for ${route.label} unavailable (${route.lastRefresh?.error || reason}); next attempt in ${Math.ceil(waitMs / 1000)}s`,
                {}, retryAfter(waitMs)), { routeFailure: Boolean(route.proxy) }));
        }
    }
    const seenGeneration = pool.generation;
    route.refreshing = (async () => {
        await orphanSweep;
        // A proxy route failing again and again points at the proxy, not the browser: only "direct" escalates - and
        // only over failures that were not the network's (a new Chrome can't bring a connection back).
        const replace = newBrowser || route.wantNewBrowser || !pool.browser?.connected || (!route.proxy && route.browserFailures >= 2);
        route.wantNewBrowser = false;
        log(`[session] ${route.label}: refreshing (${reason})${replace ? ' in a new browser' : ''}`);
        try {
            const browser = replace ? await replaceBrowser(seenGeneration) : pool.browser;
            const session = await buildSession(route, browser);
            const old = route.session;
            route.session = session;
            route.refreshes++;
            route.refreshFailures = 0;
            route.browserFailures = 0;
            route.nextRefreshAt = 0;
            route.lastRefresh = { at: Date.now(), reason, ok: true };
            reportProxy(route, true);
            if (old && old !== session) retireSession(old);
            return session;
        } catch (err) {
            route.lastRefresh = { at: Date.now(), reason, ok: false, error: err.message };
            if (err.refused) {
                // The site refused the page: the 403/429 gate it closed decides when to try again, and neither Chrome nor
                // the route is at fault - no failure count, so no browser replacement over it.
                logWarn(`[session] ${route.label}: refresh refused: ${err.message}`);
            } else {
                route.refreshFailures++;
                if (NETWORK_ERROR.test(err.message)) network.suspect(`session warmup: ${err.message}`);
                else route.browserFailures++;
                const backoffMs = Math.min(2_000 * 2 ** (route.refreshFailures - 1), 120_000);
                route.nextRefreshAt = Date.now() + backoffMs;
                logError(`[session] ${route.label}: refresh failed: ${err.message} `
                    + `(${route.refreshFailures} in a row; next try in ${backoffMs / 1000}s)`);
                if (PROXY_FAULT.test(err.message)) reportProxy(route, false, `warmup: ${err.message}`);
            }
            if (route.proxy) err.routeFailure = true;
            throw err;
        } finally {
            route.refreshing = null;
        }
    })();
    return route.refreshing;
}

/** The route's healthy session, building one first if it has none. */
async function getSession(route) {
    if (hasLiveSession(route)) return route.session;
    try {
        await refreshRoute(route, route.session ? 'session unhealthy' : 'first use');
    } catch (err) {
        if (err instanceof HttpError) throw err;
        throw Object.assign(new HttpError(503, `session for ${route.label} unavailable: ${err.message}`, {}, retryAfter(5000)),
            { routeFailure: Boolean(route.proxy) });
    }
    if (hasLiveSession(route)) return route.session;
    throw Object.assign(new HttpError(503, `session for ${route.label} unavailable`, {}, retryAfter(5000)), { routeFailure: Boolean(route.proxy) });
}

// ---------------------------------------------------------------------------
// Cookies: per route, saved after every warmup, every COOKIE_SAVE_INTERVAL_MIN and on shutdown
// ---------------------------------------------------------------------------

async function snapshotCookies(route, { browser = route.session?.browser, force = false } = {}) {
    if (!browser?.connected) return;
    if (!force && Date.now() - route.cookiesAt < 30_000) return;
    const context = route.proxy ? (route.contextBrowser === browser ? route.context : null) : browser.defaultBrowserContext();
    if (!context) return;
    route.cookiesAt = Date.now();
    try {
        route.cookies = (await context.cookies()).map(pickCookie);
        cookieStore.set(route.key, route.cookies);
    } catch { /* browser went away mid-call */ }
}

async function saveCookies(reason) {
    for (const route of routes.values()) if (hasLiveSession(route)) await snapshotCookies(route, { force: true });
    const ok = cookieStore.save();
    if (ok) log(`[cookies] saved ${Object.keys(cookieStore.routes).length} route(s) to ${relative(config.COOKIES_FILE)} (${reason})`);
    return ok;
}

// ---------------------------------------------------------------------------
// Watchdog: probes the browser and the sessions that are in use, and rebuilds them before they go stale
// ---------------------------------------------------------------------------

/** cf_clearance has expired since this session was built: rebuild now (Cloudflare doesn't renew a valid one early),
 *  so the challenge is solved here rather than inside a client's request. */
function clearanceExpired(route, session) {
    const { present, expiresAt, expired } = clearanceInfo(route.cookies);
    return present && expired && session.createdAt < expiresAt;
}

/**
 * The route's pages get data over WebSockets, but this one has received nothing for WS_STALE_MS - its socket
 * dropped without reconnecting, or the page stopped working. /api/ws/messages would only repeat old data.
 */
function socketsStale(route, session, now = Date.now()) {
    if (!config.WS_STALE_MS) return false;
    const { socketLog } = session;
    if (socketLog.sockets.size) route.usesSockets = true;
    // While the feed runs, its own sockets bring data every FEED_REFRESH_SEC: quiet is only stale beyond that.
    const staleMs = feedReady(session) ? Math.max(config.WS_STALE_MS, config.FEED_REFRESH_MS + config.FEED_TIMEOUT_MS + 30_000) : config.WS_STALE_MS;
    return route.usesSockets && now - Math.max(session.createdAt, socketLog.lastActivityAt) > staleMs;
}

async function checkRoute(route) {
    const session = route.session;
    if (!hasLiveSession(route)) {
        await refreshRoute(route, session ? 'watchdog: session unhealthy' : 'watchdog: no session');
        return;
    }
    let title;
    try {
        title = await withTimeout(session.page.evaluate(() => document.title), PROBE_TIMEOUT_MS, 'page probe timed out');
    } catch (err) {
        if (!PAGE_GONE.test(err.message)) markSessionBroken(session, `watchdog: ${err.message}`); // else mid-reload: next tick
        return;
    }
    const now = Date.now();
    if (isChallengeTitle(title)) await refreshRoute(route, 'watchdog: session page shows a challenge');
    else if (session.browser !== pool.browser) await refreshRoute(route, 'moving to the new browser');
    else if (now - session.createdAt > SESSION_MAX_AGE_MS) await refreshRoute(route, 'session max age');
    else if (clearanceExpired(route, session)) await refreshRoute(route, 'clearance cookie expired');
    else if (socketsStale(route, session, now)) {
        await refreshRoute(route, `watchdog: no WebSocket data for ${Math.round((now - Math.max(session.createdAt, session.socketLog.lastActivityAt)) / 1000)}s`);
    }
}

async function watchdogTick() {
    // Nothing planned while the site refuses calls or the network is down (the current page keeps serving); checks
    // resume when the gate opens, or at once when the network comes back (onNetworkUp).
    if (!backoff.check().open || network.down) return;
    if (pool.browser?.connected) {
        try {
            await withTimeout(pool.browser.version(), PROBE_TIMEOUT_MS, 'browser not responding');
        } catch (err) {
            await rotateBrowser(`watchdog: ${err.message}`);
            return;
        }
        if (Date.now() - pool.launchedAt > BROWSER_MAX_AGE_MS) {
            await rotateBrowser('browser max age');
            return;
        }
    }
    const wanted = wantedRoutes();
    for (const route of wanted) await checkRoute(route).catch(() => {});
    for (const route of routes.values()) {
        if (!wanted.includes(route) && route.session && Date.now() - route.lastUsedAt > IDLE_ROUTE_MS) await retireRoute(route, 'not in use');
    }
}

function startWatchdog() {
    const tick = async () => {
        try {
            await watchdogTick();
        } catch { /* refresh failures are logged where they happen */ }
        if (!pool.shuttingDown) watchdogTimer = setTimeout(tick, WATCHDOG_INTERVAL_MS);
    };
    watchdogTimer = setTimeout(tick, WATCHDOG_INTERVAL_MS);
}

// ---------------------------------------------------------------------------
// Sports feed (feed.js): every match of FEED_SPORTS in one snapshot, renewed every FEED_REFRESH_SEC on the session
// page in use - each time a socket of its own, opened inside the page, answered and closed
// ---------------------------------------------------------------------------

const FEED_TICK_MS = 2_000;
const feedSettings = {
    sports: config.FEED_SPORTS, days: config.FEED_DAYS, refreshSec: config.FEED_REFRESH_MS / 1000, markets: config.FEED_MARKETS,
};

/** Whether the feed can ask on this page: it knows the address, and the page's socket spoke the site's protocol. */
const feedReady = (session) => Boolean(config.FEED_ENABLED && session.feed?.url && (session.feed.menuAt || config.FEED_SOCKET_URL));

/** A session page's feed state. Its socket that sends the site's menu speaks the feed's protocol: the feed asks there. */
function watchFeed(session) {
    session.feed = { url: config.FEED_SOCKET_URL, menuAt: 0, okAt: 0, attempts: 0, running: false, abort: null };
    if (!config.FEED_ENABLED) return;
    session.socketLog.listen((value, { address }) => {
        if (!isSiteMenu(value)) return;
        session.feed.menuAt ||= Date.now();
        if (!config.FEED_SOCKET_URL && address) session.feed.url = address;
        feed.activate();
    });
}

/** Cancels the feed's wait on a session that is going away - not a feed failure. */
function stopFeed(session) {
    session.feed?.abort?.abort(new Error('session closed'));
}

/**
 * One snapshot on `session`: a socket of its own inside the page, the site's menu, the request, the answer - recorded
 * in the session's log like the page's own messages - then the socket closed. Resolves to the counts, or null.
 */
async function refreshFeed(session, why) {
    const state = session.feed;
    if (!feedReady(session) || state.running || session.retired) return null;
    state.running = true;
    state.attempts++;
    feed.started();
    const t0 = Date.now();
    const request = sportsRequest({ sports: config.FEED_SPORTS, markets: config.FEED_MARKETS, days: config.FEED_DAYS, nowMs: t0 });
    const abort = new AbortController();
    state.abort = abort;
    const answer = session.socketLog.waitFor((v) => v?.requestId === request.requestId, config.FEED_TIMEOUT_MS, { signal: abort.signal });
    answer.catch(() => {}); // awaited below, or abandoned when the socket could not be opened
    let socket = null;
    let finished = false;
    const close = (handle) => handle.evaluate((ws) => ws.close()).catch(() => {}).finally(() => handle.dispose().catch(() => {}));
    try {
        // The socket closes itself after its own limit too, should this process lose track of it.
        const opening = session.page.evaluateHandle(openFeedSocket, state.url, request.text, config.FEED_TIMEOUT_MS + 5_000);
        opening.then((handle) => { if (finished) close(handle); else socket = handle; }, () => {});
        await withTimeout(opening, PROBE_TIMEOUT_MS, 'the page did not open the socket');
        const { value, bytes } = await answer;
        const counts = { ...summarizeSnapshot(value), mb: Number((bytes / 1048576).toFixed(2)), ms: Date.now() - t0, sessionId: session.id };
        // A socket of its own gets the whole list: none at all means the site's request or catalogue changed.
        if (!counts.matches) throw new Error('the site answered with no matches');
        if (value.hasMore === true) {
            logEvery(10 * 60_000, 'feed-part', logWarn, `[feed] the site answered part of the list (${counts.matches} of ${value.total ?? '?'}) - its request may have changed`);
        }
        state.okAt = Date.now();
        feed.succeeded(counts);
        log(`[feed] #${session.id} ${why}: ${counts.matches} matches in ${counts.leagues} leagues (${counts.mb} MB) in ${counts.ms}ms`);
        return counts;
    } catch (err) {
        abort.abort(err);
        if (session.retired || pool.shuttingDown) return null; // going away: not the feed's failure
        network.suspect(`feed: ${err.message}`); // an answer that never came may be the network: a probe decides
        const waitMs = feed.fail(err.message);
        logWarn(`[feed] #${session.id} ${why}: no snapshot (${err.message}) - next try in ${Math.round(waitMs / 1000)}s`);
        return null;
    } finally {
        finished = true;
        state.running = false;
        if (state.abort === abort) state.abort = null;
        if (socket) close(socket);
    }
}

/** A new session page's first snapshot, once its socket sent the site's menu (createSession). Never fails the session. */
async function firstFeedSnapshot(session) {
    if (!config.FEED_ENABLED || !backoff.check().open) return;
    for (const until = Date.now() + FEED_MENU_WAIT_MS; !feedReady(session) && Date.now() < until && !session.retired;) await sleep(200);
    if (feedReady(session)) {
        await refreshFeed(session, 'first snapshot');
        return;
    }
    // Without the menu the feed knows neither that the site still speaks its protocol nor where to ask: this shows in
    // /health (feed.lastError), and once it lasts FEED_STALE_MIN, as degraded.
    const why = `the page's socket sent no menu within ${FEED_MENU_WAIT_MS / 1000}s - has the site's protocol changed? (FEED_SPORTS=off turns the feed off)`;
    feed.fail(why);
    logWarn(`[feed] #${session.id}: ${why}`);
}

/** Every FEED_TICK_MS: a snapshot on the session in use when one is due - never while the 403/429 gate is closed. */
function feedTick() {
    const route = primaryRoute();
    const session = hasLiveSession(route) ? route.session : null;
    if (!session || !backoff.check().open || network.down) {
        feed.hold(); // nothing may run now - not the feed's failure (/health shows why)
        return;
    }
    // From the first live session on, the feed is expected: a site that stops sending its menu (a changed protocol)
    // must not leave it waiting in silence - FEED_STALE_MIN later /health says degraded.
    feed.activate();
    if (!feedReady(session) || session.feed.running) return;
    // A page without a snapshot of its own asks at once; after that, the feed's schedule decides.
    if (session.feed.attempts > 0 && Date.now() < feed.nextAt) return;
    refreshFeed(session, session.feed.attempts ? 'refresh' : 'first snapshot').catch(() => {});
}

function startFeed() {
    if (!config.FEED_ENABLED) return;
    const tick = () => {
        try {
            feedTick();
        } catch (err) {
            logEvery(60_000, 'feed-tick', logError, '[feed] tick failed:', err.message);
        }
        if (!pool.shuttingDown) feedTimer = setTimeout(tick, FEED_TICK_MS);
    };
    feedTimer = setTimeout(tick, FEED_TICK_MS);
}

// ---------------------------------------------------------------------------
// Finished matches (results.js): every result of RESULTS_SPORTS in the last RESULTS_KEEP_HOURS, read slice by slice
// through the same upstream path as /api/fetch (pacing, the 403/429 gate, the circuit breaker), kept in RESULTS_FILE
// ---------------------------------------------------------------------------

const RESULTS_TICK_MS = 2_000;
const RESULTS_SAVE_MS = 30_000;
let resultsRunning = false;
const resultsCalls = []; // start times of the collector's upstream calls in the last minute (RESULTS_CALLS_PER_MIN)

/** One upstream page of finished-events, parsed. */
async function finishedPage(endpoint) {
    resultsCalls.push(Date.now());
    const url = resolveApiUrl(endpoint);
    const entry = await fetchApi(url, Date.now() + REQUEST_TIMEOUT_MS, url.pathname);
    return JSON.parse(entry.body.toString('utf8'));
}

/**
 * Every RESULTS_TICK_MS: the slice that is due, if any - one at a time, and never while the 403/429 gate is closed, the
 * circuit is open, the network is down or no session page is up (that is not the collector's failure: it catches up).
 */
async function resultsTick() {
    if (resultsRunning) return;
    const route = primaryRoute();
    // An open circuit holds it only until its period ends: then this call is the probe that closes it (were it to wait
    // for the state to change, it could wait for ever - readers' calls are answered from the book and probe nothing).
    if (!hasLiveSession(route) || !backoff.check().open || network.down || (breaker.state === 'open' && Date.now() < breaker.openUntil)) {
        results.hold();
        return;
    }
    results.activate();
    // Catching up (after a restart or an outage) spreads over minutes rather than sending the site a burst of calls.
    while (resultsCalls.length && resultsCalls[0] < Date.now() - 60_000) resultsCalls.shift();
    if (resultsCalls.length >= config.RESULTS_CALLS_PER_MIN) return;
    const slice = results.next();
    if (!slice) return;
    resultsRunning = true;
    const seqBefore = results.seq;
    const t0 = Date.now();
    try {
        const out = await results.readSlice(slice, finishedPage);
        const changed = results.seq - seqBefore;
        const what = `[results] ${new Date(slice.start).toISOString().slice(0, 13)}h +${results.sliceMs / 3_600_000}h`;
        if (out.error) {
            logWarn(`${what}: not read (${out.error}) - next try in ${Math.round(out.retryInMs / 1000)}s`);
        } else if (!out.ok) {
            logWarn(`${what}: ${out.seen} of ${out.count} matches in ${out.pages} page(s) - reading it again in ${results.retryMs / 1000}s`);
        } else if (changed) {
            log(`${what}: ${out.seen} finished (${out.unconfirmed} unconfirmed), ${changed} new or changed, ${out.pages} page(s) in ${Date.now() - t0}ms`);
        }
    } finally {
        resultsRunning = false;
    }
}

function saveResults(reason) {
    try {
        if (results.save()) logEvery(10 * 60_000, 'results-save', log, `[results] saved ${results.results.size} to ${relative(config.RESULTS_FILE)} (${reason})`);
    } catch (err) {
        logEvery(60_000, 'results-save-error', logError, `[results] could not save ${relative(config.RESULTS_FILE)}: ${err.message}`);
    }
}

function startResults() {
    if (!config.RESULTS_ENABLED) return;
    const tick = async () => {
        try {
            await resultsTick();
        } catch (err) {
            logEvery(60_000, 'results-tick', logError, '[results] tick failed:', err.message);
        }
        if (!pool.shuttingDown) resultsTimer = setTimeout(tick, RESULTS_TICK_MS);
    };
    resultsTimer = setTimeout(tick, RESULTS_TICK_MS);
    resultsSaveTimer = setInterval(() => saveResults('periodic save'), RESULTS_SAVE_MS);
    resultsSaveTimer.unref();
}

/** A reader's own finished-events call that went upstream: its matches go into the book too (nothing seen is lost). */
function learnFinished(url, entry) {
    const q = config.RESULTS_ENABLED ? finishedQuery(url, config.RESULTS_PATH) : null;
    if (!q || !config.RESULTS_SPORTS.includes(q.sportId)) return;
    try {
        const body = JSON.parse(entry.body.toString('utf8'));
        for (const e of Array.isArray(body?.events) ? body.events : []) results.upsert(e, q.sportId);
    } catch { /* not the site's list: nothing to learn */ }
}

// ---------------------------------------------------------------------------
// Network outages (netwatch.js): while down nothing is tried upstream; when it is back, everything that waited goes now
// ---------------------------------------------------------------------------

/** The network is back: close the circuit, drop every backoff that grew while it was down, and catch up now. */
function onNetworkUp(downMs) {
    if (breaker.state !== 'closed') log('[upstream] circuit closed - the network is back');
    Object.assign(breaker, { state: 'closed', failures: 0, opens: 0, probeStartedAt: 0 });
    for (const route of routes.values()) Object.assign(route, { nextRefreshAt: 0, refreshFailures: 0, browserFailures: 0 });
    feed.nextAt = 0;
    results.retryNow();
    if (pool.shuttingDown) return;
    // A page whose sockets went quiet through the outage may hold old data or a dead socket: a new one (blue/green -
    // the old page serves until it is ready) brings everything again. After a short blip the watchdog decides.
    const route = primaryRoute();
    const quietMs = hasLiveSession(route) ? Date.now() - route.session.socketLog.lastActivityAt : Infinity;
    if (downMs >= 60_000 || quietMs >= Math.min(config.WS_STALE_MS || 120_000, 120_000)) {
        refreshRoute(route, `network back after ${Math.round(downMs / 1000)}s`).catch(() => {});
    } else {
        watchdogTick().catch(() => {});
    }
}

function startNetworkWatch() {
    if (!network.hosts.length) return;
    networkTimer = setInterval(() => network.tick(), 5_000);
    networkTimer.unref();
}

// ---------------------------------------------------------------------------
// Upstream calls: block gate -> circuit breaker -> page slot -> route -> session -> pacing -> fetch()
// ---------------------------------------------------------------------------

const looksLikeChallenge = (r) => r.status === 403 && r.contentType.includes('text/html')
    && /just a moment|cf-chl|challenge-platform/i.test(r.text);

/** One short line on what a 403/429 said - its page title or message - for the log and /health: who refused us and why. */
function describeRefusal(r) {
    const text = String(r.text ?? '');
    const said = (/<title[^>]*>([^<]*)<\/title>/i.exec(text)?.[1] ?? text).replace(/\s+/g, ' ').trim().slice(0, 100)
        .replace(/[^\x20-\x7e]/g, '?');
    return [
        (r.contentType || '').split(';')[0] || 'no content-type',
        r.retryAfter && `Retry-After ${r.retryAfter}`,
        r.mitigated && `cf-mitigated ${r.mitigated}`,
        said && `"${said}"`,
    ].filter(Boolean).join(', ');
}

/** Feeds an upstream answer to the 403/429 backoff, with what a refusal said and how long it asks us to wait. */
function recordAnswer(r, url) {
    if (r.status !== 403 && r.status !== 429) return backoff.record(r.status);
    return backoff.record(r.status, { retryAfterMs: parseRetryAfter(r.retryAfter), detail: `${url.pathname}: ${describeRefusal(r)}` });
}

// Errors meaning the session page reloaded, crashed or was replaced under an in-flight call.
const PAGE_GONE = /execution context was destroyed|target closed|session closed|connection closed|detached|crashed/i;
const TRANSIENT_STATUS = new Set([500, 502, 503, 504, 520, 521, 522, 523, 524]);

// Credentials mode that works. Start like the site's own calls: an API on the site's origin (the default
// TARGET_API_BASE) gets the session's cookies; an API on another host starts without, as cross-origin calls
// usually do. Until a mode is confirmed, a CORS rejection (TypeError) makes the call try the other mode too.
let preferredCredentials = new URL(TARGET_API_BASE).origin === TARGET_ORIGIN ? 'include' : 'omit';
let credentialsConfirmed = false;

// Circuit breaker for failures that aren't blocks - network errors, timeouts, non-JSON answers.
// After BREAKER_THRESHOLD in a row, calls stop for a while (doubling, max 5 min) and are answered at
// once, from stale cache where allowed. When the period ends, one probe call decides.
const breaker = {
    state: 'closed',   // closed | open | half-open
    failures: 0,
    openUntil: 0,
    opens: 0,          // openings in a row, for the doubling
    trips: 0,          // all openings since start
    probeStartedAt: 0, // half-open: when the probe call started (0 = none running)
    lastError: null,
    lastSuccessAt: 0,
};

function breakerAdmit() {
    const now = Date.now();
    if (breaker.state === 'open' && now >= breaker.openUntil) breaker.state = 'half-open';
    if (breaker.state === 'closed') return { ok: true };
    if (breaker.state === 'half-open' && (!breaker.probeStartedAt || now - breaker.probeStartedAt > REQUEST_TIMEOUT_MS + 5_000)) {
        breaker.probeStartedAt = now;
        return { ok: true, probe: true };
    }
    return { ok: false, retryInMs: Math.max(1000, breaker.openUntil - now) };
}

function breakerSuccess() {
    if (breaker.state !== 'closed') log('[upstream] circuit closed - upstream is answering again');
    Object.assign(breaker, { state: 'closed', failures: 0, opens: 0, probeStartedAt: 0, lastSuccessAt: Date.now() });
}

function breakerFailure(message, endpointKey) {
    breaker.failures++;
    breaker.lastError = { at: Date.now(), message };
    if (breaker.state === 'open') return; // a call admitted before it opened; don't extend the period
    const wasProbe = breaker.state === 'half-open';
    breaker.probeStartedAt = 0;
    if (!wasProbe && breaker.failures < BREAKER_THRESHOLD) return;
    breaker.opens++;
    breaker.trips++;
    telemetry.breakerTrip(endpointKey);
    const openMs = Math.min(BREAKER_OPEN_MS * 2 ** (breaker.opens - 1), 5 * 60_000);
    breaker.state = 'open';
    breaker.openUntil = Date.now() + openMs;
    credentialsConfirmed = false; // let the next probe re-check both credential modes
    logError(`[upstream] circuit OPEN for ${openMs / 1000}s after ${breaker.failures} failures in a row (last: ${message})`);
    refreshRoute(primaryRoute(), 'circuit opened').catch(() => {}); // a bad session is one possible cause
}

function breakerProbeAborted() {
    if (breaker.state === 'half-open') breaker.probeStartedAt = 0; // never reached upstream: let another call probe
}

/** fetch() run inside the session page, like the site's own front-end calls. */
function fetchInPage(page, url, timeoutMs, first, tryOther) {
    return page.evaluate(async (url, timeoutMs, first, tryOther) => {
        const call = async (credentials) => {
            const r = await fetch(url, {
                credentials,
                headers: { Accept: 'application/json, text/plain, */*' },
                signal: AbortSignal.timeout(timeoutMs),
            });
            // Retry-After / cf-mitigated read as empty from another origin unless its CORS exposes them.
            const header = (name) => r.headers.get(name) || '';
            return {
                status: r.status, contentType: header('content-type'), retryAfter: header('retry-after'), mitigated: header('cf-mitigated'),
                text: await r.text(), credentials,
            };
        };
        try {
            return await call(first);
        } catch (e) {
            if (e.name === 'TimeoutError') return { timeout: true };
            if (!tryOther) return { error: `${e.name}: ${e.message}` };
            try {
                return await call(first === 'omit' ? 'include' : 'omit');
            } catch (e2) {
                return e2.name === 'TimeoutError' ? { timeout: true } : { error: `${e2.name}: ${e2.message}` };
            }
        }
    }, url, timeoutMs, first, tryOther);
}

async function fetchInSession(session, url, budgetMs, credentials) {
    session.inflight++;
    try {
        return await withTimeout(
            fetchInPage(session.page, url.href, budgetMs, credentials, !credentialsConfirmed),
            budgetMs * 2 + 3_000, // the in-page fetch aborts itself; no answer by then means the page is hung
            'session page unresponsive',
        );
    } catch (err) {
        if (err.message === 'session page unresponsive') markSessionBroken(session, err.message);
        throw err;
    } finally {
        session.inflight--;
    }
}

/** Waits out a short 403/429 backoff when it fits this request's budget; otherwise throws UpstreamPausedError. */
async function passBlockGate(left) {
    for (;;) {
        const gate = backoff.check();
        if (gate.open) return;
        if (gate.paused || gate.retryInMs > left() - 1500) throw new UpstreamPausedError(gate);
        await sleep(gate.retryInMs);
    }
}

function reportProxy(route, ok, reason) {
    if (!route.proxy) return;
    if (!proxyPool.report(route.proxy, ok, reason)) return;
    logWarn(`[proxies] ${route.label} benched for ${config.PROXY_BENCH_MS / 60_000} min after `
        + `${config.PROXY_FAIL_THRESHOLD} failures in a row (last: ${reason})`);
    if (proxyPool.availableCount() === 0) logWarn('[proxies] every proxy is benched - calls go direct from this server until one recovers (X-Proxy: fallback)');
}

const useRoute = (route, via) => {
    route.lastUsedAt = Date.now();
    return { route, via };
};

/** The route for the next upstream call: { route, via } where via is "direct", a proxy id, or "fallback". */
function chooseRoute({ exclude = null } = {}) {
    if (PROXY_MODE === 'direct') return useRoute(directRoute, 'direct');
    const skip = new Set(exclude ? [exclude.id] : []);
    const now = Date.now();
    for (const entry of proxyPool.entries) {
        const route = routes.get(routeKeyFor(entry));
        if (route && !hasLiveSession(route) && route.nextRefreshAt > now) skip.add(entry.id); // warmup cooling down after a failure
    }
    const entry = proxyPool.pick({ exclude: skip });
    if (entry) return useRoute(routeFor(entry), entry.id);
    if (proxyPool.availableCount() === 0) {
        logEvery(60_000, 'fallback', logWarn, '[proxies] every proxy is benched - this call goes direct (X-Proxy: fallback)');
        return useRoute(directRoute, 'fallback');
    }
    throw new HttpError(503, 'no proxy can take the call right now (their sessions are warming up or retrying)', {}, retryAfter(2000));
}

/** Another route than `current` for a retry, or null when there is none. */
function otherRoute(current) {
    if (PROXY_MODE === 'direct' || !current.proxy) return null;
    try {
        return chooseRoute({ exclude: current.proxy });
    } catch {
        return null;
    }
}

/**
 * One upstream call on `route`: block gate -> session -> pacing -> fetch() in the session page. A challenge page is
 * answered by rebuilding the session (runUpstream), so it is not counted as a refusal - unless it comes back right
 * after that rebuild (`afterChallenge`).
 */
async function attempt(route, url, left, credentials, endpointKey, track, { afterChallenge = false } = {}) {
    await passBlockGate(left);
    const pace = async () => {
        try {
            await pacer.pace({ maxWaitMs: Math.max(0, left() - 1000) });
        } catch (err) {
            throw err instanceof PacingQueueFull ? new HttpError(503, err.message, {}, retryAfter(err.waitMs)) : err;
        }
    };
    let session = await getSession(route);
    await pace();
    track.reached = true;
    const t0 = performance.now();
    let r;
    try {
        r = await fetchInSession(session, url, Math.max(1000, left()), credentials);
    } catch (err) {
        if (!PAGE_GONE.test(err.message)) throw err;
        // The page reloaded, crashed or was replaced under this call: once more on the current session.
        session = await getSession(route);
        await pace();
        r = await fetchInSession(session, url, Math.max(1000, left()), credentials);
    }
    const ms = Math.round(performance.now() - t0);
    telemetry.upstream(endpointKey, { status: r.status, error: r.error, timeout: r.timeout, ms });
    if (Number.isFinite(r.status)) {
        if (afterChallenge || !looksLikeChallenge(r)) recordAnswer(r, url);
        if (r.status >= 200 && r.status < 300) session.lastVerifiedAt = Date.now();
    }
    reportProxy(route, !(r.error || r.timeout), r.error || 'timed out');
    return r;
}

/** The raw upstream exchange, bounded by `deadline`. `reached` says whether a request actually went out. */
async function runUpstream(url, deadline, endpointKey) {
    const left = () => deadline - Date.now();
    const track = { reached: false, via: null, route: null };
    const work = (async () => {
        if (pool.activePages >= MAX_CONCURRENT_PAGES && pool.waiters.length >= MAX_QUEUE) return { busy: true };
        // Each call ahead of this one takes at least REQUEST_MIN_INTERVAL_MS: if they can't all go before
        // the deadline, say so now (503 + Retry-After) rather than time out at the end of it.
        const aheadMs = (pool.activePages + pool.waiters.length) * config.REQUEST_MIN_INTERVAL_MS;
        if (aheadMs > left() - 1000) return { paceFull: aheadMs };
        await acquireSlot();
        try {
            if (left() < 1000) return { timeout: true }; // queued until (almost) the deadline: don't start a call that can't finish
            let { route, via } = chooseRoute();
            const call = async (credentials, preferAnotherRoute = false, afterChallenge = false) => {
                const switched = preferAnotherRoute ? otherRoute(route) : null;
                if (switched) ({ route, via } = switched);
                Object.assign(track, { route, via });
                try {
                    return await attempt(route, url, left, credentials, endpointKey, track, { afterChallenge });
                } catch (err) {
                    const next = err.routeFailure ? otherRoute(route) : null; // this proxy's session can't be built right now
                    if (!next) throw err;
                    ({ route, via } = next);
                    Object.assign(track, { route, via });
                    return attempt(route, url, left, credentials, endpointKey, track, { afterChallenge });
                }
            };
            let r = await call(preferredCredentials);
            const challenged = !r.timeout && !r.error && looksLikeChallenge(r);
            if (challenged) {
                log(`[api] challenge on API call via ${route.label} - rebuilding its session`);
                await refreshRoute(route, 'challenge on API call').catch(() => {});
                r = await call('include', false, true); // challenge => the API wants the clearance cookie; a second one is a refusal
            }
            if ((r.error || TRANSIENT_STATUS.has(r.status)) && left() > 3000) {
                log(`[api] ${url.pathname}: transient failure via ${route.label} (${r.error || `HTTP ${r.status}`}) - retrying once`);
                await sleep(400 + Math.random() * 400);
                r = await call(preferredCredentials, Boolean(r.error), challenged); // a connection error: retry on another proxy if there is one
            }
            return r;
        } finally {
            releaseSlot();
        }
    })();
    work.catch(() => {}); // if the deadline wins, nobody awaits work's own outcome

    let timer;
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve({ timeout: true }), Math.max(0, left())); });
    const result = await Promise.race([work, timeout]).finally(() => clearTimeout(timer));
    return { ...result, reached: track.reached, via: track.via, route: track.route };
}

function answerDetails(r) {
    try {
        return { body: JSON.parse(r.text) };
    } catch {
        return { contentType: r.contentType, bodySnippet: String(r.text ?? '').slice(0, 300) };
    }
}

/**
 * One upstream API call, finished by `deadline`. Resolves to { status, body, etag, storedAt, credentials, via }
 * for a 2xx JSON response; throws HttpError otherwise. Feeds the circuit breaker.
 */
async function fetchApi(url, deadline, endpointKey) {
    const gate = backoff.check();
    if (gate.paused) throw new UpstreamPausedError(gate); // don't even take a page slot during a pause
    if (network.down) throw networkDownError();           // nor while there is no network to call over
    const admit = breakerAdmit();
    if (!admit.ok) {
        throw new HttpError(503, `upstream circuit open after repeated failures (last: ${breaker.lastError?.message}); `
            + `retrying in ${Math.ceil(admit.retryInMs / 1000)}s`, {}, retryAfter(admit.retryInMs));
    }
    let verdict = null; // 'ok' = upstream answered with JSON, 'fail' = it didn't, null = no verdict
    let failure = '';
    try {
        const r = await runUpstream(url, deadline, endpointKey);
        if (r.busy) throw new HttpError(503, 'proxy busy: too many requests waiting for a page', {}, retryAfter(1000));
        if (r.paceFull) {
            throw new HttpError(503, `upstream pacing queue is full (about ${Math.ceil(r.paceFull / 1000)}s of calls ahead)`, {}, retryAfter(r.paceFull));
        }
        if (r.timeout) {
            if (r.reached) {
                verdict = 'fail';
                failure = 'upstream timed out';
                network.suspect(`${url.pathname} timed out`);
            }
            throw timeoutError();
        }
        if (r.error) {
            verdict = 'fail';
            failure = r.error;
            if (NETWORK_ERROR.test(r.error)) network.suspect(`${url.pathname}: ${r.error}`);
            throw new HttpError(502, `fetch from ${new URL(TARGET_ORIGIN).host} via ${r.via} failed (${r.error}) - network, proxy, CORS or blocking; `
                + 'see GET /api/observed for how the site itself calls the API');
        }
        if (r.status === 403 || r.status === 429) {
            // Blocked. The backoff (session.js) has already closed the gate for every route - no breaker verdict.
            const after = backoff.check();
            throw new HttpError(502, `upstream answered HTTP ${r.status} (${r.status === 429 ? 'rate limited' : 'forbidden'}) - upstream calls are backing off`,
                { upstreamStatus: r.status, blocked: true, ...answerDetails(r) }, after.open ? {} : retryAfter(after.retryInMs));
        }
        let json;
        try {
            json = JSON.parse(r.text);
        } catch {
            verdict = 'fail';
            failure = `HTTP ${r.status} with a non-JSON body`;
            throw new HttpError(502, 'upstream did not return JSON - see GET /api/observed for the URLs the site really calls', {
                upstreamStatus: r.status,
                contentType: r.contentType,
                bodySnippet: r.text.slice(0, 500),
            });
        }
        verdict = 'ok';
        network.ok();
        preferredCredentials = r.credentials;
        credentialsConfirmed = true;
        if (r.status < 200 || r.status >= 300) {
            throw new HttpError(502, `upstream returned HTTP ${r.status}`, { upstreamStatus: r.status, body: json });
        }
        if (r.route) snapshotCookies(r.route); // in memory, at most every 30s
        const body = Buffer.from(r.text);
        return {
            status: r.status,
            body,
            etag: `"${createHash('sha1').update(body).digest('base64url')}"`,
            storedAt: Date.now(),
            credentials: r.credentials,
            via: r.via,
        };
    } finally {
        if (verdict === 'ok') breakerSuccess();
        else if (verdict === 'fail') breakerFailure(failure, endpointKey);
        else if (admit.probe) breakerProbeAborted();
    }
}

// ---------------------------------------------------------------------------
// Response cache for /api/fetch
// ---------------------------------------------------------------------------

// ttl: how long a response is reused. stale: how much longer it may still be served while upstream
// is failing (X-Cache: STALE). During a 403/429 backoff the limit is PAUSE_STALE_MAX_MIN instead.
// prefix: compared with the start of the endpoint path - the ?endpoint= value without its query string -
// so ?locale= / ?device= variants share a rule (each variant is still cached on its own).
// First matching rule wins. Endpoints without a rule (live data) are never stored, but identical
// requests that arrive while one is in flight still share that call.
const CACHE_RULES = [
    // The sports endpoint. Placeholder until `node scripts/discover.js` has shown which one it is: set
    // CACHE_SPORTS_PREFIX (and CACHE_SPORTS_TTL_MS / CACHE_SPORTS_STALE_MS) in proxy.env. Off while the prefix is empty.
    { prefix: config.CACHE_SPORTS_PREFIX, ttlMs: config.CACHE_SPORTS_TTL_MS, staleMs: config.CACHE_SPORTS_STALE_MS },
    // Rules for further endpoints go here. TTLs by how fast the data changes, as used for the previous target:
    // { prefix: '/api/...', ttlMs: 10_000, staleMs: 2 * 60_000 },            // live lists (prematch events)
    // { prefix: '/api/...', ttlMs: 5 * 60_000, staleMs: 60 * 60_000 },       // lobbies, catalogs
    // { prefix: '/api/...', ttlMs: 10 * 60_000, staleMs: 6 * 60 * 60_000 },  // config, feature flags
].filter((r) => r.prefix).map((r) => ({ ...r, ttlMs: r.ttlMs * CACHE_TTL_SCALE, staleMs: r.staleMs * CACHE_TTL_SCALE }));

const cache = {
    entries: new Map(),  // url -> { status, body, etag, storedAt, expiresAt, staleUntil, keepUntil, via }; LRU order
    inflight: new Map(), // url -> promise of the upstream call that concurrent requests share
    bytes: 0,
    hits: 0,
    misses: 0,
    coalesced: 0,
    staleServed: 0,
};

const ruleFor = (url) => {
    const endpointPath = endpointPathUnder(url, TARGET_API_BASE) ?? url.pathname;
    return CACHE_RULES.find((r) => endpointPath.startsWith(r.prefix)) || null;
};

function cacheDelete(key) {
    const entry = cache.entries.get(key);
    if (!entry) return;
    cache.bytes -= entry.body.length;
    cache.entries.delete(key);
}

/**
 * The stored entry for `key` if it is fresh or still inside its stale window (the longer pause window
 * when `extended`); marks it most recently used.
 */
function cacheLookup(key, { extended = false } = {}) {
    const entry = cache.entries.get(key);
    if (!entry) return null;
    const now = Date.now();
    if (now >= entry.keepUntil) {
        cacheDelete(key);
        return null;
    }
    if (now >= (extended ? entry.keepUntil : entry.staleUntil)) return null;
    cache.entries.delete(key);
    cache.entries.set(key, entry);
    return { entry, fresh: now < entry.expiresAt };
}

function cacheSet(key, entry, rule) {
    if (entry.body.length > CACHE_MAX_BYTES) return;
    cacheDelete(key);
    const expiresAt = entry.storedAt + rule.ttlMs;
    cache.entries.set(key, {
        ...entry,
        expiresAt,
        staleUntil: expiresAt + rule.staleMs,
        keepUntil: expiresAt + Math.max(rule.staleMs, PAUSE_STALE_MAX_MS),
    });
    cache.bytes += entry.body.length;
    for (const oldest of cache.entries.keys()) {
        if (cache.bytes <= CACHE_MAX_BYTES) break;
        cacheDelete(oldest);
    }
}

setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of cache.entries) if (now >= entry.keepUntil) cacheDelete(key);
}, 60_000).unref();

function untilDeadline(promise, deadline) {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(timeoutError()), Math.max(0, deadline - Date.now()));
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Upstream trouble a stale copy may stand in for - but not a definitive 4xx answer from the API. */
function isUpstreamTrouble(e) {
    if (e.status < 502) return false;
    const upstream = e.extra?.upstreamStatus;
    return !upstream || upstream >= 500 || upstream === 429;
}

// ---------------------------------------------------------------------------
// HTTP API
// ---------------------------------------------------------------------------

/**
 * Runs fn(page, remainingMs) on a fresh page of `route`, finishing by `deadline` (epoch ms).
 * The page is always closed, including when the deadline hits mid-navigation.
 */
async function withPage(fn, deadline, route) {
    let timer;
    let lease;
    let timedOut = false;
    const work = (async () => {
        lease = await getPage(route);
        if (timedOut) throw timeoutError(); // got a page only after the deadline: finally below closes it
        return fn(lease.page, Math.max(1000, deadline - Date.now()));
    })();
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => { timedOut = true; reject(timeoutError()); }, Math.max(0, deadline - Date.now()));
    });
    work.catch(() => {}); // after a timeout, fn rejects once its page is closed; nobody awaits that
    try {
        return await Promise.race([work, timeout]);
    } finally {
        clearTimeout(timer);
        if (lease) await lease.release();
        else work.finally(() => lease?.release()).catch(() => {});
    }
}

function toHttpError(err) {
    if (err instanceof HttpError) return err;
    if (err?.name === 'TimeoutError') return new HttpError(504, err.message);
    return new HttpError(502, err?.message || 'upstream error');
}

function sendError(res, err) {
    const e = toHttpError(err);
    if (e.status >= 500 && e.status !== 503) logError(`[error ${e.status}]`, e.message); // 503s are expected load/outage answers
    if (res.headersSent) return;
    res.set(e.headers || {});
    res.status(e.status).json({ error: e.message, ...e.extra });
}

/** Builds TARGET_API_BASE + endpoint and refuses anything that would leave it (another origin, or ../ out of its path). */
function resolveApiUrl(endpoint) {
    if (typeof endpoint !== 'string' || !endpoint.trim()) {
        throw new HttpError(400, `Missing ?endpoint= parameter: a path under ${TARGET_API_BASE} (node scripts/discover.js lists candidates)`);
    }
    if (endpoint.length > 2048) throw new HttpError(400, 'endpoint is too long');
    if (!endpoint.startsWith('/') || endpoint.startsWith('//')) {
        throw new HttpError(400, 'endpoint must be a path starting with a single "/"');
    }
    let url;
    try {
        url = new URL(TARGET_API_BASE + endpoint);
    } catch {
        throw new HttpError(400, 'endpoint is not a valid path');
    }
    if (!underApiBase(url)) throw new HttpError(400, `endpoint must stay under ${TARGET_API_BASE}`);
    return url;
}

function sendEntry(res, entry, state) {
    res.set({ 'X-Cache': state, Age: String(Math.floor((Date.now() - entry.storedAt) / 1000)), ETag: entry.etag });
    if (PROXY_MODE !== 'direct' && entry.via) res.set('X-Proxy', entry.via);
    res.type('application/json').send(entry.body); // answers 304 itself when If-None-Match matches the ETag
}

/** A finished-events answer from the results book, in the site's shape: X-Cache STORE (or STALE), Age since the range was read. */
function sendBookAnswer(res, answer, state) {
    res.set('X-Cache', state);
    if (answer.readAt) {
        res.set({ 'X-Results-Read-At': answer.readAt, Age: String(Math.max(0, Math.floor((Date.now() - Date.parse(answer.readAt)) / 1000))) });
    }
    res.json(answer.body);
}

/**
 * `degraded` only for trouble that lasts: the 10-minute pause after refusals in a row, the circuit opening again,
 * proxies all benched, a WebSocket feed gone quiet, no sports-feed snapshot for FEED_STALE_MIN, the newest results not
 * read for RESULTS_STALE_MIN, this server's network down. A single refusal (the
 * gate closed for a minute or three) or a first circuit opening is over by the caller's next read and answered from
 * cache meanwhile - reported as degraded, it raised outage alerts for minutes in which nothing was missing (mr-z1,
 * 10-11 Dec 2026).
 */
function overallStatus() {
    const primary = primaryRoute();
    if (!hasLiveSession(primary)) return [...routes.values()].some((r) => r.refreshing) ? 'warming' : 'down';
    const degraded = backoff.check().paused || (breaker.state === 'open' && breaker.opens > 1) || proxyPool.snapshot().fallbackToDirect
        || socketsStale(primary, primary.session) || feed.stale() || (config.RESULTS_ENABLED && results.stale()) || network.down;
    return degraded ? 'degraded' : 'ready';
}

/** What /session/status and /health/proxies show about one route's session. */
function sessionView(route) {
    const now = Date.now();
    const session = hasLiveSession(route) ? route.session : null;
    const clearance = clearanceInfo(route.cookies, now);
    return {
        route: route.label,
        warm: Boolean(session),
        sessionId: session?.id ?? null,
        cfClearancePresent: clearance.present,
        cfClearanceExpiresAt: iso(clearance.expiresAt),
        cfClearanceExpired: clearance.expired,
        lastVerifiedAt: iso(session?.lastVerifiedAt),
        sessionAgeSec: session ? Math.round((now - session.createdAt) / 1000) : null,
        challengeSolvedAtWarmup: session ? session.challengeSolved : null,
        cookiesRestoredFromDisk: route.restoredFromDisk,
        refreshing: Boolean(route.refreshing),
        lastRefresh: route.lastRefresh && { ...route.lastRefresh, at: iso(route.lastRefresh.at) },
    };
}

/** Admin actions change state, so they need a header a web page can't send cross-site without a CORS preflight. */
function requireAdmin(req, res, next) {
    if (req.get('x-proxy-admin') === '1') return next();
    res.status(403).json({ error: 'admin actions need the header X-Proxy-Admin: 1' });
}

const app = express();
app.disable('x-powered-by');

if (PROXY_TOKEN) {
    const expected = Buffer.from(PROXY_TOKEN);
    app.use((req, res, next) => {
        const given = Buffer.from(req.get('x-proxy-token') || (req.get('authorization') || '').replace(/^Bearer\s+/i, ''));
        if (given.length === expected.length && timingSafeEqual(given, expected)) return next();
        res.status(401).json({ error: 'missing or wrong token - send X-Proxy-Token: <token> or Authorization: Bearer <token>' });
    });
}

app.get('/health', (req, res) => {
    const now = Date.now();
    const primary = primaryRoute();
    const s = hasLiveSession(primary) ? primary.session : null;
    const clearance = clearanceInfo(primary.cookies, now);
    const proxies = proxyPool.snapshot();
    res.json({
        status: overallStatus(),
        target: { origin: TARGET_ORIGIN, homeUrl: TARGET_HOME_URL, thenPaths: config.TARGET_THEN_PATHS, apiBase: TARGET_API_BASE },
        browser: {
            connected: Boolean(pool.browser?.connected),
            pid: pool.browser?.process()?.pid ?? null,
            uptimeSec: pool.browser ? Math.round((now - pool.launchedAt) / 1000) : 0,
            relaunches: pool.relaunches,
            activePages: pool.activePages,
            queued: pool.waiters.length,
        },
        session: {
            route: primary.label,
            warm: Boolean(s),
            id: s?.id ?? null,
            warmedAt: s ? iso(s.createdAt) : null,
            ageSec: s ? Math.round((now - s.createdAt) / 1000) : null,
            lastVerifiedAt: iso(s?.lastVerifiedAt),
            warmupError: primary.lastRefresh?.ok === false ? primary.lastRefresh.error : null,
            refreshing: Boolean(primary.refreshing),
            refreshes: primary.refreshes,
            lastRefresh: primary.lastRefresh && { ...primary.lastRefresh, at: iso(primary.lastRefresh.at) },
            cookiesLoaded: primary.cookies.length,
            cfClearance: clearance.present,
            clearanceExpiresInSec: clearance.expiresAt ? Math.round((clearance.expiresAt - now) / 1000) : null,
            cookieNames: primary.cookies.map((c) => c.name),
            observedApiCalls: pool.observed.size,
            apiBaseSeen: apiBaseSeen(),
            websocket: s ? { ...s.socketLog.summary(), lastActivityAt: iso(s.socketLog.lastActivityAt), stale: socketsStale(primary, s, now) } : null,
        },
        feed: { ...feed.snapshot({ enabled: config.FEED_ENABLED, settings: feedSettings }), pageSpeaksIt: s ? feedReady(s) : null },
        results: results.snapshot({ enabled: config.RESULTS_ENABLED }),
        network: network.snapshot(),
        upstream: {
            circuit: breaker.state,
            failuresInARow: breaker.failures,
            reopensInSec: breaker.state === 'open' ? Math.max(0, Math.round((breaker.openUntil - now) / 1000)) : null,
            lastError: breaker.lastError && { ...breaker.lastError, at: iso(breaker.lastError.at) },
            lastSuccessSecAgo: breaker.lastSuccessAt ? Math.round((now - breaker.lastSuccessAt) / 1000) : null,
            backoff: backoff.snapshot(),
            pacing: { minIntervalMs: config.REQUEST_MIN_INTERVAL_MS, jitterMs: config.REQUEST_JITTER_MS, waiting: pacer.bucket.waiting },
        },
        proxies: {
            mode: proxies.mode, total: proxies.total, available: proxies.available, benched: proxies.benched,
            fallbackToDirect: proxies.fallbackToDirect,
        },
        cache: {
            entries: cache.entries.size,
            sizeMb: Number((cache.bytes / 1048576).toFixed(2)),
            maxMb: CACHE_MAX_BYTES / 1048576,
            hits: cache.hits,
            misses: cache.misses,
            coalesced: cache.coalesced,
            staleServed: cache.staleServed,
            inflight: cache.inflight.size,
            rules: CACHE_RULES.map((r) => ({ prefix: r.prefix, ttlSec: r.ttlMs / 1000, staleSec: r.staleMs / 1000 })),
        },
        process: { pid: process.pid, supervised: SUPERVISED, rssMb: Math.round(process.memoryUsage().rss / 1048576) },
        uptimeSec: Math.round((now - startedAt) / 1000),
    });
});

// GET /health/proxies - every proxy's status, failures and bench state
app.get('/health/proxies', (req, res) => {
    const snapshot = proxyPool.snapshot();
    res.json({
        ...snapshot,
        file: config.PROXY_FILE,
        proxies: snapshot.proxies.map((p) => ({ ...p, session: sessionView(routeFor(proxyPool.get(p.id))) })),
        direct: { usedAsFallback: snapshot.fallbackToDirect, session: sessionView(directRoute) },
    });
});

// POST /health/proxies/<host:port>/unbench (or /all/unbench) - back into rotation now
app.post('/health/proxies/:id/unbench', requireAdmin, (req, res) => {
    const { id } = req.params;
    const count = proxyPool.unbench(id);
    if (!count) return res.status(404).json({ error: `no proxy ${id} - ids are host:port as listed at GET /health/proxies, or "all"` });
    for (const entry of proxyPool.entries) {
        if (id !== 'all' && entry.id !== id) continue;
        const route = routeFor(entry);
        route.nextRefreshAt = 0;
        route.refreshFailures = 0;
        route.browserFailures = 0;
    }
    log(`[proxies] ${id} unbenched by operator`);
    res.json({ unbenched: count, ...proxyPool.snapshot() });
});

// POST /health/proxies/reload - re-read proxies.txt without a restart
app.post('/health/proxies/reload', requireAdmin, (req, res) => {
    if (PROXY_MODE === 'direct') return res.status(409).json({ error: 'PROXY_MODE=direct: proxies.txt is not used' });
    const result = loadProxyFile();
    res.json({ added: result.added, removed: result.removed, changed: result.changed, errors: result.errors, ...proxyPool.snapshot() });
});

// GET /session/status - Cloudflare clearance and session age of the route in use (and of every route)
app.get('/session/status', (req, res) => {
    const primary = primaryRoute();
    res.json({
        ...sessionView(primary),
        proxyMode: PROXY_MODE,
        backoff: backoff.snapshot(),
        cookiesFile: { path: config.COOKIES_FILE, lastSavedAt: iso(cookieStore.savedAt), loadedFrom: cookieStore.loadedFrom },
        routes: PROXY_MODE === 'direct' ? undefined : [...routes.values()].map(sessionView),
    });
});

// POST /session/refresh[?route=primary|all|direct|<host:port>][&resetBackoff=1] - rebuild sessions now
app.post('/session/refresh', requireAdmin, async (req, res) => {
    const which = String(req.query.route || 'primary');
    const targets = which === 'primary' ? [primaryRoute()]
        : which === 'all' ? [...new Set([...wantedRoutes(), ...[...routes.values()].filter((r) => r.session)])]
            : [routes.get(which === 'direct' ? 'direct' : `proxy:${which}`)].filter(Boolean);
    if (!targets.length) return res.status(404).json({ error: `no route ${which}` });
    if (req.query.resetBackoff === '1') {
        backoff.reset();
        log('[backoff] reset by operator');
    }
    const results = [];
    for (const route of targets) {
        try {
            await refreshRoute(route, 'manual refresh', { manual: true });
            results.push({ route: route.label, ok: true, sessionId: route.session?.id ?? null });
        } catch (err) {
            results.push({ route: route.label, ok: false, error: err.message });
        }
    }
    res.status(results.every((r) => r.ok) ? 200 : 502).json({ results, backoff: backoff.snapshot() });
});

// GET /metrics - per-endpoint counters, latency, 403/429 rate, pacing, backoff (JSON)
app.get('/metrics', (req, res) => {
    const proxies = proxyPool.snapshot();
    res.json({
        generatedAt: new Date().toISOString(),
        uptimeSec: Math.round((Date.now() - startedAt) / 1000),
        ...telemetry.snapshot(),
        circuitBreaker: { state: breaker.state, trips: breaker.trips, failuresInARow: breaker.failures },
        backoff: backoff.snapshot(),
        feed: feed.snapshot({ enabled: config.FEED_ENABLED, settings: feedSettings }),
        results: results.snapshot({ enabled: config.RESULTS_ENABLED }),
        network: network.snapshot(),
        pacing: pacer.stats(),
        cache: {
            entries: cache.entries.size, sizeMb: Number((cache.bytes / 1048576).toFixed(2)),
            hits: cache.hits, misses: cache.misses, coalesced: cache.coalesced, staleServed: cache.staleServed,
        },
        proxies: { mode: proxies.mode, total: proxies.total, available: proxies.available, benched: proxies.benched, fallbackToDirect: proxies.fallbackToDirect },
    });
});

// GET /api/fetch?endpoint=/api/...   -> TARGET_API_BASE + endpoint   (&fresh=1 skips the cache)
app.get('/api/fetch', async (req, res) => {
    const t0 = Date.now();
    const deadline = t0 + REQUEST_TIMEOUT_MS;
    let url;
    try {
        url = resolveApiUrl(req.query.endpoint);
    } catch (err) {
        return sendError(res, err);
    }
    const key = url.href;
    const endpointKey = url.pathname;
    const rule = ruleFor(url);
    const fresh = req.query.fresh === '1' || /no-cache/i.test(req.get('cache-control') || '');
    telemetry.request(endpointKey);

    // Finished matches the results book covers are answered from it, as the site would answer (RESULTS_SERVE_FETCH).
    const fromBook = config.RESULTS_ENABLED && config.RESULTS_SERVE_FETCH && !fresh && finishedQuery(url, config.RESULTS_PATH) !== null;
    if (fromBook) {
        const answer = results.answer(url);
        if (answer) {
            telemetry.cache(endpointKey, 'HIT');
            return sendBookAnswer(res, answer, 'STORE');
        }
    }

    const cached = rule && !fresh ? cacheLookup(key) : null;
    if (cached?.fresh) {
        cache.hits++;
        telemetry.cache(endpointKey, 'HIT');
        return sendEntry(res, cached.entry, 'HIT');
    }

    try {
        let state = 'COALESCED';
        let shared = cache.inflight.get(key);
        if (shared) {
            cache.coalesced++;
        } else {
            state = 'MISS';
            cache.misses++;
            shared = fetchApi(url, deadline, endpointKey)
                .then((entry) => {
                    if (rule) cacheSet(key, entry, rule);
                    learnFinished(url, entry);
                    return entry;
                })
                .finally(() => cache.inflight.delete(key));
            cache.inflight.set(key, shared);
        }
        telemetry.cache(endpointKey, state);
        const entry = await untilDeadline(shared, deadline);
        const how = state === 'MISS' ? `MISS, credentials: ${entry.credentials}` : state;
        log(`[api] ${url.pathname}${url.search} -> ${entry.status} (${how}${PROXY_MODE === 'direct' ? '' : `, via ${entry.via}`}) in ${Date.now() - t0}ms`);
        sendEntry(res, entry, state);
    } catch (err) {
        const e = toHttpError(err);
        // Upstream unavailable: the results book's copy of a range it covers, even behind its schedule (X-Cache: STALE) -
        // it is the most complete there is.
        const fromBookStale = fromBook && (e.gateClosed || e.networkDown || isUpstreamTrouble(e)) ? results.answer(url, { stale: true }) : null;
        if (fromBookStale) {
            telemetry.cache(endpointKey, 'STALE');
            res.set('X-Stale-Reason', e.message.slice(0, 200).replace(/[^\x20-\x7e]/g, ' '));
            return sendBookAnswer(res, fromBookStale, fromBookStale.fresh ? 'STORE' : 'STALE');
        }
        // Else answer from cache if this endpoint's rule allows it (never for &fresh=1). During a 403/429 backoff or a
        // network outage anything cached up to PAUSE_STALE_MAX_MIN old is served.
        let stale = null;
        if (rule && !fresh) {
            if (e.gateClosed || e.extra?.blocked || e.networkDown) stale = cacheLookup(key, { extended: true });
            else if (isUpstreamTrouble(e)) stale = cacheLookup(key);
        }
        if (!stale) return sendError(res, e);
        cache.staleServed++;
        telemetry.cache(endpointKey, stale.fresh ? 'HIT' : 'STALE');
        logEvery(10_000, 'stale', log, `[api] serving cached copies while upstream is unavailable (${e.message})`);
        res.set('X-Stale-Reason', e.message.slice(0, 200).replace(/[^\x20-\x7e]/g, ' '));
        sendEntry(res, stale.entry, stale.fresh ? 'HIT' : 'STALE');
    }
});

// GET /api/observed - the XHR/fetch calls the target site made while loading (newest last). `endpoint` is
// what to pass as /api/fetch?endpoint= to make the same call (null when it isn't under TARGET_API_BASE).
app.get('/api/observed', (req, res) => {
    const calls = [...pool.observed.values()].map((c) => {
        const url = new URL(c.url);
        const endpointPath = endpointPathUnder(url, TARGET_API_BASE);
        return { ...c, endpoint: endpointPath === null ? null : endpointPath + url.search };
    });
    const filter = req.query.host;
    res.json({
        apiBase: TARGET_API_BASE,
        count: calls.length,
        hosts: [...new Set(calls.map((c) => new URL(c.url).host))],
        calls: filter ? calls.filter((c) => new URL(c.url).host.includes(filter)) : calls,
    });
});

/** A whole-number query parameter: `fallback` when absent, NaN when not a number in min..max. */
function intParam(value, { min, max, fallback }) {
    if (value === undefined || value === '') return fallback;
    if (typeof value !== 'string' || !/^\d{1,15}$/.test(value)) return NaN;
    const n = Number(value);
    return n >= min && n <= max ? n : NaN;
}

// GET /api/ws/messages?since=<next>&session=<sessionId>   -> what the session page's own WebSockets received,
// oldest first, as the site sent it (decompressed). Pass the answer's `next` and `sessionId` back to continue;
// `reset: true` means a new session page, whose messages start over (rebuild your state from them).
app.get('/api/ws/messages', async (req, res) => {
    const since = intParam(req.query.since, { min: 0, max: Number.MAX_SAFE_INTEGER, fallback: 0 });
    const limit = intParam(req.query.limit, { min: 1, max: 10_000, fallback: 1000 });
    const sessionId = intParam(req.query.session, { min: 0, max: Number.MAX_SAFE_INTEGER, fallback: null });
    if ([since, limit, sessionId].some(Number.isNaN)) {
        return res.status(400).json({ error: 'since and session must be whole numbers (next and sessionId of the previous answer); limit 1-10000' });
    }
    const route = primaryRoute();
    let session;
    try {
        session = await getSession(route);
    } catch (err) {
        return sendError(res, err);
    }
    const { socketLog } = session;
    const reset = (sessionId !== null && sessionId !== session.id) || since > socketLog.seq;
    const page = socketLog.read({ since: reset ? 0 : since, limit, socket: typeof req.query.socket === 'string' ? req.query.socket : '' });
    res.type('application/json').send(`{"route":${JSON.stringify(route.label)},"sessionId":${session.id},"reset":${reset},`
        + `"oldest":${page.oldest},"next":${page.next},"gap":${page.gap},"more":${page.more},"messages":${page.json}}`);
});

// GET /api/results?since=<next>[&sport=<id>]   -> finished matches that came or changed after `since` (results.js), oldest
//   change first: { next, reset, more, events }. Pass `next` back as `since`; a match comes again when its score, its
//   confirmation or its names change, or when the site withdraws it (mrp.withdrawn).
// GET /api/results?from=<unix>&to=<unix>[&sport=<id>]   -> every kept match with a kickoff in that range, newest first,
//   and whether the book covers it: { events, count, coverage }.
// Reads the book - no upstream call, also while the site or the network is down.
app.get('/api/results', (req, res) => {
    if (!config.RESULTS_ENABLED) return res.status(404).json({ error: 'results are off (RESULTS_SPORTS=off)' });
    const since = intParam(req.query.since, { min: 0, max: Number.MAX_SAFE_INTEGER, fallback: 0 });
    const limit = intParam(req.query.limit, { min: 1, max: 5000, fallback: 1000 });
    const sportId = intParam(req.query.sport, { min: 1, max: Number.MAX_SAFE_INTEGER, fallback: null });
    const from = intParam(req.query.from, { min: 0, max: 99_999_999_999, fallback: null });
    const to = intParam(req.query.to, { min: 0, max: 99_999_999_999, fallback: null });
    if ([since, limit, sportId, from, to].some(Number.isNaN) || (from === null) !== (to === null)) {
        return res.status(400).json({ error: 'since: next of the previous answer; sport: a sport id (football: 50); limit: 1-5000; '
            + 'from and to: kickoff range in Unix seconds, both or neither' });
    }
    if (sportId !== null && !config.RESULTS_SPORTS.includes(sportId)) {
        return res.status(400).json({ error: `sport ${sportId} is not collected - RESULTS_SPORTS is ${config.RESULTS_SPORTS.join(', ')}` });
    }
    const state = { state: results.snapshot({ enabled: true }).state, network: network.state };
    if (from !== null) {
        const sport = sportId ?? config.RESULTS_SPORTS[0];
        const events = results.inRange({ sportId: sport, from, to, withdrawn: true }).map((r) => results.shown(r));
        return res.json({ ...state, sportId: sport, count: events.length, coverage: results.coverage({ sportId: sport, from, to }), events });
    }
    res.json({ ...state, ...results.read({ since, limit, sportId }) });
});

// Legacy: GET /fetch?url=https://pissbett1.com/en/home  ->  { status, url, bodySnippet }. Only URLs on TARGET_ORIGIN.
app.get('/fetch', async (req, res) => {
    const targetUrl = req.query.url;
    if (!targetUrl || typeof targetUrl !== 'string') return res.status(400).json({ error: 'Missing ?url= parameter' });
    let parsed;
    try {
        parsed = new URL(targetUrl);
        if (!/^https?:$/.test(parsed.protocol)) throw new Error('bad protocol');
    } catch {
        return res.status(400).json({ error: 'url must be an absolute http(s) URL' });
    }
    if (parsed.origin !== TARGET_ORIGIN) return res.status(400).json({ error: `url must be on ${TARGET_ORIGIN} (TARGET_ORIGIN)` });

    try {
        const { route, via } = chooseRoute();
        const deadline = Date.now() + REQUEST_TIMEOUT_MS;
        const result = await withPage(async (page, remainingMs) => {
            await pacer.pace({ maxWaitMs: Math.max(0, remainingMs - 1000) }).catch((err) => {
                throw err instanceof PacingQueueFull ? new HttpError(503, err.message, {}, retryAfter(err.waitMs)) : err;
            });
            const response = await page.goto(parsed.href, { waitUntil: 'domcontentloaded', timeout: Math.max(1000, deadline - Date.now()) });
            await settle(page, Math.min(SETTLE_MS, deadline - Date.now() - 1000));
            const status = response ? response.status() : 0;
            const html = await page.content();
            return { status, url: targetUrl, bodySnippet: html.substring(0, 3000) };
        }, deadline, route);
        if (PROXY_MODE !== 'direct') res.set('X-Proxy', via);
        res.json(result);
    } catch (err) {
        sendError(res, err);
    }
});

// Last resort for anything a route didn't handle itself: JSON instead of an HTML stack trace.
app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
    logError('[http] unhandled route error:', err.stack || err.message);
    if (!res.headersSent) res.status(500).json({ error: 'internal error' });
});

// ---------------------------------------------------------------------------
// Startup / shutdown
// ---------------------------------------------------------------------------

async function warmProxies(skip) {
    for (const entry of proxyPool.entries) {
        const route = routeFor(entry);
        if (route === skip || proxyPool.isBenched(entry)) continue;
        await getSession(route).catch(() => {}); // failures count toward benching
    }
}

// Express 5 passes listen errors (e.g. EADDRINUSE) to this callback instead of throwing.
server = app.listen(PORT, HOST, async (err) => {
    if (err) {
        logError('=== SERVER ERROR ===', err.message, '| Code:', err.code);
        if (err.code === 'EADDRINUSE') logError(`Port ${PORT} is taken - stop the other process or set PORT=...`);
        return shutdown('listen-error', 1);
    }
    log(`PROXY READY on http://${HOST}:${PORT}${SUPERVISED ? ' (supervised by start.js)' : ''}`);
    log(`[target] sessions load ${TARGET_HOME_URL}; /api/fetch calls ${TARGET_API_BASE} + ?endpoint=`);
    log('  GET /api/fetch?endpoint=/api/...   (&fresh=1 skips the cache)');
    log("  GET /api/ws/messages?since=0   (what the session page's WebSockets receive)");
    if (config.RESULTS_ENABLED) log('  GET /api/results?since=0   (finished matches, collected and kept by mr-p)');
    log('  GET /health   /health/proxies   /session/status   /metrics   /api/observed');
    log(`  GET /fetch?url=${TARGET_HOME_URL}   (legacy, only URLs on ${TARGET_ORIGIN})`);
    for (const warning of config.warnings) logWarn(`[config] ${warning}`);
    if (!config.CACHE_SPORTS_PREFIX) log('[cache] no rule for the sports endpoint yet - set CACHE_SPORTS_PREFIX once node scripts/discover.js has found it');
    const [jitterLo, jitterHi] = config.REQUEST_JITTER_MS;
    log(`[pacing] ${jitterLo}-${jitterHi}ms jitter and at least ${config.REQUEST_MIN_INTERVAL_MS}ms between upstream calls; `
        + `403/429 backoff ${config.BLOCK_BACKOFF_STEPS_MS.map((ms) => `${ms / 1000}s`).join(' -> ')} -> pause ${config.BLOCK_PAUSE_MS / 60_000} min`);
    if (cookiesOnDisk) log(`[cookies] read ${relative(cookiesOnDisk.file)} (${cookiesOnDisk.routes.join(', ') || 'empty'})`);
    if (config.FEED_ENABLED) {
        log(`[feed] every match of sport${config.FEED_SPORTS.length > 1 ? 's' : ''} ${config.FEED_SPORTS.join(', ')} for the next `
            + `${config.FEED_DAYS} days (markets ${config.FEED_MARKETS.join(', ')}), a new snapshot every ${config.FEED_REFRESH_MS / 1000}s, `
            + "once the session page's socket speaks the site's protocol");
        if (config.TARGET_THEN_PATHS.length) {
            logWarn('[feed] TARGET_THEN_PATHS repeats part of what the feed brings, and the today page answers with the feed\'s own '
                + 'action (subscribeToSports): readers that keep one list per action see its smaller list until the next snapshot - remove them');
        }
        if (SESSION_MAX_AGE_MS < 30 * 60_000) {
            logWarn(`[feed] SESSION_MAX_AGE_MIN=${SESSION_MAX_AGE_MS / 60_000}: the feed renews prices every ${config.FEED_REFRESH_MS / 1000}s, `
                + 'so session pages need not be rebuilt this often - each rebuild loads the page again and makes readers start over (default 60)');
        }
    } else {
        log('[feed] off (FEED_SPORTS=off): only what the session page asks for itself is recorded');
    }
    if (config.RESULTS_ENABLED) {
        const hours = config.RESULTS_KEEP_MS / 3_600_000;
        log(`[results] every finished match of sport${config.RESULTS_SPORTS.length > 1 ? 's' : ''} ${config.RESULTS_SPORTS.join(', ')} with a kickoff `
            + `in the last ${hours}h from ${TARGET_API_BASE}${config.RESULTS_PATH}, the newest every ${config.RESULTS_REFRESH_MS / 1000}s, kept in `
            + `${relative(config.RESULTS_FILE)}${resultsOnDisk ? ` (${resultsOnDisk.results} read back)` : ''}`
            + (config.RESULTS_SERVE_FETCH ? '; /api/fetch answers its ranges from them' : ''));
    } else {
        log('[results] off (RESULTS_SPORTS=off)');
    }
    if (network.hosts.length) log(`[network] probing ${network.hosts.map((h) => `${h.host}:${h.port}`).join(', ')} when the connection may be down`);
    else log('[network] outage detection off (NET_WATCH=off)');
    orphanSweep = killOrphanedChrome(); // must finish before our own Chrome starts, or it would match it
    await orphanSweep;
    const first = primaryRoute();
    getSession(first).catch((e) => logError('[startup] first session failed - the watchdog keeps retrying:', e.message));
    if (PROXY_MODE !== 'direct' && config.PROXY_WARM_ON_START) warmProxies(first);
    startWatchdog();
    startFeed();
    startResults();
    startNetworkWatch();
    cookieTimer = setInterval(() => saveCookies('periodic save').catch(() => {}), config.COOKIE_SAVE_INTERVAL_MS);
    cookieTimer.unref();
});

async function shutdown(reason, code = 0) {
    if (pool.shuttingDown) return;
    pool.shuttingDown = true;
    log(`[${reason}] shutting down`);
    clearTimeout(watchdogTimer);
    clearTimeout(feedTimer);
    clearTimeout(resultsTimer);
    clearInterval(resultsSaveTimer);
    clearInterval(networkTimer);
    clearInterval(cookieTimer);
    network.stop();
    if (config.RESULTS_ENABLED) saveResults('shutdown');
    server?.close();
    if (pool.everWarm) {
        await withTimeout(saveCookies('shutdown'), 5_000, 'timed out').catch((e) => logError('[cookies] save on shutdown failed:', e.message));
    }
    await Promise.race([Promise.allSettled([...pool.browsers].map(closeBrowser)), sleep(15_000)]);
    process.exit(code);
}
