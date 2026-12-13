import type { Ms } from '../types.ts';
import type { SeriesStore } from './store.ts';

/** Feed holes larger than this collapse (with a label) instead of reserving one slot per missing bar. */
export const MAX_RESERVED_PER_GAP = 5000;

export interface IndexSource {
  store: SeriesStore;
  /** Bar length of the store's timeframe. */
  tfMs: number;
  /** Reserve slots for missing bars (emptyIntervals: 'gap'), so holes keep their width on the index axis. */
  reserveGaps: boolean;
  /** Ranges an authoritative backfill proved empty: they collapse instead of reserving slots. */
  isConfirmedEmpty?: (from: Ms, to: Ms) => boolean;
  /** Calendar step (session calendars skip closed hours); default t + tfMs. */
  next?: (k: Ms) => Ms;
}

/**
 * Chart-level time index (§7.1, A1): the sorted union of every visible series' bar keys for
 * the active timeframe, plus reserved slots for feed holes. All series resolve x through the
 * same slot, so candles, volume and line series cannot drift apart; a backfill that fills a
 * reserved slot does not move anything on screen.
 *
 * Instead of a slot map per series, the scene builder merge-walks each series against the
 * index over the visible range: O(visible) per frame and no extra memory.
 */
export class TimeIndex {
  times = new Float64Array(256);
  n = 0;
  version = 0;
  #sig = '';

  get last(): number { return this.n - 1; }

  /** Rebuilds when any source changed structure. Reports slots added at either edge (for follow-live and prepend stability). */
  sync(sources: readonly IndexSource[], extraSig = ''): { changed: boolean; appendedRight: number; prepended: number } {
    let sig = extraSig + '|';
    for (const s of sources) sig += s.store.structVersion + ':' + s.store.n + ':' + (s.reserveGaps ? 1 : 0) + ',';
    if (sig === this.#sig) return { changed: false, appendedRight: 0, prepended: 0 };
    this.#sig = sig;
    const prevFirst = this.n ? this.times[0] : NaN;
    const prevLast = this.n ? this.times[this.n - 1] : NaN;

    const cursors = sources.map((s) => new Cursor(s));
    let cap = 0;
    for (const c of cursors) cap += c.size();
    const out = cap > this.times.length ? new Float64Array(Math.max(cap, this.times.length * 2)) : this.times;
    let n = 0;
    for (;;) {
      let best = Infinity;
      for (const c of cursors) { const t = c.peek(); if (t < best) best = t; }
      if (best === Infinity) break;
      out[n++] = best;
      for (const c of cursors) if (c.peek() === best) c.next();
    }
    this.times = out; this.n = n; this.version++;

    let appendedRight = 0, prepended = 0;
    if (!Number.isNaN(prevLast)) {
      for (let i = n - 1; i >= 0 && this.times[i] > prevLast; i--) appendedRight++;
      for (let i = 0; i < n && this.times[i] < prevFirst; i++) prepended++;
    }
    return { changed: true, appendedRight, prepended };
  }

  slotOf(t: Ms): number {
    let lo = 0, hi = this.n - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const x = this.times[mid];
      if (x < t) lo = mid + 1; else if (x > t) hi = mid - 1; else return mid;
    }
    return -(lo + 1);
  }

  /** Slot at or before time t (clamped). */
  floorSlot(t: Ms): number {
    if (this.n === 0) return 0;
    const s = this.slotOf(t);
    if (s >= 0) return s;
    return Math.min(this.n - 1, Math.max(0, -s - 2));
  }
}

/** Walks one store's bar keys in order, interleaving reserved slots for its feed holes. */
class Cursor {
  #s: IndexSource;
  #i = 0;           // next bar index
  #k = 0;           // reserved slots already emitted before bar #i
  #reserve = 0;     // reserved slots before bar #i
  #slot = 0;        // time of the next reserved slot
  constructor(s: IndexSource) { this.#s = s; this.#prep(); }

  size(): number {
    const st = this.#s.store;
    if (!this.#s.reserveGaps) return st.n;
    let n = st.n;
    for (let i = 1; i < st.n; i++) n += Math.min(st.gp[i], MAX_RESERVED_PER_GAP);
    return n;
  }

  #prep(): void {
    const s = this.#s, st = s.store, i = this.#i;
    this.#k = 0; this.#reserve = 0;
    if (!s.reserveGaps || i === 0 || i >= st.n || st.gp[i] <= 0 || st.gp[i] > MAX_RESERVED_PER_GAP) return;
    const from = st.t[i - 1] + s.tfMs, to = st.t[i] - s.tfMs;
    if (s.isConfirmedEmpty && s.isConfirmedEmpty(from, to)) return;
    this.#reserve = st.gp[i];
    this.#slot = s.next ? s.next(st.t[i - 1]) : st.t[i - 1] + s.tfMs;
  }

  peek(): number {
    const st = this.#s.store;
    if (this.#i >= st.n) return Infinity;
    if (this.#k < this.#reserve) return this.#slot;
    return st.t[this.#i];
  }

  next(): void {
    if (this.#k < this.#reserve) { this.#k++; const s = this.#s; this.#slot = s.next ? s.next(this.#slot) : this.#slot + s.tfMs; return; }
    this.#i++;
    this.#prep();
  }
}
