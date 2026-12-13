// Spike S4: what does a real exchange feed actually do? Replays spikes/binance-recording.jsonl
// (20 min of the public Binance kline_1m stream, BTCUSDT + ETHUSDT, one forced disconnect)
// through the real Reconciler and reports the facts the design depends on.
// Run: node spikes/analyze-binance.ts
import { readFileSync } from 'node:fs';
import { Reconciler } from '../src/core/data/reconciler.ts';
import { continuousCalendar } from '../src/core/data/calendar.ts';

type K = { t: number; T: number; o: string; h: string; l: string; c: string; v: string; x: boolean };
const lines = readFileSync(new URL('./binance-recording.jsonl', import.meta.url), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const syms = new Map<string, { gaps: number[]; lastE: number; outOfOrderE: number; dupPayload: number; finals: Map<number, number>; minutes: Set<number>; lastPayload: string; rec: Reconciler; now: number }>();
const meta: string[] = [];
let disconnectAt = 0, reconnectAt = 0;
for (const ln of lines) {
  if (ln.meta) {
    meta.push(`${ln.meta} @ ${new Date(ln.at).toISOString().slice(11, 19)}`);
    if (ln.meta === 'close') disconnectAt = ln.at;
    if (ln.meta === 'connect' && disconnectAt) reconnectAt = ln.at;
    continue;
  }
  const d = ln.msg.data, k: K = d.k;
  let s = syms.get(d.s);
  if (!s) {
    const st = { now: 0 } as { now: number };
    s = { gaps: [], lastE: 0, outOfOrderE: 0, dupPayload: 0, finals: new Map(), minutes: new Set(), lastPayload: '', now: 0,
      rec: new Reconciler({ tf: '1m', calendar: continuousCalendar, ordering: 'eventTime', provisionalWindow: 2, now: () => st.now }) };
    Object.defineProperty(s, 'now', { get: () => st.now, set: (v) => { st.now = v; } });
    syms.set(d.s, s);
  }
  s.now = ln.at;
  if (s.lastE) { if (d.E < s.lastE) s.outOfOrderE++; else s.gaps.push(d.E - s.lastE); }
  s.lastE = Math.max(s.lastE, d.E);
  const payload = `${k.t}|${k.o}|${k.h}|${k.l}|${k.c}|${k.v}`;
  if (payload === s.lastPayload) s.dupPayload++;
  s.lastPayload = payload;
  s.minutes.add(k.t);
  if (k.x) s.finals.set(k.t, d.E - (k.T + 1)); // lateness of the final vs the bar's close
  s.rec.apply({ t: k.t, o: +k.o, h: +k.h, l: +k.l, c: +k.c, v: +k.v, eventTime: d.E, final: k.x });
}

const pct = (a: number[], p: number) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(s.length * p))]; };
console.log('S4: Binance kline_1m recording\n' + meta.join('\n'));
console.log(`outage: ${((reconnectAt - disconnectAt) / 1000).toFixed(1)} s\n`);
for (const [sym, s] of syms) {
  const lateness = [...s.finals.values()];
  const minutes = [...s.minutes].sort((a, b) => a - b);
  const missingFinal = minutes.filter((t, i) => i < minutes.length - 1 && !s.finals.has(t));
  const out = s.rec.drain();
  const st = s.rec.stats;
  console.log(`${sym}`);
  console.log(`  messages ${s.gaps.length + 1}, interval between events p50 ${pct(s.gaps, 0.5)} ms, p95 ${pct(s.gaps, 0.95)} ms, max ${Math.max(...s.gaps)} ms`);
  console.log(`  events with an older E than the previous one: ${s.outOfOrderE}`);
  console.log(`  identical consecutive payloads (no trade in between): ${s.dupPayload}`);
  console.log(`  finals: ${s.finals.size}, lateness after bar close p50 ${pct(lateness, 0.5)} ms, max ${Math.max(...lateness)} ms`);
  console.log(`  minutes with no final message (excluding the forming one): ${missingFinal.length} ${missingFinal.map((t) => new Date(t).toISOString().slice(11, 16)).join(' ')}`);
  console.log(`  reconciler: applied ${st.applied}, duplicate ${st.duplicate}, stale ${st.outOfOrder}, revised ${st.revised}, rejected ${st.rejected}`);
  console.log(`  holes found: ${out.holes.map((h) => `${new Date(h.from).toISOString().slice(11, 16)}-${new Date(h.to).toISOString().slice(11, 16)}`).join(' ') || 'none'}`);
  console.log(`  bars left unconfirmed (verify by backfill): ${out.verify.map((h) => `${new Date(h.from).toISOString().slice(11, 16)}-${new Date(h.to).toISOString().slice(11, 16)}`).join(' ') || 'none'}\n`);
}
