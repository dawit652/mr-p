// Finished matches (RESULTS_* settings): every football result pissbett1 lists, collected by mr-p itself and kept in
// RESULTS_FILE, so none is missed and none is lost to a restart or a network outage. proxy.js runs the collector and
// serves the book at GET /api/results - and at /api/fetch?endpoint=/api/sportsbook/finished-events..., which readers
// already call, from the book whenever it covers the asked range (no upstream call, no paging cost).
//
// Why (13 Dec 2026): Nahubet paged pissbett1's finished-events through /api/fetch itself - one upstream call per 100
// matches, at most 20 pages a pass, newest kickoff first. On Saturday 12 Dec the site listed 786 finished matches
// between 09:00 and 20:00 UTC; with the earlier cap of 6 pages the oldest (Trinity Starlets, position 748) never got
// a result, and any one failed page - a network blip, a 403 spell - dropped the whole pass's results.
//
// How: the kept window (RESULTS_KEEP_HOURS back from now) is cut into SLICE_MS slices of kickoff time. Each slice is
// read whole - every page, until the site's `count` - and is complete only when as many different matches came as the
// site counts (a list that grows while it is paged shifts entries between pages). Slices are read again on a schedule
// by age: the slices where matches are ending now every RESULTS_REFRESH_SEC, older ones less often, a slice with
// unconfirmed scores more often than a settled one. A slice that was not read - an outage, a restart, a refused call -
// is overdue, and overdue slices are read first (the newest first), so the book catches up by itself.
//
// What a reader gets: pissbett1's own event objects, as the site sent them, with what mr-p saw of them under `mrp`:
// when each was first and last listed, when its score last changed (`scoreSince`) and was confirmed, how often its
// score was corrected, its last scores (`history`), and `withdrawn` when a complete read of its slice no longer lists
// it. A change to any of a match's result fields gives it a new `seq`, so readers that poll with `since` see it again.
import fs from 'node:fs';
import path from 'node:path';

/** pissbett1's finished-events answers at most this many matches a page (for any larger `limit`). */
export const FINISHED_PAGE = 100;
/** Kickoff time per slice: a busy Saturday's two hours are about 180 matches, two pages. */
export const SLICE_MS = 2 * 3_600_000;
/** Pages read for one slice at most (a slice beyond this many matches is left incomplete, and says so). */
export const MAX_PAGES_PER_SLICE = 30;
/** Score changes kept per match (`mrp.history`). */
const HISTORY_KEEP = 10;
const HOUR = 3_600_000;
const MIN = 60_000;

const iso = (ms) => (ms ? new Date(ms).toISOString() : null);
const int = (v) => (typeof v === 'number' && Number.isSafeInteger(v) ? v : null);
const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The finished-events endpoint (under TARGET_API_BASE) for kickoffs between two instants (Unix seconds), one page. */
export function finishedEndpoint(basePath, { sportId, from, to, offset = 0 }) {
    return `${basePath}?sportId=${sportId}&from=${Math.floor(from)}&to=${Math.floor(to)}&limit=${FINISHED_PAGE}&offset=${offset}`;
}

/** A finished match as the site lists it, readable enough to keep: an id, a kickoff and a sport. */
export function eventId(e) {
    if (!isObject(e)) return null;
    const id = int(e.id);
    return id !== null && int(e.unix) !== null ? id : null;
}

const scoreOf = (e) => (isObject(e?.data?.score) ? e.data.score : {});
/** Whether the site confirmed the score (`finalize` 1) and the match is not going on. */
export const isConfirmed = (e) => e?.data?.finalize === 1 && e?.data?.ongoing !== true && e?.data?.ongoing !== 1;

/** The fields that make a match's score: a change in them is a correction (or a confirmation). */
export function scoreKey(e) {
    const s = scoreOf(e);
    return JSON.stringify([s.FT ?? null, s.HT ?? null, e?.data?.finalize ?? null, e?.data?.ongoing ?? null]);
}

/** Every field a reader decides on: a change in any of them is shown again (new seq). */
export function resultKey(e) {
    const s = scoreOf(e);
    return JSON.stringify([
        s.FT ?? null, s.HT ?? null, s.M1 ?? null, s.M2 ?? null, e?.data?.finalize ?? null, e?.data?.ongoing ?? null, e?.unix ?? null,
        e?.team1?.id ?? null, e?.team1?.name ?? null, e?.team2?.id ?? null, e?.team2?.name ?? null, e?.league?.id ?? null, e?.league?.name ?? null,
    ]);
}

/**
 * How often a slice is read again, by how long ago it ended (`ageMs`, negative for the slice now running): where
 * matches end now (kickoff in the last 4 hours) every `hotMs`; up to 12 hours every 5 `hotMs` (10 min), where late
 * confirmations and corrections come; up to a day every 30 minutes (10 while it still has unconfirmed scores); older
 * every 3 hours (30 minutes with unconfirmed scores).
 */
export function readInterval(ageMs, unconfirmed, hotMs) {
    if (ageMs < 4 * HOUR) return hotMs;
    if (ageMs < 12 * HOUR) return 5 * hotMs;
    if (ageMs < 24 * HOUR) return unconfirmed ? 5 * hotMs : Math.max(5 * hotMs, 30 * MIN);
    return unconfirmed ? Math.max(5 * hotMs, 30 * MIN) : Math.max(5 * hotMs, 3 * HOUR);
}

export class ResultsBook {
    /**
     * sports: the sport ids collected (pissbett1's football is 50). keepMs: how far back (by kickoff) matches are read
     * and kept. hotMs: how often the newest slices are read (RESULTS_REFRESH_SEC). staleMs: no complete read of the
     * newest slices for this long while the collector could run - /health says degraded (0: never).
     */
    constructor({ sports, keepMs, hotMs, staleMs = 0, path: basePath, file = null, sliceMs = SLICE_MS, retryMs = 30_000,
        now = Date.now, logger = { info() {}, warn() {} } }) {
        Object.assign(this, { sports: [...sports], keepMs, hotMs, staleMs, basePath, file, sliceMs, retryMs, now, logger });
        this.results = new Map();  // String(id) -> { event, sportId, seq, key, scoreKey, firstSeenAt, lastSeenAt, ... }
        this.slices = new Map();   // `${sportId}:${startMs}` -> slice state
        this.seq = 0;              // number of the newest change
        this.dirty = false;
        this.savedAt = 0;
        this.activeSince = 0;      // when the collector first could run
        this.heldAt = 0;           // the last time it could not (gate closed, network down, no session)
        this.lastReadAt = 0;
        this.lastError = null;
        this.reads = 0;
        this.failedReads = 0;
        this.calls = 0;            // upstream calls made
    }

    // -- schedule ---------------------------------------------------------------------------------------------------

    /** The window's slices, oldest first, created as the clock moves on; slices that left the window are dropped. */
    window(now = this.now()) {
        const first = Math.floor((now - this.keepMs) / this.sliceMs) * this.sliceMs;
        const last = Math.floor(now / this.sliceMs) * this.sliceMs;
        const out = [];
        for (const sportId of this.sports) {
            for (let start = first; start <= last; start += this.sliceMs) {
                const key = `${sportId}:${start}`;
                let slice = this.slices.get(key);
                if (!slice) {
                    slice = { key, sportId, start, end: start + this.sliceMs, readAt: 0, ok: false, count: null, seen: 0, unconfirmed: 0,
                        pages: 0, failures: 0, retryAt: 0, error: null };
                    this.slices.set(key, slice);
                }
                out.push(slice);
            }
        }
        for (const [key, slice] of this.slices) {
            if (slice.end <= first) {
                this.slices.delete(key);
                this.dirty = true;
            }
        }
        return out;
    }

    interval(slice, now = this.now()) {
        return readInterval(now - slice.end, slice.unconfirmed > 0, this.hotMs);
    }

    /** When `slice` should be read next: never read, or after a failure its retry, else its last complete read + its interval. */
    dueAt(slice, now = this.now()) {
        if (slice.failures) return slice.retryAt;
        if (!slice.readAt) return 0;
        return slice.readAt + (slice.ok ? this.interval(slice, now) : this.retryMs);
    }

    /**
     * The slice to read now, or null: of those due, the newest of the slices where matches end now (they decide
     * settlement), then the one overdue longest - so after an outage the newest come back first and the rest follow.
     */
    next(now = this.now()) {
        let best = null;
        let bestRank = null;
        for (const slice of this.window(now)) {
            const due = this.dueAt(slice, now);
            if (due > now) continue;
            const hot = now - slice.end < 4 * HOUR;
            const rank = hot ? [0, -slice.start] : [1, due];
            if (!best || rank[0] < bestRank[0] || (rank[0] === bestRank[0] && rank[1] < bestRank[1])) {
                best = slice;
                bestRank = rank;
            }
        }
        return best;
    }

    /** Milliseconds until a slice is due (0: one is due now). */
    nextDueInMs(now = this.now()) {
        let soonest = Infinity;
        for (const slice of this.window(now)) soonest = Math.min(soonest, this.dueAt(slice, now));
        return Math.max(0, soonest - now);
    }

    /** After the network came back: slices waiting out a failure are read again at once. */
    retryNow() {
        for (const slice of this.slices.values()) if (slice.failures) slice.retryAt = 0;
    }

    activate() {
        if (!this.activeSince) this.activeSince = this.now();
    }

    hold() {
        this.heldAt = this.now();
    }

    // -- reading --------------------------------------------------------------------------------------------------

    /**
     * Reads `slice` whole through `fetchJson(endpoint)` (the site's answer, parsed): every page until the site's count.
     * Each page's matches go into the book as they come. Complete when as many different matches came as the site
     * counts; then a match the book has in this slice that the site no longer lists is marked withdrawn. Never
     * throws: a failure is kept on the slice (retried after retryMs, doubling up to its interval) and returned.
     */
    async readSlice(slice, fetchJson) {
        const from = Math.floor(slice.start / 1000);
        const to = Math.floor(slice.end / 1000) - 1; // the next slice starts at `end`
        const ids = new Set();
        let count = null;
        let firstCount; // a count that changed while paging: entries moved between pages, one may have been skipped
        let pages = 0;
        let unconfirmed = 0;
        try {
            for (let offset = 0; ; offset += FINISHED_PAGE) {
                if (pages >= MAX_PAGES_PER_SLICE) break;
                pages++;
                this.calls++;
                const body = await fetchJson(finishedEndpoint(this.basePath, { sportId: slice.sportId, from, to, offset }));
                if (!isObject(body) || !Array.isArray(body.events)) throw new Error('the answer is not a list of finished matches');
                const at = this.now();
                for (const e of body.events) {
                    if (eventId(e) === null || (int(e.sport?.id) !== null && e.sport.id !== slice.sportId)) continue;
                    if (!ids.has(e.id)) {
                        ids.add(e.id);
                        if (!isConfirmed(e)) unconfirmed++;
                    }
                    this.upsert(e, slice.sportId, at);
                }
                count = int(body.count) ?? (body.events.length < FINISHED_PAGE ? offset + body.events.length : null);
                if (firstCount === undefined) firstCount = count;
                if (!body.events.length || (count !== null && offset + FINISHED_PAGE >= count)) break;
            }
        } catch (err) {
            return this.failed(slice, err);
        }
        const now = this.now();
        const ok = count !== null && count === firstCount && ids.size >= count;
        if (ok) this.withdrawMissing(slice, ids, now);
        Object.assign(slice, { readAt: now, ok, count, seen: ids.size, unconfirmed, pages, failures: 0, retryAt: 0,
            error: ok ? null : count !== firstCount ? `the list changed while it was paged (${firstCount} then ${count} matches)`
                : `${ids.size} of ${count ?? '?'} matches came${pages >= MAX_PAGES_PER_SLICE ? ` (more than ${MAX_PAGES_PER_SLICE} pages)` : ''}` });
        this.reads++;
        this.lastReadAt = now;
        this.dirty = true;
        return { ok, count, seen: ids.size, pages, unconfirmed };
    }

    failed(slice, err) {
        const now = this.now();
        slice.failures++;
        slice.error = String(err?.message ?? err).slice(0, 300);
        slice.retryAt = now + Math.min(this.retryMs * 2 ** (slice.failures - 1), this.interval(slice, now));
        this.failedReads++;
        this.lastError = { at: now, slice: iso(slice.start), message: slice.error };
        this.dirty = true;
        return { ok: false, error: slice.error, retryInMs: slice.retryAt - now };
    }

    /** One finished match as the site lists it (from the collector or a reader's own /api/fetch call). Returns whether it changed. */
    upsert(e, sportId, at = this.now()) {
        const id = eventId(e);
        if (id === null) return false;
        const key = resultKey(e);
        const sk = scoreKey(e);
        const confirmed = isConfirmed(e);
        const known = this.results.get(String(id));
        if (!known) {
            const r = {
                event: e, sportId: int(e.sport?.id) ?? sportId, seq: 0, key, scoreKey: sk, firstSeenAt: at, lastSeenAt: at, updatedAt: at,
                scoreSince: at, confirmedAt: confirmed ? at : null, corrections: 0, withdrawn: false, history: [historyEntry(e, at)],
            };
            this.results.set(String(id), r);
            this.change(r, at);
            return true;
        }
        known.lastSeenAt = at;
        known.missingReads = 0;
        known.event = e;
        let changed = known.key !== key || known.withdrawn;
        known.withdrawn = false;
        if (known.scoreKey !== sk) {
            // A score that was there and is now another (not a confirmation of the same one): a correction.
            const [ft, ht] = JSON.parse(known.scoreKey);
            const s = scoreOf(e);
            if (ft !== null && (JSON.stringify(ft) !== JSON.stringify(s.FT ?? null) || JSON.stringify(ht) !== JSON.stringify(s.HT ?? null))) {
                known.corrections++;
            }
            known.scoreKey = sk;
            known.scoreSince = at;
            known.confirmedAt = confirmed ? (known.confirmedAt ?? at) : null;
            known.history.push(historyEntry(e, at));
            if (known.history.length > HISTORY_KEEP) known.history.splice(0, known.history.length - HISTORY_KEEP);
            changed = true;
        }
        known.key = key;
        if (changed) this.change(known, at);
        return changed;
    }

    /**
     * A match the book has in `slice` that a complete read did not list: after two such reads in a row the site no longer
     * lists it - withdrawn (one alone may be a match that moved to another kickoff, read in its new slice soon).
     */
    withdrawMissing(slice, ids, at) {
        const from = slice.start / 1000;
        const to = slice.end / 1000;
        for (const r of this.results.values()) {
            const unix = r.event.unix;
            if (r.sportId !== slice.sportId || unix < from || unix >= to) continue;
            if (ids.has(r.event.id)) {
                r.missingReads = 0;
                continue;
            }
            r.missingReads = (r.missingReads ?? 0) + 1;
            this.dirty = true;
            if (r.withdrawn || r.missingReads < 2) continue;
            r.withdrawn = true;
            this.change(r, at);
        }
    }

    change(r, at) {
        r.seq = ++this.seq;
        r.updatedAt = at;
        this.dirty = true;
    }

    // -- answers ----------------------------------------------------------------------------------------------------

    /** A kept match as readers get it: the site's event with what mr-p saw of it under `mrp`. */
    shown(r, { meta = true } = {}) {
        if (!meta) return r.event;
        return {
            ...r.event,
            mrp: {
                seq: r.seq, confirmed: isConfirmed(r.event), withdrawn: r.withdrawn, firstSeenAt: iso(r.firstSeenAt), lastSeenAt: iso(r.lastSeenAt),
                updatedAt: iso(r.updatedAt), scoreSince: iso(r.scoreSince), confirmedAt: iso(r.confirmedAt), corrections: r.corrections,
                history: r.history,
            },
        };
    }

    /**
     * Matches that changed after `since` (a `next` of an earlier answer; 0 for all kept), oldest change first, at most
     * `limit`: { next, reset, more, events }. `reset`: `since` is beyond anything this book numbered (its file was
     * lost) - every kept match follows. Withdrawn matches come too (mrp.withdrawn), so readers can drop them.
     */
    read({ since = 0, limit = 1000, sportId = null } = {}) {
        this.prune();
        const reset = since > this.seq;
        const from = reset ? 0 : since;
        const changed = [...this.results.values()]
            .filter((r) => r.seq > from && (sportId === null || r.sportId === sportId))
            .sort((a, b) => a.seq - b.seq);
        const page = changed.slice(0, limit);
        const more = changed.length > page.length;
        return { next: more ? page[page.length - 1].seq : this.seq, reset, more, events: page.map((r) => this.shown(r)) };
    }

    /** Kept matches with a kickoff between `from` and `to` (Unix seconds, both included), newest kickoff first. */
    inRange({ sportId, from, to, countryId = null, leagueId = null, withdrawn = false }) {
        return [...this.results.values()]
            .filter((r) => r.sportId === sportId && r.event.unix >= from && r.event.unix <= to && (withdrawn || !r.withdrawn)
                && (countryId === null || r.event.country?.id === countryId) && (leagueId === null || r.event.league?.id === leagueId))
            .sort((a, b) => b.event.unix - a.event.unix || b.event.id - a.event.id);
    }

    /**
     * Whether the book covers kickoffs `from`..`to` (Unix seconds) of `sportId`: every slice there read completely, and
     * `fresh` while none of them is more than twice its interval (and a minute) behind its schedule.
     */
    coverage({ sportId, from, to, now = this.now() }) {
        if (!this.sports.includes(sportId)) return { covered: false, fresh: false, why: `sport ${sportId} is not collected (RESULTS_SPORTS)` };
        const fromMs = from * 1000;
        const toMs = Math.min(to * 1000, now);
        if (fromMs < now - this.keepMs || fromMs > toMs + 1000) return { covered: false, fresh: false, why: 'outside the kept window' };
        let fresh = true;
        let oldestReadAt = Infinity;
        for (const slice of this.window(now)) {
            if (slice.sportId !== sportId || slice.end <= fromMs || slice.start > toMs) continue;
            if (!slice.readAt || !slice.ok) return { covered: false, fresh: false, why: `the slice from ${iso(slice.start)} has not been read completely` };
            oldestReadAt = Math.min(oldestReadAt, slice.readAt);
            if (now - slice.readAt > 2 * this.interval(slice, now) + MIN) fresh = false;
        }
        return { covered: true, fresh, readAt: Number.isFinite(oldestReadAt) ? iso(oldestReadAt) : null };
    }

    /**
     * The site's own finished-events answer for one page of a query it understands - { events, count } with the site's
     * events as they are - when the book covers the query's range; null when it does not (the call then goes upstream).
     * `stale: true` accepts a covered range that fell behind its schedule (upstream failed).
     */
    answer(query, { stale = false, now = this.now() } = {}) {
        const q = finishedQuery(query, this.basePath);
        if (!q) return null;
        const cover = this.coverage({ sportId: q.sportId, from: q.from, to: q.to, now });
        if (!cover.covered || (!cover.fresh && !stale)) return null;
        const all = this.inRange(q);
        const limit = Math.min(q.limit, FINISHED_PAGE);
        return { body: { events: all.slice(q.offset, q.offset + limit).map((r) => r.event), count: all.length }, fresh: cover.fresh, readAt: cover.readAt };
    }

    // -- health -----------------------------------------------------------------------------------------------------

    /** No complete read of the newest slices for staleMs, since the collector became active and nothing held it back. */
    stale(now = this.now()) {
        if (!this.staleMs || !this.activeSince) return false;
        const hot = this.window(now).filter((s) => now - s.end < 4 * HOUR && s.start <= now);
        const lastOk = Math.min(...hot.map((s) => (s.ok ? s.readAt : 0)));
        return now - Math.max(lastOk, this.activeSince, this.heldAt) > this.staleMs;
    }

    snapshot({ enabled }) {
        const now = this.now();
        const slices = enabled ? this.window(now) : [];
        const kept = [...this.results.values()];
        const hot = slices.filter((s) => now - s.end < 4 * HOUR && s.start <= now);
        const hotReadAt = hot.length && hot.every((s) => s.ok) ? Math.min(...hot.map((s) => s.readAt)) : 0;
        return {
            enabled,
            state: !enabled ? 'off' : !this.activeSince ? 'waiting' : this.stale(now) ? 'stale' : slices.some((s) => !s.ok || s.failures) ? 'catching up' : 'ok',
            sports: this.sports,
            keepHours: this.keepMs / HOUR,
            refreshSec: this.hotMs / 1000,
            results: kept.filter((r) => !r.withdrawn).length,
            confirmed: kept.filter((r) => !r.withdrawn && isConfirmed(r.event)).length,
            unconfirmed: kept.filter((r) => !r.withdrawn && !isConfirmed(r.event)).length,
            corrected: kept.filter((r) => r.corrections > 0).length,
            withdrawn: kept.filter((r) => r.withdrawn).length,
            lastSeq: this.seq,
            slices: {
                total: slices.length,
                complete: slices.filter((s) => s.ok).length,
                neverRead: slices.filter((s) => !s.readAt && !s.failures).length,
                incomplete: slices.filter((s) => s.readAt && !s.ok).map((s) => ({ from: iso(s.start), error: s.error })),
                failing: slices.filter((s) => s.failures).map((s) => ({ from: iso(s.start), failures: s.failures, error: s.error })),
                overdue: slices.filter((s) => s.readAt && s.ok && this.dueAt(s, now) < now - MIN).length,
            },
            newestReadSecAgo: hotReadAt ? Math.round((now - hotReadAt) / 1000) : null,
            lastReadAt: iso(this.lastReadAt),
            nextInSec: enabled ? Math.ceil(this.nextDueInMs(now) / 1000) : null,
            reads: this.reads,
            failedReads: this.failedReads,
            upstreamCalls: this.calls,
            lastError: this.lastError && { ...this.lastError, at: iso(this.lastError.at) },
            file: this.file,
            savedAt: iso(this.savedAt),
        };
    }

    // -- file -------------------------------------------------------------------------------------------------------

    /** Matches whose kickoff left the window (and a slice more) are dropped. */
    prune(now = this.now()) {
        const cutoff = (now - this.keepMs - this.sliceMs) / 1000;
        for (const [id, r] of this.results) {
            if (r.event.unix < cutoff) {
                this.results.delete(id);
                this.dirty = true;
            }
        }
    }

    /** Reads RESULTS_FILE. Never throws: a missing or broken file means an empty book (readers then get reset: true). */
    load() {
        if (!this.file) return null;
        let data;
        try {
            data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
        } catch (err) {
            if (err.code !== 'ENOENT') this.logger.warn(`[results] ignoring ${this.file}: ${err.message}`);
            return null;
        }
        if (!Array.isArray(data?.results) || !Array.isArray(data.slices)) {
            this.logger.warn(`[results] ignoring ${this.file}: unexpected format`);
            return null;
        }
        for (const r of data.results) {
            if (eventId(r?.event) === null || int(r.seq) === null || !this.sports.includes(r.sportId)) continue;
            this.results.set(String(r.event.id), r);
        }
        for (const s of data.slices) {
            if (typeof s?.key === 'string' && this.sports.includes(s.sportId) && int(s.start) !== null && s.end - s.start === this.sliceMs) {
                this.slices.set(s.key, s);
            }
        }
        this.seq = Math.max(int(data.seq) ?? 0, 0, ...[...this.results.values()].map((r) => r.seq));
        this.prune();
        this.window();
        this.dirty = false;
        return { file: this.file, results: this.results.size, slices: [...this.slices.values()].filter((s) => s.ok).length };
    }

    /** Writes RESULTS_FILE when something changed (or `force`), through a temporary file so a crash never leaves half a file. */
    save({ force = false } = {}) {
        if (!this.file || (!this.dirty && !force)) return false;
        this.prune();
        const at = this.now();
        const body = JSON.stringify({ version: 1, savedAt: iso(at), seq: this.seq, slices: [...this.slices.values()], results: [...this.results.values()] });
        fs.mkdirSync(path.dirname(this.file), { recursive: true });
        const tmp = `${this.file}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, body);
        fs.renameSync(tmp, this.file);
        this.dirty = false;
        this.savedAt = at;
        return true;
    }
}

function historyEntry(e, at) {
    const s = scoreOf(e);
    return { at: iso(at), FT: s.FT ?? null, HT: s.HT ?? null, finalize: e?.data?.finalize ?? null };
}

/**
 * A finished-events query the book can answer as the site would: { sportId, from, to, limit, offset, countryId,
 * leagueId } from a URL (or its search params) on RESULTS_PATH, or null - another path, a parameter the book does not
 * know, no range, or a value that is not a whole number.
 */
export function finishedQuery(url, basePath) {
    const u = typeof url === 'string' ? new URL(url, 'http://x') : url;
    if (u.pathname !== basePath && !u.pathname.endsWith(basePath)) return null;
    const known = ['sportId', 'from', 'to', 'limit', 'offset', 'countryId', 'leagueId'];
    const q = {};
    for (const [name, value] of u.searchParams) {
        if (!known.includes(name) || name in q || !/^\d{1,12}$/.test(value)) return null;
        q[name] = Number(value);
    }
    if (q.sportId === undefined || q.from === undefined || q.to === undefined) return null;
    return { sportId: q.sportId, from: q.from, to: q.to, limit: q.limit ?? 50, offset: q.offset ?? 0, countryId: q.countryId ?? null, leagueId: q.leagueId ?? null };
}
