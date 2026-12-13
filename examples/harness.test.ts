// How to wire LeanChart into YOUR test harness: public API only (the 'leanchart/core' entry),
// no DOM, no internals. Run: node --test examples/harness.test.ts
//
// The clock and timers are injected, so a whole hour of feed, reconnects and back-off runs in
// milliseconds and every run is reproducible.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createChaos, createCore } from '../src/core/index.ts';
import type { Bar, BarEvent } from '../src/core/index.ts';

const MIN = 60_000, T0 = Date.UTC(2026, 0, 5, 9, 0);

/** A virtual clock with timers: advance() runs everything due, in time order. */
function virtualTime(start: number) {
  let now = start, id = 0;
  const q = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => now,
    setTimer: (fn: () => void, ms: number) => { q.set(++id, { at: now + ms, fn }); return id; },
    clearTimer: (h: unknown) => { q.delete(h as number); },
    advance(ms: number) {
      const end = now + ms;
      for (;;) {
        let next: [number, { at: number; fn: () => void }] | undefined;
        for (const e of q) if (e[1].at <= end && (!next || e[1].at < next[1].at)) next = e;
        if (!next) break;
        q.delete(next[0]); now = next[1].at; next[1].fn();
      }
      now = end;
    },
    pending: () => q.size,
  };
}

/** Your exchange, simulated: deterministic bars, and the kline snapshots a socket would send. */
const bar = (m: number): Bar => {
  const p = 100 + Math.sin(m / 7) * 3;
  return { t: T0 + m * MIN, o: p, h: p + 0.8 + (m % 3) * 0.1, l: p - 0.7, c: p + Math.cos(m) * 0.3, v: 10 + (m % 4) };
};
const snapshots = (m: number): BarEvent[] => [0.3, 0.6, 1].map((f, k) => {
  const b = bar(m);
  return { ...b, c: k === 2 ? b.c : b.o + (b.c - b.o) * f, h: k === 2 ? b.h : Math.max(b.o, b.o + (b.c - b.o) * f), l: k === 2 ? b.l : Math.min(b.o, b.o + (b.c - b.o) * f), v: b.v * f, eventTime: b.t + f * MIN - 1, final: k === 2 };
});

test('a chaotic feed converges to the same bars as a clean one (20% dup, 10% reorder, 5% drop + backfill)', () => {
  const clock = virtualTime(T0 + 30 * MIN);   // the local clock is set to the end of the loaded history
  const chart = createCore({ ...clock, maxBarsPerRequest: 500 });
  const s = chart.addSeries({ type: 'candles' });

  // the harness answers the chart's backfill requests from the "REST API"
  chart.events.on('gap', ({ ranges }) => {
    for (const r of ranges) {
      const bars: Bar[] = [];
      for (let t = r.from; t <= r.to; t += MIN) bars.push(bar((t - T0) / MIN));
      chart.setHistory(s, bars, { mode: 'merge', authoritative: true, range: r });
    }
  });

  chart.setHistory(s, Array.from({ length: 30 }, (_, m) => bar(m)));
  const chaos = createChaos({ dup: 0.2, reorder: 0.1, windowMs: 5000, drop: 0.05, seed: 7 }, clock.setTimer, clock.clearTimer);
  for (let m = 30; m < 90; m++) {
    for (const e of snapshots(m)) { chaos.deliver(e, (x) => chart.push(s, x)); clock.advance(20_000); }
  }
  clock.advance(120_000); // let held-back events, gap requests and retries finish

  const expected = Array.from({ length: 90 }, (_, m) => bar(m));
  const got = chart.getBars(s).map(({ t, o, h, l, c, v }) => ({ t, o, h, l, c, v }));
  assert.deepEqual(got, expected);
  assert.ok(chaos.counts.drop > 0 && chaos.counts.dup > 0 && chaos.counts.reorder > 0, JSON.stringify(chaos.counts));
  assert.equal(chart.openGaps(s), 0);

  chart.destroy();
  assert.equal(clock.pending(), chaos.counts.pending, 'the chart leaves no timers of its own behind');
});

test('the reconnect protocol in five calls', () => {
  const clock = virtualTime(T0 + 40 * MIN);
  const chart = createCore({ ...clock });
  const s = chart.addSeries({ type: 'candles', ordering: 'seq' });
  chart.setHistory(s, Array.from({ length: 30 }, (_, m) => bar(m)));

  chart.setFeedStatus('down');                       // 1. socket closed
  clock.advance(10 * MIN);
  chart.setFeedStatus('reconnecting');               // 2. socket open again: new sequence epoch
  const from = chart.lastConfirmedTime(s)!;          // 3. where the backfill starts
  const missed: Bar[] = [];
  for (let t = from; t <= T0 + 39 * MIN; t += MIN) missed.push(bar((t - T0) / MIN));
  chart.setHistory(s, missed, { mode: 'merge', authoritative: true }); // 4. fill what was missed
  chart.setFeedStatus('live');                       // 5. resume live
  chart.push(s, { ...bar(40), seq: 1 });             //    seq restarted at 1 and is still accepted

  assert.equal(chart.getBars(s).length, 41);
  assert.equal(chart.openGaps(s), 0);
  chart.destroy();
});
