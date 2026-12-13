import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { NETWORK_ERROR, NetworkWatch, probeTargets, tcpProbe } from '../netwatch.js';

const quiet = { info() {}, warn() {} };

/** A watch whose probe answers what `up.value` says, counting calls. */
function watch(extra = {}) {
    const up = { value: true, calls: 0 };
    const events = [];
    const w = new NetworkWatch({
        hosts: [{ host: 'site.example', port: 443 }],
        probe: async () => {
            up.calls++;
            return up.value ? { ok: true, ms: 5, error: null } : { ok: false, ms: 5, error: 'ENETUNREACH' };
        },
        confirmGapMs: 1,
        probeEveryMs: 20,
        onDown: () => events.push('down'),
        onUp: (ms) => events.push(['up', ms >= 0]),
        logger: quiet,
        ...extra,
    });
    return { w, up, events };
}

test("errors that may be the network are told apart from the site's own answers", () => {
    for (const message of ['net::ERR_INTERNET_DISCONNECTED at https://x', 'getaddrinfo ENOTFOUND api.example', 'TypeError: Failed to fetch',
        'net::ERR_NAME_NOT_RESOLVED', 'connect ECONNREFUSED 1.2.3.4:443', 'Navigation timeout of 45000 ms exceeded', 'net::ERR_NETWORK_CHANGED']) {
        assert.match(message, NETWORK_ERROR, message);
    }
    for (const message of ['upstream answered HTTP 403', 'the answer is not a list of finished matches', 'challenge page still showing after 30s']) {
        assert.doesNotMatch(message, NETWORK_ERROR, message);
    }
});

test('the target hosts are probed once each, on their own ports', () => {
    assert.deepEqual(probeTargets(['https://pissbett1.com', 'https://api.pissbett1.com', 'https://pissbett1.com/en', 'wss://sp.pissbett1.com/uws-player?x=1',
        'http://127.0.0.1:9911', null, 'not a url']), [
        { host: 'pissbett1.com', port: 443 }, { host: 'api.pissbett1.com', port: 443 }, { host: 'sp.pissbett1.com', port: 443 }, { host: '127.0.0.1', port: 9911 },
    ]);
});

test('one failed probe is a blip; two in a row are an outage; the first probe that connects is the network back', async () => {
    const { w, up, events } = watch();
    up.value = false;
    let calls = 0;
    const flaky = new NetworkWatch({ hosts: [{ host: 'x', port: 1 }], confirmGapMs: 1, logger: quiet,
        probe: async () => ({ ok: calls++ > 0, ms: 1, error: 'blip' }) });
    assert.equal(await flaky.suspect('blip'), false, 'the second probe connected');
    assert.equal(flaky.down, false);

    assert.equal(await w.suspect('net::ERR_INTERNET_DISCONNECTED'), true);
    assert.equal(w.down, true);
    assert.deepEqual(events, ['down']);
    assert.equal(up.calls, 2);
    assert.equal(await w.suspect('again'), true, 'already down: no new probe');
    assert.equal(up.calls, 2);
    // While down it probes on its own; the network comes back.
    up.value = true;
    for (let i = 0; i < 50 && w.down; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(w.down, false);
    assert.deepEqual(events, ['down', ['up', true]]);
    assert.equal(w.snapshot().outages, 1);
    assert.equal(w.snapshot().lastOutage.reason, 'net::ERR_INTERNET_DISCONNECTED');
    w.stop();
});

test('a probe that just connected is not repeated for every error that follows', async () => {
    const { w, up } = watch();
    await w.suspect('one');
    await w.suspect('two');
    assert.equal(up.calls, 1);
    const both = await Promise.all([watch().w.suspect('a'), w.suspect('b')]);
    assert.deepEqual(both, [false, false]);
    w.stop();
});

test('quiet - no socket message, no answer - is probed without waiting for an error', async () => {
    let now = 1_000_000;
    let activity = now;
    const { w, up } = watch({ quietMs: 30_000, now: () => now, activity: () => activity });
    w.tick();
    assert.equal(up.calls, 0, 'something came just now');
    now += 31_000;
    w.tick();
    await w.checking;
    assert.equal(up.calls, 1);
    w.tick();
    assert.equal(up.calls, 1, 'not again before quietMs');
    activity = now;
    now += 31_000;
    up.value = false;
    w.tick();
    await w.checking;
    assert.equal(w.down, true);
    w.stop();
});

test('tcpProbe connects to a listening port and fails on a closed one', async () => {
    const server = net.createServer((s) => s.destroy()).listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const { port } = server.address();
    assert.equal((await tcpProbe({ host: '127.0.0.1', port }, 2000)).ok, true);
    server.close();
    await new Promise((r) => server.once('close', r));
    const closed = await tcpProbe({ host: '127.0.0.1', port }, 2000);
    assert.equal(closed.ok, false);
    assert.match(closed.error, /ECONNREFUSED|ETIMEDOUT|no connection/);
});
