// Price scale (§7.3-7.4): linear mapping, margins, robust autoscale with visible clipping, hysteresis.
import type { SeriesStore } from '../data/store.ts';

export interface PriceRange { min: number; max: number }
export type PriceMode = 'robust' | 'auto' | 'manual';

export function yOf(p: number, r: PriceRange, top: number, h: number): number {
  return top + ((r.max - p) / (r.max - r.min)) * h;
}

export function pOf(y: number, r: PriceRange, top: number, h: number): number {
  return r.max - ((y - top) / h) * (r.max - r.min);
}

let scratch = new Float64Array(1024);

/** Quickselect (Hoare) for the k-th smallest of a[0..n). O(n) average, in place. */
function select(a: Float64Array, n: number, k: number): number {
  let lo = 0, hi = n - 1;
  while (lo < hi) {
    const pivot = a[(lo + hi) >>> 1];
    let i = lo, j = hi;
    while (i <= j) {
      while (a[i] < pivot) i++;
      while (a[j] > pivot) j--;
      if (i <= j) { const t = a[i]; a[i] = a[j]; a[j] = t; i++; j--; }
    }
    if (k <= j) hi = j; else if (k >= i) lo = i; else return a[k];
  }
  return a[k];
}

export interface Extent {
  min: number;
  max: number;
  /** Wick length beyond the body that is clipped (Infinity when nothing is clipped). */
  clipT: number;
}

/**
 * Robust autoscale (Differentiator B): T = k * median(h - l) over visible bars.
 * Wicks longer than T beyond the body are clipped for scaling; bodies never are.
 * The median ignores single outliers (50% breakdown point) and adapts to timeframe and volatility.
 */
export function candleExtent(s: SeriesStore, i0: number, i1: number, mode: PriceMode, k: number, into: Extent): Extent {
  let clipT = Infinity;
  const n = i1 - i0 + 1;
  if (n <= 0) { into.min = Infinity; into.max = -Infinity; into.clipT = Infinity; return into; }
  if (mode === 'robust' && n >= 8) {
    if (scratch.length < n) scratch = new Float64Array(n * 2);
    for (let j = 0; j < n; j++) scratch[j] = s.h[i0 + j] - s.l[i0 + j];
    const m = select(scratch, n, n >>> 1);
    const eps = Math.abs(s.c[i1]) * 1e-6 || 1e-9;
    clipT = k * Math.max(m, eps);
  }
  let lo = Infinity, hi = -Infinity;
  for (let i = i0; i <= i1; i++) {
    const top = Math.max(s.o[i], s.c[i]), bot = Math.min(s.o[i], s.c[i]);
    const hc = s.h[i] - top > clipT ? top + clipT : s.h[i];
    const lc = bot - s.l[i] > clipT ? bot - clipT : s.l[i];
    if (hc > hi) hi = hc;
    if (lc < lo) lo = lc;
  }
  into.min = lo; into.max = hi; into.clipT = clipT;
  return into;
}

/** Expands a raw extent by fractional margins; guards zero-height ranges. */
export function withMargins(min: number, max: number, top: number, bottom: number): PriceRange {
  if (!(max > min)) { const pad = Math.abs(max) * 0.01 || 1; min -= pad; max += pad; }
  const span = max - min;
  const inner = 1 - top - bottom;
  return { min: min - (span * bottom) / inner, max: max + (span * top) / inner };
}

/**
 * Hysteresis while live (§7.4): grow immediately, shrink only when the target is
 * under 80% of the current span, or when the user changed the view.
 */
export function settle(cur: PriceRange | null, target: PriceRange, allowShrink: boolean): PriceRange {
  if (!cur || allowShrink) return target;
  if (target.max - target.min < 0.8 * (cur.max - cur.min)) return target;
  const grown = { min: Math.min(cur.min, target.min), max: Math.max(cur.max, target.max) };
  if (grown.min === cur.min && grown.max === cur.max) return cur;
  return grown;
}
