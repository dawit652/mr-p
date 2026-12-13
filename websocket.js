// What a page receives over its WebSockets, read through the Chrome DevTools Protocol (Network.webSocket*
// events) - the recording injects nothing into the page and sends nothing. Shared by proxy.js (GET /api/ws/messages)
// and scripts/discover.js. Messages pass through as the site sent them; parsing them is up to the caller.
import zlib from 'node:zlib';

// Decompressed; a larger message stays undecoded (base64). pissbett1's every-football-match snapshot (feed.js) was
// 4.2 MB on 11 Dec 2026, so this leaves room for busy weekends and more sports.
export const MAX_MESSAGE_BYTES = 64 * 1024 * 1024;
const MAX_HEADER = 4; // binary payloads often start with a type/flag byte (pissbett1: 1 = gzip follows, 0 = UTF-8)
const OVERHEAD = 64;  // bytes counted per entry on top of its body (seq, time, socket)
const KEEP_CLOSED = 20;
const utf8 = new TextDecoder('utf-8', { fatal: true });

/** The socket's address without its query string, which may carry tokens. */
export function socketLabel(url) {
    try {
        const u = new URL(url);
        return u.origin + u.pathname;
    } catch {
        return String(url ?? 'unknown').split('?')[0];
    }
}

function classify(text) {
    let value;
    try {
        value = JSON.parse(text);
    } catch {
        return { kind: 'text', body: text, bytes: Buffer.byteLength(text) };
    }
    return { kind: 'json', body: text, bytes: Buffer.byteLength(text), value };
}

/** A binary payload as text: gzip (also after a short header), zlib, or UTF-8 after a short header; else null. */
function unpack(raw) {
    for (let i = 0; i <= Math.min(MAX_HEADER, raw.length - 3); i++) {
        if (raw[i] === 0x1f && raw[i + 1] === 0x8b && raw[i + 2] === 0x08) {
            try {
                return zlib.gunzipSync(raw.subarray(i), { maxOutputLength: MAX_MESSAGE_BYTES }).toString('utf8');
            } catch {
                return null; // corrupt, or over MAX_MESSAGE_BYTES
            }
        }
    }
    if (raw.length >= 2 && (raw[0] & 0x0f) === 8 && ((raw[0] << 8) | raw[1]) % 31 === 0) {
        try {
            return zlib.inflateSync(raw, { maxOutputLength: MAX_MESSAGE_BYTES }).toString('utf8');
        } catch { /* not zlib after all */ }
    }
    let start = 0;
    while (start < Math.min(MAX_HEADER, raw.length) && raw[start] < 0x09) start++; // control bytes, not text
    try {
        return utf8.decode(raw.subarray(start));
    } catch {
        return null;
    }
}

/**
 * A received frame as CDP reports it - { opcode, payloadData }: the text for opcode 1, base64 for opcode 2 - as
 * { kind, body, bytes }: 'json' (body is the JSON text, passed through as is, and `value` what it parses to),
 * 'text', or 'binary' (base64, when it couldn't be decoded). null for frames that carry no data.
 */
export function decodeFrame({ opcode, payloadData } = {}) {
    if (opcode === 1) return classify(String(payloadData ?? ''));
    if (opcode !== 2) return null;
    const raw = Buffer.from(String(payloadData ?? ''), 'base64');
    const text = unpack(raw);
    return text === null ? { kind: 'binary', body: raw.toString('base64'), bytes: raw.length } : classify(text);
}

/** One log entry as JSON text, built without re-parsing the message. */
function entryJson(e) {
    const head = `{"seq":${e.seq},"at":"${new Date(e.at).toISOString()}","socket":${JSON.stringify(e.socket)}`;
    if (e.kind === 'json') return `${head},"data":${e.body}}`;
    if (e.kind === 'text') return `${head},"text":${JSON.stringify(e.body)}}`;
    if (e.kind === 'binary') return `${head},"base64":"${e.body}"}`;
    return `${head},"event":"${e.kind}"}`; // opened / closed
}

/**
 * The messages one page's sockets received, numbered from 1 in arrival order, with "opened" / "closed" entries
 * for the sockets themselves. Beyond `maxBytes` the oldest entries are dropped; the newest is always kept.
 */
export class SocketLog {
    constructor({ maxBytes }) {
        this.maxBytes = maxBytes;
        this.entries = [];
        this.bytes = 0;
        this.seq = 0;          // number of the newest entry
        this.dropped = 0;      // entries dropped to stay within maxBytes
        // CDP requestId -> { url, address, openedAt, closedAt, messages, bytes }. `url` is the address without its
        // query string, which may carry tokens: only `url` is ever served or logged; `address` is for feed.js.
        this.sockets = new Map();
        this.lastActivityAt = 0;  // last socket opened or message received (proxy.js: a quiet feed means a broken one)
        this.listeners = new Set(); // called with each JSON message (listen / waitFor)
    }

    push(entry, bodyBytes) {
        const e = { seq: ++this.seq, at: Date.now(), ...entry, bytes: bodyBytes + OVERHEAD };
        this.entries.push(e);
        this.bytes += e.bytes;
        while (this.bytes > this.maxBytes && this.entries.length > 1) {
            this.bytes -= this.entries.shift().bytes;
            this.dropped++;
        }
    }

    socket(id, url) {
        let s = this.sockets.get(id);
        if (!s) {
            s = { url: socketLabel(url), address: url ? String(url) : null, openedAt: Date.now(), closedAt: null, messages: 0, bytes: 0 };
            this.sockets.set(id, s);
        }
        return s;
    }

    opened(id, url) {
        const s = this.socket(id, url);
        this.lastActivityAt = Date.now();
        this.push({ socket: s.url, kind: 'opened' }, 0);
    }

    received(id, response) {
        const frame = decodeFrame(response);
        if (!frame) return;
        this.lastActivityAt = Date.now();
        const s = this.socket(id, null); // null: a socket opened before recording started ("unknown")
        s.messages++;
        s.bytes += frame.bytes;
        this.push({ socket: s.url, kind: frame.kind, body: frame.body }, frame.bytes);
        if (frame.kind !== 'json' || !this.listeners.size) return;
        const info = { id, socket: s.url, address: s.address, bytes: frame.bytes };
        for (const listener of [...this.listeners]) {
            try {
                listener(frame.value, info);
            } catch { /* a listener's trouble is its own; the log goes on */ }
        }
    }

    /** Calls fn(value, { id, socket, address, bytes }) with every JSON message from now on. Returns the unsubscribe. */
    listen(fn) {
        this.listeners.add(fn);
        return () => this.listeners.delete(fn);
    }

    /**
     * The next JSON message for which match(value) is true, as { value, id, socket, address, bytes } - rejects after
     * `timeoutMs`, or at once when `signal` aborts.
     */
    waitFor(match, timeoutMs, { signal } = {}) {
        return new Promise((resolve, reject) => {
            let stop = () => {};
            const done = (settle, result) => {
                stop();
                clearTimeout(timer);
                signal?.removeEventListener('abort', aborted);
                settle(result);
            };
            const aborted = () => done(reject, signal.reason instanceof Error ? signal.reason : new Error('cancelled'));
            const timer = setTimeout(() => done(reject, new Error(`no answer within ${Math.round(timeoutMs / 1000)}s`)), timeoutMs);
            stop = this.listen((value, info) => {
                if (match(value)) done(resolve, { value, ...info });
            });
            if (signal?.aborted) aborted();
            else signal?.addEventListener('abort', aborted, { once: true });
        });
    }

    /** The full address (query string included) of a socket - for opening another like it, never for serving. */
    addressOf(id) {
        return this.sockets.get(id)?.address ?? null;
    }

    closed(id) {
        const s = this.sockets.get(id);
        if (!s || s.closedAt) return;
        s.closedAt = Date.now();
        this.push({ socket: s.url, kind: 'closed' }, 0);
        const closed = [...this.sockets].filter(([, x]) => x.closedAt);
        for (const [key] of closed.slice(0, Math.max(0, closed.length - KEEP_CLOSED))) this.sockets.delete(key);
    }

    /**
     * Entries after `since`, at most `limit` and about `maxBytes` of them (at least one), optionally only those
     * whose socket address contains `socket`. `next` is what to pass as `since` to continue; `gap` says entries
     * after `since` were already dropped; `more` that there are further entries right now.
     */
    read({ since = 0, limit = 1000, maxBytes = 8 * 1024 * 1024, socket = '' } = {}) {
        const oldest = this.entries.length ? this.entries[0].seq : this.seq + 1;
        const parts = [];
        let size = 0;
        let next = since;
        let i = Math.max(0, since + 1 - oldest);
        for (; i < this.entries.length && parts.length < limit; i++) {
            const e = this.entries[i];
            if (parts.length && size + e.bytes > maxBytes) break;
            next = e.seq;
            if (socket && !e.socket.includes(socket)) continue;
            const json = entryJson(e);
            parts.push(json);
            size += json.length;
        }
        return { oldest, next, gap: since + 1 < oldest, more: i < this.entries.length, json: `[${parts.join(',')}]`, count: parts.length };
    }

    summary() {
        const sockets = [...this.sockets.values()];
        return {
            open: sockets.filter((s) => !s.closedAt).map((s) => s.url),
            lastActivityAt: this.lastActivityAt,
            messages: sockets.reduce((n, s) => n + s.messages, 0),
            lastSeq: this.seq,
            kept: this.entries.length,
            bufferMb: Number((this.bytes / 1048576).toFixed(2)),
            dropped: this.dropped,
        };
    }
}
