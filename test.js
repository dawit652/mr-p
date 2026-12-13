// Checks the proxy end to end.
//
//   node test.js                against the proxy that is running now (the live target). PROXY=http://host:port
//                               overrides the address; PORT and PROXY_TOKEN are read from proxy.env like the proxy does.
//   node test.js /api/...       live: check these endpoints (default: the JSON calls under TARGET_API_BASE that the
//                               site made during warmup, from /api/observed)
//   node test.js --quick        live: skip the pacing checks (they make about 30 extra upstream calls)
//   node test.js --mock         (or TARGET_MODE=mock) no live network calls: starts a fake pissbett1.com on 127.0.0.1:9911
//                               (MOCK_SITE_PORT) with its WebSocket match feed, a cross-origin API and forward proxies, plus its own proxy.js instances on
//                               spare ports (from MOCK_PORT_BASE, 18300), and runs every check - including the ones that need
//                               control over upstream: proxy benching, the 403 backoff sequence, cookies across restarts.
//   node test.js --mock --only feed   only the mock scenarios whose name contains "feed" (e.g. backoff, pool, persistence)
//   node test.js --discover     runs scripts/discover.js against the live target and prints the candidate endpoints;
//                               never fails. Other options go to the script (--min-kb 5, --wait-ms 15000).
//                               With --mock: checks scripts/discover.js against the fake site instead.
import './load-env.js';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    FEED_LEAGUES, FEED_MATCHES, FINISHED_MATCHES, FINISHED_PATH, PAGE_CALLS, SOCKET_EVENTS, SOCKET_PATH, startMockUpstream,
} from './test/support/mock-upstream.js';
import { cleanEnv, startProcess } from './test/support/proxy-process.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const ARGS = process.argv.slice(2);
const MODE = ARGS.includes('--mock') ? 'mock' : (process.env.TARGET_MODE || 'live').toLowerCase();
const DISCOVER = ARGS.includes('--discover');
const QUICK = ARGS.includes('--quick');
const ONLY = ARGS.includes('--only') ? String(ARGS[ARGS.indexOf('--only') + 1] ?? '').toLowerCase() : '';
const CLIENT_TIMEOUT_MS = 60_000; // longer than the proxy's own 45s so we see its 504, not ours

// The fake site (test/support/mock-upstream.js) loads its page at the default TARGET_HOME_PATH, and its API has a
// stand-in match list: scheduled matches, and results with status=FINISHED. Mock instances give it a cache rule
// (CACHE_SPORTS_PREFIX), as proxy.env will once the real endpoint is known.
const MOCK_HOME_PATH = '/en/home';
const MOCK_FIXTURES = '/api/sports/fixtures?status=SCHEDULED&limit=20&date=2026-12-10&sportSlug=football';
const MOCK_RESULTS = '/api/sports/fixtures?status=FINISHED&limit=20&date=2026-12-09&sportSlug=football';
const MOCK_CASES = [MOCK_FIXTURES, MOCK_RESULTS, '/api/sports/live'];
const MOCK_SPORTS_PREFIX = '/api/sports/fixtures';
const MOCK_CACHE_ENDPOINT = MOCK_FIXTURES;

let failures = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function check(pass, label) {
    if (!pass) failures++;
    console.log(`${pass ? '✅' : '❌'} ${label}`);
    return pass;
}
const note = (text) => console.log(`   ${text}`);
const skip = (text) => console.log(`⏭  ${text}`);
const section = (title) => console.log(`\n▶ ${title}`);

function client(base, headers = {}) {
    const request = async (pathname, { method = 'GET', extraHeaders = {} } = {}) => {
        const t0 = Date.now();
        const res = await fetch(base + pathname, { method, headers: { ...headers, ...extraHeaders }, signal: AbortSignal.timeout(CLIENT_TIMEOUT_MS) });
        const text = await res.text();
        let body;
        try { body = JSON.parse(text); } catch { body = text; }
        return {
            status: res.status, body, ms: Date.now() - t0,
            cache: res.headers.get('x-cache'), age: res.headers.get('age'), proxy: res.headers.get('x-proxy'),
            retryAfter: res.headers.get('retry-after'), staleReason: res.headers.get('x-stale-reason'),
        };
    };
    return {
        base,
        get: (pathname) => request(pathname),
        post: (pathname, { admin = true } = {}) => request(pathname, { method: 'POST', extraHeaders: admin ? { 'X-Proxy-Admin': '1' } : {} }),
        api: (endpoint, query = '') => request(`/api/fetch?endpoint=${encodeURIComponent(endpoint)}${query}`),
        json: async (pathname) => (await request(pathname)).body,
    };
}

async function waitForReady(c, maxMs = 90_000) {
    const deadline = Date.now() + maxMs;
    let last;
    while (Date.now() < deadline) {
        try {
            last = await c.json('/health');
            if (last.session?.warmedAt || (MODE === 'live' && last.session?.warmupError)) return last;
        } catch { /* not listening yet */ }
        await sleep(1000);
    }
    return last;
}

function describe(value) {
    if (Array.isArray(value)) return `array(${value.length})`;
    if (value === null) return 'null';
    if (typeof value === 'object') return `object(${Object.keys(value).length} keys)`;
    return typeof value;
}

function printStructure(json) {
    if (Array.isArray(json)) {
        note(`top level: array, length ${json.length}`);
        if (json.length && typeof json[0] === 'object' && json[0] !== null) note(`item[0] keys: ${Object.keys(json[0]).join(', ')}`);
    } else if (json && typeof json === 'object') {
        note(`top level: object, ${Object.keys(json).length} keys`);
        for (const [k, v] of Object.entries(json)) note(`  ${k.padEnd(28)} ${describe(v)}`);
    } else {
        note(`top level: ${typeof json}`);
    }
}

function printFailure(r) {
    note(`${r.status}: ${r.body?.error ?? String(r.body).slice(0, 200)}`);
    if (r.body?.upstreamStatus) note(`upstream status: ${r.body.upstreamStatus}`);
    if (r.body?.contentType) note(`upstream content-type: ${r.body.contentType}`);
    if (r.body?.bodySnippet) note(`upstream body: ${r.body.bodySnippet.slice(0, 200).replace(/\s+/g, ' ')}`);
}

/** The ?endpoint= values of the GET JSON calls under TARGET_API_BASE that the site made while loading (/api/observed). */
async function observedEndpoints(c) {
    const observed = await c.json('/api/observed');
    return [...new Set((observed.calls ?? [])
        .filter((call) => call.endpoint && call.method === 'GET' && call.status === 200 && /json/.test(call.contentType))
        .map((call) => call.endpoint))];
}

/** Whether a cache rule (GET /health -> cache.rules) covers `endpoint`: its path starts with the rule's prefix. */
const hasCacheRule = (health, endpoint) => (health.cache?.rules ?? []).some((r) => endpoint.split('?')[0].startsWith(r.prefix));

/**
 * Runs scripts/discover.js. With `env`: those settings instead of this shell's and proxy.env, and stdout
 * (its --json result) captured; without: everything passes through to this console.
 */
function runDiscover(args, env = null) {
    return new Promise((resolve) => {
        const child = spawn(process.execPath, [path.join(ROOT, 'scripts', 'discover.js'), ...args], {
            cwd: ROOT,
            env: env ? cleanEnv(env) : process.env,
            stdio: ['ignore', env ? 'pipe' : 'inherit', 'inherit'],
        });
        let out = '';
        child.stdout?.on('data', (chunk) => { out += chunk; });
        child.on('error', (err) => resolve({ code: null, out, error: err.message }));
        child.on('close', (code) => resolve({ code, out }));
    });
}

// ---------------------------------------------------------------------------
// Checks shared by live and mock runs
// ---------------------------------------------------------------------------

async function checkEndpoints(c, endpoints) {
    for (const endpoint of endpoints) {
        section(endpoint);
        const r = await c.api(endpoint);
        if (check(r.status === 200, `${r.status} in ${r.ms}ms${r.cache ? ` (${r.cache}${r.proxy ? `, via ${r.proxy}` : ''})` : ''}`)) printStructure(r.body);
        else printFailure(r);
    }
}

async function printObserved(c) {
    try {
        const body = await c.json('/api/observed');
        console.log(`ℹ API calls the site made during warmup (${body.count}), hosts: ${body.hosts.join(', ') || 'none'}`);
        for (const call of body.calls.slice(-25)) note(`${call.status} ${call.method.padEnd(4)} ${call.url}  [${call.contentType.split(';')[0]}]`);
        note(`full details incl. request headers: ${c.base}/api/observed`);
    } catch (err) {
        console.log(`ℹ could not read /api/observed: ${err.message}`);
    }
}

async function checkCache(c, endpoint) {
    section(`cache (${endpoint})`);
    await c.api(endpoint); // make sure it is stored
    const repeat = await c.api(endpoint);
    check(repeat.status === 200 && repeat.cache === 'HIT', `repeat request -> ${repeat.cache}, age ${repeat.age}s, ${repeat.ms}ms (expected HIT)`);
    const fresh = await c.api(endpoint, '&fresh=1');
    check(fresh.status === 200 && fresh.cache === 'MISS', `&fresh=1 -> ${fresh.cache}, ${fresh.ms}ms (expected MISS)`);
    const burst = await Promise.all(Array.from({ length: 5 }, () => c.api(endpoint, '&fresh=1')));
    const states = burst.map((r) => r.cache);
    check(burst.every((r) => r.status === 200) && states.filter((s) => s === 'MISS').length === 1,
        `5 simultaneous requests -> ${states.join(', ')} (expected one upstream call)`);
}

async function checkErrors(c) {
    section('error handling');
    const missing = await c.get('/api/fetch');
    check(missing.status === 400, `missing endpoint -> ${missing.status} (expected 400)`);
    const offsite = await c.api('//example.com/x');
    check(offsite.status === 400, `off-site endpoint -> ${offsite.status} (expected 400)`);
}

async function checkLegacy(c, url) {
    const legacy = await c.get(`/fetch?url=${encodeURIComponent(url)}`);
    check(legacy.status === 200 && typeof legacy.body?.bodySnippet === 'string',
        `legacy /fetch -> ${legacy.status}, upstream status ${legacy.body?.status ?? '-'}, ${legacy.ms}ms`);
    const offTarget = await c.get(`/fetch?url=${encodeURIComponent('https://example.com/')}`);
    check(offTarget.status === 400, `legacy /fetch of a URL not on TARGET_ORIGIN -> ${offTarget.status} (expected 400)`);
}

async function checkOperationalEndpoints(c) {
    section('operational endpoints');
    const m = await c.get('/metrics');
    check(m.status === 200 && m.body.totals && m.body.endpoints && m.body.blockRate && m.body.pacing && m.body.backoff,
        '/metrics: totals, per-endpoint counters, 403/429 rate, pacing and backoff');
    for (const [endpoint, e] of Object.entries(m.body.endpoints ?? {}).slice(0, 6)) {
        note(`${endpoint}: ${e.requests} requests, ${e.cacheHits} hits / ${e.cacheMisses} misses, upstream 200 x${e.upstream200}`
            + `${Object.keys(e.upstream4xx).length ? `, 4xx ${JSON.stringify(e.upstream4xx)}` : ''}, p50 ${e.latencyMs.p50 ?? '-'}ms / p95 ${e.latencyMs.p95 ?? '-'}ms`);
    }
    note(`403/429 rate: ${m.body.blockRate?.ratePct}% over ${m.body.blockRate?.windowMinutes} min (${m.body.blockRate?.calls} calls); backoff ${m.body.backoff?.state}`);
    const s = await c.get('/session/status');
    check(s.status === 200 && typeof s.body.cfClearancePresent === 'boolean' && 'cfClearanceExpiresAt' in s.body
        && 'lastVerifiedAt' in s.body && 'sessionAgeSec' in s.body,
    `/session/status: cf_clearance ${s.body.cfClearancePresent ? 'present' : 'missing'}, expires ${s.body.cfClearanceExpiresAt ?? '-'}, `
        + `last verified ${s.body.lastVerifiedAt ?? '-'}, session age ${s.body.sessionAgeSec ?? '-'}s`);
    const p = await c.get('/health/proxies');
    check(p.status === 200 && typeof p.body.mode === 'string' && Array.isArray(p.body.proxies),
        `/health/proxies: mode ${p.body.mode}, ${p.body.available}/${p.body.total} proxies available`);
    const denied = await c.post('/session/refresh', { admin: false });
    check(denied.status === 403, `admin action without the X-Proxy-Admin header -> ${denied.status} (expected 403)`);
}

async function checkSocketMessages(c) {
    section("WebSocket messages the session page received (/api/ws/messages)");
    const r = await c.get('/api/ws/messages?limit=500');
    if (!check(r.status === 200 && Array.isArray(r.body?.messages),
        `/api/ws/messages -> ${r.status}: ${r.body?.messages?.length ?? 0} entries of session #${r.body?.sessionId ?? '-'}`)) return printFailure(r);
    const sockets = [...new Set(r.body.messages.map((m) => m.socket))];
    note(sockets.length ? `sockets: ${sockets.join(', ')}` : 'nothing received over a WebSocket (the site may not use one)');
    const largest = r.body.messages.filter((m) => m.data !== undefined)
        .reduce((max, m) => { const size = JSON.stringify(m.data).length; return !max || size > max.size ? { m, size } : max; }, null);
    if (largest) {
        note(`largest message: #${largest.m.seq}, ${(largest.size / 1024).toFixed(1)} KB`);
        printStructure(largest.m.data);
    }
}

const stdDev = (values) => {
    const mean = values.reduce((a, b) => a + b, 0) / values.length;
    return Math.sqrt(values.reduce((a, b) => a + (b - mean) ** 2, 0) / values.length);
};

async function checkJitter(c, endpoint, count = 10) {
    section(`pacing: jitter over ${count} sequential upstream calls (${endpoint}, &fresh=1)`);
    const before = (await c.json('/metrics')).pacing;
    const results = [];
    for (let i = 0; i < count; i++) results.push(await c.api(endpoint, '&fresh=1'));
    const after = (await c.json('/metrics')).pacing;
    const jitters = after.recent.filter((e) => e.n > before.calls).map((e) => e.jitterMs);
    const [lo, hi] = after.jitterMs;
    check(results.every((r) => r.status === 200), `${count} calls answered 200`);
    check(jitters.length >= count, `${jitters.length} paced upstream calls recorded`);
    if (!jitters.length) return;
    check(jitters.every((j) => j >= lo && j <= hi), `every jitter within ${lo}-${hi}ms (got ${Math.min(...jitters)}-${Math.max(...jitters)}ms)`);
    if (hi > lo) {
        const spread = Math.max(...jitters) - Math.min(...jitters);
        check(spread >= (hi - lo) * 0.1, `jitter varies: std dev ${Math.round(stdDev(jitters))}ms, spread ${spread}ms over ${jitters.length} calls`);
    }
    note(`jitter: ${jitters.join(', ')} ms`);
    note(`end-to-end: ${results.map((r) => r.ms).join(', ')} ms (std dev ${Math.round(stdDev(results.map((r) => r.ms)))}ms)`);
}

async function checkTokenBucket(c, endpoints) {
    section(`pacing: token bucket under ${endpoints.length} concurrent upstream calls`);
    const before = (await c.json('/metrics')).pacing;
    const t0 = Date.now();
    const results = await Promise.all(endpoints.map((e) => c.api(e, '&fresh=1')));
    const tookMs = Date.now() - t0;
    const after = (await c.json('/metrics')).pacing;
    const starts = after.recent.filter((e) => e.n > before.calls).map((e) => e.t).sort((a, b) => a - b);
    const gaps = starts.slice(1).map((t, i) => t - starts[i]);
    const floor = after.minIntervalMs;
    const statuses = results.map((r) => r.status);
    check(statuses.every((s) => s === 200), `all ${endpoints.length} calls answered 200 in ${tookMs}ms${statuses.every((s) => s === 200) ? '' : ` (${statuses.join(',')})`}`);
    check(starts.length >= endpoints.length, `${starts.length} upstream starts recorded`);
    if (gaps.length) check(gaps.every((g) => g >= floor - 0.01), `every gap between upstream starts >= ${floor}ms (smallest ${Math.min(...gaps).toFixed(1)}ms)`);
}

// ---------------------------------------------------------------------------
// Live: against the running proxy
// ---------------------------------------------------------------------------

async function runLive() {
    const base = process.env.PROXY || `http://127.0.0.1:${process.env.PORT || 8080}`;
    const c = client(base, process.env.PROXY_TOKEN ? { 'X-Proxy-Token': process.env.PROXY_TOKEN } : {});
    console.log(`Waiting for ${base} to finish warmup...`);
    const health = await waitForReady(c);
    if (!health) {
        console.error(`❌ proxy not reachable at ${base}. Start it with: node start.js`);
        process.exit(1);
    }
    if (!health.session || !health.target) {
        console.error(`❌ ${base}/health didn't return the expected JSON - is an older proxy.js still running on that port?`);
        process.exit(1);
    }
    console.log(`Target: sessions load ${health.target.homeUrl}, /api/fetch calls ${health.target.apiBase} + endpoint`);
    console.log(`Health: status=${health.status}, cookies=${health.session.cookiesLoaded}, cf_clearance=${health.session.cfClearance}, `
        + `circuit=${health.upstream?.circuit ?? '-'}, backoff=${health.upstream?.backoff?.state ?? '-'}, proxies=${health.proxies?.mode ?? '-'}, `
        + `warmupError=${health.session.warmupError ?? 'none'}`);

    const observed = await observedEndpoints(c);
    const cliCases = ARGS.filter((a) => a.startsWith('/'));
    const cases = cliCases.length ? cliCases : observed.slice(0, 3);
    if (!cliCases.length && cases.length) {
        console.log(`No endpoints given: checking ${cases.length} of the ${observed.length} JSON calls under ${health.target.apiBase} the site made during warmup`);
    }
    if (cases.length) {
        const before = failures;
        await checkEndpoints(c, cases);
        if (failures > before) await printObserved(c);
        const cached = cases.find((endpoint) => hasCacheRule(health, endpoint));
        if (cached) await checkCache(c, cached);
        else skip('cache check skipped: no cache rule covers these endpoints - set CACHE_SPORTS_PREFIX (deploy/README.md, "Changing target")');
    } else {
        check(false, `no endpoint to check: none given, and the site made no JSON calls under ${health.target.apiBase} during warmup - `
            + 'run node test.js --discover, then node test.js /api/<endpoint>');
        await printObserved(c);
    }
    await checkErrors(c);
    await checkLegacy(c, process.env.LEGACY_URL || health.target.homeUrl);
    await checkOperationalEndpoints(c);
    await checkSocketMessages(c);

    if (QUICK) {
        skip('pacing checks skipped (--quick)');
    } else if (!cases.length) {
        skip('pacing checks skipped: no endpoint to call');
    } else {
        await checkJitter(c, cases[0], 10);
        if (observed.length >= 5) await checkTokenBucket(c, observed.slice(0, 20));
        else skip(`token bucket check skipped: only ${observed.length} distinct API calls observed (need 5)`);
    }
    skip('not run against the live site (they need control over upstream): proxy benching and fallback, '
        + 'the 403/429 backoff sequence, cookies across a restart - run: node test.js --mock');
}

// ---------------------------------------------------------------------------
// Discover: candidate endpoints on the live target (prints, never fails)
// ---------------------------------------------------------------------------

async function runDiscoverLive() {
    console.log('Running scripts/discover.js against the live target (one page load, like a session warmup)...\n');
    const run = await runDiscover(ARGS.filter((a) => !['--discover', '--mock', '--quick'].includes(a)));
    if (run.code !== 0) console.log(`\nℹ scripts/discover.js stopped early (${run.error ?? `exit ${run.code}`}) - see its messages above`);
}

// ---------------------------------------------------------------------------
// Mock: a fake pissbett1.com, own proxy instances - no live network calls
// ---------------------------------------------------------------------------

async function mockBasicsAndPacing({ upstream, launch, direct, ports, homeUrl }) {
    console.log('\n===== mock: basics, operational endpoints, pacing =====');
    const proxy = launch('pacing', ports.instances[0], { ...direct, REQUEST_JITTER_MS: '100-600', REQUEST_MIN_INTERVAL_MS: '300' });
    const c = client(proxy.url);
    const health = await waitForReady(c);
    if (!check(Boolean(health), 'proxy warmed up against the fake pissbett1.com')) return proxy.kill();
    check(health.target?.homeUrl === homeUrl && health.target?.apiBase === direct.TARGET_ORIGIN,
        `/health target: sessions load ${health.target?.homeUrl}, API base ${health.target?.apiBase}`);
    check(health.feed?.state === 'ok' && health.feed.last?.matches === FEED_MATCHES,
        `with the default settings the sports feed took its snapshot during warmup: ${health.feed?.state}, ${health.feed?.last?.matches} matches`);
    await checkEndpoints(c, MOCK_CASES);
    const seen = await observedEndpoints(c);
    check(PAGE_CALLS.every((e) => seen.includes(e)), `/api/observed lists the page's own API calls with their ?endpoint= (${seen.join(', ')})`);
    const results = await c.api(MOCK_RESULTS);
    const finished = results.body?.fixtures ?? [];
    check(results.status === 200 && finished.length === 20 && finished.every((f) => f.status === 'FINISHED' && Number.isInteger(f.homeScore) && Number.isInteger(f.awayScore)),
        `match results (status=FINISHED) come through as the API sent them: ${finished.length} fixtures with scores`);
    await checkCache(c, MOCK_CACHE_ENDPOINT);
    const otherQuery = MOCK_CACHE_ENDPOINT.replace('status=SCHEDULED', 'status=FINISHED');
    const first = await c.api(otherQuery);
    const again = await c.api(otherQuery);
    check(first.cache === 'MISS' && again.cache === 'HIT',
        `another query string (${otherQuery}) -> ${first.cache}, then ${again.cache}: the rule matches the path prefix, each query is cached on its own`);
    await checkErrors(c);
    await checkLegacy(c, homeUrl);
    await checkOperationalEndpoints(c);
    const cookie = await c.api('/api/plain/?cookie=1');
    check(cookie.status === 200 && upstream.withClearance('/api/plain/?cookie=1') === 1,
        "same-origin API calls carry the session's cookies (cf_clearance), like the site's own");
    await checkJitter(c, '/api/plain/?jitter=1', 10);
    await checkTokenBucket(c, Array.from({ length: 20 }, (_, i) => `/api/plain/?n=${i}`));
    const hits = Array.from({ length: 20 }, (_, i) => upstream.hits(`/api/plain/?n=${i}`));
    check(hits.every((n) => n === 1), 'each of the 20 calls reached the mock API exactly once');
    proxy.kill();
}

async function mockSocketMessages({ upstream, launch, direct, ports, homeUrl }) {
    console.log("\n===== mock: the session page's WebSocket messages (/api/ws/messages), on a page that never goes network-idle =====");
    upstream.setPageMode('busy'); // like pissbett1's page: it keeps connections open...
    upstream.setChallenge(false); // ...and shows no challenge, so nothing else lets the page load finish early
    const staleSec = 3;
    const feedRequestsBefore = upstream.state.feedRequests;
    const proxy = launch('websocket', ports.instances[5], {
        // The page's own socket alone: the sports feed (mockSportsFeed) would bring data of its own every refresh.
        ...direct, REQUEST_JITTER_MS: '0', REQUEST_MIN_INTERVAL_MS: '0', WS_STALE_SEC: String(staleSec), WATCHDOG_INTERVAL_MS: '1000', FEED_SPORTS: 'off',
    });
    const c = client(proxy.url);
    if (!check(Boolean(await waitForReady(c)) && upstream.hits('/api/hold?n=0') > 0,
        'proxy warmed up although the page keeps 3 requests open (it never goes network-idle)')) return proxy.kill();
    const socketUrl = `${direct.TARGET_ORIGIN.replace(/^http/, 'ws')}${SOCKET_PATH}`;
    let first = null;
    for (const until = Date.now() + 15_000; Date.now() < until;) { // the socket opens once the page has loaded
        first = await c.get('/api/ws/messages');
        if (first.body?.messages?.some((m) => m.data?.events)) break;
        await sleep(300);
    }
    const msgs = first.body?.messages ?? [];
    check(first.status === 200 && msgs[0]?.seq === 1 && msgs[0]?.event === 'opened' && msgs[0]?.socket === socketUrl,
        `#1: ${msgs[0]?.socket} ${msgs[0]?.event}`);
    check(!JSON.stringify(first.body).includes('mock-secret'), "the socket's query string (with its token) is not passed on");
    const events = Object.keys(msgs.find((m) => m.data?.events)?.data?.events ?? {}).length;
    check(events === SOCKET_EVENTS, `the gzip-compressed match list (binary frame after flag byte 1) comes through as JSON: ${events} events`);
    check(msgs.some((m) => m.data?.action === 'hello') && msgs.some((m) => m.data?.wsUuid),
        'a binary frame with flag byte 0 and plain text frames come through as JSON too');

    const { sessionId, next } = first.body;
    await sleep(1000);
    const later = await c.get(`/api/ws/messages?since=${next}&session=${sessionId}`);
    const updates = later.body?.messages ?? [];
    check(later.status === 200 && !later.body.reset && !later.body.gap && updates.length >= 2 && updates[0].seq === next + 1
        && updates.every((m) => m.data?.action === 'update'), `since=${next}: ${updates.length} newer updates (#${updates[0]?.seq}-#${updates.at(-1)?.seq}), next ${later.body?.next}`);
    const reset = await c.get(`/api/ws/messages?since=${later.body?.next}&session=${sessionId + 1000}`);
    check(reset.body?.reset === true && reset.body.messages?.[0]?.seq === 1,
        `another session= -> reset: ${reset.body?.reset}, messages from #${reset.body?.messages?.[0]?.seq} again`);
    const one = await c.get('/api/ws/messages?limit=1');
    check(one.body?.messages?.length === 1 && one.body.next === 1 && one.body.more === true, `limit=1 -> 1 entry, next ${one.body?.next}, more: ${one.body?.more}`);
    const filtered = await c.get('/api/ws/messages?socket=no-such-socket');
    check(filtered.status === 200 && filtered.body.messages.length === 0 && filtered.body.next > 0,
        `socket=no-such-socket -> no entries, cursor moved on to ${filtered.body?.next}`);
    const bad = await Promise.all(['since=-1', 'limit=0', 'session=x'].map((q) => c.get(`/api/ws/messages?${q}`)));
    check(bad.every((r) => r.status === 400), `invalid since / limit / session -> ${bad.map((r) => r.status).join(', ')} (expected 400)`);
    const ws = (await c.json('/health')).session?.websocket;
    check(Boolean(ws?.open?.includes(socketUrl)) && ws.messages > 3 && upstream.state.socketConnections >= 1,
        `/health: socket open, ${ws?.messages} messages recorded, ${ws?.bufferMb} MB kept`);
    const legacy = await c.get(`/fetch?url=${encodeURIComponent(homeUrl)}`);
    check(legacy.status === 200 && legacy.ms < 30_000, `legacy /fetch of that page -> ${legacy.status} in ${legacy.ms}ms (no wait for network idle)`);

    section('the socket drops and the page does not reconnect');
    const oldId = (await c.json('/health')).session?.id;
    upstream.dropSockets();
    let rebuilt = null;
    let sawStale = false;
    for (const until = Date.now() + 45_000; Date.now() < until && !rebuilt;) {
        const h = await c.json('/health');
        sawStale ||= h.session?.websocket?.stale === true && h.status === 'degraded';
        if (h.session?.id && h.session.id !== oldId && h.session.websocket?.open?.length) rebuilt = h;
        else await sleep(500);
    }
    check(sawStale, `/health while no data comes: websocket.stale and status degraded`);
    check(Boolean(rebuilt) && new RegExp(`watchdog: no WebSocket data for \\d+s`).test(proxy.log()),
        `no socket data for ${staleSec}s -> session #${oldId} rebuilt as #${rebuilt?.session.id}, its socket open again`);
    const resumed = await c.get(`/api/ws/messages?session=${oldId}&since=${next}`);
    check(resumed.body?.reset === true && resumed.body.messages?.some((m) => m.data?.events),
        "readers asking with the old session get reset: true and the new session's full data");
    check(upstream.state.feedRequests === feedRequestsBefore && /\[feed\] off/.test(proxy.log()),
        'FEED_SPORTS=off: the proxy asked the site nothing on its own, and says so at startup');
    proxy.kill();
}

/** Folds messages the way Nahubet's reader does (adapters/pissbett.ts): the menu's names, and each list's latest snapshot by its action. */
function foldLikeNahubet(messages) {
    const lists = new Map();
    const teams = new Map();
    let leagues = new Map();
    for (const { data } of messages) {
        if (!data || typeof data !== 'object') continue;
        if (data.menu !== undefined && data.action === undefined) leagues = new Map((data.leagues ?? []).map((l) => [l.id, l.name]));
        if (!['subscribeToTopEvents', 'subscribeToSports', 'subscribeToUpcomingEvents'].includes(data.action)) continue;
        for (const t of data.teams ?? []) teams.set(t.id, t.name);
        const events = Array.isArray(data.events) ? data.events : [];
        if (events.some((e) => Array.isArray(e.markets))) lists.set(data.action, events); // else: leaving a page, not a snapshot
    }
    return { lists, teams, leagues };
}

async function mockSportsFeed({ upstream, launch, direct, ports }) {
    console.log('\n===== mock: the sports feed - every match in one snapshot, renewed on a socket of its own =====');
    upstream.setChallenge(false);
    const refreshSec = 5;
    const proxy = launch('feed', ports.instances[6], {
        ...direct, REQUEST_JITTER_MS: '0', REQUEST_MIN_INTERVAL_MS: '0', FEED_REFRESH_SEC: String(refreshSec), FEED_TIMEOUT_SEC: '3',
        FEED_STALE_MIN: '0.1', BLOCK_BACKOFF_STEPS_MS: '1500,3000', BLOCK_PAUSE_MS: '4000',
    });
    const c = client(proxy.url);
    if (!check(Boolean(await waitForReady(c)), 'proxy warmed up')) return proxy.kill();
    note(`refresh every ${refreshSec}s for the test (default 120s); stale after 2 refreshes + the timeout (default: 10 min)`);

    section('the first snapshot comes with the session');
    const first = await c.get('/api/ws/messages?limit=10000');
    const messages = first.body?.messages ?? [];
    const answers = messages.filter((m) => m.data?.action === 'subscribeToSports');
    const snapshot = answers.at(-1)?.data;
    check(first.status === 200 && snapshot?.events?.length === FEED_MATCHES,
        `the session's first read already holds the snapshot: ${snapshot?.events?.length} matches (the mock lists ${FEED_MATCHES} in 30 days, 5 more beyond)`);
    const asked = upstream.state.lastFeedRequest;
    const span = (asked?.payload?.to ?? 0) - (asked?.payload?.from ?? 0);
    check(asked?.action === 'subscribeToSports' && JSON.stringify(asked.payload.sports) === JSON.stringify([{ id: 50, type: 1, codes: ['1x2', 'OU', 'BTS', 'AH', 'DC'] }])
        && span === 30 * 86_400 && Math.abs(asked.payload.from - Date.now() / 1000) < 120 && asked.requestId === snapshot?.requestId,
    `asked as the site's today page does, from now to 30 days ahead: ${JSON.stringify(asked?.payload?.sports)}, ${span / 86_400} days`);
    const folded = foldLikeNahubet(messages);
    const list = folded.lists.get('subscribeToSports') ?? [];
    check(list.length === FEED_MATCHES && list.every((e) => folded.leagues.has(e.league.id) && folded.teams.has(e.team1.id) && folded.teams.has(e.team2.id)),
        `folded as Nahubet's reader does: ${list.length} matches, every league and team named (${new Set(list.map((e) => e.league.id)).size} leagues)`);
    let feedSocket = '';
    for (const until = Date.now() + 5_000; Date.now() < until && !/opened.*opened.*closed/.test(feedSocket);) {
        feedSocket = ((await c.get('/api/ws/messages?limit=10000')).body?.messages ?? []).filter((m) => m.event).map((m) => m.event).join(',');
        if (!/opened.*opened.*closed/.test(feedSocket)) await sleep(250);
    }
    check(/opened.*opened.*closed/.test(feedSocket) && !JSON.stringify(first.body).includes('mock-secret'),
        `the feed's socket opened next to the page's and closed once answered (${feedSocket}); its token is not passed on`);
    let health = await c.json('/health');
    check(health.status === 'ready' && health.feed?.state === 'ok' && health.feed.last?.matches === FEED_MATCHES && health.feed.last?.leagues === FEED_LEAGUES
        && health.feed.pageSpeaksIt === true, `/health feed: ${health.feed?.state}, ${health.feed?.last?.matches} matches in ${health.feed?.last?.leagues} leagues, status ${health.status}`);

    section('renewed on a new socket every refresh');
    const connectionsBefore = upstream.state.socketConnections;
    const requestsBefore = upstream.state.feedRequests;
    await sleep((refreshSec + 2) * 1000);
    const later = await c.get(`/api/ws/messages?since=${first.body.next}&session=${first.body.sessionId}&limit=10000`);
    const renewed = (later.body?.messages ?? []).filter((m) => m.data?.action === 'subscribeToSports').at(-1)?.data;
    check(!later.body?.reset && renewed?.events?.length === FEED_MATCHES && renewed.serverSentAt > snapshot.serverSentAt,
        `a newer snapshot came: ${renewed?.events?.length} matches, sent ${renewed ? renewed.serverSentAt - snapshot.serverSentAt : '-'}ms after the first`);
    check(upstream.state.feedRequests > requestsBefore && upstream.state.socketConnections - connectionsBefore === upstream.state.feedRequests - requestsBefore,
        `each request on a socket of its own (${upstream.state.feedRequests - requestsBefore} requests, ${upstream.state.socketConnections - connectionsBefore} new sockets)`);

    section('the site stops answering: retried, then degraded; answering again: ready');
    upstream.setFeedMode('silent');
    let failing = null;
    for (const until = Date.now() + 15_000; Date.now() < until && !failing;) {
        const h = await c.json('/health');
        if (h.feed?.state === 'retrying' && /no answer within 3s/.test(h.feed.lastError?.message ?? '')) failing = h;
        else await sleep(500);
    }
    check(Boolean(failing) && failing.status === 'ready' && /\[feed\] #\d+ refresh: no snapshot \(no answer within 3s\)/.test(proxy.log()),
        `a missed answer is retried, and status stays ready for now (${failing?.status}, last error "${failing?.feed?.lastError?.message}")`);
    let stale = null;
    for (const until = Date.now() + 30_000; Date.now() < until && !stale;) {
        const h = await c.json('/health');
        if (h.status === 'degraded' && h.feed?.state === 'stale') stale = h;
        else await sleep(500);
    }
    check(Boolean(stale), `no snapshot for ${stale?.feed?.staleAfterSec ?? '?'}s -> status ${stale?.status}, feed ${stale?.feed?.state}`);
    upstream.setFeedMode('ok');
    let back = null;
    for (const until = Date.now() + 20_000; Date.now() < until && !back;) {
        const h = await c.json('/health');
        if (h.status === 'ready' && h.feed?.state === 'ok') back = h;
        else await sleep(500);
    }
    check(Boolean(back), `answering again -> status ${back?.status}, feed ${back?.feed?.state} (${back?.feed?.last?.matches} matches)`);

    section('an answer without matches is not a snapshot');
    upstream.setFeedMode('empty');
    let empty = null;
    for (const until = Date.now() + 15_000; Date.now() < until && !empty;) {
        const h = await c.json('/health');
        if (/no matches/.test(h.feed?.lastError?.message ?? '') && h.feed.failuresInARow > 0) empty = h;
        else await sleep(500);
    }
    check(Boolean(empty), `an empty answer counts as a failed refresh (${empty?.feed?.lastError?.message})`);
    upstream.setFeedMode('ok');

    section("the site refuses the socket's handshake (403): every upstream call backs off");
    for (const until = Date.now() + 15_000; Date.now() < until && (await c.json('/health')).feed?.state !== 'ok';) await sleep(500);
    upstream.setRefuseSockets(true);
    let refused = null;
    for (const until = Date.now() + 15_000; Date.now() < until && !refused;) {
        const h = await c.json('/health');
        if (/WebSocket/.test(h.upstream?.backoff?.lastBlock?.detail ?? '')) refused = h;
        else await sleep(300);
    }
    check(Boolean(refused) && refused.upstream.backoff.lastBlock.status === 403,
        `the refused handshake closed the 403/429 gate (${refused?.upstream?.backoff?.lastBlock?.status}, "${refused?.upstream?.backoff?.lastBlock?.detail}")`);
    upstream.setRefuseSockets(false);
    let recovered = null;
    for (const until = Date.now() + 25_000; Date.now() < until && !recovered;) {
        const h = await c.json('/health');
        if (h.upstream?.backoff?.state === 'open' && h.feed?.state === 'ok' && h.feed.lastOkSecAgo < refreshSec) recovered = h;
        else await sleep(500);
    }
    check(Boolean(recovered), `after the backoff the feed answers again (${recovered?.feed?.state}, backoff ${recovered?.upstream?.backoff?.state})`);

    section("a page whose socket sends no menu (the site's protocol changed): said in /health, then degraded - never silent");
    upstream.setSocketMenu(false);
    const rebuilt = await c.post('/session/refresh');
    health = await c.json('/health');
    // (The old session may still take a snapshot during the new page's wait for its menu, so the log is the witness.)
    check(rebuilt.status === 200 && health.feed?.pageSpeaksIt === false && /\[feed\] #\d+: the page's socket sent no menu within 10s/.test(proxy.log()),
        `the session is rebuilt all the same; the log and feed.pageSpeaksIt (${health.feed?.pageSpeaksIt}) say why the feed cannot ask`);
    let silent = null;
    for (const until = Date.now() + 30_000; Date.now() < until && !silent;) {
        const h = await c.json('/health');
        if (h.status === 'degraded' && h.feed?.state === 'stale') silent = h;
        else await sleep(500);
    }
    check(Boolean(silent), `no menu and so no snapshot -> status ${silent?.status}, feed ${silent?.feed?.state}`);
    upstream.setSocketMenu(true);
    await c.post('/session/refresh');
    health = await c.json('/health');
    check(health.status === 'ready' && health.feed?.state === 'ok' && health.feed.pageSpeaksIt === true,
        `the menu back: the next session takes its snapshot before it goes live (status ${health.status}, feed ${health.feed?.state})`);
    health = await c.json('/metrics');
    check(health.feed?.snapshots >= 3 && health.feed.failed >= 2, `/metrics feed: ${health.feed?.snapshots} snapshots, ${health.feed?.failed} failed refreshes`);
    proxy.kill();
}

/** Polls `read` every 500 ms until `done(value)` or `maxMs`; returns the last value read. */
async function until(read, done, maxMs) {
    const deadline = Date.now() + maxMs;
    let value;
    while (Date.now() < deadline) {
        try {
            value = await read();
            if (done(value)) return value;
        } catch { /* not answering yet */ }
        await sleep(500);
    }
    return value;
}

async function mockResults({ upstream, launch, direct, ports, tmp }) {
    console.log('\n===== mock: finished matches - every one kept, served without upstream calls, caught up after a network outage =====');
    upstream.setChallenge(false);
    const env = {
        ...direct, STATE_DIR: path.join(tmp, 'results'), REQUEST_JITTER_MS: '0', REQUEST_MIN_INTERVAL_MS: '0', FEED_SPORTS: 'off',
        RESULTS_SPORTS: '50', RESULTS_KEEP_HOURS: '6', RESULTS_REFRESH_SEC: '30', RESULTS_CALLS_PER_MIN: '120',
        NET_WATCH: 'on', NET_CHECK_SEC: '3', NET_PROBE_SEC: '1', WS_STALE_SEC: '10', WATCHDOG_INTERVAL_MS: '1000',
    };
    let proxy = launch('results-1', ports.instances[7], env, { ipc: true });
    let c = client(proxy.url);
    if (!check(Boolean(await waitForReady(c)), 'proxy warmed up')) return proxy.kill();

    section('every finished match of the window, read slice by slice and checked against the site\'s count');
    let health = await until(() => c.json('/health'), (h) => h.results?.slices?.total > 0 && h.results.slices.complete === h.results.slices.total, 60_000);
    check(health?.results?.slices?.complete === health?.results?.slices?.total && health.results.state === 'ok',
        `/health results: ${health?.results?.slices?.complete} of ${health?.results?.slices?.total} slices complete, state ${health?.results?.state}`);
    let page = await c.json('/api/results');
    const events = page?.events ?? [];
    check(events.length === FINISHED_MATCHES && events.every((e) => Number.isInteger(e.mrp?.seq) && e.data?.score?.FT) && page.reset === false,
        `/api/results: ${events.length} finished matches (the mock lists ${FINISHED_MATCHES}), each with its score and mrp.seq`);
    check(events.filter((e) => !e.mrp.confirmed).length === FINISHED_MATCHES / 10, 'unconfirmed scores are kept and marked (mrp.confirmed: false)');

    section('/api/fetch for finished matches is answered from the book: no upstream call, the site\'s own shape');
    const toSec = Math.floor(Date.now() / 1000);
    const fromSec = toSec - 3 * 3600;
    const endpoint = `${FINISHED_PATH}?sportId=50&from=${fromSec}&to=${toSec}&limit=100&offset=0`;
    const expected = upstream.state.finished.filter((e) => e.unix >= fromSec && e.unix <= toSec).length;
    const hitsBefore = upstream.hitsOf(FINISHED_PATH);
    const fetched = await c.api(endpoint);
    check(fetched.status === 200 && fetched.cache === 'STORE' && fetched.body?.count === expected && fetched.body.events?.length === Math.min(100, expected)
        && fetched.body.events[0].mrp === undefined && upstream.hitsOf(FINISHED_PATH) === hitsBefore,
    `X-Cache ${fetched.cache}: count ${fetched.body?.count} (the site counts ${expected}), ${fetched.body?.events?.length} on the page, no upstream call`);

    section('a corrected score comes again with a new seq');
    const corrected = upstream.state.finished[3];
    corrected.data.score.FT = [7, 7];
    const changed = await until(() => c.json(`/api/results?since=${page.next}`), (p) => p?.events?.some((e) => e.id === corrected.id), 75_000);
    const again = changed?.events?.find((e) => e.id === corrected.id);
    check(JSON.stringify(again?.data?.score?.FT) === '[7,7]' && again.mrp.corrections === 1 && again.mrp.history.length === 2,
        `match ${corrected.id} came again: ${JSON.stringify(again?.data?.score?.FT)}, corrections ${again?.mrp?.corrections} (within one refresh, 30s here)`);

    section('a restart loses nothing: the book is read back before any call');
    const code = await Promise.race([proxy.stop(), sleep(20_000).then(() => 'timeout')]);
    check(code === 0, `graceful shutdown (exit ${code})`);
    proxy = launch('results-2', ports.instances[7], env, { ipc: true });
    c = client(proxy.url);
    page = await until(() => c.json('/api/results'), (p) => Array.isArray(p?.events), 30_000);
    check(page?.events?.length === FINISHED_MATCHES && page.events.some((e) => e.id === corrected.id && e.mrp.corrections === 1),
        `/api/results right after the restart: ${page?.events?.length} matches, the correction kept`);
    check(/\[results\].*\(150 read back\)/.test(proxy.log()), 'the log says how many were read back');
    if (!check(Boolean(await waitForReady(c)), 'restarted proxy warmed up')) return proxy.kill();

    section("the network goes down: noticed, nothing relaunched, data still served - and caught up when it is back");
    const before = await c.json('/health');
    await upstream.offline();
    health = await until(() => c.json('/health'), (h) => h.network?.state === 'down', 30_000);
    check(health?.network?.state === 'down' && health.status === 'degraded',
        `/health: network ${health?.network?.state} (${health?.network?.reason}), status ${health?.status}`);
    page = await c.json('/api/results');
    check(page?.events?.length === FINISHED_MATCHES && page.network === 'down', `/api/results still answers: ${page?.events?.length} matches`);
    const during = await c.api(endpoint);
    check(during.status === 200 && ['STORE', 'STALE'].includes(during.cache) && during.body?.count === expected,
        `/api/fetch of a covered range still answers from the book (X-Cache ${during.cache}, ${during.status})`);
    await sleep(6000);
    health = await c.json('/health');
    check(health.browser?.relaunches === before.browser?.relaunches && health.browser?.connected,
        `no Chrome relaunched over the outage (relaunches ${before.browser?.relaunches} -> ${health.browser?.relaunches})`);
    const outageEnd = Date.now();
    await upstream.online();
    health = await until(() => c.json('/health'), (h) => h.network?.state === 'up' && h.session?.warm
        && Date.parse(h.results?.lastReadAt ?? 0) > outageEnd, 60_000);
    check(health?.network?.state === 'up' && health.network.outages === 1 && health.network.lastOutage?.sec >= 1,
        `network back: outage of ${health?.network?.lastOutage?.sec}s recorded`);
    check(Date.parse(health?.results?.lastReadAt ?? 0) > outageEnd && health.session?.warm,
        `caught up at once: results read at ${health?.results?.lastReadAt}, session ${health?.session?.id} warm`);
    check(/\[network\] DOWN/.test(proxy.log()) && /\[network\] back after/.test(proxy.log()), 'the log says when it went down and came back');
    proxy.kill();
}

async function mockCrossOriginApi({ upstream, launch, direct, ports }) {
    console.log('\n===== mock: API on another origin, TARGET_API_BASE with a path =====');
    const apiBase = `http://127.0.0.1:${ports.api}/api`;
    const proxy = launch('cross-origin', ports.instances[4], {
        ...direct, TARGET_API_BASE: apiBase, CACHE_SPORTS_PREFIX: '/sports/fixtures', REQUEST_JITTER_MS: '0', REQUEST_MIN_INTERVAL_MS: '0',
    });
    const c = client(proxy.url);
    if (!check(Boolean(await waitForReady(c)), 'proxy warmed up (site and API on different origins)')) return proxy.kill();
    const endpoint = '/sports/fixtures?status=FINISHED&limit=5&date=2026-12-09&sportSlug=football';
    const before = upstream.state.apiPortRequests;
    const r = await c.api(endpoint);
    check(r.status === 200 && r.body?.fixtures?.length === 5 && upstream.hits(`/api${endpoint}`) === 1
        && upstream.state.apiPortRequests === before + 1, `?endpoint=${endpoint} -> ${r.status}, answered by ${apiBase}/sports/fixtures`);
    check(proxy.log().includes(`[api] /api${endpoint} -> 200 (MISS, credentials: omit)`), 'the cross-origin call went without cookies (credentials: omit)');
    const again = await c.api(endpoint);
    check(again.status === 200 && again.cache === 'HIT', `CACHE_SPORTS_PREFIX=/sports/fixtures is matched below TARGET_API_BASE -> ${again.cache}`);
    const escape = await c.api('/../plain/');
    check(escape.status === 400, `?endpoint=/../plain/ (out of ${apiBase}) -> ${escape.status} (expected 400)`);
    proxy.kill();
}

async function mockBackoff({ upstream, launch, direct, ports }) {
    console.log('\n===== mock: 403 backoff sequence and pause =====');
    const steps = [500, 1500, 6000];
    const proxy = launch('backoff', ports.instances[1], {
        ...direct, REQUEST_JITTER_MS: '0', REQUEST_MIN_INTERVAL_MS: '0', BLOCK_BACKOFF_STEPS_MS: steps.join(','),
        BLOCK_PAUSE_MS: '8000', CACHE_TTL_SCALE: '0.001', PAUSE_STALE_MAX_MIN: '60', BLOCK_WARN_MIN_SAMPLES: '4',
    });
    const c = client(proxy.url);
    if (!check(Boolean(await waitForReady(c)), 'proxy warmed up')) return proxy.kill();
    note(`backoff steps scaled down for the test: ${steps.join('ms, ')}ms, pause 8s (defaults 1 min, 3 min, then a 10-min pause)`);

    const fixtures = await c.api(MOCK_CACHE_ENDPOINT, '&fresh=1');
    check(fixtures.status === 200, 'cached the fixture list before the blocks start');
    await sleep(800); // its (scaled) TTL is over: only a stale copy is left

    section('upstream answers 403 to everything');
    upstream.setApiMode('block403');
    const statuses = [];
    let afterFirst = null;
    for (let i = 1; i <= 4; i++) {
        statuses.push((await c.api(`/api/plain/?block=${i}`)).status);
        if (i === 1) afterFirst = await c.json('/health');
    }
    const t = [1, 2, 3, 4].map((i) => upstream.times(`/api/plain/?block=${i}`)[0]);
    const gaps = t.slice(1).map((time, i) => time - t[i]);
    check(statuses.every((s) => s === 502) && t.every(Boolean), `4 calls, each reached upstream and got 403 (client saw ${statuses.join(', ')})`);
    for (let i = 0; i < 3; i++) {
        check(gaps[i] >= steps[i] - 5 && gaps[i] < steps[i] + 2000, `403 #${i + 1} -> next upstream call ${gaps[i]}ms later (expected ~${steps[i]}ms)`);
    }
    check(afterFirst?.status === 'ready' && afterFirst.upstream?.backoff?.state === 'backoff',
        `/health right after one refusal: ${afterFirst?.status} (backoff ${afterFirst?.upstream?.backoff?.state}) - a short backoff is no outage`);
    check(/WARN \[backoff\] upstream answered 403 \(\/api\/plain\/: application\/json, "\{"error":"Forbidden"\}"\), 1 block\(s\) in a row/.test(proxy.log()),
        'the refusal is logged with what the site answered');
    const status = await c.json('/session/status');
    check(status.backoff.state === 'paused' && status.backoff.consecutiveBlocks === 4, `403 #4 -> ${status.backoff.state}, ${status.backoff.consecutiveBlocks} blocks in a row`);
    check(/CRITICAL \[backoff\].*pausing ALL upstream calls/.test(proxy.log()), 'CRITICAL log written');
    const pausedHealth = await c.json('/health');
    check(pausedHealth.status === 'degraded', `/health during the pause: ${pausedHealth.status} (expected degraded)`);

    section('during the pause');
    const before = upstream.hits('/api/plain/?paused=1');
    const uncached = await c.api('/api/plain/?paused=1');
    check(uncached.status === 503 && Number(uncached.retryAfter) > 0 && uncached.ms < 500 && upstream.hits('/api/plain/?paused=1') === before,
        `no cached copy -> ${uncached.status} with Retry-After ${uncached.retryAfter}s in ${uncached.ms}ms, nothing sent upstream`);
    const stale = await c.api(MOCK_CACHE_ENDPOINT);
    check(stale.status === 200 && stale.cache === 'STALE' && Boolean(stale.staleReason),
        `cached endpoint -> ${stale.status} X-Cache: ${stale.cache} (age ${stale.age}s, reason "${stale.staleReason}")`);
    const fresh = await c.api(MOCK_CACHE_ENDPOINT, '&fresh=1');
    check(fresh.status === 503, `&fresh=1 never gets stale data -> ${fresh.status}`);
    const metrics = await c.json('/metrics');
    check(metrics.totals.upstream4xx['403'] === 4, `/metrics counted ${metrics.totals.upstream4xx['403']} upstream 403s`);
    check(metrics.blockRate.warning && /WARN \[telemetry\] upstream 403\/429 rate/.test(proxy.log()),
        `403/429 rate ${metrics.blockRate.ratePct}% over the window -> WARN logged`);

    section('recovery');
    upstream.setApiMode('ok');
    const reopened = await (async () => {
        for (let i = 0; i < 40; i++) {
            if ((await c.json('/session/status')).backoff.state === 'open') return true;
            await sleep(250);
        }
        return false;
    })();
    check(reopened, 'gate open again when the pause ends');
    for (let i = 1; i <= 4; i++) await c.api(`/api/plain/?ok=${i}`);
    const afterFour = (await c.json('/session/status')).backoff.consecutiveBlocks;
    await c.api('/api/plain/?ok=5');
    const afterFive = (await c.json('/session/status')).backoff.consecutiveBlocks;
    check(afterFour === 4 && afterFive === 0, `block count after 4 successes: ${afterFour}, after 5: ${afterFive} (expected 4, then 0)`);

    section('a session refresh while the site refuses its pages: the working session keeps serving');
    const healthBefore = await c.json('/health');
    upstream.setRefusePages(true);
    const refresh = await c.post('/session/refresh');
    upstream.setRefusePages(false);
    const healthAfter = await c.json('/health');
    const error = refresh.body?.results?.[0]?.error ?? '';
    check(refresh.status === 502 && /warmup page answered HTTP 403/.test(error), `manual refresh -> ${refresh.status} (${error})`);
    check(healthAfter.session?.warm === true && healthAfter.session.id === healthBefore.session?.id,
        `session #${healthAfter.session?.id} still in use (was #${healthBefore.session?.id})`);
    check(/upstream answered 403 \(warmup \/[^:]*: "Access denied"\)/.test(proxy.log()), 'the refused warmup counts as a refusal, logged with the page title');
    const served = await c.api('/api/plain/?afterRefusedWarmup=1');
    check(served.status === 200, `the next API call is answered (${served.status}) once the short backoff is over`);
    proxy.kill();
}

async function mockProxyPool({ upstream, launch, ports, tmp }) {
    console.log('\n===== mock: proxy pool (round-robin), benching, fallback to direct =====');
    const [p1, p2, p3] = ports.proxies.map((port) => `127.0.0.1:${port}`);
    const proxyFile = path.join(tmp, 'proxies.txt');
    fs.writeFileSync(proxyFile, ['# test proxies', ...ports.proxies.map((port) => `http://user:pass@127.0.0.1:${port}`)].join('\n'));
    upstream.setProxyMode(0, 'dead');
    const proxy = launch('pool', ports.instances[2], {
        // A name, because Chrome never sends 127.0.0.1 through a proxy; mapped so "direct" reaches the fake site too.
        TARGET_ORIGIN: `http://pissbett1.test:${ports.site}`, TARGET_HOME_PATH: MOCK_HOME_PATH, CACHE_SPORTS_PREFIX: MOCK_SPORTS_PREFIX,
        CHROME_EXTRA_ARGS: '--host-resolver-rules=MAP pissbett1.test 127.0.0.1',
        PROXY_MODE: 'round-robin', PROXY_FILE: proxyFile, PROXY_FAIL_THRESHOLD: '2', PROXY_BENCH_MINUTES: '0.5',
        REQUEST_JITTER_MS: '0', REQUEST_MIN_INTERVAL_MS: '0', WATCHDOG_INTERVAL_MS: '1000',
    });
    const c = client(proxy.url);
    if (!check(Boolean(await waitForReady(c)), 'proxy warmed up (first proxy is dead)')) return proxy.kill();

    section(`${p1} is dead, ${p2} and ${p3} work`);
    const vias = [];
    const codes = [];
    for (let i = 0; i < 9; i++) {
        const r = await c.api(`/api/plain/?rr=${i}`);
        codes.push(r.status);
        vias.push(r.proxy);
    }
    let pool = await c.json('/health/proxies');
    const byId = (id) => pool.proxies.find((p) => p.id === id);
    check(codes.every((s) => s === 200), `9 calls answered 200 (${codes.join(',')})`);
    check(vias.every((v) => v === p2 || v === p3) && vias.includes(p2) && vias.includes(p3), `X-Proxy alternates between the healthy proxies: ${vias.join(', ')}`);
    check(byId(p1)?.status === 'benched' && byId(p1).consecutiveFailures >= 2,
        `${p1} benched after ${byId(p1)?.consecutiveFailures} failures (last: ${byId(p1)?.lastError?.slice(0, 70)})`);
    check(byId(p2)?.status === 'healthy' && byId(p3)?.status === 'healthy', `${p2} and ${p3} healthy`);
    check(upstream.state.proxies[1].requests > 0 && upstream.state.proxies[2].requests > 0, 'both healthy proxies carried traffic');

    section('unbench while still dead: calls switch to another proxy');
    const denied = await c.post(`/health/proxies/${p1}/unbench`, { admin: false });
    check(denied.status === 403, `unbench without X-Proxy-Admin -> ${denied.status}`);
    const unbench = await c.post(`/health/proxies/${p1}/unbench`);
    check(unbench.status === 200 && unbench.body.unbenched === 1, `POST /health/proxies/${p1}/unbench -> ${unbench.status}`);
    const p1Before = upstream.state.proxies[0].requests;
    const after = [];
    for (let i = 0; i < 4; i++) after.push(await c.api(`/api/plain/?again=${i}`));
    check(after.every((r) => r.status === 200 && r.proxy !== p1), `4 calls answered 200 via ${after.map((r) => r.proxy).join(', ')}`);
    check(upstream.state.proxies[0].requests > p1Before, `${p1} was tried again and failed over`);

    section('every proxy dead: fallback to direct');
    upstream.setProxyMode(1, 'dead');
    upstream.setProxyMode(2, 'dead');
    // Until the last proxy is benched (it may be cooling down after a failed warmup) calls get 503 + Retry-After.
    let fallback = null;
    const transition = [];
    const giveUpAt = Date.now() + 30_000;
    for (let i = 0; !fallback && Date.now() < giveUpAt; i++) {
        const r = await c.api(`/api/plain/?fb=${i}`);
        if (r.proxy === 'fallback' && r.status === 200) fallback = r;
        else {
            transition.push(r.status);
            await sleep(500);
        }
    }
    check(Boolean(fallback), `answer via direct with X-Proxy: fallback (statuses while the last proxies were failing: ${transition.join(',') || 'none'})`);
    pool = await c.json('/health/proxies');
    const health = await c.json('/health');
    check(pool.fallbackToDirect && pool.available === 0, `/health/proxies: fallbackToDirect=${pool.fallbackToDirect}, ${pool.available} available`);
    check(health.status === 'degraded', `/health status while falling back: ${health.status}`);

    section('a proxy recovers');
    upstream.setProxyMode(1, 'ok');
    await c.post(`/health/proxies/${p2}/unbench`);
    const recovered = await c.api('/api/plain/?recovered=1');
    check(recovered.status === 200 && recovered.proxy === p2, `after unbenching ${p2}: 200 via ${recovered.proxy}`);

    section('reload proxies.txt without a restart');
    fs.writeFileSync(proxyFile, `http://user:pass@${p2}\n`);
    const reload = await c.post('/health/proxies/reload');
    check(reload.status === 200 && reload.body.total === 1 && reload.body.removed.length === 2, `reload -> ${reload.body.total} proxy, removed ${reload.body.removed?.join(', ')}`);
    proxy.kill();
}

async function mockPersistence({ upstream, launch, direct, ports, tmp }) {
    console.log('\n===== mock: cookies and clearance across restarts =====');
    const stateDir = path.join(tmp, 'persist');
    const env = { ...direct, STATE_DIR: stateDir, REQUEST_JITTER_MS: '0', REQUEST_MIN_INTERVAL_MS: '0', COOKIE_SAVE_INTERVAL_MIN: '0.05' };
    const cookiesFile = path.join(stateDir, 'cookies.json');

    const challengesBefore = upstream.state.challengeServes;
    const first = launch('persist-1', ports.instances[3], env, { ipc: true });
    let c = client(first.url);
    if (!check(Boolean(await waitForReady(c)), 'first start warmed up')) return first.kill();
    let s = await c.json('/session/status');
    check(upstream.state.challengeServes > challengesBefore && s.challengeSolvedAtWarmup === true, 'first start: challenge shown and solved');
    check(s.cfClearancePresent && Boolean(s.cfClearanceExpiresAt) && Boolean(s.lastVerifiedAt) && s.sessionAgeSec >= 0 && !s.cookiesRestoredFromDisk,
        `/session/status: cf_clearance present, expires ${s.cfClearanceExpiresAt}, last verified ${s.lastVerifiedAt}, age ${s.sessionAgeSec}s`);
    await sleep(4000);
    check(/\(periodic save\)/.test(first.log()), 'periodic save ran (every 3s in this test, 10 min by default)');
    const code = await Promise.race([first.stop(), sleep(20_000).then(() => 'timeout')]);
    check(code === 0 && /\(shutdown\)/.test(first.log()), `graceful shutdown saved the cookies (exit ${code})`);
    const saved = JSON.parse(fs.readFileSync(cookiesFile, 'utf8'));
    check(saved.routes?.direct?.cookies.some((cookie) => cookie.name === 'cf_clearance'), 'cookies.json holds the cf_clearance');

    section('restart: the saved clearance skips the challenge');
    const challengesAfterFirst = upstream.state.challengeServes;
    const second = launch('persist-2', ports.instances[3], env);
    c = client(second.url);
    check(Boolean(await waitForReady(c)), 'second start warmed up');
    s = await c.json('/session/status');
    check(s.cookiesRestoredFromDisk && s.challengeSolvedAtWarmup === false && upstream.state.challengeServes === challengesAfterFirst,
        `restored from disk, no challenge page served (${upstream.state.challengeServes - challengesAfterFirst} new)`);
    second.kill(); // a crash this time: no shutdown save, the warmup save must be enough
    await sleep(500);
    const third = launch('persist-3', ports.instances[3], env);
    c = client(third.url);
    check(Boolean(await waitForReady(c)), 'third start (after a crash) warmed up');
    s = await c.json('/session/status');
    check(s.cookiesRestoredFromDisk && upstream.state.challengeServes === challengesAfterFirst, 'after a crash too: restored, no challenge');
    third.kill();
    await sleep(500);

    section('an expired clearance is not restored');
    const data = JSON.parse(fs.readFileSync(cookiesFile, 'utf8'));
    for (const cookie of data.routes.direct.cookies) if (cookie.name === 'cf_clearance') cookie.expires = Math.floor(Date.now() / 1000) - 60;
    fs.writeFileSync(cookiesFile, JSON.stringify(data));
    const fourth = launch('persist-4', ports.instances[3], env);
    c = client(fourth.url);
    check(Boolean(await waitForReady(c)), 'fourth start warmed up');
    check(/not restoring saved cookies - saved cf_clearance expired/.test(fourth.log()) && upstream.state.challengeServes > challengesAfterFirst,
        'expired cf_clearance skipped, challenge solved again');
    fourth.kill();
    await sleep(500);

    section('cookies saved for another site are not restored (TARGET_ORIGIN changed)');
    const foreign = JSON.parse(fs.readFileSync(cookiesFile, 'utf8'));
    for (const cookie of foreign.routes.direct.cookies) {
        cookie.domain = '.old-target.example';
        if (cookie.name === 'cf_clearance') cookie.expires = Math.floor(Date.now() / 1000) + 3600;
    }
    fs.writeFileSync(cookiesFile, JSON.stringify(foreign));
    const challengesBeforeFifth = upstream.state.challengeServes;
    const fifth = launch('persist-5', ports.instances[3], env);
    c = client(fifth.url);
    check(Boolean(await waitForReady(c)), 'fifth start warmed up');
    s = await c.json('/session/status');
    check(/not restoring the saved clearance of old-target\.example/.test(fifth.log()) && !s.cookiesRestoredFromDisk
        && upstream.state.challengeServes > challengesBeforeFifth, "the old site's clearance is skipped, the new target's challenge solved");
    fifth.kill();
}

async function mockDiscovery({ upstream, ports, tmp }) {
    console.log('\n===== mock: scripts/discover.js against the fake site =====');
    const discover = async () => {
        const run = await runDiscover(['--json', '--wait-ms', '1500'], {
            TARGET_ORIGIN: `http://127.0.0.1:${ports.site}`, TARGET_HOME_PATH: MOCK_HOME_PATH,
            STATE_DIR: path.join(tmp, 'discover'), PROXY_ENV_FILE: path.join(tmp, 'no-such.env'),
        });
        try { return { ...run, result: JSON.parse(run.out) }; } catch { return { ...run, result: null }; }
    };
    const run = await discover();
    const { result } = run;
    if (!check(run.code === 0 && Boolean(result), `discover.js finished (exit ${run.code}) and printed its result as JSON`)) return;
    const listed = (p) => result.candidates.find((x) => x.path === p);
    const [fixturesCall, liveCall] = PAGE_CALLS;
    const big = listed(fixturesCall);
    check(Boolean(big) && big.method === 'GET' && big.bytes > 20 * 1024 && big.endpoint === fixturesCall
        && /^object \{ fixtures: array\(250\), pagination: object\(4\) \}$/.test(big.shape),
    `the large JSON endpoint is listed: ${big ? `${big.method} ${big.path}, ${(big.bytes / 1024).toFixed(1)} KB, ${big.shape}` : 'missing'}`);
    check(!listed(liveCall), `the small ${liveCall} answer (under 20 KB) is left out`);
    check(result.page?.challenge === true, 'the challenge was waited out before listening');
    const socket = (result.sockets ?? []).find((s) => s.url === `ws://127.0.0.1:${ports.site}${SOCKET_PATH}`);
    check(Boolean(socket) && socket.messages >= 3 && new RegExp(`events: object\\(${SOCKET_EVENTS}\\)`).test(socket.largest?.shape ?? ''),
        `the WebSocket is listed: ${socket ? `${socket.url}, ${socket.messages} messages, largest ${socket.largest?.shape}` : 'missing'}`);
    const sent = socket?.asked?.find((a) => a.action === 'subscribeToUpcomingEvents');
    check(sent?.count === 1 && JSON.parse(sent.example).requestId === 'mock-1',
        `what the page sent on it is listed too: ${socket?.asked?.map((a) => `${a.action} x${a.count}`).join(', ') || 'nothing'}`);

    section("a page that never goes network-idle and shows no challenge (as pissbett1's)");
    upstream.setPageMode('busy');
    upstream.setChallenge(false);
    const busy = await discover();
    check(busy.code === 0 && busy.result?.page?.challenge === false && Boolean(busy.result.candidates.find((x) => x.path === fixturesCall))
        && busy.result.sockets?.length === 1, `discover.js finished (exit ${busy.code}) with ${busy.result?.candidates?.length ?? 0} candidate(s) `
        + `and ${busy.result?.sockets?.length ?? 0} socket(s)`);
}

async function runMock() {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-p-test-'));
    const base = Number(process.env.MOCK_PORT_BASE) || 18300;
    const ports = {
        site: Number(process.env.MOCK_SITE_PORT) || 9911, api: base + 1, proxies: [base + 11, base + 12, base + 13],
        instances: [base + 21, base + 22, base + 23, base + 24, base + 25, base + 26, base + 27, base + 28],
    };
    console.log(`Mock run: fake pissbett1.com on 127.0.0.1:${ports.site}, cross-origin API :${ports.api}, proxies :${ports.proxies.join(', :')}, `
        + `proxy instances :${ports.instances.join(', :')}`);
    console.log(`Logs and state: ${tmp}`);
    let upstream;
    try {
        upstream = await startMockUpstream({ sitePort: ports.site, apiPort: ports.api, proxyPorts: ports.proxies });
    } catch (err) {
        fs.rmSync(tmp, { recursive: true, force: true });
        throw new Error(`${err.message} - choose other ports with MOCK_SITE_PORT / MOCK_PORT_BASE`);
    }
    const started = [];
    const launch = (name, port, env, opts = {}) => {
        const proc = startProcess({ root: ROOT, port, env: { STATE_DIR: path.join(tmp, name), ...env }, logFile: path.join(tmp, `${name}.log`), ...opts });
        started.push(proc);
        return proc;
    };
    const siteOrigin = `http://127.0.0.1:${ports.site}`;
    const direct = { TARGET_ORIGIN: siteOrigin, TARGET_HOME_PATH: MOCK_HOME_PATH, CACHE_SPORTS_PREFIX: MOCK_SPORTS_PREFIX };
    const ctx = { upstream, launch, direct, ports, tmp, homeUrl: `${siteOrigin}${MOCK_HOME_PATH}` };
    const scenarios = (DISCOVER ? [mockDiscovery]
        : [mockBasicsAndPacing, mockSocketMessages, mockSportsFeed, mockResults, mockCrossOriginApi, mockBackoff, mockProxyPool, mockPersistence,
            mockDiscovery])
        .filter((scenario) => scenario.name.toLowerCase().includes(ONLY));
    if (!scenarios.length) check(false, `no mock scenario matches --only ${ONLY}`);
    try {
        for (const scenario of scenarios) {
            try {
                await scenario(ctx);
            } catch (err) {
                check(false, `${scenario.name} aborted: ${err.stack || err.message}`);
            }
            upstream.setApiMode('ok');
            upstream.setPageMode('normal');
            upstream.setChallenge(true);
            upstream.setRefusePages(false);
            upstream.setRefuseSockets(false);
            upstream.setSocketMenu(true);
            upstream.setFeedMode('ok');
            upstream.state.proxies.forEach((_, i) => upstream.setProxyMode(i, 'ok'));
        }
    } finally {
        for (const proc of started) proc.kill();
        await upstream.close();
        if (!failures) fs.rmSync(tmp, { recursive: true, force: true });
        else console.log(`\nLogs kept in ${tmp}`);
    }
}

// ---------------------------------------------------------------------------

try {
    if (DISCOVER && MODE !== 'mock') await runDiscoverLive();
    else if (MODE === 'mock') await runMock();
    else await runLive();
} catch (err) {
    check(false, `test run aborted: ${err.stack || err.message}`);
}
if (DISCOVER && MODE !== 'mock') process.exit(0); // discovery against the live target only reports
console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
process.exit(failures ? 1 : 0);
