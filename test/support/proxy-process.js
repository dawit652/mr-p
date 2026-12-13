// Starts proxy.js (or start.js) as a child process for `node test.js --mock`, with a clean environment.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

// Settings from the developer's shell or proxy.env must not leak into test instances. WARMUP_URL / API_ORIGIN
// are earlier names: the proxy refuses to start while they're set.
const SETTINGS = [
    'PORT', 'HOST', 'PROXY_TOKEN', 'TARGET_ORIGIN', 'TARGET_HOME_PATH', 'TARGET_API_BASE', 'WARMUP_URL', 'API_ORIGIN',
    'TARGET_THEN_PATHS', 'TARGET_THEN_WAIT_SEC', 'PAGE_VIEWPORT',
    'FEED_SPORTS', 'FEED_MARKETS', 'FEED_DAYS', 'FEED_REFRESH_SEC', 'FEED_TIMEOUT_SEC', 'FEED_STALE_MIN', 'FEED_SOCKET_URL',
    'RESULTS_SPORTS', 'RESULTS_PATH', 'RESULTS_KEEP_HOURS', 'RESULTS_REFRESH_SEC', 'RESULTS_CALLS_PER_MIN', 'RESULTS_STALE_MIN',
    'RESULTS_SERVE_FETCH', 'RESULTS_FILE', 'NET_WATCH', 'NET_PROBE_SEC', 'NET_CHECK_SEC',
    'CHROME_EXTRA_ARGS', 'TIMEOUT_MS', 'MAX_PAGES', 'MAX_QUEUE',
    'REQUEST_JITTER_MS', 'REQUEST_MIN_INTERVAL_MS', 'BREAKER_THRESHOLD', 'BREAKER_OPEN_MS', 'BLOCK_BACKOFF_STEPS_MS',
    'BLOCK_PAUSE_MS', 'BLOCK_RESET_AFTER_OK', 'PAUSE_STALE_MAX_MIN', 'BLOCK_WARN_PCT', 'BLOCK_WARN_WINDOW_MIN',
    'BLOCK_WARN_MIN_SAMPLES', 'PROXY_MODE', 'PROXY_FILE', 'PROXY_BENCH_MINUTES', 'PROXY_FAIL_THRESHOLD',
    'PROXY_WARM_ON_START', 'SESSION_MAX_AGE_MIN', 'BROWSER_MAX_AGE_H', 'WATCHDOG_INTERVAL_MS', 'PROBE_TIMEOUT_MS',
    'CACHE_MAX_MB', 'CACHE_TTL_SCALE', 'CACHE_SPORTS_PREFIX', 'CACHE_SPORTS_TTL_MS', 'CACHE_SPORTS_STALE_MS', 'WS_BUFFER_MB', 'WS_STALE_SEC',
    'STATE_DIR', 'COOKIES_FILE', 'COOKIE_SAVE_INTERVAL_MIN', 'LOG_DIR',
    'UPSTREAM_RPS', 'UPSTREAM_BURST', 'PROXY_ENV_FILE', 'SUPERVISOR_CHECK_MS', 'SUPERVISOR_GRACE_MS',
];

/** process.env without those settings, plus `extra`. */
export const cleanEnv = (extra = {}) => ({ ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !SETTINGS.includes(key))), ...extra });

export function killTree(pid) {
    if (!pid) return;
    try {
        if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
        else process.kill(pid, 'SIGKILL');
    } catch { /* already gone */ }
}

/**
 * ipc: true lets stop() shut it down gracefully (what start.js does). The results collector and the network watch are off
 * unless a scenario turns them on: the mock site's other scenarios count every upstream call and test the circuit breaker.
 */
export function startProcess({ root, script = 'proxy.js', port, env = {}, logFile, ipc = false }) {
    const fd = fs.openSync(logFile, 'a');
    const child = spawn(process.execPath, [path.join(root, script)], {
        cwd: root,
        env: cleanEnv({
            PROXY_ENV_FILE: path.join(path.dirname(logFile), 'no-such.env'), PORT: String(port), RESULTS_SPORTS: 'off', NET_WATCH: 'off', ...env,
        }),
        stdio: ipc ? ['ignore', fd, fd, 'ipc'] : ['ignore', fd, fd],
    });
    const exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
    return {
        url: `http://127.0.0.1:${port}`,
        pid: child.pid,
        exited,
        log: () => fs.readFileSync(logFile, 'utf8'),
        stop: () => {
            if (child.connected) child.send({ cmd: 'shutdown' });
            return exited;
        },
        kill: () => killTree(child.pid),
    };
}
