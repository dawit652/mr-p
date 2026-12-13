// Network outages (NET_* settings): notice that this server lost its connection, stop spending work on it meanwhile,
// and catch up the moment it is back - rather than waiting out backoffs that grew while it was down.
//
// Before (13 Dec 2026): with the network down every session rebuild failed and backed off (2 s doubling to 2 min,
// replacing Chrome from the second failure on), every API call failed until the circuit opened (30 s doubling to
// 5 min), and the feed retried up to every 2 minutes. When the network came back, nothing tried again before those
// waits ran out: minutes of outage after an outage of seconds, and a Chrome relaunched every 2 minutes for nothing.
//
// How: errors that look like the network (Chrome's net::ERR_INTERNET_DISCONNECTED, ERR_NAME_NOT_RESOLVED,
// "Failed to fetch", Node's ENOTFOUND, ...) and quiet - no socket message or successful call for NET_CHECK_SEC - only
// make it suspect. A probe decides: a TCP connection to the target's hosts (port 443), no HTTP request, so the site
// sees nothing. Two failed probes in a row: down. While down it probes every NET_PROBE_SEC; the first that connects
// is the network back, and proxy.js catches up at once (onUp).
import net from 'node:net';

/** Messages of errors that may be the network (or may be the site): a probe decides. */
export const NETWORK_ERROR = /ERR_(INTERNET_DISCONNECTED|NAME_NOT_RESOLVED|NAME_RESOLUTION_FAILED|NETWORK_CHANGED|NETWORK_ACCESS_DENIED|ADDRESS_UNREACHABLE|CONNECTION_(REFUSED|RESET|CLOSED|FAILED|TIMED_OUT|ABORTED)|TIMED_OUT|PROXY_CONNECTION_FAILED)|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ENETDOWN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|Failed to fetch|NetworkError|Navigation timeout/i;

const iso = (ms) => (ms ? new Date(ms).toISOString() : null);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The hosts to probe, from URLs: { host, port } each once (443 for https/wss, 80 for http/ws unless given). */
export function probeTargets(urls) {
    const seen = new Map();
    for (const value of urls) {
        if (!value) continue;
        let u;
        try { u = new URL(value); } catch { continue; }
        const port = Number(u.port) || (u.protocol === 'https:' || u.protocol === 'wss:' ? 443 : 80);
        seen.set(`${u.hostname}:${port}`, { host: u.hostname, port });
    }
    return [...seen.values()];
}

/** One TCP connection to host:port, closed at once: { ok, ms, error }. Never throws. */
export function tcpProbe({ host, port }, timeoutMs) {
    return new Promise((resolve) => {
        const t0 = Date.now();
        const socket = net.connect({ host, port });
        const done = (ok, error = null) => {
            socket.destroy();
            resolve({ ok, ms: Date.now() - t0, error });
        };
        socket.setTimeout(timeoutMs, () => done(false, `no connection to ${host}:${port} within ${timeoutMs}ms`));
        socket.once('connect', () => done(true));
        socket.once('error', (err) => done(false, `${host}:${port}: ${err.code || err.message}`));
    });
}

export class NetworkWatch {
    /**
     * hosts: [{ host, port }] (probeTargets). One that connects is enough. probeEveryMs: while down, how often to probe.
     * quietMs: with no activity (activity(): the epoch ms of the last sign of a working connection) for this long, probe
     * even without an error (0: only on errors). onDown(), onUp(downMs): called when the state changes.
     */
    constructor({ hosts, timeoutMs = 5_000, probeEveryMs = 5_000, quietMs = 30_000, confirmGapMs = 1_000, probe = tcpProbe,
        activity = () => 0, onDown = () => {}, onUp = () => {}, now = Date.now, logger = { info() {}, warn() {} } }) {
        Object.assign(this, { hosts, timeoutMs, probeEveryMs, quietMs, confirmGapMs, probe, activity, onDown, onUp, now, logger });
        this.state = 'up';
        this.since = now();
        this.checking = null;   // the running check, shared
        this.lastProbeAt = 0;
        this.lastProbe = null;  // { ok, ms, error, host }
        this.lastOkAt = 0;      // last probe or report that the connection works
        this.outages = 0;
        this.lastOutage = null; // { from, to, sec, reason }
        this.reason = null;     // why it is down
        this.timer = null;
        this.stopped = false;
    }

    get down() {
        return this.state === 'down';
    }

    /** Something worked over the network (an upstream answer): no probe needed for a while. */
    ok() {
        this.lastOkAt = this.now();
    }

    /** An error that may be the network: probe unless a probe just ran (or runs). Resolves to whether it is down. */
    suspect(reason) {
        if (this.stopped || this.hosts.length === 0) return Promise.resolve(false);
        if (this.down) return Promise.resolve(true);
        if (this.checking) return this.checking;
        if (this.now() - this.lastProbeAt < 3_000 && this.lastProbe?.ok) return Promise.resolve(false);
        return this.check(reason);
    }

    /** Probes every host at once; up when one connects. */
    async probeOnce() {
        this.lastProbeAt = this.now();
        const results = await Promise.all(this.hosts.map(async (h) => ({ ...(await this.probe(h, this.timeoutMs)), host: `${h.host}:${h.port}` })));
        const good = results.find((r) => r.ok);
        this.lastProbe = good ?? results[0] ?? null;
        if (good) this.lastOkAt = this.now();
        return Boolean(good);
    }

    /** Up: two failed probes (confirmGapMs apart) make it down. Down: one probe that connects makes it up. */
    check(reason = 'check') {
        this.checking ??= (async () => {
            try {
                if (await this.probeOnce()) return this.markUp();
                if (!this.down) {
                    await sleep(this.confirmGapMs);
                    if (this.stopped) return false;
                    if (await this.probeOnce()) return false;
                    this.markDown(reason);
                }
                return true;
            } catch (err) {
                this.logger.warn(`[network] probe failed: ${err.message}`);
                return this.down;
            } finally {
                this.checking = null;
            }
        })();
        return this.checking;
    }

    markDown(reason) {
        if (this.down) return;
        this.state = 'down';
        this.since = this.now();
        this.outages++;
        this.reason = String(reason).slice(0, 200);
        this.logger.warn(`[network] DOWN: ${this.hosts.map((h) => `${h.host}:${h.port}`).join(', ')} unreachable (${this.lastProbe?.error ?? 'no answer'}; `
            + `after: ${this.reason}) - pausing upstream work, probing every ${this.probeEveryMs / 1000}s`);
        try { this.onDown(); } catch (err) { this.logger.warn(`[network] onDown failed: ${err.message}`); }
        this.loop();
    }

    markUp() {
        if (!this.down) return false;
        const now = this.now();
        const downMs = now - this.since;
        this.lastOutage = { from: iso(this.since), to: iso(now), sec: Math.round(downMs / 1000), reason: this.reason };
        this.state = 'up';
        this.since = now;
        this.reason = null;
        this.logger.info(`[network] back after ${Math.round(downMs / 1000)}s (${this.lastProbe?.host} answered in ${this.lastProbe?.ms}ms) - catching up now`);
        try { this.onUp(downMs); } catch (err) { this.logger.warn(`[network] onUp failed: ${err.message}`); }
        return false;
    }

    /** While down: a probe every probeEveryMs until one connects. */
    loop() {
        clearTimeout(this.timer);
        if (this.stopped || !this.down) return;
        this.timer = setTimeout(async () => {
            await this.check('still down');
            this.loop();
        }, this.probeEveryMs);
        this.timer.unref?.();
    }

    /** Up but quiet for quietMs (no socket message, no answer): probe, so a lost connection is noticed without an error. */
    tick() {
        if (this.stopped || this.down || !this.quietMs || this.checking) return;
        const lastSign = Math.max(this.lastOkAt, this.activity() || 0);
        if (this.now() - lastSign >= this.quietMs && this.now() - this.lastProbeAt >= this.quietMs) this.check('no network activity').catch(() => {});
    }

    stop() {
        this.stopped = true;
        clearTimeout(this.timer);
    }

    snapshot() {
        const now = this.now();
        return {
            state: this.state,
            sinceSec: Math.round((now - this.since) / 1000),
            reason: this.reason,
            hosts: this.hosts.map((h) => `${h.host}:${h.port}`),
            lastProbeAt: iso(this.lastProbeAt),
            lastProbe: this.lastProbe,
            outages: this.outages,
            lastOutage: this.lastOutage,
        };
    }
}
