// Real-feed replay (Tier 2): 20 minutes of the public Binance kline_1m stream (BTCUSDT + ETHUSDT,
// recorded by spikes/record-binance.mjs, one real disconnect). The same recording is fed twice:
// clean, and through seeded chaos (20% duplicates, 10% reorders within 5 s, 5% drops) with the
// recorded disconnect handled by the reconnect protocol. Both charts must settle on the same bars,
// and every minute the exchange finalized must equal the exchange's final kline.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createChaos, createCore } from '../src/core/index.ts';
import type { Bar, BarEvent } from '../src/core/index.ts';

type Line = { meta?: string; at: number; msg?: { data: { s: string; E: number; k: { t: number; o: string; h: string; l: string; c: string; v: string; x: boolean } } } };
const lines: Line[] = readFileSync(new URL('../spikes/binance-recording.jsonl', import.meta.url), 'utf8').trim().split('\n').map((l) => JSON.parse(l));

function virtualTime(start: number) {
  let now = start, id = 0;
  const q = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => now,
    setTimer: (fn: () => void, ms: number) => { q.set(++id, { at: now + ms, fn }); return id; },
    clearTimer: (h: unknown) => { q.delete(h as number); },
    advanceTo(end: number) {
      for (;;) {
        let next: [number, { at: number; fn: () => void }] | undefined;
        for (const e of q) if (e[1].at <= end && (!next || e[1].at < next[1].at)) next = e;
        if (!next) break;
        q.delete(next[0]); now = Math.max(now, next[1].at); next[1].fn();
      }
      now = Math.max(now, end);
    },
  };
}

const ev = (l: Line): BarEvent => {
  const k = l.msg!.data.k;
  return { t: k.t, o: +k.o, h: +k.h, l: +k.l, c: +k.c, v: +k.v, eventTime: l.msg!.data.E, final: k.x };
};

for (const sym of ['BTCUSDT', 'ETHUSDT']) {
  // The "REST API": the exchange's final kline per minute (or its last snapshot if the final was lost).
  const msgs = lines.filter((l) => l.msg?.data.s === sym);
  const api = new Map<number, Bar>();
  const finals = new Set<number>();
  for (const l of msgs) {
    const e = ev(l);
    if (!finals.has(e.t)) api.set(e.t, { t: e.t, o: e.o, h: e.h, l: e.l, c: e.c, v: e.v });
    if (e.final) finals.add(e.t);
  }
  const first = msgs[0].msg!.data.k.t;

  function run(chaotic: boolean) {
    const clock = virtualTime(lines[0].at);
    const chart = createCore({ ...clock, baseTimeframe: '1m', timeframe: '1m' });
    const s = chart.addSeries({ type: 'candles', ordering: 'eventTime' });
    const serve = (from: number, to: number) => {
      const bars = [...api.values()].filter((b) => b.t >= from && b.t <= to);
      if (bars.length) chart.setHistory(s, bars, { mode: 'merge', authoritative: true });
    };
    chart.events.on('gap', ({ ranges }) => { for (const r of ranges) clock.setTimer(() => serve(r.from, r.to), 300); });
    // history up to the minute the recording starts in
    chart.setHistory(s, [...api.values()].filter((b) => b.t < first));
    const chaos = chaotic ? createChaos({ dup: 0.2, reorder: 0.1, windowMs: 5000, drop: 0.05, seed: 11 }, clock.setTimer, clock.clearTimer) : null;
    let reconnects = 0;
    for (const l of lines) {
      clock.advanceTo(l.at);
      if (l.meta === 'close') chart.setFeedStatus('down');
      else if (l.meta === 'connect' && chart.feedStatus !== 'live') {
        reconnects++;
        chart.setFeedStatus('reconnecting');
        const from = chart.lastConfirmedTime(s);
        if (from !== null) clock.setTimer(() => serve(from, clock.now()), 400);   // REST answers a moment later
        chart.setFeedStatus('live');
      } else if (l.msg?.data.s === sym) {
        const e = ev(l);
        if (chaos) chaos.deliver(e, (x) => chart.push(s, x as BarEvent)); else chart.push(s, e);
      }
    }
    clock.advanceTo(clock.now() + 120_000);
    const bars = chart.getBars(s).map(({ t, o, h, l, c, v }) => ({ t, o, h, l, c, v }));
    const out = { bars, gaps: chart.openGaps(s), counts: chaos?.counts, reconnects };
    chart.destroy();
    return out;
  }

  test(`${sym}: a chaotic replay of the real recording settles on the clean replay's bars`, () => {
    const clean = run(false), noisy = run(true);
    assert.ok(noisy.counts!.dup > 0 && noisy.counts!.reorder > 0 && noisy.counts!.drop > 0, JSON.stringify(noisy.counts));
    assert.ok(clean.reconnects >= 1, 'the recording contains a disconnect');
    // the newest minute was still forming when the recording ended; everything before it is settled
    const settled = (b: Bar[]) => b.slice(0, -1);
    assert.deepEqual(settled(noisy.bars), settled(clean.bars));
    assert.equal(noisy.gaps, 0); assert.equal(clean.gaps, 0);
    for (const b of settled(clean.bars)) if (finals.has(b.t)) assert.deepEqual(b, api.get(b.t), `minute ${new Date(b.t).toISOString()} equals the exchange's final kline`);
    assert.ok(clean.bars.length >= 18, `${clean.bars.length} minutes`);
  });
}
