# Running mr-hulu1 on a server

`start.js` runs `proxy.js` and restarts it if it crashes or stops responding. The files here make
the operating system start `start.js` at boot and restart it if it ever stops, so the proxy comes
back by itself after a server restart.

Settings go in `proxy.env` in the project folder (copy `proxy.env.example`). Logs are written to
`logs/proxy-<port>.log`; saved cookies to `.proxy-state/cookies.json`.

By default the proxy only listens on `127.0.0.1`, which is right when the programs using it run on
the same server. To reach it from other machines, set `HOST=0.0.0.0` **and** `PROXY_TOKEN` (the
proxy refuses to start exposed without a token), and limit the port with the server's firewall.

## Linux (systemd)

1. Install Node.js 20 or newer and Google Chrome (`google-chrome-stable`).
2. Copy the project to `/opt/mr-hulu1` and install dependencies (the system Chrome is used, so
   Puppeteer's own download can be skipped):

   ```bash
   cd /opt/mr-hulu1 && PUPPETEER_SKIP_DOWNLOAD=1 npm install --omit=dev
   ```

3. Create the service user and give it the folder:

   ```bash
   sudo useradd --system --home-dir /opt/mr-hulu1 --shell /usr/sbin/nologin mrhulu1
   sudo chown -R mrhulu1: /opt/mr-hulu1
   ```

4. Create `/opt/mr-hulu1/proxy.env` containing at least `CHROME_PATH=/usr/bin/google-chrome-stable`.
5. Install and start the service:

   ```bash
   sudo cp deploy/mr-hulu1.service /etc/systemd/system/
   sudo systemctl daemon-reload && sudo systemctl enable --now mr-hulu1
   ```

6. Check it: `systemctl status mr-hulu1`, `curl -s 127.0.0.1:8080/health`, `journalctl -u mr-hulu1 -f`.

Stop: `sudo systemctl stop mr-hulu1`. Don't start at boot: `sudo systemctl disable mr-hulu1`.

## Windows

1. Install Node.js 20 or newer and Google Chrome.
2. Copy the project to a folder such as `C:\mr-hulu1` and run `npm install` in it.
3. Optional: create `proxy.env` (e.g. `CHROME_PATH=...` if Chrome is installed elsewhere).
4. In an elevated PowerShell in the project folder:

   ```powershell
   powershell -ExecutionPolicy Bypass -File deploy\install-windows-task.ps1
   ```

   This registers the scheduled task `mr-hulu1`: it runs `node start.js` as SYSTEM at every boot,
   with no login needed, and retries every 5 minutes if it is ever not running.

5. Check it: `Invoke-RestMethod http://127.0.0.1:8080/health`, and `logs\proxy-8080.log`.

Pause: `Disable-ScheduledTask mr-hulu1; Stop-ScheduledTask mr-hulu1`.
Remove: `Unregister-ScheduledTask mr-hulu1 -Confirm:$false`.

## After a reboot

`GET /health` shows `"status": "ready"` once the session is warm (usually within a minute; faster
when `cookies.json` still holds a valid Cloudflare clearance). Until then requests wait for it or
get `503` with `Retry-After`. If the target site is unreachable at boot, the proxy keeps retrying on
its own with backoff.

## Changing target

Three settings in `proxy.env` say which site the proxy serves. Restart after changing them.

| Setting | Default | What it is |
|---|---|---|
| `TARGET_ORIGIN` | `https://pissbett1.com` | The site: scheme and host, no path. `/fetch?url=` only accepts URLs on it. |
| `TARGET_HOME_PATH` | `/en/home` | The page every session loads (warmup and refreshes): `TARGET_ORIGIN` + `TARGET_HOME_PATH`. |
| `TARGET_API_BASE` | `TARGET_ORIGIN` | `/api/fetch?endpoint=/path` calls `TARGET_API_BASE` + `/path`. Set it when the API is on another host or under a fixed path (e.g. `https://pissbett1.com/api`); endpoints can't leave it. |

When the target changes, comment out the previous site's `CACHE_SPORTS_PREFIX` in `proxy.env` until
step 3 below: a prefix that belonged to the old site could match an unrelated path on the new one.

`WARMUP_URL` and `API_ORIGIN` from earlier versions stop the proxy at startup with a message naming
their replacement - delete them from `proxy.env`. Saved cookies of the previous site are not put back
(the log says so); `cookies.json` holds the new site's after the first warmup.

**1. Find the endpoint.** One page load, like a session warmup, straight from this server (the proxy
can keep running):

```bash
node scripts/discover.js            # or: node test.js --discover
```

It lists every XHR/fetch answer of the home page that is JSON and larger than 20 KB - path, method,
size and top-level shape (array length or object keys) - largest first, and prints a ready-made
`curl` line for the first one. `--path /sports` loads another page of the site instead; `--min-kb 0`
lists every JSON answer, small ones included; `--wait-ms 20000` waits longer for data the page loads
late. When nothing JSON shows up, its notes say whether the page gets its data another way (React
Server Components data, or embedded in the HTML). Only GET endpoints under `TARGET_API_BASE` can be
served. It also lists the page's WebSockets - how many messages each received, their size, the shape
of the largest, and what the page sent on it (its requests, such as pissbett1's `subscribeTo...`
actions): a site that pushes its data over a socket shows up there, and `GET /api/ws/messages` serves it
(below). If pissbett1 changes how its pages ask (the sports feed's `feed.lastError` would show it), the
requests listed there are where to start.

**2. Try it through the proxy** with that `curl` line, or with the end-to-end checks:

```bash
node test.js "/api/<path>?<query>"
```

The proxy passes the endpoint's JSON through as it is; parsing it is up to the caller.

**3. Give it a cache rule** in `proxy.env`, then restart:

```ini
CACHE_SPORTS_PREFIX=/api/<path>             # the start of the endpoint's path, without the ?query
CACHE_SPORTS_TTL_MS=10000                   # reuse a response this long
CACHE_SPORTS_STALE_MS=120000                # and serve it this much longer while upstream fails (X-Cache: STALE)
```

The prefix is compared with the `?endpoint=` path without its query string, so `?locale=` and
`?device=` variants all fall under the rule (each variant is still cached separately). `GET /health`
lists the active rules under `cache.rules`, and a repeated call answers `X-Cache: HIT`. Endpoints
without a rule are never cached; rules for more endpoints go in `CACHE_RULES` in `proxy.js`.

### Data over a WebSocket: GET /api/ws/messages

Some sites push their data over a WebSocket instead of answering API calls. The session page (the one
on `TARGET_ORIGIN` + `TARGET_HOME_PATH`) keeps its sockets open like any visitor's browser, and the
proxy records what they receive - through Chrome's DevTools, so nothing is injected into the page and
nothing is sent on the sockets. Messages come through as the site sent them: JSON as `data`, other text
as `text`, binary that isn't compressed text as `base64`; gzip/zlib payloads are decompressed first
(also after a short flag byte, as pissbett1 sends them).

```bash
curl -s "127.0.0.1:8080/api/ws/messages"                            # everything kept so far, oldest first
curl -s "127.0.0.1:8080/api/ws/messages?since=57&session=3"         # only what came after #57 of session 3
```

```json
{ "route": "direct", "sessionId": 3, "reset": false, "oldest": 1, "next": 61, "gap": false, "more": false,
  "messages": [ { "seq": 58, "at": "2026-12-10T18:02:11.000Z", "socket": "wss://sp.pissbett1.com/uws-player", "data": { ... } },
                { "seq": 59, "at": "...", "socket": "...", "event": "closed" } ] }
```

- Poll with the answer's `next` as `since=` and its `sessionId` as `session=`. The first messages after a
  socket's `opened` entry are usually the full data; later ones are changes to merge into it - merging
  is up to the caller, as with `/api/fetch`.
- `reset: true`: the session page was rebuilt (every `SESSION_MAX_AGE_MIN`, after a challenge or a
  crash, on `POST /session/refresh`), so its sockets started over: drop what you built and start again
  from these messages.
- `gap: true`: messages after your `since` were dropped to stay within `WS_BUFFER_MB` (20 MB per session
  page by default) - what you rebuild is incomplete until the next session. Raise `WS_BUFFER_MB` or poll
  more often.
- `more: true`: there is more right now (`limit=`, default 1000, at most 10000 entries or about 8 MB per
  answer); ask again with `next`.
- `socket=<part of the address>` keeps only one socket's entries. Socket addresses never include their
  query string, which may carry tokens.
- A `closed` entry followed by `opened` on the same session: the site's page reconnected its socket by
  itself and usually receives its full data again - treat what follows as fresh.
- If the sockets that brought data go quiet for `WS_STALE_SEC` (120 s; 0 turns this off) - dropped
  without reconnecting, or the page stuck - the watchdog rebuilds the session, so readers get
  `reset: true` and fresh data instead of old data forever. Until then `GET /health` answers
  `"status": "degraded"` with `session.websocket.stale: true`; `session.websocket.lastActivityAt` shows
  when the last message came.
- Besides the sports feed's own snapshots (below), only what the session page subscribes to is recorded:
  to capture another page's data, point `TARGET_HOME_PATH` at that page, or list it in `TARGET_THEN_PATHS`
  (comma-separated): after the home page the session moves on to each one inside the site, as a visitor
  does (the page's own link, else the app's router), waits `TARGET_THEN_WAIT_SEC` (8) on each and stays
  on the last; every page's subscription is recorded. Some pages subscribe only when reached this way
  (pissbett1's `/en/sport/pre-match/upcoming`, by its link on `/en/sport/pre-match`). pissbett1 (11 Dec
  2026): `PAGE_VIEWPORT=1366x768` (at Chrome's 800x600 the site's phone layout redirects these pages)
  and `TARGET_THEN_PATHS=/en/sport/pre-match/today/50,/en/sport/pre-match,/en/sport/pre-match/upcoming`
  recorded today's football (86 matches, 50 leagues) and the soonest 100 matches (57 leagues) besides
  the home page's top events (48 matches, 5 leagues) - the sports feed now brings all of them and the
  rest, so leave `TARGET_THEN_PATHS` out with it. Reading this endpoint makes no upstream call (except a
  session warmup when there is none), so pacing, backoff and the cache don't apply to it. `GET /health`
  shows the open sockets and message counts under `session.websocket`.

### Every match: the sports feed (FEED_*)

pissbett1's pages each ask its socket for one list - the home page its top events, the today page today's
matches, the upcoming page the soonest 100 - and a list's prices are a snapshot taken when it is asked for:
the site pushes no price changes afterwards. Recording the pages alone gives part of the site, renewed only
by loading a page again. The sports feed asks the same socket for everything, the way the site's own today
page asks for one day: `subscribeToSports` for football from now to 30 days ahead. Measured on 11 Dec 2026:
one answer with every football match the site lists - **1,136 matches in 188 leagues**, the site's own count -
4.2 MB (0.3 MB on the wire) in under a second, where the pages gave 155 matches in 60 leagues.

- Every `FEED_REFRESH_SEC` (120) the session page opens a socket of its own to the address its own socket
  uses - the page's origin, cookies and Chrome, as a second tab would - waits for the menu the site sends
  every new socket, sends the request, and closes the socket once the answer is in. A new socket each time:
  asked twice, a socket only sends what it has not sent yet (nothing), and the menu that comes with it keeps
  every league and country name next to each snapshot.
- Both are recorded like the page's own messages: `GET /api/ws/messages` serves the menu and the answer -
  `{ action: "subscribeToSports", requestId, events, teams, serverReceivedAt, serverSentAt }`, the shape of
  the today page's answer. A reader that keeps each list's latest snapshot (Nahubet's) gets every match with
  no change: each snapshot replaces the last, and its `serverSentAt` says when its prices held.
- A new session page takes its first snapshot before it goes live, so readers told `reset: true` find every
  match in the new session's first messages.
- The feed asks at the address of the page's socket that sent the site's menu (`{ menu, sports, countries,
  leagues }`). A page whose socket sends no menu - the site's protocol changed - gets `feed.lastError` saying
  so, and `degraded` once that lasts `FEED_STALE_MIN`, rather than a silently smaller board. For a target
  other than pissbett1, set `FEED_SPORTS=off`.
- Nothing is asked while the 403/429 gate is closed, and a socket the site refuses (HTTP 403/429 on its
  handshake) closes the gate like a refused API call.
- A refresh with no answer within `FEED_TIMEOUT_SEC` (30), or with no matches, is tried again after 15 s,
  doubling up to `FEED_REFRESH_SEC`. With no snapshot for `FEED_STALE_MIN` (10; at least two refresh
  periods), `GET /health` answers `degraded` with `feed.state: "stale"`; the pages' own lists keep coming.

| Setting | Default | What it is |
|---|---|---|
| `FEED_SPORTS` | `50` | Sport ids, comma-separated (the menu's `sports`: football is 50); `off` turns the feed off |
| `FEED_DAYS` | `30` | How far ahead, in days (1-90) |
| `FEED_REFRESH_SEC` | `120` | A new snapshot this often (5-3600) |
| `FEED_MARKETS` | `1x2,OU,BTS,AH,DC` | Market codes asked for: the site's own football list (other sports use other codes) |
| `FEED_TIMEOUT_SEC` | `30` | How long one answer may take |
| `FEED_STALE_MIN` | `10` | No snapshot for this long: `degraded` (0: never) |
| `FEED_SOCKET_URL` | | Ask on this `wss://` address instead of the one the session page's own socket uses |

`GET /health` shows it under `feed`: `state` (`ok`, `starting`, `retrying`, `stale`, `waiting` for the first
live session, `off`), `pageSpeaksIt` (the session page's socket sent the menu), `last` (`matches`, `leagues`,
`countries`, `teams`, `firstKickoff`, `lastKickoff`,
`serverSentAt`, `mb`, `ms`), `lastOkSecAgo`, `nextInSec`, `failuresInARow`, `lastError`, `snapshots` and
`failed`; `/metrics` too. The log has one line per snapshot, e.g.
`[feed] #1 refresh: 1149 matches in 189 leagues (3.99 MB) in 1327ms` (live, 11 Dec 2026). Nahubet's reader
(`adapters/pissbett.ts`, unchanged) folded that run's messages into 1,149 matches in 189 leagues, every one
named and priced.

What it costs the site: one page load per session (`SESSION_MAX_AGE_MIN`, 60) and one short socket every
two minutes, where fresh prices used to take a page load every 10 minutes (`SESSION_MAX_AGE_MIN=10`). With
the feed on, a server set up that way should drop `SESSION_MAX_AGE_MIN=10` and `TARGET_THEN_PATHS`
(`PAGE_VIEWPORT` can stay), then restart. `WS_BUFFER_MB` (20) holds about four snapshots: a reader more than
about eight minutes behind gets `gap: true` and catches up with the next whole snapshot.

### pissbett1.com's endpoints

Checked on 2026-12-10 against the live site, through the proxy. The site is a single-page app, not
Next.js, and pissbett1.com itself has no `/api/` routes: its data comes from subdomains - matches and
odds from `sp.pissbett1.com` over a WebSocket, match results from `api.pissbett1.com`. Its page never
goes network-idle (it keeps connections open), so sessions wait for the document and then at most 10 s.

Settings: `TARGET_HOME_PATH=/en/home` (the default) and `TARGET_API_BASE=https://api.pissbett1.com`.

| Data | How to get it |
|---|---|
| Every upcoming football match with odds, every league | `GET /api/ws/messages` - the sports feed's `subscribeToSports` answer, renewed every 2 minutes ("Every match: the sports feed" above) |
| Upcoming matches with odds (the home page's top events) | `GET /api/ws/messages` - the home page's socket `wss://sp.pissbett1.com/uws-player` |
| Sports, countries and leagues (ids and names) | `GET /api/ws/messages` - the first message of every socket |
| Match results: finished matches with scores | `GET /api/fetch?endpoint=/api/sportsbook/finished-events?sportId=50&from=...&to=...&limit=50&offset=0` |

**Matches and odds** - the socket's messages, in order:

- `{ menu, sports, countries, leagues, wsUuid }`: the menu - `sports`, `countries` and `leagues`, each
  with `id` and `name` (29, 101 and 521 of them on 10 Dec).
- `{ action: "subscribeToTopEvents", events, teams, total, hasMore, ... }`: the home page's top events
  (48 of 77 football matches on 10 Dec). Each event has `id`, `startDate` (Unix seconds), `isLive`,
  `sport.id`, `country.id`, `league.id`, `team1.id`, `team2.id` and `markets`. Names are not in the
  event: look `team1.id` / `team2.id` up in `teams` of the same message, `league.id` / `country.id` in
  the menu message. In `markets`, the match result is `code: "1x2"` with
  `prices: [{ code: "1", rate: 7.36 }, { code: "2", rate: 1.47 }, { code: "X", rate: 4.84 }]`.
- `{ action: "update", ... }`: changes to merge (menu counts, teams, leagues, events), and
  `{ action: "ping" }` heartbeats every few seconds.

The home page itself subscribes to its top events only; the sports feed asks the socket for every match.
Its request and answer, and what the pages ask (checked 11 Dec 2026):

- the page asks with `{ action, payload, requestId }` and the answer echoes `requestId`: the home page
  `subscribeToTopEvents` (`payload.sports: [{ id: 50, codes, limit: 48 }]`; `sports: []` unsubscribes), the
  upcoming page `subscribeToUpcomingEvents` (`{ sportId: 50, limit: 100, codes }`: `total` 1,200, `hasMore`),
  the today page `subscribeToSports` (`{ sports: [{ id: 50, type: 1, codes }], from, to }`, Unix seconds) and
  `getPrematchMenuByDate` (`{ start, unix }`: counts per sport, country and league - the site's own count);
- `subscribeToSports` answers every match between `from` and `to`, without paging; the feed sends it with
  `from` now and `to` 30 days ahead, as `requestId` `filter-sports-[50]-<from>-<to>-undefined--<ms>` (the
  today page's form);
- a socket answers a list once: the same request again on it answers `events: []`.

`sp.pissbett1.com`'s own JSON endpoints (`/api/player/menu-structure`,
`/api/player/markets-template?sportId=`) are out of reach with this `TARGET_API_BASE` (`/api/fetch` serves one
API host); the socket brings the menu anyway.

**Match results** - `/api/sportsbook/finished-events` on `api.pissbett1.com`, what the site's
results page (`/en/sport/results?tab=finished`) loads:

- `sportId` (required): `50` is Football; other ids in the menu's `sports`.
- `from`, `to`: Unix seconds - the site's date picker sends day boundaries in local time. Without them
  it answers the whole archive, newest first.
- `countryId`, `leagueId`: optional filters.
- `limit` (the site uses 50) and `offset` page through `count`, the total in the answer.

The answer is `{ events: [...], count }`. Each event has `team1` / `team2` (`{ id, name }`), `league`,
`country` and `sport` (`{ id, name }`), `unix` (kickoff) and `data.score`: `FT` and `HT` as
`[home, away]`, `M1` / `M2` the minutes each team scored; `data.ongoing` and `data.finalize` say
whether it is over. Related: `/api/sportsbook/finished-events/countries?sportId=50` (countries with
results) and `/api/sportsbook/leagues?sportId=50&limit=100&offset=0`. Football results of 9 December
(Addis Ababa time, UTC+3) - URL-encode the whole `?endpoint=` value:

```bash
curl -s "127.0.0.1:8080/api/fetch?endpoint=%2Fapi%2Fsportsbook%2Ffinished-events%3FsportId%3D50%26from%3D1796763600%26to%3D1796849999%26limit%3D50%26offset%3D0"
```

mr-p collects these itself (below): an `/api/fetch` of this endpoint for a range it covers is answered
from what it kept, without an upstream call. For other ranges a cache rule still spares the site
repeated calls:

```ini
CACHE_SPORTS_PREFIX=/api/sportsbook/finished-events
CACHE_SPORTS_TTL_MS=60000
CACHE_SPORTS_STALE_MS=3600000
```

### Finished matches: GET /api/results (RESULTS_*)

Readers used to page `finished-events` through `/api/fetch` themselves: one upstream call per 100
matches, newest kickoff first, so a busy Saturday (786 finished between 09:00 and 20:00 UTC on 12 Dec
2026) outgrew a reader's page cap and its oldest matches never got a result - and one failed page (a
network blip, a refusal) lost the whole pass. Now mr-p reads them, keeps them and serves them:

- **Every match, checked.** The last `RESULTS_KEEP_HOURS` (72) of kickoffs are cut into 2-hour slices.
  A slice is read whole - every page, until the site's `count` - and counts as complete only when as
  many different matches came as the site counts and the count did not change while it was paged (a
  match that ends, or is withdrawn, mid-read moves entries between pages): otherwise it is read again
  30 s later. Each page's matches are kept as they come.
- **Read again on a schedule by age:** kickoffs in the last 4 hours (where matches end) every
  `RESULTS_REFRESH_SEC` (120 s); up to 12 hours every 10 minutes (late confirmations and corrections);
  up to a day every 30 minutes (10 while a slice has unconfirmed scores); older every 3 hours (30
  minutes with unconfirmed scores). At most `RESULTS_CALLS_PER_MIN` (12) upstream calls a minute, the
  newest slices first: after a restart or an outage the missed slices are caught up within minutes,
  without a burst. Nothing is asked while the 403/429 gate is closed, the circuit is open or the
  network is down - those count as held, not as failures.
- **Kept on disk** in `RESULTS_FILE` (`.proxy-state/results.json`, written every 30 s when something
  changed and on shutdown, through a temporary file): a restart loses nothing, and the results answer
  at once, before the first upstream call.
- **Accurate:** each match is the site's own event as it sent it, with what mr-p saw of it under
  `mrp`: `confirmed` (`finalize` 1 and not ongoing), `firstSeenAt`, `lastSeenAt`, `scoreSince` (when
  the score last changed: how long it has stood), `confirmedAt`, `corrections` (a score replaced by
  another, not a confirmation of the same one), `history` (its last 10 scores) and `withdrawn` (two
  complete reads of its slice in a row no longer list it - one alone may be a match moved to another
  kickoff). A change to any field a reader decides on - the scores, goal minutes, `finalize`,
  `ongoing`, kickoff, team or league names - gives the match a new `seq`.

```bash
curl -s "127.0.0.1:8080/api/results"                                # every kept match, oldest change first
curl -s "127.0.0.1:8080/api/results?since=1234"                      # what came or changed after #1234
curl -s "127.0.0.1:8080/api/results?from=1797120000&to=1797206399"   # kickoffs in a range, newest first
```

- Cursor answers: `{ next, reset, more, events }` - pass `next` back as `since`; `more: true`: ask again
  at once; `reset: true`: the results file was lost, every kept match follows. `limit=` 1-5000 (1000).
- Range answers: `{ count, events, coverage: { covered, fresh, readAt } }` - `covered: false` means a
  slice there has not been read completely yet (absent is then not "not finished").
- Both carry `state` (`ok`, `catching up`, `stale`, `waiting`) and `network` (`up` / `down`).
- **`/api/fetch?endpoint=/api/sportsbook/finished-events?sportId=50&from=&to=&limit=&offset=`**
  (`RESULTS_SERVE_FETCH`, on): when every slice of the range was read completely and none is more
  than twice its interval behind, the answer comes from the book in the site's shape - `{ events,
  count }`, newest kickoff first, at most 100 a page, `countryId` / `leagueId` filters - with
  `X-Cache: STORE`, `Age` and `X-Results-Read-At`. Otherwise the call goes upstream as before (and its
  matches go into the book too); when upstream fails, the book answers anyway (`X-Cache: STALE`).
  `&fresh=1` always goes upstream. A parameter the book does not know goes upstream.
- `GET /health` shows them under `results`: `state`, counts (`results`, `confirmed`, `unconfirmed`,
  `corrected`, `withdrawn`), `slices` (`total`, `complete`, `neverRead`, `incomplete`, `failing`,
  `overdue`), `newestReadSecAgo`, `nextInSec`, `upstreamCalls`, `lastError`; `degraded` once the newest
  slices have had no complete read for `RESULTS_STALE_MIN` (10) while nothing held the collector back.
  The log has a line per slice that brought something new or changed
  (`[results] 2026-12-13T16h +2h: 154 finished (11 unconfirmed), 3 new or changed, 2 page(s) in 812ms`)
  and a WARN for each one that failed or came incomplete.

What it costs the site: about one call a minute on a busy day (the newest slices every 2 minutes,
older ones rarely), where readers paging every 2 minutes made up to 20 - and their calls are now
answered from the book. `RESULTS_SPORTS=off` turns it off (`/api/results` answers 404).

### Previous target: narobet.bet's endpoints

Kept for switching back (`TARGET_ORIGIN=https://narobet.bet`, `TARGET_HOME_PATH=/home`,
`CACHE_SPORTS_PREFIX=/api/sports/fixtures`, `FEED_SPORTS=off` - the sports feed speaks pissbett1's protocol). Found with discovery on 2026-12-10. Scheduled matches and match results come from the same endpoint,
picked by `status`; both answer `{ fixtures: [...], pagination: { page, limit, total, totalPages } }`,
and every fixture has `homeTeam`, `awayTeam`, `league`, `status`, `kickoffAt`, `homeScore`,
`awayScore`, `minute` and `odds` (scores are `null` until kickoff).

| Data | `?endpoint=` value |
|---|---|
| Scheduled matches | `/api/sports/fixtures?status=SCHEDULED&limit=500&date=2026-12-10&sportSlug=football` |
| Match results | `/api/sports/fixtures?status=FINISHED&limit=500&date=2026-12-09&sportSlug=football` |
| Matches in play | `/api/sports/live` (no cache rule: every call goes upstream) |

`CACHE_SPORTS_PREFIX=/api/sports/fixtures` covers both lists, every day and sport. `date` is a
calendar day in local time, not UTC: at 23:13 UTC on 9 December the site asked for 2026-12-10.
URL-encode the whole `?endpoint=` value (`encodeURIComponent`) - unencoded, everything after its first
`&` is read as a parameter of the proxy's own and never reaches narobet.bet:

```bash
curl -s "127.0.0.1:8080/api/fetch?endpoint=%2Fapi%2Fsports%2Ffixtures%3Fstatus%3DFINISHED%26limit%3D500%26date%3D2026-12-09%26sportSlug%3Dfootball"
```

---

# Operational playbook

The examples use `curl`. In Windows PowerShell type `curl.exe` (plain `curl` is a different command
there). If `PROXY_TOKEN` is set, add `-H "X-Proxy-Token: <token>"` to every call.

## Endpoints

| Endpoint | What it tells you / does |
|---|---|
| `GET /api/fetch?endpoint=/path` | The target's JSON API: `TARGET_API_BASE` + `/path` (cached by rule, `&fresh=1` skips the cache) |
| `GET /api/ws/messages?since=<next>&session=<sessionId>` | What the session page's WebSockets received ("Data over a WebSocket" above) |
| `GET /api/results?since=<next>` | Every finished match mr-p collected, with what it saw of each ("Finished matches" above) |
| `GET /api/observed` | The XHR/fetch calls the site made while loading, with the `?endpoint=` value of each |
| `GET /health` | Overall `status`: `ready`, `degraded` (lasting trouble only: the 10-minute pause after refusals in a row, the circuit opening a second time, proxies all benched, the WebSocket feed silent for `WS_STALE_SEC`, no sports-feed snapshot for `FEED_STALE_MIN` - see `feed` -, the newest results not read for `RESULTS_STALE_MIN` - see `results` -, or this server's network down - see `network`), `warming`, `down`. A single 403/429 (gate closed 1-3 min, cached data served meanwhile) stays `ready` - see `upstream.backoff` |
| `GET /metrics` | Per-endpoint counters, upstream latency, 403/429 rate, pacing, backoff, circuit breaker |
| `GET /session/status` | Cloudflare clearance present / expiry, last verified, session age, backoff state |
| `GET /health/proxies` | Every proxy: status, failures, bench time left, its session |
| `POST /health/proxies/<host:port>/unbench` | Put a benched proxy back into rotation (`all` for every one) |
| `POST /health/proxies/reload` | Re-read `proxies.txt` without a restart |
| `POST /session/refresh` | Rebuild the session now (see below) |

`POST` endpoints change state, so they need the header `X-Proxy-Admin: 1`. Without it they answer
`403` - which also stops a web page open on the server from triggering them.

## Proxy modes

Set `PROXY_MODE` in `proxy.env` and restart:

- `direct` (default): calls leave from this server; `proxies.txt` is not read.
- `pool`: the first healthy proxy in `proxies.txt` carries everything; the next one takes over while it is benched.
- `round-robin`: healthy proxies take turns.
- `random`: a random healthy proxy for each call.

Each proxy gets its own browser session and cookies (a Cloudflare clearance only works from the IP
that earned it). A proxy is **benched** after `PROXY_FAIL_THRESHOLD` (3) failures in a row -
connection or proxy errors, timeouts - for `PROXY_BENCH_MINUTES` (10). After that it gets one more
call; success puts it back, failure benches it again. When every proxy is benched, calls go
**direct** from this server and responses carry `X-Proxy: fallback` (otherwise `X-Proxy` names the
proxy used). `/health` shows `degraded` while that lasts.

403 and 429 answers are **not** proxy failures and never switch proxy: they mean the site is
pushing back, and every route backs off together (below).

## How to add a proxy

1. Add a line to `proxies.txt` (format in `proxies.example.txt`):
   `http://user:password@host:port` - http or https only, special characters in the password URL-encoded.
2. First time: set `PROXY_MODE=pool` (or `round-robin` / `random`) in `proxy.env` and restart the service.
   Later additions don't need a restart:

   ```bash
   curl -s -X POST -H "X-Proxy-Admin: 1" 127.0.0.1:8080/health/proxies/reload
   ```

   The answer lists what was added, removed or changed, and any line it couldn't read.
3. Check `GET /health/proxies`: the new `host:port` should show `"status": "healthy"` and, after its
   first use, a warm `session`. A bad line or wrong password shows up as failures with `lastError`.

To remove a proxy, delete its line and reload. Its session closes; its saved cookies stay in `cookies.json`.

## How to unbench a proxy

When a proxy was benched for a reason you have fixed (provider outage, wrong password):

```bash
curl -s -X POST -H "X-Proxy-Admin: 1" 127.0.0.1:8080/health/proxies/203.0.113.10:8000/unbench
curl -s -X POST -H "X-Proxy-Admin: 1" 127.0.0.1:8080/health/proxies/all/unbench
```

Ids are `host:port`, exactly as `GET /health/proxies` lists them. If the proxy still fails, it is
benched again after `PROXY_FAIL_THRESHOLD` failures - unbenching never hides a real problem for long.

## How to force a session refresh

```bash
curl -s -X POST -H "X-Proxy-Admin: 1" 127.0.0.1:8080/session/refresh                       # the route in use
curl -s -X POST -H "X-Proxy-Admin: 1" "127.0.0.1:8080/session/refresh?route=all"           # every route with a session
curl -s -X POST -H "X-Proxy-Admin: 1" "127.0.0.1:8080/session/refresh?route=203.0.113.10:8000"
curl -s -X POST -H "X-Proxy-Admin: 1" "127.0.0.1:8080/session/refresh?resetBackoff=1"      # also lift a 403/429 pause
```

A refresh loads the target's home page (`TARGET_ORIGIN` + `TARGET_HOME_PATH`) in a new page (that
is traffic to the site) and swaps it in when it is ready; requests keep using the old page until
then. If the new page fails - the site refuses it (403/429), or Chrome had to be replaced - the old
page keeps serving (its WebSocket feed too) and the refresh is tried again later. Sessions also
refresh on their own: every `SESSION_MAX_AGE_MIN`, when the clearance cookie expires, when the
WebSocket feed goes silent, and when the watchdog finds a page stuck - never while the 403/429 gate
is closed.
Only use `resetBackoff=1` after changing something (e.g. a new proxy or a slower pace) - otherwise
the next calls are likely blocked again and the pause starts over.

## How to read /metrics

```bash
curl -s 127.0.0.1:8080/metrics
```

- `totals` and `endpoints["/api/..."]` - per endpoint (by upstream path, without the query string):
  - `requests`: calls to `/api/fetch` for that path.
  - `cacheHits` / `cacheMisses` / `coalesced` / `staleServed`: how they were answered. A high
    `staleServed` means clients are getting old data - see `backoff` and `circuitBreaker`.
  - `upstreamCalls`, `upstream200`, `upstream4xx` (by code, e.g. `{"403": 2, "404": 1}`),
    `upstream5xx`, `upstreamErrors` (network/proxy), `upstreamTimeouts`.
  - `latencyMs`: upstream call time, not counting pacing waits - `avg` over all calls, `p50`/`p95` over the most recent 500.
  - `breakerTrips`: how often failures on this path opened the circuit.
- `blockRate`: share of 403/429 among upstream answers over the last `BLOCK_WARN_WINDOW_MIN`
  minutes. Above `BLOCK_WARN_PCT` (with at least `BLOCK_WARN_MIN_SAMPLES` answers) the log gets
  `WARN [telemetry] upstream 403/429 rate is ...` - the first sign that access is degrading.
- `backoff`: `open`, `backoff` (waiting 1 min / 3 min after a refusal) or `paused` (10 minutes), with
  `consecutiveBlocks`, `retryInSec` and `lastBlock.detail` - what the refusal said (endpoint, content
  type, Retry-After, page title or message).
- `circuitBreaker`: `closed` is normal; `open` means repeated network errors, timeouts or 5xx.
- `pacing`: `minIntervalMs`, `jitterMs`, how many calls are `waiting`, and the most recent ones.
- `proxies`: mode, available/benched, and whether calls are falling back to direct.

What to do about common patterns:

| You see | Likely cause | Do |
|---|---|---|
| `WARN [telemetry] ... 403/429 rate` | The site is limiting you | Raise `REQUEST_MIN_INTERVAL_MS`, lengthen cache times, check if one proxy's IP is burned (`/health/proxies`) |
| `CRITICAL [backoff] ... pausing ALL upstream calls` | 3 refusals in a row | Wait out the pause; the `upstream answered 403 (...)` lines say what refused you; investigate before `resetBackoff=1` |
| `upstream4xx` has `404` | An endpoint moved | Compare with `GET /api/observed`, or run `node scripts/discover.js` |
| `upstreamErrors` / `upstreamTimeouts` rising | Network or proxy trouble | `GET /health/proxies` - look for `failing` / `benched` |
| `pacing.waiting` stays high | More uncached calls than the pace allows | Longer cache times, fewer distinct endpoints, or a smaller `REQUEST_MIN_INTERVAL_MS` if the site tolerates it |
| `latencyMs.p95` climbing | The site or a proxy is slow | Compare endpoints and proxies |

## Network outages

When this server loses its connection, everything upstream fails at once - and before 13 Dec 2026 each
part then backed off on its own: session rebuilds 2 s doubling to 2 minutes (replacing Chrome from the
second failure on, every 2 minutes for nothing), API calls until the circuit opened (30 s doubling to
5 minutes), the feed up to every 2 minutes. When the network came back nothing tried again before those
waits ran out: minutes of outage after an outage of seconds.

Now `netwatch.js` decides. An error that looks like the network (Chrome's `net::ERR_INTERNET_DISCONNECTED`,
`ERR_NAME_NOT_RESOLVED`, `Failed to fetch`, Node's `ENOTFOUND`, a timeout, ...) or `NET_CHECK_SEC` (30)
without a socket message or an upstream answer makes it **probe**: a TCP connection to the target's hosts
(`TARGET_ORIGIN`, `TARGET_API_BASE`; port 443) - no request, the site sees nothing. Two failed probes a
second apart: **down** (`WARN [network] DOWN: ...`). While down:

- nothing is tried upstream: `/api/fetch` answers at once from cache (anything up to `PAUSE_STALE_MAX_MIN`
  old, `X-Cache: STALE`) or from the results book, else `503` with `Retry-After`; no session rebuild, no
  Chrome relaunch, no feed or results call - and none of it counts as a failure;
- `/api/results` and `/api/ws/messages` keep answering with what was kept;
- `GET /health` says `degraded` with `network: { state: "down", reason, sinceSec, lastProbe }`;
- a probe every `NET_PROBE_SEC` (5).

The first probe that connects is the network back (`[network] back after 42s - catching up now`): the
circuit closes, every backoff that grew meanwhile is dropped, the feed asks for a snapshot, results read
their missed slices (newest first), and a session page whose sockets went quiet is rebuilt at once
(blue/green: the old page serves until the new one is ready). `network.lastOutage` in `/health` keeps the
last one (`from`, `to`, `sec`, `reason`), `network.outages` counts them. A target that refuses
connections while the rest of the internet works looks the same - which is what matters: nothing can be
fetched from it. `NET_WATCH=off` turns this off.

## How 403 / 429 are handled

Every upstream 403 or 429 closes the gate for **all** upstream calls: 1 minute after the first,
3 minutes after the second in a row, then a 10-minute pause with a `CRITICAL` log from the third on
(`BLOCK_BACKOFF_STEPS_MS`, `BLOCK_PAUSE_MS`). A `Retry-After` in the answer makes a wait longer when
it asks for more (up to 30 min; from another origin only if its CORS exposes the header). A refusal
of a call that was already on its way when the gate closed is the same refusal and never raises the
count. A home page answering 403/429 during a session refresh counts as a refusal too, and the
current session keeps serving.

Calls arriving while the gate is closed wait if that fits in their budget (`TIMEOUT_MS`); otherwise
they get a cached copy (`X-Cache: STALE`, `Age` header, up to `PAUSE_STALE_MAX_MIN` old) or `503`
with `Retry-After` when nothing is cached. `&fresh=1` never gets stale data. Five upstream 200s in a
row reset the count. While the gate is closed nothing else goes to the site either - no session
refreshes, no browser replacement - unless you force one. Each refusal is logged with what the site
answered (`WARN [backoff] upstream answered 403 (/api/...: text/html, "<page title>")`).

Why these steps: mr-z1 (the same software for narobet.bet) was refused in spells of a few minutes
on 10-11 Dec 2026. With the earlier 5 s and 15 s steps, the calls right after a refusal were refused
too and ran the count up to the 10-minute pause, so a spell of minutes became a 10-15 minute outage
for Nahubet; `/health` also said `degraded` during every short backoff, which Nahubet reported as
down. pissbett1 had refused nothing by then; these defaults keep a spell from turning into an outage.

## Testing

```bash
npm run test:unit       # the modules on their own (node --test), a few seconds
node test.js --mock     # everything against a fake pissbett1.com on 127.0.0.1:9911, no live network calls
                        # (~5 min; also ports 18300-18327 - MOCK_SITE_PORT / MOCK_PORT_BASE move them)
node test.js --mock --only feed   # one mock scenario: feed, results, websocket, backoff, pool, persistence, discovery...
node test.js --discover # scripts/discover.js against the live target: the candidate endpoints, never fails
node test.js            # against the running proxy and the live site (about 30 extra upstream calls)
node test.js --quick    # live, without the pacing checks
```

Without endpoints on the command line, the live run checks the JSON calls under `TARGET_API_BASE`
that the site made during warmup (`GET /api/observed`), and its cache check needs a cache rule
(`CACHE_SPORTS_PREFIX`) that covers one of them.
