import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { loadConfig, ConfigError, ROOT } from '../config/env.js';

test('defaults match the documented values', () => {
    const c = loadConfig({});
    assert.equal(c.PORT, 8080);
    assert.equal(c.HOST, '127.0.0.1');
    assert.deepEqual(c.REQUEST_JITTER_MS, [500, 2000]);
    assert.equal(c.REQUEST_MIN_INTERVAL_MS, 800);
    assert.equal(c.PROXY_MODE, 'direct');
    assert.equal(c.PROXY_BENCH_MS, 10 * 60_000);
    assert.equal(c.PROXY_FAIL_THRESHOLD, 3);
    assert.deepEqual(c.BLOCK_BACKOFF_STEPS_MS, [60_000, 180_000]);
    assert.equal(c.BLOCK_PAUSE_MS, 10 * 60_000);
    assert.equal(c.BLOCK_RESET_AFTER_OK, 5);
    assert.equal(c.BLOCK_WARN_PCT, 5);
    assert.equal(c.BLOCK_WARN_WINDOW_MS, 5 * 60_000);
    assert.equal(c.COOKIE_SAVE_INTERVAL_MS, 10 * 60_000);
    assert.equal(c.TARGET_ORIGIN, 'https://pissbett1.com');
    assert.equal(c.TARGET_HOME_PATH, '/en/home');
    assert.equal(c.TARGET_HOME_URL, 'https://pissbett1.com/en/home');
    assert.equal(c.TARGET_API_BASE, 'https://pissbett1.com');
    assert.equal(c.CACHE_SPORTS_PREFIX, '');
    assert.equal(c.WS_BUFFER_BYTES, 20 * 1024 * 1024);
    assert.equal(c.WS_STALE_MS, 120_000);
    assert.equal(loadConfig({ WS_STALE_SEC: '0' }).WS_STALE_MS, 0);
    assert.equal(c.COOKIES_FILE, path.join(ROOT, '.proxy-state', 'cookies.json'));
    assert.equal(c.PROXY_FILE, path.join(ROOT, 'proxies.txt'));
});

test('jitter accepts min-max (hyphen, en dash, ..), a single max, and 0', () => {
    const jitter = (v) => loadConfig({ REQUEST_JITTER_MS: v }).REQUEST_JITTER_MS;
    assert.deepEqual(jitter('500-2000'), [500, 2000]);
    assert.deepEqual(jitter('500–2000'), [500, 2000]);
    assert.deepEqual(jitter(' 100 .. 300 '), [100, 300]);
    assert.deepEqual(jitter('250'), [0, 250]);
    assert.deepEqual(jitter('0'), [0, 0]);
});

test('invalid values are rejected with the setting name in the message', () => {
    const bad = [
        { REQUEST_JITTER_MS: '2000-500' }, { REQUEST_JITTER_MS: 'lots' }, { REQUEST_MIN_INTERVAL_MS: '-1' },
        { PROXY_MODE: 'sometimes' }, { PORT: '0' }, { PORT: '70000' }, { PORT: '80.5' },
        { BLOCK_BACKOFF_STEPS_MS: '5000,x' }, { PROXY_BENCH_MINUTES: '0' }, { PROXY_WARM_ON_START: 'maybe' },
        { TARGET_ORIGIN: 'ftp://x' }, { HOST: '0.0.0.0' }, { WS_BUFFER_MB: '0' }, { WS_STALE_SEC: '-1' },
    ];
    for (const env of bad) {
        const name = Object.keys(env)[0];
        assert.throws(() => loadConfig(env), (err) => err instanceof ConfigError && err.message.includes(name === 'HOST' ? 'PROXY_TOKEN' : name), JSON.stringify(env));
    }
});

test('an exposed HOST is allowed with a token', () => {
    assert.equal(loadConfig({ HOST: '0.0.0.0', PROXY_TOKEN: 't' }).HOST, '0.0.0.0');
});

test('TARGET_API_BASE keeps its path without the trailing slash; modes are case-insensitive', () => {
    const c = loadConfig({ TARGET_API_BASE: 'https://api.example.com/some/path/', PROXY_MODE: 'Round-Robin' });
    assert.equal(c.TARGET_API_BASE, 'https://api.example.com/some/path');
    assert.equal(c.PROXY_MODE, 'round-robin');
});

test('target settings: the API base follows TARGET_ORIGIN; the home URL joins origin and path', () => {
    const c = loadConfig({ TARGET_ORIGIN: 'http://127.0.0.1:9911/', TARGET_HOME_PATH: '/sports?lang=en' });
    assert.equal(c.TARGET_ORIGIN, 'http://127.0.0.1:9911');
    assert.equal(c.TARGET_HOME_URL, 'http://127.0.0.1:9911/sports?lang=en');
    assert.equal(c.TARGET_API_BASE, 'http://127.0.0.1:9911');
});

test('target settings that would point somewhere unintended are rejected', () => {
    const bad = [
        { TARGET_ORIGIN: 'https://pissbett1.com/en/home' }, { TARGET_ORIGIN: 'https://pissbett1.com/?x=1' }, { TARGET_ORIGIN: 'not a url' },
        { TARGET_HOME_PATH: 'en/home' }, { TARGET_HOME_PATH: '//evil.example/x' }, { TARGET_HOME_PATH: '/\\evil.example' },
        { TARGET_API_BASE: 'https://pissbett1.com/api?x=1' }, { TARGET_API_BASE: 'ftp://pissbett1.com' },
        { CACHE_SPORTS_PREFIX: 'api/sports' }, { CACHE_SPORTS_PREFIX: '/api/sports?locale=en' }, { CACHE_SPORTS_TTL_MS: '-1' },
    ];
    for (const env of bad) {
        const name = Object.keys(env)[0];
        assert.throws(() => loadConfig(env), (err) => err instanceof ConfigError && err.message.includes(name), JSON.stringify(env));
    }
});

test('the replaced WARMUP_URL / API_ORIGIN settings stop startup and name their replacement', () => {
    assert.throws(() => loadConfig({ WARMUP_URL: 'https://hulusport.com/' }), (err) => err instanceof ConfigError && /WARMUP_URL.*TARGET_ORIGIN/.test(err.message));
    assert.throws(() => loadConfig({ API_ORIGIN: 'https://api.hulusport.com' }), (err) => err instanceof ConfigError && /API_ORIGIN.*TARGET_API_BASE/.test(err.message));
});

test('the sports cache rule takes a path prefix and TTLs', () => {
    const c = loadConfig({ CACHE_SPORTS_PREFIX: '/api/sports/', CACHE_SPORTS_TTL_MS: '5000', CACHE_SPORTS_STALE_MS: '0' });
    assert.equal(c.CACHE_SPORTS_PREFIX, '/api/sports/');
    assert.equal(c.CACHE_SPORTS_TTL_MS, 5000);
    assert.equal(c.CACHE_SPORTS_STALE_MS, 0);
});

test('the old UPSTREAM_RPS setting produces a warning, not an error', () => {
    assert.equal(loadConfig({ UPSTREAM_RPS: '5' }).warnings.length, 1);
});

test("the sports feed: on by default for pissbett1's football, every 2 min for 30 days; off turns it off", () => {
    const c = loadConfig({});
    assert.deepEqual([c.FEED_ENABLED, c.FEED_SPORTS, c.FEED_MARKETS], [true, [50], ['1x2', 'OU', 'BTS', 'AH', 'DC']]);
    assert.deepEqual([c.FEED_DAYS, c.FEED_REFRESH_MS, c.FEED_TIMEOUT_MS, c.FEED_STALE_MS, c.FEED_SOCKET_URL], [30, 120_000, 30_000, 600_000, null]);
    for (const off of ['off', 'OFF', 'none', '0']) {
        const o = loadConfig({ FEED_SPORTS: off });
        assert.deepEqual([o.FEED_ENABLED, o.FEED_SPORTS], [false, []], off);
    }
    const custom = loadConfig({ FEED_SPORTS: ' 50, 62,50 ', FEED_MARKETS: '1x2, OU', FEED_DAYS: '7', FEED_REFRESH_SEC: '300', FEED_STALE_MIN: '0',
        FEED_SOCKET_URL: 'wss://sp.example.com/uws-player?compress=1' });
    assert.deepEqual([custom.FEED_SPORTS, custom.FEED_MARKETS, custom.FEED_DAYS, custom.FEED_REFRESH_MS, custom.FEED_STALE_MS],
        [[50, 62], ['1x2', 'OU'], 7, 300_000, 0]);
    assert.equal(custom.FEED_SOCKET_URL, 'wss://sp.example.com/uws-player?compress=1');
});

test('invalid feed settings are rejected with the setting name in the message', () => {
    const bad = [
        { FEED_SPORTS: 'football' }, { FEED_SPORTS: '50,' }, { FEED_SPORTS: '-1' }, { FEED_SPORTS: '50.5' },
        { FEED_MARKETS: '1x2,,OU' }, { FEED_MARKETS: '1x2;drop' }, { FEED_DAYS: '0' }, { FEED_DAYS: '91' },
        { FEED_REFRESH_SEC: '4' }, { FEED_REFRESH_SEC: '3601' }, { FEED_TIMEOUT_SEC: '0' }, { FEED_STALE_MIN: '-1' },
        { FEED_SOCKET_URL: 'https://sp.example.com/uws-player' }, { FEED_SOCKET_URL: 'not a url' },
    ];
    for (const env of bad) {
        const name = Object.keys(env)[0];
        assert.throws(() => loadConfig(env), (err) => err instanceof ConfigError && err.message.includes(name), JSON.stringify(env));
    }
});

test('CHROME_EXTRA_ARGS splits before each --, keeping values with spaces', () => {
    const c = loadConfig({ CHROME_EXTRA_ARGS: '--host-resolver-rules=MAP a.test 127.0.0.1,MAP b.test 127.0.0.1 --lang=en' });
    assert.deepEqual(c.CHROME_EXTRA_ARGS, ['--host-resolver-rules=MAP a.test 127.0.0.1,MAP b.test 127.0.0.1', '--lang=en']);
});
