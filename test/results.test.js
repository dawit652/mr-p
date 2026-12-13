import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FINISHED_PAGE, ResultsBook, SLICE_MS, finishedEndpoint, finishedQuery, readInterval } from '../results.js';

const PATH = '/api/sportsbook/finished-events';
const HOUR = 3_600_000;
// 12:00 UTC on 13 Dec 2026, a slice boundary
const NOON = Date.UTC(2026, 11, 13, 12);

/** A finished match as pissbett1 lists it. */
const match = (id, unixSec, { ft = [1, 0], ht = [0, 0], finalize = 1, ongoing = false, league = 7, home = `Home ${id}`, away = `Away ${id}` } = {}) => ({
    id, unix: unixSec, sport: { id: 50, name: 'Football' }, league: { id: league, name: `League ${league}` }, country: { id: 3, name: 'Mockland' },
    team1: { id: 10_000 + id, name: home }, team2: { id: 20_000 + id, name: away },
    data: { score: { FT: ft, HT: ht, M1: [], M2: [] }, finalize, ongoing },
});

/** A fake finished-events: newest kickoff first, paged by 100, `count` for the range. `mutate(page)` runs before each answer. */
function fakeSite(events, { mutate = () => {} } = {}) {
    const calls = [];
    const fetchJson = async (endpoint) => {
        const q = finishedQuery(endpoint, PATH);
        calls.push(q);
        mutate(calls.length);
        const all = events.filter((e) => e.unix >= q.from && e.unix <= q.to).sort((a, b) => b.unix - a.unix || b.id - a.id);
        return { events: all.slice(q.offset, q.offset + Math.min(q.limit, FINISHED_PAGE)), count: all.length };
    };
    return { fetchJson, calls };
}

function book(clock, extra = {}) {
    return new ResultsBook({ sports: [50], keepMs: 24 * HOUR, hotMs: 120_000, staleMs: 10 * 60_000, path: PATH, now: () => clock.now, ...extra });
}

test('a slice is read whole: every page until the count, newest first as the site pages', async () => {
    const clock = { now: NOON + 30 * 60_000 };
    const b = book(clock);
    const slice = b.window().find((s) => s.start === NOON - SLICE_MS);
    const events = Array.from({ length: 250 }, (_, i) => match(i + 1, (slice.start / 1000) + i * 20));
    const site = fakeSite(events);
    const out = await b.readSlice(slice, site.fetchJson);
    assert.deepEqual(out, { ok: true, count: 250, seen: 250, pages: 3, unconfirmed: 0 });
    assert.deepEqual(site.calls.map((c) => c.offset), [0, 100, 200]);
    assert.equal(site.calls[0].to, slice.end / 1000 - 1, 'the next slice starts at its end');
    assert.equal(b.results.size, 250);
    assert.equal(finishedEndpoint(PATH, { sportId: 50, from: 1.9, to: 5, offset: 100 }), `${PATH}?sportId=50&from=1&to=5&limit=100&offset=100`);
});

test('a list that grows or shrinks while it is paged is read again, and a skipped match is found then', async () => {
    const clock = { now: NOON + 30 * 60_000 };
    const b = book(clock);
    const slice = b.window().find((s) => s.start === NOON - SLICE_MS);
    const base = slice.start / 1000;
    const events = Array.from({ length: 150 }, (_, i) => match(i + 1, base + i * 30));
    // A match is withdrawn after the first page: everything after it moves up one place, so one is skipped.
    const shrinking = fakeSite(events, { mutate: (n) => { if (n === 2) events.splice(events.findIndex((e) => e.id === 150), 1); } });
    let out = await b.readSlice(slice, shrinking.fetchJson);
    assert.equal(out.ok, false, 'the count changed while paging');
    assert.match(slice.error, /changed while it was paged \(150 then 149/);
    assert.equal(b.dueAt(slice), clock.now + b.retryMs, 'read again soon');
    // A match that ends while paging: it is inserted, everything moves down one place (a match comes twice).
    events.push(match(999, base + 4_000));
    const growing = fakeSite(events, { mutate: (n) => { if (n === 2) events.push(match(1000, base + 5_000)); } });
    out = await b.readSlice(slice, growing.fetchJson);
    assert.equal(out.ok, false);
    out = await b.readSlice(slice, fakeSite(events).fetchJson);
    assert.equal(out.ok, true);
    assert.equal(out.seen, 151);
    for (const e of events) assert.ok(b.results.has(String(e.id)), `match ${e.id} is kept`);
});

test('a match no longer listed is withdrawn only after two complete reads without it, and comes back when listed again', async () => {
    const clock = { now: NOON + 30 * 60_000 };
    const b = book(clock);
    const slice = b.window().find((s) => s.start === NOON - SLICE_MS);
    const base = slice.start / 1000;
    const events = [match(1, base + 60), match(2, base + 120)];
    await b.readSlice(slice, fakeSite(events).fetchJson);
    const gone = events.pop();
    await b.readSlice(slice, fakeSite(events).fetchJson);
    assert.equal(b.results.get('2').withdrawn, false, 'one read without it: it may have moved to another kickoff');
    const seq = b.seq;
    await b.readSlice(slice, fakeSite(events).fetchJson);
    assert.equal(b.results.get('2').withdrawn, true);
    assert.equal(b.seq, seq + 1, 'readers see it again');
    assert.equal(b.read({ since: seq }).events[0].mrp.withdrawn, true);
    events.push(gone);
    await b.readSlice(slice, fakeSite(events).fetchJson);
    assert.equal(b.results.get('2').withdrawn, false);
});

test('corrections, confirmations and history: each change is a new seq; an unchanged read is none', async () => {
    const clock = { now: NOON };
    const b = book(clock);
    assert.equal(b.upsert(match(1, NOON / 1000 - 7200, { ft: [2, 1], finalize: 0 }), 50), true);
    const first = b.results.get('1');
    assert.equal(first.confirmedAt, null);
    clock.now += 60_000;
    assert.equal(b.upsert(match(1, NOON / 1000 - 7200, { ft: [2, 1], finalize: 0 }), 50), false, 'the same again changes nothing');
    assert.equal(first.seq, 1);
    clock.now += 60_000;
    assert.equal(b.upsert(match(1, NOON / 1000 - 7200, { ft: [2, 1], finalize: 1 }), 50), true, 'confirmed');
    assert.equal(first.corrections, 0, 'a confirmation of the same score is no correction');
    assert.equal(first.confirmedAt, clock.now);
    clock.now += 60_000;
    assert.equal(b.upsert(match(1, NOON / 1000 - 7200, { ft: [1, 2], ht: [0, 1], finalize: 1 }), 50), true, 'corrected');
    assert.equal(first.corrections, 1);
    assert.equal(first.scoreSince, clock.now);
    assert.equal(first.confirmedAt, NOON + 120_000, 'still confirmed since then');
    assert.deepEqual(first.history.map((h) => [h.FT, h.finalize]), [[[2, 1], 0], [[2, 1], 1], [[1, 2], 1]]);
    assert.equal(first.seq, 3);
    clock.now += 60_000;
    assert.equal(b.upsert(match(1, NOON / 1000 - 7200, { ft: [1, 2], ht: [0, 1], home: 'Home renamed' }), 50), true, 'a renamed team is shown again');
    assert.equal(first.corrections, 1, 'but is no correction');
    const shown = b.read().events[0];
    assert.equal(shown.team1.name, 'Home renamed');
    assert.equal(shown.mrp.confirmed, true);
    assert.equal(shown.mrp.corrections, 1);
});

test('the cursor: changes after `since`, oldest first, in pages; a `since` beyond the book is a reset', () => {
    const clock = { now: NOON };
    const b = book(clock);
    for (let i = 1; i <= 5; i++) b.upsert(match(i, NOON / 1000 - i * 600), 50);
    const p1 = b.read({ since: 0, limit: 2 });
    assert.deepEqual([p1.events.map((e) => e.id), p1.next, p1.more, p1.reset], [[1, 2], 2, true, false]);
    const p2 = b.read({ since: p1.next, limit: 10 });
    assert.deepEqual([p2.events.map((e) => e.id), p2.next, p2.more], [[3, 4, 5], 5, false]);
    b.upsert(match(2, NOON / 1000 - 1200, { ft: [3, 3] }), 50);
    assert.deepEqual(b.read({ since: p2.next }).events.map((e) => e.id), [2]);
    const lost = b.read({ since: 99 });
    assert.equal(lost.reset, true);
    assert.equal(lost.events.length, 5);
});

test('a covered range is answered as the site would: its events, newest first, paged, with the count', async () => {
    const clock = { now: NOON + 30 * 60_000 };
    const b = book(clock);
    const base = (NOON - 6 * HOUR) / 1000;
    const events = Array.from({ length: 180 }, (_, i) => match(i + 1, base + i * 120, { league: i % 2 ? 7 : 8 }));
    const url = (q) => new URL(`https://api.example${PATH}?${new URLSearchParams(q)}`);
    const q = { sportId: 50, from: base, to: NOON / 1000, limit: 100, offset: 0 };
    assert.equal(b.answer(url(q)), null, 'nothing read yet: the call goes upstream');
    for (let slice = b.next(); slice; slice = b.next()) await b.readSlice(slice, fakeSite(events).fetchJson);
    const page1 = b.answer(url(q));
    const page2 = b.answer(url({ ...q, offset: 100 }));
    assert.equal(page1.body.count, 180);
    assert.equal(page1.body.events.length, 100);
    assert.equal(page2.body.events.length, 80);
    assert.equal(page1.body.events[0].id, 180, 'newest kickoff first');
    assert.equal(page1.body.events[0].mrp, undefined, "the site's own events, as they are");
    assert.equal(b.answer(url({ ...q, limit: 500 })).body.events.length, 100, 'at most 100 a page, as the site');
    assert.equal(b.answer(url({ sportId: 50, from: base, to: NOON / 1000, leagueId: 8 })).body.count, 90);
    assert.equal(b.answer(url({ ...q, sportId: 62 })), null, 'a sport not collected goes upstream');
    assert.equal(b.answer(url({ ...q, locale: 'en' })), null, 'a parameter the book does not know goes upstream');
    assert.equal(b.answer(url({ sportId: 50, from: (NOON - 30 * HOUR) / 1000, to: base })), null, 'outside the kept window');
    // Behind schedule (the collector could not run): not fresh, only answered for a failed upstream call.
    clock.now += 20 * 60_000;
    assert.equal(b.answer(url(q)), null);
    assert.equal(b.answer(url(q), { stale: true }).fresh, false);
    assert.equal(finishedQuery(`${PATH}?sportId=50&from=1`, PATH), null, 'no range: the whole archive, which only the site has');
});

test('the schedule: the newest slices every refresh, older ones less often, overdue ones newest first', async () => {
    assert.equal(readInterval(-HOUR, false, 120_000), 120_000);
    assert.equal(readInterval(3 * HOUR, false, 120_000), 120_000);
    assert.equal(readInterval(6 * HOUR, false, 120_000), 600_000);
    assert.equal(readInterval(18 * HOUR, false, 120_000), 30 * 60_000);
    assert.equal(readInterval(18 * HOUR, true, 120_000), 600_000);
    assert.equal(readInterval(40 * HOUR, false, 120_000), 3 * HOUR);
    assert.equal(readInterval(40 * HOUR, true, 120_000), 30 * 60_000);

    const clock = { now: NOON + 30 * 60_000 };
    const b = book(clock);
    assert.equal(b.window().length, 13, '24 hours of 2-hour slices, and the one now running');
    const order = [];
    for (let slice = b.next(); slice; slice = b.next()) {
        order.push((slice.start - NOON) / HOUR);
        await b.readSlice(slice, fakeSite([]).fetchJson);
    }
    assert.deepEqual(order.slice(0, 3), [0, -2, -4], 'where matches end now first, newest first');
    assert.equal(order.length, 13);
    assert.equal(b.next(), null);
    clock.now += 120_000;
    assert.deepEqual([b.next()?.start, b.nextDueInMs()], [NOON, 0]);
});

test('a failed read is retried sooner and sooner after the network is back; stale only while nothing held it back', async () => {
    const clock = { now: NOON + 60_000 };
    const b = book(clock);
    const slice = b.next();
    const out = await b.readSlice(slice, async () => { throw new Error('net::ERR_INTERNET_DISCONNECTED'); });
    assert.deepEqual([out.ok, out.retryInMs], [false, 30_000]);
    await b.readSlice(slice, async () => { throw new Error('again'); });
    assert.equal(b.dueAt(slice) - clock.now, 60_000, 'doubling');
    b.retryNow();
    assert.equal(b.dueAt(slice), 0);
    assert.equal(b.snapshot({ enabled: true }).slices.failing.length, 1);

    assert.equal(b.stale(), false, 'not active yet');
    b.activate();
    clock.now += 11 * 60_000;
    assert.equal(b.stale(), true);
    b.hold(); // the collector could not run (gate, network): not its staleness
    assert.equal(b.stale(), false);
});

test('the book survives a restart: results, their seq and which slices were read', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mrp-results-'));
    const file = path.join(dir, 'results.json');
    const clock = { now: NOON + 30 * 60_000 };
    const b = book(clock, { file });
    const slice = b.next();
    await b.readSlice(slice, fakeSite([match(1, NOON / 1000 + 60), match(2, NOON / 1000 + 120, { finalize: 0 })]).fetchJson);
    assert.equal(b.save(), true);
    assert.equal(b.save(), false, 'nothing changed since');
    const again = book(clock, { file });
    assert.deepEqual(again.load(), { file, results: 2, slices: 1 });
    assert.equal(again.seq, 2);
    assert.equal(again.dueAt(again.slices.get(slice.key)), slice.readAt + 120_000, 'not read again before its time');
    assert.deepEqual(again.read({ since: 1 }).events.map((e) => e.id), [1], 'the site lists the newest first: match 2 came first');
    fs.writeFileSync(file, '{broken');
    assert.equal(book(clock, { file }).load(), null, 'a broken file is an empty book');
    fs.rmSync(dir, { recursive: true, force: true });
});
