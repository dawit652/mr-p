// The sports feed (FEED_* settings): every upcoming match of FEED_SPORTS - for pissbett1, every football match it
// lists - in one snapshot, asked for again every FEED_REFRESH_SEC. proxy.js runs it on the session page in use.
//
// Why (pissbett1, 11 Dec 2026): its pages get their matches over a WebSocket (wss://sp.pissbett1.com/uws-player),
// each page asking for its own list - the home page its top events (48 matches), the today page today's, the
// upcoming page the soonest 100 of 1,200 - and a list's prices are a snapshot taken when it is asked for: the site
// pushes none afterwards. Recording what pages ask for (TARGET_HOME_PATH, TARGET_THEN_PATHS) gave Nahubet 155
// matches in 60 leagues, renewed only by reloading the page. The today page's request, subscribeToSports, takes any
// time range: asked for the next 30 days it answered every football match the site lists - 1,136 in 188 leagues,
// the site's own count - in one message of 4.2 MB (0.3 MB on the wire), in under a second.
//
// How: each refresh opens a socket of its own inside the session page - the page's origin, cookies and Chrome, as a
// second tab would - to the address the page's own socket uses, waits for the menu the site sends every new socket,
// asks for the list the way the today page does, and closes the socket once answered. A new socket every time: a
// socket answers a list only once (asked again, it sends just what it has not sent yet - nothing), and the menu it
// brings keeps every league and country name next to each snapshot. The answer is recorded like any other socket
// message, so GET /api/ws/messages serves it as the site sent it (action subscribeToSports, the today page's shape).

const iso = (ms) => (ms ? new Date(ms).toISOString() : null);

/** The market codes pissbett1's own pages ask for (football: match result, totals, both teams score, handicaps, double chance). */
export const SITE_MARKETS = Object.freeze(['1x2', 'OU', 'BTS', 'AH', 'DC']);

/** The message a pissbett1 socket starts with - { menu, sports, countries, leagues, wsUuid } - which no answer has. */
export function isSiteMenu(value) {
    return Boolean(value) && typeof value === 'object' && value.action === undefined && value.menu !== undefined && Array.isArray(value.sports);
}

/**
 * The subscribeToSports request for every match of `sports` from now to `days` ahead, as the site's today page words
 * it (only its time range is wider): { requestId, text, from, to }. `requestId` comes back in the answer.
 */
export function sportsRequest({ sports, markets = SITE_MARKETS, days, nowMs = Date.now() }) {
    const from = Math.floor(nowMs / 1000);
    const to = from + Math.round(days * 86_400);
    const requestId = `filter-sports-[${sports.join(',')}]-${from}-${to}-undefined--${nowMs}`;
    const payload = { sports: sports.map((id) => ({ id, type: 1, codes: [...markets] })), from, to };
    return { requestId, from, to, text: JSON.stringify({ action: 'subscribeToSports', payload, requestId }) };
}

/** Counts of one answer, for the log and /health: { matches, withMarkets, leagues, countries, teams, live, ... }. */
export function summarizeSnapshot(value) {
    const events = Array.isArray(value?.events) ? value.events : [];
    const leagues = new Set();
    const countries = new Set();
    let withMarkets = 0;
    let live = 0;
    let first = Infinity;
    let last = -Infinity;
    for (const e of events) {
        if (!e || typeof e !== 'object') continue;
        if (e.league?.id !== undefined) leagues.add(e.league.id);
        if (e.country?.id !== undefined) countries.add(e.country.id);
        if (Array.isArray(e.markets) && e.markets.length) withMarkets++;
        if (e.isLive === 1 || e.isLive === true) live++;
        const start = Number(e.startDate);
        if (Number.isFinite(start) && start > 0) {
            first = Math.min(first, start);
            last = Math.max(last, start);
        }
    }
    return {
        matches: events.length,
        withMarkets,
        leagues: leagues.size,
        countries: countries.size,
        teams: Array.isArray(value?.teams) ? value.teams.length : 0,
        live,
        firstKickoff: Number.isFinite(first) ? iso(first * 1000) : null,
        lastKickoff: Number.isFinite(last) ? iso(last * 1000) : null,
        serverSentAt: Number.isFinite(value?.serverSentAt) ? iso(value.serverSentAt) : null,
    };
}

/**
 * Runs inside the session page (Puppeteer sends its source): a socket like the page's own, which asks its question
 * once the site's first message (the menu) is in, and closes itself after `maxMs` in any case. Returns the socket,
 * so proxy.js can close it as soon as the answer is recorded. Self-contained: it must not use anything around it.
 */
export function openFeedSocket(url, request, maxMs) {
    const ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    let asked = false;
    const timer = setTimeout(() => ws.close(), maxMs);
    ws.addEventListener('message', () => {
        if (asked) return;
        asked = true;
        ws.send(request);
    });
    ws.addEventListener('close', () => clearTimeout(timer));
    return ws;
}

/**
 * When the feed asks next and whether it is healthy - one per process, as the feed runs on one session page at a time.
 * After a failure it asks again sooner (15 s, doubling up to FEED_REFRESH_SEC). It is `stale` - /health says degraded -
 * once no snapshot came for `staleMs` (at least two refresh periods) since it became active (proxy.js: the first live
 * session, or the site's menu) and nothing held it back (the 403/429 gate, no session).
 */
export class FeedState {
    constructor({ refreshMs, timeoutMs, staleMs, retryMs = 15_000, now = Date.now }) {
        Object.assign(this, { refreshMs, timeoutMs, retryMs, now });
        this.staleMs = staleMs > 0 ? Math.max(staleMs, 2 * refreshMs + timeoutMs) : 0;
        this.activeSince = 0;  // when it was first expected to work (activate)
        this.heldAt = 0;       // the last time it could not run (gate closed, no session)
        this.nextAt = 0;
        this.lastAttemptAt = 0;
        this.lastOkAt = 0;
        this.failures = 0;     // in a row
        this.lastError = null;
        this.last = null;      // the last snapshot's counts
        this.snapshots = 0;
        this.failed = 0;
    }

    activate() {
        if (!this.activeSince) this.activeSince = this.now();
    }

    hold() {
        this.heldAt = this.now();
    }

    started() {
        this.lastAttemptAt = this.now();
    }

    /** A snapshot came: the next one in refreshMs. */
    succeeded(counts) {
        const now = this.now();
        Object.assign(this, { lastOkAt: now, failures: 0, lastError: null, last: { ...counts, at: iso(now) }, nextAt: now + this.refreshMs });
        this.snapshots++;
    }

    /** No snapshot: the next try sooner than a refresh. Returns the wait (ms). */
    fail(message) {
        const now = this.now();
        this.failures++;
        this.failed++;
        this.lastError = { at: iso(now), message: String(message).slice(0, 300) };
        const waitMs = Math.min(this.refreshMs, this.retryMs * 2 ** (this.failures - 1));
        this.nextAt = now + waitMs;
        return waitMs;
    }

    stale() {
        if (!this.staleMs || !this.activeSince) return false;
        return this.now() - Math.max(this.lastOkAt, this.activeSince, this.heldAt) > this.staleMs;
    }

    snapshot({ enabled, settings }) {
        const now = this.now();
        const state = !enabled ? 'off' : !this.activeSince ? 'waiting' : this.stale() ? 'stale' : this.failures ? 'retrying' : this.lastOkAt ? 'ok' : 'starting';
        return {
            state,
            ...settings,
            lastOkAt: iso(this.lastOkAt),
            lastOkSecAgo: this.lastOkAt ? Math.round((now - this.lastOkAt) / 1000) : null,
            lastAttemptAt: iso(this.lastAttemptAt),
            nextInSec: enabled && this.activeSince ? Math.max(0, Math.ceil((this.nextAt - now) / 1000)) : null,
            failuresInARow: this.failures,
            lastError: this.lastError,
            snapshots: this.snapshots,
            failed: this.failed,
            last: this.last,
            staleAfterSec: this.staleMs ? Math.round(this.staleMs / 1000) : null,
        };
    }
}
