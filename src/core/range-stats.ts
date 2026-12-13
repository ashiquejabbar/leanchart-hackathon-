// Differentiator C, Range Inspector (§10.3): one pass over the selected bars, no allocation in the loop.
// Pure: runs headless, in tests and in a Flutter port with the same numbers (conformance fixtures).
import type { SeriesStore } from './data/store.ts';
import type { Ms } from './types.ts';
import { F_REVISED, F_UNCONFIRMED } from './types.ts';

export interface RangeStats {
  /** Open time of the first bar and of the last bar in the range. */
  from: Ms; to: Ms;
  bars: number;
  /** Slots the market expected in the range: bars + missing. */
  slots: number;
  /** Feed holes inside the range (Honest Data Layer); confirmed-empty and closed hours excluded. */
  missing: number;
  /** More than 10% of the expected slots missing. */
  quality: 'complete' | 'incomplete';
  /** The range ends at the forming bar and updates with each event. */
  live: boolean;
  open: number; close: number; change: number; changePct: number;
  high: number; low: number; highTime: Ms; lowTime: Ms;
  volume: number;
  /** sum(v * typical price) / sum(v), from bars ('VWAP (bar approx.)'); null without volume. */
  vwap: number | null;
  /** Standard deviation of per-bar log returns of closes, and annualized with the calendar's bars per year. */
  volPerBar: number | null; volAnnual: number | null;
  /** Worst peak-to-trough and best trough-to-peak move on closes, as fractions (-0.0194 = -1.94%). */
  maxDrawdown: number; maxRunUp: number;
  up: number; down: number;
  /** Bars corrected after first display, and bars never confirmed by the venue. */
  revised: number; unconfirmed: number;
}

export interface RangeStatsOptions {
  /** Count feed holes (series with emptyIntervals: 'gap'). */
  countGaps: boolean;
  /** Hole between bar j-1 and j confirmed empty by a backfill. */
  isConfirmedEmpty?: (from: Ms, to: Ms) => boolean;
  tfMs: number;
  /** Bars per year for annualizing; omit to skip. */
  barsPerYear?: number;
  live?: boolean;
}

export const INCOMPLETE_THRESHOLD = 0.1;

/** Feed holes between bars a..b of a store (gp of bars a+1..b), skipping holes a backfill proved empty. */
export function countMissing(st: SeriesStore, a: number, b: number, tfMs: number, isConfirmedEmpty?: (from: Ms, to: Ms) => boolean): number {
  let missing = 0;
  for (let j = Math.max(1, a + 1); j <= b && j < st.n; j++) {
    if (st.gp[j] > 0 && !(isConfirmedEmpty && isConfirmedEmpty(st.t[j - 1] + tfMs, st.t[j] - tfMs))) missing += st.gp[j];
  }
  return missing;
}

/** Overrides the hole count (e.g. measured on the base timeframe) and recomputes quality. */
export function withMissing(s: RangeStats, missing: number, expectedSlots: number): RangeStats {
  return { ...s, missing, slots: expectedSlots, quality: missing / Math.max(1, expectedSlots) > INCOMPLETE_THRESHOLD ? 'incomplete' : 'complete' };
}

/** Stats for bars a..b (inclusive store indices). Returns null for an empty range. */
export function rangeStats(st: SeriesStore, a: number, b: number, o: RangeStatsOptions): RangeStats | null {
  a = Math.max(0, a); b = Math.min(st.n - 1, b);
  if (b < a) return null;
  const { t, o: op, h, l, c, v, f } = st;
  let hi = -Infinity, lo = Infinity, hiT = t[a], loT = t[a];
  let vol = 0, pv = 0, up = 0, down = 0, revised = 0, unconfirmed = 0;
  const missing = o.countGaps ? countMissing(st, a, b, o.tfMs, o.isConfirmedEmpty) : 0;
  let peak = c[a], trough = c[a], dd = 0, ru = 0;
  let n = 0, mean = 0, m2 = 0;               // Welford on log returns
  for (let j = a; j <= b; j++) {
    if (h[j] > hi) { hi = h[j]; hiT = t[j]; }
    if (l[j] < lo) { lo = l[j]; loT = t[j]; }
    vol += v[j]; pv += v[j] * ((h[j] + l[j] + c[j]) / 3);
    if (c[j] > op[j]) up++; else if (c[j] < op[j]) down++;
    if (f[j] & F_REVISED) revised++;
    if (f[j] & F_UNCONFIRMED) unconfirmed++;
    if (j > a) {
      if (c[j] > 0 && c[j - 1] > 0) {
        const r = Math.log(c[j] / c[j - 1]);
        n++; const d = r - mean; mean += d / n; m2 += d * (r - mean);
      }
    }
    if (c[j] > peak) peak = c[j];
    if (c[j] < trough) trough = c[j];
    if (peak > 0) dd = Math.min(dd, c[j] / peak - 1);
    if (trough > 0) ru = Math.max(ru, c[j] / trough - 1);
  }
  const bars = b - a + 1, slots = bars + missing;
  const volPerBar = n >= 2 ? Math.sqrt(m2 / (n - 1)) : null;
  const change = c[b] - op[a];
  return {
    from: t[a], to: t[b], bars, slots, missing,
    quality: missing / slots > INCOMPLETE_THRESHOLD ? 'incomplete' : 'complete',
    live: !!o.live,
    open: op[a], close: c[b], change, changePct: op[a] ? (change / op[a]) * 100 : 0,
    high: hi, low: lo, highTime: hiT, lowTime: loT,
    volume: vol, vwap: vol > 0 ? pv / vol : null,
    volPerBar, volAnnual: volPerBar !== null && o.barsPerYear ? volPerBar * Math.sqrt(o.barsPerYear) : null,
    maxDrawdown: dd, maxRunUp: ru, up, down, revised, unconfirmed,
  };
}
