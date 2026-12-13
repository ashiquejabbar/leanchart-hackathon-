import { Reconciler } from '../src/core/data/reconciler.ts';
import { continuousCalendar } from '../src/core/data/calendar.ts';
import type { BarEvent, OrderingKey, Timeframe } from '../src/core/types.ts';

export const MIN = 60_000;
export const T0 = Date.UTC(2026, 0, 5, 0, 0, 0);

export function rec(ordering: OrderingKey = 'eventTime', opts: { tf?: Timeframe; now?: number; window?: number } = {}): Reconciler {
  return new Reconciler({
    tf: opts.tf ?? '1m', calendar: continuousCalendar, ordering,
    provisionalWindow: opts.window ?? 2, now: () => opts.now ?? T0 + 10_000 * MIN,
  });
}

/** Seeded PRNG (mulberry32) so every random test run is reproducible from its seed. */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * A realistic kline stream: one cumulative snapshot per second per bar, the last one final.
 * eventTime is strictly increasing; seq increases per message.
 */
export function klineStream(bars: number, rnd: () => number, start = T0, skip: Set<number> = new Set()): BarEvent[] {
  const out: BarEvent[] = [];
  let p = 100, seq = 0;
  for (let b = 0; b < bars; b++) {
    if (skip.has(b)) { p += (rnd() - 0.5); continue; }
    const t = start + b * MIN;
    const o = p; let h = p, l = p, v = 0;
    const ticks = 3 + Math.floor(rnd() * 5);
    for (let k = 0; k < ticks; k++) {
      p = Math.round((p + (rnd() - 0.5) * 0.8) * 100) / 100;
      h = Math.max(h, p); l = Math.min(l, p); v = Math.round((v + rnd() * 3) * 1000) / 1000;
      const last = k === ticks - 1;
      out.push({ t, o, h, l, c: p, v, eventTime: t + (last ? MIN : Math.floor((k + 1) * (MIN - 1000) / ticks)), seq: ++seq, final: last });
    }
  }
  return out;
}

export function snapshot(r: Reconciler, excludeLast = 0): string {
  const s = r.store, rows: string[] = [];
  for (let i = 0; i < s.n - excludeLast; i++) rows.push([s.t[i], s.o[i], s.h[i], s.l[i], s.c[i], s.v[i], s.gp[i]].join(','));
  return rows.join('\n');
}
