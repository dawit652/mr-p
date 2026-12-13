// All settings in one place: read from proxy.env / environment variables (documented in
// proxy.env.example) and validated once at startup. An invalid value stops the process with exit
// code 78 - start.js and systemd don't restart on it - instead of running with a setting you didn't mean.
import '../load-env.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const CONFIG_ERROR_EXIT = 78;
export const PROXY_MODES = ['direct', 'pool', 'round-robin', 'random'];
const LOOPBACK_HOSTS = ['127.0.0.1', '::1', 'localhost'];

export class ConfigError extends Error {
    constructor(message) {
        super(message);
        this.name = 'ConfigError';
    }
}

/** Parses and validates the settings in `env`. Throws ConfigError on the first invalid value. */
export function loadConfig(env = process.env) {
    const warnings = [];
    const raw = (name) => {
        const value = env[name];
        return value === undefined || String(value).trim() === '' ? undefined : String(value).trim();
    };
    const number = (name, fallback, { min = 0, above = false, max = Infinity, integer = false } = {}) => {
        const value = raw(name);
        if (value === undefined) return fallback;
        const n = Number(value);
        if (!Number.isFinite(n) || (above ? n <= min : n < min) || n > max || (integer && !Number.isInteger(n))) {
            const kind = integer ? 'a whole number' : 'a number';
            const bound = above ? `above ${min}` : `of at least ${min}`;
            throw new ConfigError(`${name}=${value} is invalid: expected ${kind} ${bound}${max < Infinity ? ` and at most ${max}` : ''}`);
        }
        return n;
    };
    const range = (name, fallback) => {
        const value = raw(name);
        if (value === undefined) return fallback;
        const pair = value.match(/^(\d+(?:\.\d+)?)\s*(?:-|–|\.\.)\s*(\d+(?:\.\d+)?)$/);
        const single = value.match(/^(\d+(?:\.\d+)?)$/);
        if (!pair && !single) {
            throw new ConfigError(`${name}=${value} is invalid: expected "min-max" in ms (e.g. 500-2000), or one number N meaning 0-N`);
        }
        const [lo, hi] = pair ? [Number(pair[1]), Number(pair[2])] : [0, Number(single[1])];
        if (lo > hi) throw new ConfigError(`${name}=${value} is invalid: min is larger than max`);
        return [lo, hi];
    };
    const list = (name, fallback) => {
        const value = raw(name);
        if (value === undefined) return fallback;
        const items = value.split(',').map((s) => Number(s.trim()));
        if (items.some((n) => !Number.isFinite(n) || n <= 0)) {
            throw new ConfigError(`${name}=${value} is invalid: expected comma-separated positive numbers (ms), e.g. 5000,15000,60000`);
        }
        return items;
    };
    const oneOf = (name, values, fallback) => {
        const value = raw(name);
        if (value === undefined) return fallback;
        if (!values.includes(value.toLowerCase())) throw new ConfigError(`${name}=${value} is invalid: expected one of ${values.join(', ')}`);
        return value.toLowerCase();
    };
    const flag = (name, fallback) => {
        const value = raw(name);
        if (value === undefined) return fallback;
        if (/^(1|true|yes|on)$/i.test(value)) return true;
        if (/^(0|false|no|off)$/i.test(value)) return false;
        throw new ConfigError(`${name}=${value} is invalid: expected 1/0, true/false, yes/no or on/off`);
    };
    const httpUrl = (name, fallback) => {
        const value = raw(name) ?? fallback;
        let url;
        try { url = new URL(value); } catch { throw new ConfigError(`${name}=${value} is not a valid URL`); }
        if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new ConfigError(`${name}=${value} must be an http(s) URL`);
        return url;
    };
    const file = (name, fallback) => path.resolve(ROOT, raw(name) ?? fallback);

    const HOST = raw('HOST') ?? '127.0.0.1';
    const PROXY_TOKEN = raw('PROXY_TOKEN') ?? '';
    if (!LOOPBACK_HOSTS.includes(HOST) && !PROXY_TOKEN) {
        throw new ConfigError(`Refusing to listen on ${HOST} without PROXY_TOKEN: anyone who can reach this port could use the proxy `
            + 'and its session on the target site. Set PROXY_TOKEN (in proxy.env), or keep HOST=127.0.0.1.');
    }
    if (raw('UPSTREAM_RPS') !== undefined || raw('UPSTREAM_BURST') !== undefined) {
        warnings.push('UPSTREAM_RPS / UPSTREAM_BURST are no longer used - upstream pacing is REQUEST_MIN_INTERVAL_MS + REQUEST_JITTER_MS');
    }
    const STATE_DIR = file('STATE_DIR', '.proxy-state');

    // Target (deploy/README.md, "Changing target"): the site, the page every session loads, and the base that
    // /api/fetch endpoints are appended to. The settings they replaced must not linger in proxy.env.
    for (const [old, replacement] of [['WARMUP_URL', 'TARGET_ORIGIN and TARGET_HOME_PATH'], ['API_ORIGIN', 'TARGET_API_BASE']]) {
        if (raw(old) !== undefined) throw new ConfigError(`${old} is no longer used - set ${replacement} instead and remove ${old} (see proxy.env.example)`);
    }
    const origin = httpUrl('TARGET_ORIGIN', 'https://pissbett1.com');
    if (origin.pathname !== '/' || origin.search || origin.hash || origin.username || origin.password) {
        throw new ConfigError(`TARGET_ORIGIN=${raw('TARGET_ORIGIN')} is invalid: expected scheme and host only, e.g. https://pissbett1.com `
            + '(the page path goes in TARGET_HOME_PATH)');
    }
    const TARGET_ORIGIN = origin.origin;
    const TARGET_HOME_PATH = raw('TARGET_HOME_PATH') ?? '/en/home';
    const homeUrl = /^\/(?!\/)[^\s\\]*$/.test(TARGET_HOME_PATH) ? new URL(TARGET_HOME_PATH, TARGET_ORIGIN) : null;
    if (homeUrl?.origin !== TARGET_ORIGIN) {
        throw new ConfigError(`TARGET_HOME_PATH=${TARGET_HOME_PATH} is invalid: expected a path starting with a single "/", e.g. /en/home`);
    }
    const viewport = (raw('PAGE_VIEWPORT') ?? '').match(/^(\d{3,4})x(\d{3,4})$/);
    if (raw('PAGE_VIEWPORT') && !viewport) {
        throw new ConfigError(`PAGE_VIEWPORT=${raw('PAGE_VIEWPORT')} is invalid: expected WIDTHxHEIGHT, e.g. 1366x768`);
    }
    const TARGET_THEN_PATHS = (raw('TARGET_THEN_PATHS') ?? '').split(',').map((p) => p.trim()).filter(Boolean);
    for (const p of TARGET_THEN_PATHS) {
        if (!/^\/(?!\/)[^\s\\]*$/.test(p) || new URL(p, TARGET_ORIGIN).origin !== TARGET_ORIGIN) {
            throw new ConfigError(`TARGET_THEN_PATHS has an invalid path "${p}": expected paths starting with a single "/", `
                + 'separated by commas, e.g. /en/sport/pre-match/today/50,/en/sport/pre-match/upcoming');
        }
    }
    const apiBase = httpUrl('TARGET_API_BASE', TARGET_ORIGIN);
    if (apiBase.search || apiBase.hash || apiBase.username || apiBase.password) {
        throw new ConfigError(`TARGET_API_BASE=${raw('TARGET_API_BASE')} is invalid: expected scheme, host and optionally a path `
            + '(e.g. https://pissbett1.com/api), without a ?query, #fragment or credentials');
    }
    const CACHE_SPORTS_PREFIX = raw('CACHE_SPORTS_PREFIX') ?? '';
    if (CACHE_SPORTS_PREFIX && !/^\/[^\s?#]*$/.test(CACHE_SPORTS_PREFIX)) {
        throw new ConfigError(`CACHE_SPORTS_PREFIX=${CACHE_SPORTS_PREFIX} is invalid: expected the start of an endpoint path, `
            + 'e.g. /api/sports/ (without the ?query - rules ignore it)');
    }

    // Sports feed (feed.js): every match of these sports in one snapshot. pissbett1's football is 50; off turns it off.
    const feedSports = raw('FEED_SPORTS') ?? '50';
    const FEED_SPORTS = /^(off|none|0)$/i.test(feedSports) ? [] : [...new Set(feedSports.split(',').map((s) => s.trim()))].map(Number);
    if (FEED_SPORTS.some((id) => !Number.isSafeInteger(id) || id <= 0)) {
        throw new ConfigError(`FEED_SPORTS=${feedSports} is invalid: expected sport ids separated by commas (pissbett1's football is 50), or off`);
    }
    const FEED_MARKETS = (raw('FEED_MARKETS') ?? '1x2,OU,BTS,AH,DC').split(',').map((s) => s.trim());
    if (FEED_MARKETS.some((code) => !/^[A-Za-z0-9_.+-]{1,32}$/.test(code))) {
        throw new ConfigError(`FEED_MARKETS=${raw('FEED_MARKETS')} is invalid: expected market codes separated by commas, e.g. 1x2,OU,BTS,AH,DC`);
    }
    let FEED_SOCKET_URL = null;
    if (raw('FEED_SOCKET_URL') !== undefined) {
        try { FEED_SOCKET_URL = new URL(raw('FEED_SOCKET_URL')); } catch { /* reported below */ }
        if (FEED_SOCKET_URL?.protocol !== 'ws:' && FEED_SOCKET_URL?.protocol !== 'wss:') {
            throw new ConfigError(`FEED_SOCKET_URL=${raw('FEED_SOCKET_URL')} is invalid: expected a ws:// or wss:// address `
                + '(leave it out to use the address of the session page\'s own socket)');
        }
    }

    // Finished matches (results.js): collected from the site's finished-events, kept in RESULTS_FILE. Football is 50.
    const resultsSports = raw('RESULTS_SPORTS') ?? '50';
    const RESULTS_SPORTS = /^(off|none|0)$/i.test(resultsSports) ? [] : [...new Set(resultsSports.split(',').map((s) => s.trim()))].map(Number);
    if (RESULTS_SPORTS.some((id) => !Number.isSafeInteger(id) || id <= 0)) {
        throw new ConfigError(`RESULTS_SPORTS=${resultsSports} is invalid: expected sport ids separated by commas (pissbett1's football is 50), or off`);
    }
    const RESULTS_PATH = raw('RESULTS_PATH') ?? '/api/sportsbook/finished-events';
    if (!/^\/[^\s?#]*$/.test(RESULTS_PATH)) {
        throw new ConfigError(`RESULTS_PATH=${RESULTS_PATH} is invalid: expected an endpoint path under TARGET_API_BASE, e.g. /api/sportsbook/finished-events`);
    }

    return Object.freeze({
        // Server
        PORT: number('PORT', 8080, { min: 1, max: 65535, integer: true }),
        HOST,
        PROXY_TOKEN,
        // Target
        TARGET_ORIGIN,
        TARGET_HOME_PATH,
        TARGET_HOME_URL: homeUrl.href, // where every session starts
        // Pages the session page then moves on to inside the site, in order: its socket subscribes to each one's data
        TARGET_THEN_PATHS,
        TARGET_THEN_WAIT_MS: number('TARGET_THEN_WAIT_SEC', 8, { min: 1, max: 60 }) * 1000,
        // The session page's window size; null: Chrome's 800x600, where some sites show their phone layout
        PAGE_VIEWPORT: viewport ? { width: Number(viewport[1]), height: Number(viewport[2]) } : null,
        TARGET_API_BASE: apiBase.origin + apiBase.pathname.replace(/\/+$/, ''), // /api/fetch calls this + ?endpoint=
        CHROME_PATH: raw('CHROME_PATH') ?? 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        // Extra Chrome switches, e.g. "--host-resolver-rules=MAP a.test 127.0.0.1 --lang=en" (split before each --)
        CHROME_EXTRA_ARGS: (raw('CHROME_EXTRA_ARGS') ?? '').split(/\s+(?=--)/).map((s) => s.trim()).filter(Boolean),
        // Requests
        REQUEST_TIMEOUT_MS: number('TIMEOUT_MS', 45_000, { min: 1000 }),
        MAX_CONCURRENT_PAGES: number('MAX_PAGES', 5, { min: 1, integer: true }),
        MAX_QUEUE: number('MAX_QUEUE', 100, { min: 1, integer: true }),
        // Pacing (pacer.js)
        REQUEST_JITTER_MS: range('REQUEST_JITTER_MS', [500, 2000]),
        REQUEST_MIN_INTERVAL_MS: number('REQUEST_MIN_INTERVAL_MS', 800, { min: 0 }),
        // Circuit breaker (network errors, timeouts, 5xx/non-JSON answers)
        BREAKER_THRESHOLD: number('BREAKER_THRESHOLD', 5, { min: 1, integer: true }),
        BREAKER_OPEN_MS: number('BREAKER_OPEN_MS', 30_000, { min: 1 }),
        // Block backoff on 403/429 (session.js): sites refuse in spells of minutes (narobet.bet, 10-11 Dec 2026), so
        // seconds-long steps only spent refused calls and ran the count up to the 10-minute pause.
        BLOCK_BACKOFF_STEPS_MS: list('BLOCK_BACKOFF_STEPS_MS', [60_000, 180_000]),
        BLOCK_PAUSE_MS: number('BLOCK_PAUSE_MS', 10 * 60_000, { min: 1 }),
        BLOCK_RESET_AFTER_OK: number('BLOCK_RESET_AFTER_OK', 5, { min: 1, integer: true }),
        PAUSE_STALE_MAX_MS: number('PAUSE_STALE_MAX_MIN', 60, { min: 0 }) * 60_000,
        // Telemetry (telemetry.js)
        BLOCK_WARN_PCT: number('BLOCK_WARN_PCT', 5, { min: 0 }),
        BLOCK_WARN_WINDOW_MS: number('BLOCK_WARN_WINDOW_MIN', 5, { min: 0, above: true }) * 60_000,
        BLOCK_WARN_MIN_SAMPLES: number('BLOCK_WARN_MIN_SAMPLES', 20, { min: 1, integer: true }),
        // Proxy pool (proxy-pool.js)
        PROXY_MODE: oneOf('PROXY_MODE', PROXY_MODES, 'direct'),
        PROXY_FILE: file('PROXY_FILE', 'proxies.txt'),
        PROXY_BENCH_MS: number('PROXY_BENCH_MINUTES', 10, { min: 0, above: true }) * 60_000,
        PROXY_FAIL_THRESHOLD: number('PROXY_FAIL_THRESHOLD', 3, { min: 1, integer: true }),
        PROXY_WARM_ON_START: flag('PROXY_WARM_ON_START', true),
        // Session and browser lifecycle
        SESSION_MAX_AGE_MS: number('SESSION_MAX_AGE_MIN', 60, { min: 0, above: true }) * 60_000,
        BROWSER_MAX_AGE_MS: number('BROWSER_MAX_AGE_H', 12, { min: 0, above: true }) * 3_600_000,
        WATCHDOG_INTERVAL_MS: number('WATCHDOG_INTERVAL_MS', 20_000, { min: 100 }),
        PROBE_TIMEOUT_MS: number('PROBE_TIMEOUT_MS', 10_000, { min: 100 }),
        // Cache
        CACHE_MAX_BYTES: number('CACHE_MAX_MB', 200, { min: 0, above: true }) * 1024 * 1024,
        CACHE_TTL_SCALE: number('CACHE_TTL_SCALE', 1, { min: 0, above: true }),
        // Cache rule for the sports endpoint (CACHE_RULES in proxy.js) - off while the prefix is empty
        CACHE_SPORTS_PREFIX,
        CACHE_SPORTS_TTL_MS: number('CACHE_SPORTS_TTL_MS', 10_000, { min: 0 }),
        CACHE_SPORTS_STALE_MS: number('CACHE_SPORTS_STALE_MS', 2 * 60_000, { min: 0 }),
        // WebSocket messages each session page keeps for GET /api/ws/messages (websocket.js); the oldest go first
        WS_BUFFER_BYTES: number('WS_BUFFER_MB', 20, { min: 0, above: true }) * 1024 * 1024,
        // A session page whose sockets got data before and then nothing for this long is rebuilt (0 = never)
        WS_STALE_MS: number('WS_STALE_SEC', 120, { min: 0 }) * 1000,
        // Sports feed (feed.js): every match of FEED_SPORTS from now to FEED_DAYS ahead, one snapshot every FEED_REFRESH_SEC
        FEED_ENABLED: FEED_SPORTS.length > 0,
        FEED_SPORTS,
        FEED_MARKETS,
        FEED_DAYS: number('FEED_DAYS', 30, { min: 1, max: 90 }),
        FEED_REFRESH_MS: number('FEED_REFRESH_SEC', 120, { min: 5, max: 3600 }) * 1000,
        FEED_TIMEOUT_MS: number('FEED_TIMEOUT_SEC', 30, { min: 1, max: 300 }) * 1000,
        // No snapshot for this long (at least two refresh periods) while the site speaks the protocol: degraded (0 = never)
        FEED_STALE_MS: number('FEED_STALE_MIN', 10, { min: 0 }) * 60_000,
        FEED_SOCKET_URL: FEED_SOCKET_URL?.href ?? null, // null: the address of the session page's own socket
        // Finished matches (results.js): every result of RESULTS_SPORTS with a kickoff in the last RESULTS_KEEP_HOURS
        RESULTS_ENABLED: RESULTS_SPORTS.length > 0,
        RESULTS_SPORTS,
        RESULTS_PATH,
        RESULTS_KEEP_MS: number('RESULTS_KEEP_HOURS', 72, { min: 6, max: 336 }) * 3_600_000,
        // How often the newest slices (kickoff in the last 4 hours, where matches end) are read; older ones less often
        RESULTS_REFRESH_MS: number('RESULTS_REFRESH_SEC', 120, { min: 30, max: 3600 }) * 1000,
        // Upstream calls the collector makes in any minute at most (catching up after an outage spreads over minutes)
        RESULTS_CALLS_PER_MIN: number('RESULTS_CALLS_PER_MIN', 12, { min: 1, max: 120, integer: true }),
        // No complete read of the newest slices for this long while the collector could run: degraded (0 = never)
        RESULTS_STALE_MS: number('RESULTS_STALE_MIN', 10, { min: 0 }) * 60_000,
        // /api/fetch?endpoint=RESULTS_PATH?... answered from the book when it covers the range (no upstream call)
        RESULTS_SERVE_FETCH: flag('RESULTS_SERVE_FETCH', true),
        RESULTS_FILE: raw('RESULTS_FILE') ? file('RESULTS_FILE') : path.join(STATE_DIR, 'results.json'),
        // Network outages (netwatch.js): while down, probe every NET_PROBE_SEC; when quiet for NET_CHECK_SEC, probe once
        NET_WATCH: flag('NET_WATCH', true),
        NET_PROBE_MS: number('NET_PROBE_SEC', 5, { min: 1, max: 300 }) * 1000,
        NET_CHECK_MS: number('NET_CHECK_SEC', 30, { min: 0, max: 3600 }) * 1000,
        // Files (persist.js)
        STATE_DIR,
        COOKIES_FILE: raw('COOKIES_FILE') ? file('COOKIES_FILE') : path.join(STATE_DIR, 'cookies.json'),
        COOKIE_SAVE_INTERVAL_MS: number('COOKIE_SAVE_INTERVAL_MIN', 10, { min: 0, above: true }) * 60_000,
        warnings,
    });
}

function loadOrExit() {
    try {
        return loadConfig(process.env);
    } catch (err) {
        if (!(err instanceof ConfigError)) throw err;
        console.error(`Configuration error: ${err.message}`);
        process.exit(CONFIG_ERROR_EXIT);
    }
}

export const config = loadOrExit();
