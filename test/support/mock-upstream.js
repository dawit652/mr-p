// Fake pissbett1.com for `node test.js --mock` (no live network calls): a Next.js-style site whose /en/home page
// loads JSON from its own /api/ routes, behind a Cloudflare-style challenge; the same API on a second port
// (cross-origin, for TARGET_API_BASE on another host); and HTTP forward proxies (Basic auth) - each switchable
// into failure modes, with counters the checks read. pissbett1.com's real sports endpoint isn't identified yet
// (node scripts/discover.js), so the match list is a stand-in that only has to be JSON the proxy passes through:
// /api/sports/fixtures?status=SCHEDULED|LIVE|FINISHED&limit=&date=&sportSlug= -> { fixtures, pagination }.
// Like the real site, the page also gets matches over a WebSocket (SOCKET_PATH, as wss://sp.pissbett1.com/uws-player).
import http from 'node:http';
import { createHash } from 'node:crypto';
import zlib from 'node:zlib';

// What the home page fetches: a large match list (over the 20 KB scripts/discover.js lists by default)
// and a small live list.
export const PAGE_CALLS = ['/api/sports/fixtures?status=SCHEDULED&limit=500&date=2026-12-10&sportSlug=football', '/api/sports/live'];

const TOTAL_FIXTURES = 250;
const LEAGUE = { id: 'league-mock', name: 'Mock League', logo: null, country: 'Mockland', sport: 'football', rank: 1 };
const team = (id, name) => ({ id: `team-${id}`, name, shortName: name.replace(/\W/g, '').slice(0, 3).toUpperCase(), logo: null });
const fixture = (i, status) => ({
    id: `fixture-${status.toLowerCase()}-${i}`,
    homeTeam: team(2 * i, `Home Team ${i}`),
    awayTeam: team(2 * i + 1, `Away Team ${i}`),
    league: LEAGUE,
    status,
    kickoffAt: new Date(Date.UTC(2026, 11, status === 'FINISHED' ? 9 : 10, 12) + i * 15 * 60_000).toISOString(),
    homeScore: status === 'SCHEDULED' ? null : i % 4,
    awayScore: status === 'SCHEDULED' ? null : (i * 3) % 5,
    minute: status === 'FINISHED' ? 90 : status === 'LIVE' ? 30 + (i % 50) : null,
    odds: ['1', 'X', '2', '1X', 'X2', '12', 'O2.5', 'U2.5'].map((pick, n) => ({ market: n < 3 ? '1X2' : n < 6 ? 'DC' : 'OU', pick, price: 1.2 + ((i + n) % 9) / 3 })),
});

const hasClearance = (req) => /(^|;\s*)cf_clearance=/.test(req.headers.cookie || '');

// The socket the page opens (its query string carries a token, which the proxy must not pass on), and what it
// sends: the site's menu (sports, countries, leagues), as pissbett1's socket starts; the match list gzip-compressed
// in a binary frame after a flag byte (1 = gzip follows, 0 = UTF-8), as pissbett1 does; a flag-0 binary frame; then
// a small text update every SOCKET_UPDATE_MS. Like pissbett1's, it answers subscribeToSports (proxy.js's sports
// feed, feed.js) with every match in the asked time range - once per socket: asked again, it sends no events.
export const SOCKET_PATH = '/uws-player';
export const SOCKET_QUERY = '?compress=1&token=mock-secret';
export const SOCKET_EVENTS = 120;
const SOCKET_UPDATE_MS = 300;
// The sports feed's matches: FEED_MATCHES football matches in FEED_LEAGUES leagues over the next days, and a few more
// FAR_MATCHES far ahead (40 days) that a 30-day request leaves out.
export const FEED_MATCHES = 300;
export const FEED_LEAGUES = 12;
const FAR_MATCHES = 5;
const FOOTBALL = 50;
const feedLeague = (n) => ({ id: 1001 + n, name: `Mock League ${n + 1}`, country: { id: 1 + (n % 4) }, sport: { id: FOOTBALL } });
const MENU_LEAGUES = Array.from({ length: FEED_LEAGUES }, (_, n) => feedLeague(n));
const MENU_COUNTRIES = ['Mockland', 'Testonia', 'Fakeria', 'Stubistan'].map((name, n) => ({ id: n + 1, name }));

function feedMatch(i, nowSec, far = false) {
    const league = MENU_LEAGUES[i % FEED_LEAGUES];
    const rate = (x) => Math.round(x * 100) / 100;
    return {
        id: 7_000_000 + i, isLive: 0, blocked: 0, startDate: far ? nowSec + 40 * 86_400 + i * 60 : nowSec + 1_800 * (i + 1),
        sport: { id: FOOTBALL }, country: league.country, league: { id: league.id },
        team1: { id: 50_000 + 2 * i }, team2: { id: 50_001 + 2 * i }, meta: { markets: 2 },
        markets: [
            { key: '1x2||', code: '1x2', handicap: '', param: '', blocked: 0, prices: [{ code: '1', rate: rate(1.5 + (i % 7) / 4), blocked: 0 }, { code: 'X', rate: 3.4, blocked: 0 }, { code: '2', rate: rate(5.2 - (i % 7) / 4), blocked: 0 }] },
            { key: 'OU|2.5|', code: 'OU', handicap: '2.5', param: '', blocked: 0, prices: [{ code: 'Over', rate: 1.9, blocked: 0 }, { code: 'Under', rate: 1.9, blocked: 0 }] },
        ],
    };
}

// Finished matches, as pissbett1's /api/sportsbook/finished-events lists them (results.js collects them): FINISHED_MATCHES
// football matches, a kickoff every 2 minutes back from 10 minutes before the mock started; every tenth unconfirmed.
export const FINISHED_MATCHES = 150;
export const FINISHED_PATH = '/api/sportsbook/finished-events';
function finishedMatch(i, startSec) {
    const league = MENU_LEAGUES[i % FEED_LEAGUES];
    return {
        id: 9_000_000 + i, unix: startSec - 600 - i * 120, sport: { id: FOOTBALL, name: 'Football' },
        league: { id: league.id, name: league.name }, country: { id: league.country.id, name: MENU_COUNTRIES[league.country.id - 1].name },
        team1: { id: 60_000 + 2 * i, name: `Result Home ${i}` }, team2: { id: 60_001 + 2 * i, name: `Result Away ${i}` },
        data: { score: { FT: [i % 4, (i * 3) % 5], HT: [0, 0], M1: [], M2: [] }, finalize: i % 10 === 0 ? 0 : 1, ongoing: false },
    };
}

function wsFrame(opcode, payload) {
    const n = payload.length;
    const head = n < 126 ? Buffer.from([0x80 | opcode, n])
        : n < 65_536 ? Buffer.from([0x80 | opcode, 126, n >> 8, n & 0xff])
            : Buffer.concat([Buffer.from([0x80 | opcode, 127]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return b; })()]);
    return Buffer.concat([head, payload]);
}

/** The complete frames among what a browser sent so far (masked, unfragmented): { frames: [{ opcode, payload }], rest }. */
function readClientFrames(buffer) {
    const frames = [];
    let offset = 0;
    while (buffer.length - offset >= 2) {
        let length = buffer[offset + 1] & 0x7f;
        let pos = offset + 2;
        if (length === 126) {
            if (buffer.length - pos < 2) break;
            length = buffer.readUInt16BE(pos);
            pos += 2;
        } else if (length === 127) {
            if (buffer.length - pos < 8) break;
            length = Number(buffer.readBigUInt64BE(pos));
            pos += 8;
        }
        const masked = (buffer[offset + 1] & 0x80) !== 0;
        if (buffer.length - pos < (masked ? 4 : 0) + length) break;
        const mask = masked ? buffer.subarray(pos, pos + 4) : null;
        if (masked) pos += 4;
        const payload = Buffer.from(buffer.subarray(pos, pos + length));
        if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
        frames.push({ opcode: buffer[offset] & 0x0f, payload });
        offset = pos + length;
    }
    return { frames, rest: buffer.subarray(offset) };
}

export async function startMockUpstream({ sitePort, apiPort, proxyPorts = [], proxyAuth = 'user:pass' }) {
    const state = {
        apiMode: 'ok',         // ok | block403 | block429
        hits: {},              // "path?query" -> API calls received (on either port)
        hitTimes: {},          // "path?query" -> [epoch ms]
        withClearance: {},     // "path?query" -> API calls that carried the cf_clearance cookie
        apiPortRequests: 0,    // API calls that came to the cross-origin port
        challengeServes: 0,    // times a page answered with its challenge (no cf_clearance cookie)
        socketConnections: 0,  // WebSockets the pages opened
        pageMode: 'normal',    // normal | busy: the page also keeps 3 requests open, so it never goes network-idle (as pissbett1's)
        challenge: true,       // false: pages never show the challenge (pissbett1 showed none)
        refusePages: false,    // true: every page (not /api/) answers 403 "Access denied", like a site refusing a client
        refuseSockets: false,  // true: the socket's handshake answers 403 instead of switching to WebSocket
        socketMenu: true,      // false: the socket starts with a bare greeting instead of the menu (a changed protocol)
        feedMode: 'ok',        // ok | silent (subscribeToSports goes unanswered) | empty (answered without matches)
        feedRequests: 0,       // subscribeToSports requests received
        lastFeedRequest: null, // the latest one, as sent
        proxies: proxyPorts.map((port) => ({ port, mode: 'ok', requests: 0 })), // mode: ok | dead
        finished: [],          // the finished matches finished-events lists (change them to test corrections)
    };
    const startSec = Math.floor(Date.now() / 1000);
    state.finished = Array.from({ length: FINISHED_MATCHES }, (_, i) => finishedMatch(i, startSec));
    const servers = [];
    const upgraded = new Set(); // open WebSocket connections, closed with the servers

    function acceptSocket(req, socket) {
        const key = req.headers['sec-websocket-key'];
        if (!key || new URL(req.url, 'http://x').pathname !== SOCKET_PATH) return socket.destroy();
        if (state.refuseSockets) {
            socket.end('HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nContent-Length: 13\r\nRetry-After: 1\r\nConnection: close\r\n\r\nAccess denied');
            return undefined;
        }
        const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
        socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
        const id = ++state.socketConnections;
        upgraded.add(socket);
        const send = (opcode, payload) => { if (!socket.destroyed) socket.write(wsFrame(opcode, payload)); };
        const gzipped = (message) => Buffer.concat([Buffer.from([1]), zlib.gzipSync(JSON.stringify(message))]);
        const events = Object.fromEntries(Array.from({ length: SOCKET_EVENTS }, (_, i) => [`event-${i}`, fixture(i, 'SCHEDULED')]));
        send(1, Buffer.from(JSON.stringify(state.socketMenu
            ? { menu: { prematch: FEED_MATCHES }, sports: [{ id: FOOTBALL, name: 'Football' }], countries: MENU_COUNTRIES, leagues: MENU_LEAGUES, wsUuid: `mock-${id}` }
            : { wsUuid: `mock-${id}` })));
        send(2, gzipped({ action: 'subscribeToUpcomingEvents', requestId: 'mock-1', events, total: SOCKET_EVENTS }));
        send(2, Buffer.concat([Buffer.from([0]), Buffer.from(JSON.stringify({ action: 'hello', flag: 0 }))]));
        let n = 0;
        const timer = setInterval(() => send(1, Buffer.from(JSON.stringify({ action: 'update', n: ++n, events: { 'event-0': { minute: n } } }))), SOCKET_UPDATE_MS);
        let answeredSports = false; // like pissbett1: a socket answers a list once, then only what it has not sent yet (nothing)
        const ask = (message) => {
            if (message?.action === 'ping') return send(1, Buffer.from('{"action":"ping"}'));
            if (message?.action !== 'subscribeToSports') return undefined;
            state.feedRequests++;
            state.lastFeedRequest = message;
            if (state.feedMode === 'silent') return undefined;
            const receivedAt = Date.now();
            const nowSec = Math.floor(receivedAt / 1000);
            const { from = 0, to = 0, sports = [] } = message.payload ?? {};
            const wanted = sports.some((s) => s?.id === FOOTBALL) && state.feedMode === 'ok' && !answeredSports;
            const all = [...Array.from({ length: FEED_MATCHES }, (_, i) => feedMatch(i, nowSec)), ...Array.from({ length: FAR_MATCHES }, (_, i) => feedMatch(FEED_MATCHES + i, nowSec, true))];
            const matches = wanted ? all.filter((e) => e.startDate >= from && e.startDate <= to) : [];
            answeredSports ||= wanted;
            const teams = matches.flatMap((e) => [{ id: e.team1.id, name: `Feed Home ${e.id}` }, { id: e.team2.id, name: `Feed Away ${e.id}` }]);
            return send(2, gzipped({ action: 'subscribeToSports', requestId: message.requestId, events: matches, teams, serverReceivedAt: receivedAt, serverSentAt: Date.now() }));
        };
        let pending = Buffer.alloc(0);
        socket.on('data', (chunk) => { // the page's own frames (masked): subscriptions, pings, close
            const { frames, rest } = readClientFrames(Buffer.concat([pending, chunk]));
            pending = rest;
            for (const { opcode, payload } of frames) {
                if (opcode === 8) return socket.end(wsFrame(8, Buffer.alloc(0)));
                if (opcode !== 1) continue;
                try { ask(JSON.parse(payload.toString('utf8'))); } catch { /* not JSON: ignored, as the site would */ }
            }
            return undefined;
        });
        const gone = () => {
            clearInterval(timer);
            upgraded.delete(socket);
        };
        socket.on('close', gone);
        socket.on('error', gone);
        return undefined;
    }

    // The API. CORS for any origin, without credentials (cross-origin calls must not send cookies).
    function serveApi(req, res, url) {
        const cors = req.headers.origin ? { 'access-control-allow-origin': req.headers.origin } : {};
        const send = (status, body, delayMs = 0) => setTimeout(() => {
            if (res.destroyed) return;
            res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...cors });
            res.end(JSON.stringify(body));
        }, delayMs);
        const key = url.pathname + url.search;
        state.hits[key] = (state.hits[key] || 0) + 1;
        (state.hitTimes[key] ??= []).push(Date.now());
        if (hasClearance(req)) state.withClearance[key] = (state.withClearance[key] || 0) + 1;
        if (state.apiMode === 'block403') return send(403, { error: 'Forbidden' });
        if (state.apiMode === 'block429') return send(429, { error: 'Too many requests' });
        switch (url.pathname) {
            case '/api/sports/fixtures': {
                const status = url.searchParams.get('status') || 'SCHEDULED';
                const limit = Number(url.searchParams.get('limit')) || 20;
                const fixtures = Array.from({ length: Math.min(limit, TOTAL_FIXTURES) }, (_, i) => fixture(i, status));
                const pagination = { page: 1, limit, total: TOTAL_FIXTURES, totalPages: Math.ceil(TOTAL_FIXTURES / limit) };
                return send(200, { fixtures, pagination }, 150);
            }
            case '/api/sports/live': return send(200, { enabled: true, matches: [fixture(0, 'LIVE')], at: Date.now() });
            case FINISHED_PATH: { // like pissbett1's: kickoffs from..to (Unix s), newest first, at most 100 a page, the range's count
                const q = url.searchParams;
                const sportId = Number(q.get('sportId'));
                if (!sportId) return send(400, { error: 'sportId is required' });
                const [from, to] = [Number(q.get('from') ?? -Infinity), Number(q.get('to') ?? Infinity)];
                const limit = Math.min(Number(q.get('limit')) || 50, 100);
                const offset = Number(q.get('offset')) || 0;
                const all = state.finished.filter((e) => e.sport.id === sportId && e.unix >= from && e.unix <= to)
                    .sort((a, b) => b.unix - a.unix || b.id - a.id);
                return send(200, { events: all.slice(offset, offset + limit), count: all.length });
            }
            case '/api/hold': return undefined; // never answered: a connection the page keeps open
            case '/api/plain/': return send(200, { plain: true, n: state.hits[key] });
            default: return send(404, { error: 'Not found' });
        }
    }

    // The site. Without cf_clearance every page shows "Just a moment..." which sets the cookie and reloads, like
    // Cloudflare. With it, every page (e.g. /en/home) is Next.js-style and fetches its data from /api/ on the same origin.
    const site = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://x');
        if (url.pathname.startsWith('/api/')) return serveApi(req, res, url);
        if (state.refusePages) {
            res.writeHead(403, { 'content-type': 'text/html' });
            return res.end('<html><head><title>Access denied</title></head><body>Too many requests from your address.</body></html>');
        }
        if (url.pathname === '/favicon.ico') {
            res.writeHead(404);
            return res.end();
        }
        const cleared = hasClearance(req) || !state.challenge;
        if (!cleared) state.challengeServes++;
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(cleared
            ? `<!DOCTYPE html><html><head><title>Pissbett1 (mock)</title></head><body><div id="__next">Sports</div>
               <script id="__NEXT_DATA__" type="application/json">{"props":{"pageProps":{}},"page":"${url.pathname}","buildId":"mock"}</script>
               <script>${PAGE_CALLS.map((call) => `fetch('${call}').catch(() => {});`).join(' ')}
                 const ws = new WebSocket('ws://' + location.host + '${SOCKET_PATH}${SOCKET_QUERY}');
                 ws.binaryType = 'arraybuffer';
                 ws.onopen = () => ws.send(JSON.stringify({ action: 'subscribeToUpcomingEvents', requestId: 'mock-1' }));
                 ${state.pageMode === 'busy' ? "for (let i = 0; i < 3; i++) fetch('/api/hold?n=' + i).catch(() => {});" : ''}</script></body></html>`
            : `<html><head><title>Just a moment...</title></head><body><script>
                 setTimeout(() => { document.cookie = 'cf_clearance=mock' + Date.now() + '; path=/; max-age=86400'; location.reload(); }, 1000);
               </script></body></html>`);
    });
    site.on('upgrade', acceptSocket);
    servers.push([sitePort, site]);

    // The same API on another port: a different origin from the site.
    servers.push([apiPort, http.createServer((req, res) => {
        state.apiPortRequests++;
        serveApi(req, res, new URL(req.url, 'http://x'));
    })]);

    // Forward proxies for plain http:// targets. Every hostname maps to 127.0.0.1 (e.g. pissbett1.test).
    const expectedAuth = `Basic ${Buffer.from(proxyAuth).toString('base64')}`;
    for (const proxy of state.proxies) {
        servers.push([proxy.port, http.createServer((req, res) => {
            proxy.requests++;
            if (proxy.mode === 'dead') return req.socket.destroy();
            if (req.headers['proxy-authorization'] !== expectedAuth) {
                res.writeHead(407, { 'proxy-authenticate': 'Basic realm="mock"' });
                return res.end();
            }
            let target;
            try {
                target = new URL(req.url);
            } catch {
                res.writeHead(400);
                return res.end();
            }
            const headers = { ...req.headers };
            delete headers['proxy-authorization'];
            delete headers['proxy-connection'];
            const forward = http.request({ host: '127.0.0.1', port: target.port || 80, path: target.pathname + target.search, method: req.method, headers }, (answer) => {
                res.writeHead(answer.statusCode, answer.headers);
                answer.pipe(res);
            });
            forward.on('error', () => {
                if (!res.headersSent) res.writeHead(502);
                res.end();
            });
            req.pipe(forward);
        })]);
    }

    try {
        await Promise.all(servers.map(([port, server]) => new Promise((resolve, reject) => {
            server.once('error', (err) => reject(Object.assign(err, { message: `mock upstream cannot listen on 127.0.0.1:${port}: ${err.message}` })));
            server.listen(port, '127.0.0.1', resolve);
        })));
    } catch (err) {
        servers.forEach(([, server]) => server.close());
        throw err;
    }

    return {
        state,
        setApiMode: (mode) => { state.apiMode = mode; },
        setPageMode: (mode) => { state.pageMode = mode; },
        setRefusePages: (on) => { state.refusePages = on; },
        setChallenge: (on) => { state.challenge = on; },
        setRefuseSockets: (on) => { state.refuseSockets = on; },
        setSocketMenu: (on) => { state.socketMenu = on; },
        setFeedMode: (mode) => { state.feedMode = mode; },
        dropSockets: () => { for (const socket of upgraded) socket.destroy(); }, // the page doesn't reconnect
        setProxyMode: (index, mode) => { state.proxies[index].mode = mode; },
        // This server's network gone: every port stops answering (connections refused), until online().
        offline: () => {
            for (const socket of upgraded) socket.destroy();
            return Promise.all(servers.map(([, server]) => new Promise((resolve) => {
                server.closeAllConnections?.();
                server.close(() => resolve());
            })));
        },
        online: () => Promise.all(servers.map(([port, server]) => new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(port, '127.0.0.1', resolve);
        }))),
        hits: (key) => state.hits[key] || 0,
        hitsOf: (pathname) => Object.entries(state.hits).filter(([key]) => key.split('?')[0] === pathname).reduce((n, [, v]) => n + v, 0),
        times: (key) => state.hitTimes[key] || [],
        withClearance: (key) => state.withClearance[key] || 0,
        close: () => {
            for (const socket of upgraded) socket.destroy();
            return Promise.all(servers.map(([, server]) => new Promise((resolve) => {
                server.closeAllConnections?.();
                server.close(() => resolve());
            })));
        },
    };
}
