import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { decodeFrame, MAX_MESSAGE_BYTES, socketLabel, SocketLog } from '../websocket.js';

const binary = (...parts) => ({ opcode: 2, payloadData: Buffer.concat(parts.map((p) => Buffer.from(p))).toString('base64') });
const json = { events: { a: { id: 'a', odds: [1.5, 3.2] } } };
const text = JSON.stringify(json);
const asJson = { kind: 'json', body: text, bytes: text.length, value: json };

test('text frames: JSON is passed through as is (and parsed once), anything else stays text', () => {
    assert.deepEqual(decodeFrame({ opcode: 1, payloadData: text }), asJson);
    assert.equal(decodeFrame({ opcode: 1, payloadData: 'hello' }).kind, 'text');
    assert.equal(decodeFrame({ opcode: 1, payloadData: '' }).kind, 'text');
});

test('binary frames: gzip (also after a flag byte), zlib, and UTF-8 after a flag byte', () => {
    const gzip = zlib.gzipSync(text);
    for (const frame of [binary([1], gzip), binary(gzip), binary(zlib.deflateSync(text)), binary([0], text), binary(text)]) {
        assert.deepEqual(decodeFrame(frame), asJson);
    }
});

test('binary frames that cannot be decoded are kept as base64', () => {
    const raw = Buffer.from([0xff, 0xfe, 0x80, 0x81, 0x00]);
    assert.deepEqual(decodeFrame(binary(raw)), { kind: 'binary', body: raw.toString('base64'), bytes: raw.length });
});

test('a message that decompresses beyond MAX_MESSAGE_BYTES (64 MB) is not decompressed; a snapshot-sized one is', () => {
    const bomb = zlib.gzipSync(Buffer.alloc(MAX_MESSAGE_BYTES + 1024 * 1024));
    assert.equal(decodeFrame(binary([1], bomb)).kind, 'binary');
    const big = JSON.stringify({ events: Array.from({ length: 20_000 }, (_, id) => ({ id, pad: 'x'.repeat(900) })) }); // ~18 MB
    assert.equal(decodeFrame(binary([1], zlib.gzipSync(big))).value.events.length, 20_000);
});

test('frames without data are ignored', () => {
    assert.equal(decodeFrame({ opcode: 8, payloadData: '' }), null);
    assert.equal(decodeFrame(), null);
});

test('socket addresses lose their query string', () => {
    assert.equal(socketLabel('wss://sp.example.com/uws-player?compress=1&token=secret'), 'wss://sp.example.com/uws-player');
    assert.equal(socketLabel('ws://127.0.0.1:9911/feed'), 'ws://127.0.0.1:9911/feed');
    assert.equal(socketLabel('not a url?x=1'), 'not a url');
});

const entries = (page) => JSON.parse(page.json);

test('the log numbers entries and reads them from a cursor', () => {
    const log = new SocketLog({ maxBytes: 1024 * 1024 });
    log.opened('s1', 'wss://feed.example/ws?token=x');
    log.received('s1', { opcode: 1, payloadData: text });
    log.received('s1', { opcode: 1, payloadData: 'plain' });
    log.received('s1', binary([0xff, 0xfe]));
    log.closed('s1');

    const all = log.read();
    assert.deepEqual({ oldest: all.oldest, next: all.next, gap: all.gap, more: all.more, count: all.count }, { oldest: 1, next: 5, gap: false, more: false, count: 5 });
    const [opened, message, plain, raw, closed] = entries(all);
    assert.deepEqual([opened.seq, opened.socket, opened.event], [1, 'wss://feed.example/ws', 'opened']);
    assert.deepEqual(message.data, json);
    assert.equal(plain.text, 'plain');
    assert.equal(raw.base64, Buffer.from([0xff, 0xfe]).toString('base64'));
    assert.equal(closed.event, 'closed');
    assert.ok(!Number.isNaN(Date.parse(message.at)));

    const rest = log.read({ since: 2 });
    assert.deepEqual(entries(rest).map((e) => e.seq), [3, 4, 5]);
    const page = log.read({ since: 1, limit: 2 });
    assert.deepEqual([entries(page).map((e) => e.seq), page.next, page.more], [[2, 3], 3, true]);
    assert.deepEqual(log.read({ since: 5 }).count, 0);
});

test('the oldest entries are dropped beyond maxBytes, the newest always kept, and readers told about the gap', () => {
    const log = new SocketLog({ maxBytes: 300 });
    log.opened('s', 'ws://x/feed');
    for (let i = 0; i < 10; i++) log.received('s', { opcode: 1, payloadData: JSON.stringify({ i, pad: 'x'.repeat(40) }) });
    assert.ok(log.bytes <= 300 && log.dropped > 0);
    const page = log.read();
    assert.equal(page.gap, true);
    assert.equal(entries(page).at(-1).data.i, 9);
    assert.equal(log.read({ since: page.oldest - 1 }).gap, false);

    log.received('s', { opcode: 1, payloadData: JSON.stringify({ big: 'y'.repeat(1000) }) });
    assert.equal(log.entries.length, 1); // larger than maxBytes on its own, still kept
    assert.equal(entries(log.read({ since: log.seq - 1 }))[0].data.big.length, 1000);
});

test('the socket filter skips entries but still moves the cursor', () => {
    const log = new SocketLog({ maxBytes: 1024 * 1024 });
    log.opened('a', 'ws://x/odds');
    log.opened('b', 'ws://x/chat');
    log.received('a', { opcode: 1, payloadData: '{"n":1}' });
    log.received('b', { opcode: 1, payloadData: '{"n":2}' });
    const page = log.read({ socket: '/odds' });
    assert.deepEqual(entries(page).map((e) => e.seq), [1, 3]);
    assert.equal(page.next, 4);
});

test('frames of a socket opened before recording started are kept as "unknown"', () => {
    const log = new SocketLog({ maxBytes: 1024 });
    log.received('late', { opcode: 1, payloadData: '{"ok":true}' });
    assert.equal(entries(log.read())[0].socket, 'unknown');
});

test('summary: open sockets, last activity, messages, buffer', () => {
    const log = new SocketLog({ maxBytes: 1024 * 1024 });
    log.opened('a', 'ws://x/odds?t=1');
    log.received('a', { opcode: 1, payloadData: '{}' });
    log.opened('b', 'ws://x/old');
    log.closed('b');
    const { lastActivityAt, ...rest } = log.summary();
    assert.deepEqual(rest, { open: ['ws://x/odds'], messages: 1, lastSeq: 4, kept: 4, bufferMb: 0, dropped: 0 });
    assert.ok(Math.abs(Date.now() - lastActivityAt) < 1000);
});

test('listeners get every JSON message with its socket - never text or binary ones - and their errors stay theirs', () => {
    const log = new SocketLog({ maxBytes: 1024 * 1024 });
    const seen = [];
    const stop = log.listen((value, info) => seen.push({ value, ...info }));
    log.listen(() => { throw new Error('a broken listener'); });
    log.opened('s1', 'wss://feed.example/ws?compress=1&token=x');
    log.received('s1', { opcode: 1, payloadData: '{"n":1}' });
    log.received('s1', { opcode: 1, payloadData: 'not json' });
    log.received('s1', binary([0xff, 0xfe]));
    assert.deepEqual(seen, [{ value: { n: 1 }, id: 's1', socket: 'wss://feed.example/ws', address: 'wss://feed.example/ws?compress=1&token=x', bytes: 7 }]);
    assert.equal(log.read().count, 4); // the broken listener did not stop the recording
    stop();
    log.received('s1', { opcode: 1, payloadData: '{"n":2}' });
    assert.equal(seen.length, 1);
});

test('the full address is kept for addressOf, but never served: entries and the summary show it without its query', () => {
    const log = new SocketLog({ maxBytes: 1024 * 1024 });
    log.opened('s1', 'wss://feed.example/ws?token=secret');
    log.received('s1', { opcode: 1, payloadData: '{}' });
    assert.equal(log.addressOf('s1'), 'wss://feed.example/ws?token=secret');
    assert.equal(log.addressOf('nope'), null);
    assert.ok(!log.read().json.includes('secret'));
    assert.ok(!JSON.stringify(log.summary()).includes('secret'));
    log.received('late', { opcode: 1, payloadData: '{}' }); // opened before recording started
    assert.equal(log.addressOf('late'), null);
});

test('waitFor: the first matching JSON message from now on, a timeout, or a cancel', async (t) => {
    const log = new SocketLog({ maxBytes: 1024 * 1024 });
    log.opened('s', 'ws://x/feed?q=1');
    const answer = log.waitFor((v) => v.requestId === 'r2', 1_000);
    log.received('s', { opcode: 1, payloadData: '{"requestId":"r1"}' });
    log.received('s', binary([1], zlib.gzipSync('{"requestId":"r2","events":[1,2]}')));
    const got = await answer;
    assert.deepEqual([got.value.events, got.socket, got.address, got.id], [[1, 2], 'ws://x/feed', 'ws://x/feed?q=1', 's']);
    assert.equal(log.listeners.size, 0, 'a settled wait stops listening');

    t.mock.timers.enable({ apis: ['setTimeout'] });
    const late = log.waitFor(() => true, 30_000);
    t.mock.timers.tick(30_000);
    await assert.rejects(late, /no answer within 30s/);
    t.mock.timers.reset();

    const abort = new AbortController();
    const cancelled = log.waitFor(() => true, 30_000, { signal: abort.signal });
    abort.abort(new Error('session closed'));
    await assert.rejects(cancelled, /session closed/);
    await assert.rejects(log.waitFor(() => true, 30_000, { signal: AbortSignal.abort() }), /aborted|cancelled/i);
    assert.equal(log.listeners.size, 0);
});

test('activity: a socket opening or a message counts, a socket closing does not', (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_000 });
    const log = new SocketLog({ maxBytes: 1024 * 1024 });
    assert.equal(log.lastActivityAt, 0);
    log.opened('a', 'ws://x/feed');
    assert.equal(log.lastActivityAt, 1_000);
    t.mock.timers.tick(5_000);
    log.received('a', { opcode: 1, payloadData: '{"n":1}' });
    assert.equal(log.lastActivityAt, 6_000);
    t.mock.timers.tick(5_000);
    log.received('a', { opcode: 8, payloadData: '' }); // no data
    log.closed('a');
    assert.equal(log.lastActivityAt, 6_000);
});
