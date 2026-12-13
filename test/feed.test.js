import test from 'node:test';
import assert from 'node:assert/strict';
import { FeedState, isSiteMenu, openFeedSocket, SITE_MARKETS, sportsRequest, summarizeSnapshot } from '../feed.js';

test("the site's menu is recognised; answers and updates (which also carry menu counts) are not", () => {
    assert.equal(isSiteMenu({ menu: { prematch: 1 }, sports: [{ id: 50 }], countries: [], leagues: [], wsUuid: 'x' }), true);
    assert.equal(isSiteMenu({ action: 'update', menu: { prematch: 1 }, sports: [] }), false);
    assert.equal(isSiteMenu({ action: 'subscribeToSports', events: [] }), false);
    assert.equal(isSiteMenu({ menu: {} }), false); // no sports list
    for (const v of [null, undefined, 'menu', 1, []]) assert.equal(isSiteMenu(v), false);
});

test("the request is the today page's subscribeToSports, from now to `days` ahead", () => {
    const nowMs = 1_797_020_655_123;
    const r = sportsRequest({ sports: [50], days: 30, nowMs });
    const from = 1_797_020_655;
    assert.deepEqual([r.from, r.to], [from, from + 30 * 86_400]);
    assert.equal(r.requestId, `filter-sports-[50]-${from}-${from + 30 * 86_400}-undefined--${nowMs}`);
    assert.deepEqual(JSON.parse(r.text), {
        action: 'subscribeToSports',
        payload: { sports: [{ id: 50, type: 1, codes: [...SITE_MARKETS] }], from, to: from + 30 * 86_400 },
        requestId: r.requestId,
    });
    const two = JSON.parse(sportsRequest({ sports: [50, 62], markets: ['1x2'], days: 1.5, nowMs }).text);
    assert.deepEqual(two.payload.sports, [{ id: 50, type: 1, codes: ['1x2'] }, { id: 62, type: 1, codes: ['1x2'] }]);
    assert.equal(two.payload.to - two.payload.from, 129_600);
    assert.notEqual(sportsRequest({ sports: [50], days: 30, nowMs: nowMs + 1 }).requestId, r.requestId, 'each request is told apart by its time');
});

test('a snapshot is counted for the log and /health', () => {
    const event = (id, league, country, startDate, extra = {}) => ({ id, league: { id: league }, country: { id: country }, startDate, markets: [{ code: '1x2' }], ...extra });
    const counts = summarizeSnapshot({
        action: 'subscribeToSports',
        events: [event(1, 10, 1, 1_800_000_000), event(2, 10, 1, 1_800_003_600), event(3, 11, 2, 1_799_990_000, { markets: [] }), event(4, 12, 2, 1_800_100_000, { isLive: 1 }), null],
        teams: [{ id: 1 }, { id: 2 }, { id: 3 }],
        serverSentAt: 1_797_020_656_271,
    });
    assert.deepEqual(counts, {
        matches: 5, withMarkets: 3, leagues: 3, countries: 2, teams: 3, live: 1,
        firstKickoff: new Date(1_799_990_000_000).toISOString(), lastKickoff: new Date(1_800_100_000_000).toISOString(),
        serverSentAt: new Date(1_797_020_656_271).toISOString(),
    });
    assert.deepEqual(summarizeSnapshot({}), {
        matches: 0, withMarkets: 0, leagues: 0, countries: 0, teams: 0, live: 0, firstKickoff: null, lastKickoff: null, serverSentAt: null,
    });
});

test('the in-page socket asks once, after the first message, and closes itself after maxMs', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const sockets = [];
    class FakeSocket {
        constructor(url) { Object.assign(this, { url, sent: [], closed: 0, handlers: {} }); sockets.push(this); }
        addEventListener(type, fn) { (this.handlers[type] ??= []).push(fn); }
        emit(type) { for (const fn of this.handlers[type] ?? []) fn({}); }
        send(text) { this.sent.push(text); }
        close() { this.closed++; this.emit('close'); }
    }
    const real = globalThis.WebSocket;
    globalThis.WebSocket = FakeSocket;
    try {
        const ws = openFeedSocket('wss://sp.example/uws-player?compress=1', '{"action":"subscribeToSports"}', 35_000);
        assert.equal(ws, sockets[0]);
        assert.deepEqual([ws.url, ws.binaryType, ws.sent.length], ['wss://sp.example/uws-player?compress=1', 'arraybuffer', 0]);
        ws.emit('message'); // the menu
        ws.emit('message'); // the answer, updates...
        assert.deepEqual(ws.sent, ['{"action":"subscribeToSports"}']);
        t.mock.timers.tick(35_000);
        assert.equal(ws.closed, 1);

        const answered = openFeedSocket('ws://x/y', '{}', 35_000);
        answered.close(); // closed early (proxy.js, once the answer is recorded): its own timer goes too
        t.mock.timers.tick(35_000);
        assert.equal(answered.closed, 1);
        assert.equal(answered.sent.length, 0);
    } finally {
        globalThis.WebSocket = real;
    }
});

test('feed state: the next snapshot after refreshMs, sooner after a failure (15 s doubling, at most refreshMs)', () => {
    let now = 1_000_000;
    const state = new FeedState({ refreshMs: 120_000, timeoutMs: 30_000, staleMs: 600_000, now: () => now });
    state.started();
    state.succeeded({ matches: 1136 });
    assert.equal(state.nextAt, now + 120_000);
    assert.deepEqual([state.snapshots, state.failures, state.last.matches], [1, 0, 1136]);
    const waits = Array.from({ length: 6 }, () => state.fail('no answer within 30s'));
    assert.deepEqual(waits, [15_000, 30_000, 60_000, 120_000, 120_000, 120_000]);
    assert.deepEqual([state.failures, state.failed, state.lastError.message], [6, 6, 'no answer within 30s']);
    now += 1;
    state.succeeded({ matches: 1100 });
    assert.deepEqual([state.failures, state.lastError], [0, null]);
});

test('feed state: stale only once the site spoke the protocol and nothing came for staleMs, not counting time held back', () => {
    let now = 0;
    const state = new FeedState({ refreshMs: 120_000, timeoutMs: 30_000, staleMs: 600_000, now: () => now });
    now = 10_000_000;
    assert.equal(state.stale(), false, 'never stale before a menu was seen');
    state.activate();
    now += 600_000;
    assert.equal(state.stale(), false);
    now += 1;
    assert.equal(state.stale(), true, 'no snapshot since the protocol showed up');
    state.succeeded({ matches: 1 });
    now += 300_000;
    state.hold(); // e.g. the 403/429 gate closed: not the feed's fault
    now += 600_000;
    assert.equal(state.stale(), false);
    now += 1;
    assert.equal(state.stale(), true);
    const activeAt = state.activeSince;
    state.activate();
    assert.equal(state.activeSince, activeAt, 'activate only counts the first time');
});

test('feed state: staleMs is at least two refresh periods and a timeout; 0 turns it off', () => {
    assert.equal(new FeedState({ refreshMs: 600_000, timeoutMs: 30_000, staleMs: 600_000 }).staleMs, 1_230_000);
    assert.equal(new FeedState({ refreshMs: 120_000, timeoutMs: 30_000, staleMs: 600_000 }).staleMs, 600_000);
    let now = 0;
    const off = new FeedState({ refreshMs: 120_000, timeoutMs: 30_000, staleMs: 0, now: () => now });
    off.activate();
    now = 1e12;
    assert.equal(off.stale(), false);
});

test('feed state snapshot for /health: off, waiting, starting, ok, retrying, stale', () => {
    let now = 5_000_000;
    const state = new FeedState({ refreshMs: 120_000, timeoutMs: 30_000, staleMs: 600_000, now: () => now });
    const settings = { sports: [50], days: 30, refreshSec: 120 };
    assert.equal(state.snapshot({ enabled: false, settings }).state, 'off');
    assert.equal(state.snapshot({ enabled: true, settings }).state, 'waiting');
    state.activate();
    assert.equal(state.snapshot({ enabled: true, settings }).state, 'starting');
    state.started();
    state.succeeded({ matches: 1136, leagues: 188 });
    const ok = state.snapshot({ enabled: true, settings });
    assert.deepEqual([ok.state, ok.sports, ok.days, ok.last.matches, ok.nextInSec, ok.lastOkSecAgo, ok.staleAfterSec], ['ok', [50], 30, 1136, 120, 0, 600]);
    state.fail('no answer within 30s');
    assert.equal(state.snapshot({ enabled: true, settings }).state, 'retrying');
    now += 600_001;
    assert.equal(state.snapshot({ enabled: true, settings }).state, 'stale');
});
