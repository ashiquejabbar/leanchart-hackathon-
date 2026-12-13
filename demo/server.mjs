// Demo server: static files + a deterministic mock exchange (REST history + WebSocket klines).
// Zero dependencies: the WebSocket protocol (RFC 6455) is implemented below in ~60 lines.
// Localhost by default. Run: node demo/server.mjs  ->  http://localhost:5173/demo/
// Hosted (e.g. Render): set HOST=0.0.0.0; PORT is provided by the platform.
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, resolve } from 'node:path';

const PORT = Number(process.env.PORT ?? 5173);
const HOST = process.env.HOST ?? '127.0.0.1';
const ROOT = resolve(import.meta.dirname, '..');
const MIN = 60_000, SEC = 1000;
const HISTORY_DAYS = 20;

// ------------------------------------------------------------------ deterministic market
function mulberry32(a) { return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

const SYMBOLS = {
  BTCUSD: { seed: 11, p0: 97_000, vol: 0.00035, qty: 0.6, tick: 0.5, liquid: true },
  ETHUSD: { seed: 23, p0: 3_400, vol: 0.00045, qty: 6, tick: 0.01, liquid: true },
  ILLIQ: { seed: 37, p0: 12.5, vol: 0.0012, qty: 40, tick: 0.001, liquid: false },
};
const START = Math.floor((Date.now() - HISTORY_DAYS * 86_400_000) / MIN) * MIN;
// A 40-minute exchange maintenance window two days ago: the venue has no data there (confirmed empty).
const MAINT_FROM = Math.floor((Date.now() - 2 * 86_400_000) / MIN) * MIN, MAINT_TO = MAINT_FROM + 39 * MIN;

class Market {
  constructor(name, cfg) {
    this.name = name; this.cfg = cfg; this.rnd = mulberry32(cfg.seed);
    this.n = 0; this.cap = 0; this.price = new Float64Array(0); this.qty = new Float32Array(0);
    this.p = cfg.p0; this.regime = 1; this.spikes = new Map(); // second index -> spike price
    this.extend(Date.now());
  }
  extend(now) {
    const need = Math.floor((now - START) / SEC) + 1;
    if (need <= this.n) return;
    if (need > this.cap) {
      const cap = Math.max(need + 3600, this.cap * 2);
      const p = new Float64Array(cap); p.set(this.price.subarray(0, this.n)); this.price = p;
      const q = new Float32Array(cap); q.set(this.qty.subarray(0, this.n)); this.qty = q;
      this.cap = cap;
    }
    const { vol, qty, tick, liquid } = this.cfg;
    for (let i = this.n; i < need; i++) {
      if (i % 1800 === 0) this.regime = 0.5 + this.rnd() * 1.6;           // volatility regimes
      const g = (this.rnd() + this.rnd() + this.rnd() - 1.5) * 1.15;      // ~normal
      this.p = Math.max(tick, this.p * (1 + g * vol * this.regime));
      this.price[i] = Math.round(this.p / tick) * tick;
      const trades = liquid ? this.rnd() < 0.92 : this.rnd() < 0.006;     // illiquid: rare trades
      this.qty[i] = trades ? Math.round(this.rnd() * qty * this.regime * 1000) / 1000 + 0.001 : 0;
    }
    this.n = need;
  }
  /** OHLCV of the minute starting at t, using seconds up to `now`. Null if no trades (or maintenance). */
  bar(t, now = Date.now()) {
    if (this.name === 'BTCUSD' && t >= MAINT_FROM && t <= MAINT_TO) return null;
    this.extend(now);
    const s0 = Math.floor((t - START) / SEC), s1 = Math.min(s0 + 59, Math.floor((now - START) / SEC));
    if (s0 < 0 || s1 < s0) return null;
    let o = NaN, h = -Infinity, l = Infinity, c = NaN, v = 0;
    for (let i = s0; i <= s1; i++) {
      if (this.qty[i] <= 0) continue;
      const p = this.spikes.get(i) ?? this.price[i];
      if (Number.isNaN(o)) o = p;
      h = Math.max(h, p); l = Math.min(l, p); c = p; v += this.qty[i];
    }
    if (Number.isNaN(o)) return null;
    return { t, o, h, l, c, v: Math.round(v * 1000) / 1000 };
  }
  klines(from, to, limit, now = Date.now()) {
    const out = [];
    const last = Math.floor(now / MIN) * MIN;
    from = Math.max(START, Math.floor(from / MIN) * MIN); to = Math.min(last, to);
    if (limit && (to - from) / MIN + 1 > limit) from = to - (limit - 1) * MIN;
    for (let t = from; t <= to; t += MIN) { const b = this.bar(t, now); if (b) out.push(b); }
    return out;
  }
}
const markets = Object.fromEntries(Object.entries(SYMBOLS).map(([k, v]) => [k, new Market(k, v)]));

// ------------------------------------------------------------------ WebSocket (RFC 6455, text frames, no extensions)
const clients = new Set();
function frame(str, opcode = 0x1) {
  const payload = Buffer.from(str);
  const n = payload.length;
  const head = n < 126 ? Buffer.from([0x80 | opcode, n]) : n < 65536 ? Buffer.from([0x80 | opcode, 126, n >> 8, n & 255]) : Buffer.concat([Buffer.from([0x80 | opcode, 127, 0, 0, 0, 0]), Buffer.from([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255])]);
  return Buffer.concat([head, payload]);
}
function accept(req, socket) {
  const key = req.headers['sec-websocket-key'];
  if (!key || !req.url.startsWith('/ws')) { socket.destroy(); return; }
  const hash = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${hash}\r\n\r\n`);
  const url = new URL(req.url, 'http://x');
  const c = { socket, symbols: new Set((url.searchParams.get('symbols') ?? 'BTCUSD').split(',').filter((s) => markets[s])), seq: 0, buf: Buffer.alloc(0) };
  clients.add(c);
  socket.setNoDelay(true);
  socket.on('data', (d) => {
    c.buf = Buffer.concat([c.buf, d]);
    while (c.buf.length >= 2) {
      const op = c.buf[0] & 15, masked = c.buf[1] & 128;
      let len = c.buf[1] & 127, off = 2;
      if (len === 126) { if (c.buf.length < 4) return; len = c.buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (c.buf.length < 10) return; len = Number(c.buf.readBigUInt64BE(2)); off = 10; }
      const mask = masked ? c.buf.subarray(off, off + 4) : null; if (masked) off += 4;
      if (c.buf.length < off + len) return;
      const payload = Buffer.from(c.buf.subarray(off, off + len));
      if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      c.buf = c.buf.subarray(off + len);
      if (op === 0x8) { try { socket.end(frame('', 0x8)); } catch {} clients.delete(c); return; }
      if (op === 0x9) socket.write(frame(payload.toString(), 0xA));
    }
  });
  const drop = () => clients.delete(c);
  socket.on('close', drop); socket.on('error', drop);
}

// Live stream: one kline snapshot per second per symbol (like Binance), finals at minute close,
// plus an application heartbeat every 2 s (browsers cannot observe transport ping/pong).
let lastMinute = Math.floor(Date.now() / MIN) * MIN, tick = 0;
setInterval(() => {
  const now = Date.now(), minute = Math.floor(now / MIN) * MIN;
  tick++;
  for (const c of clients) {
    const msgs = [];
    for (const s of c.symbols) {
      const m = markets[s];
      m.extend(now);
      if (minute !== lastMinute) {
        const fin = m.bar(lastMinute, minute - 1);
        if (fin) msgs.push({ e: 'kline', E: minute + 5, s, seq: ++c.seq, k: { ...fin, x: true } });
      }
      const b = m.bar(minute, now);
      if (b) msgs.push({ e: 'kline', E: now, s, seq: ++c.seq, k: { ...b, x: false } });
    }
    if (tick % 2 === 0) msgs.push({ e: 'hb', E: now });
    for (const msg of msgs) { try { c.socket.write(frame(JSON.stringify(msg))); } catch {} }
  }
  lastMinute = minute;
}, SEC);

// ------------------------------------------------------------------ HTTP
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.map': 'application/json', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml' };
let historyDown = false;
const json = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); };

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  if (url.pathname === '/api/klines') {
    if (historyDown) return json(res, 503, { error: 'history service unavailable (simulated)' });
    const m = markets[url.searchParams.get('symbol')];
    if (!m) return json(res, 404, { error: 'unknown symbol' });
    const now = Date.now();
    const to = Number(url.searchParams.get('to') ?? now), from = Number(url.searchParams.get('from') ?? 0);
    const limit = Math.min(5000, Number(url.searchParams.get('limit') ?? 1000));
    const latency = 40 + Math.random() * 120;
    return setTimeout(() => json(res, 200, m.klines(from || to - (limit - 1) * MIN, to, limit, now)), latency);
  }
  if (url.pathname === '/api/admin/badtick' && req.method === 'POST') {
    // A bad print from the exchange itself: an 8% spike on the current second. It persists in history.
    const m = markets[url.searchParams.get('symbol')] ?? markets.BTCUSD;
    const now = Date.now(); m.extend(now);
    const i = Math.floor((now - START) / SEC); m.qty[i] = Math.max(m.qty[i], 0.01);
    m.spikes.set(i, Math.round((m.price[i] * 1.08) / m.cfg.tick) * m.cfg.tick);
    return json(res, 200, { ok: true, at: now });
  }
  if (url.pathname === '/api/admin/correct' && req.method === 'POST') {
    // The venue corrects its bad prints: affected closed bars are re-sent with a newer event time (a revision).
    const m = markets[url.searchParams.get('symbol')] ?? markets.BTCUSD;
    const now = Date.now(), touched = new Set();
    for (const i of m.spikes.keys()) touched.add(START + Math.floor((i * SEC) / MIN) * MIN);
    m.spikes.clear();
    for (const c of clients) for (const t of touched) {
      const b = m.bar(t, now);
      if (b && c.symbols.has(m.name)) c.socket.write(frame(JSON.stringify({ e: 'kline', E: now, s: m.name, seq: ++c.seq, k: { ...b, x: t + MIN <= now } })));
    }
    return json(res, 200, { ok: true, corrected: [...touched] });
  }
  if (url.pathname === '/api/admin/history' && req.method === 'POST') {
    historyDown = url.searchParams.get('down') === '1';
    return json(res, 200, { ok: true, historyDown });
  }
  if (url.pathname === '/api/admin/drop' && req.method === 'POST') {
    for (const c of clients) c.socket.destroy();
    clients.clear();
    return json(res, 200, { ok: true });
  }
  // static
  let p = decodeURIComponent(url.pathname);
  if (p === '/') { res.writeHead(302, { location: '/demo/' }); return res.end(); }
  if (p.endsWith('/')) p += 'index.html';
  const file = normalize(join(ROOT, p));
  if (!file.startsWith(ROOT) || file.includes('node_modules') || /credentials|\.env/i.test(file)) { res.writeHead(403); return res.end(); }
  try {
    const body = await readFile(file);
    res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(body);
  } catch { res.writeHead(404); res.end('not found'); }
});
server.on('upgrade', accept);
server.listen(PORT, HOST, () => console.log(`LeanChart demo: http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}/demo/`));
