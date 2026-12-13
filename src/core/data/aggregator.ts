import type { Timeframe } from '../types.ts';
import { F_BACKFILL, F_FINAL, F_HISTORY, F_LIVE, F_REVISED, F_UNCONFIRMED } from '../types.ts';
import type { Calendar } from './calendar.ts';
import { tfMs } from './calendar.ts';
import { SeriesStore } from './store.ts';

const CARRY = F_LIVE | F_BACKFILL | F_HISTORY | F_REVISED | F_UNCONFIRMED;

/**
 * Derives a higher timeframe from the base store (§6.8). A full build is O(n). While active,
 * updates are incremental: only derived bars at or after the base store's lowest dirty index
 * are recomputed, so a live tick costs one bucket.
 */
export class Aggregator {
  readonly store = new SeriesStore();
  readonly tf: Timeframe;
  #base: SeriesStore;
  #baseTf: Timeframe;
  #cal: Calendar;
  #seenStruct = -1;
  #seenVersion = -1;
  #seenN = 0;
  #seenFirst = NaN;
  #seenLast = NaN;
  #forceRebuild = true;

  constructor(base: SeriesStore, baseTf: Timeframe, tf: Timeframe, cal: Calendar) {
    this.#base = base; this.#baseTf = baseTf; this.tf = tf; this.#cal = cal;
  }

  /** Call when this aggregator becomes the active one: the dirty marker belonged to someone else meanwhile. */
  invalidate(): void { this.#forceRebuild = true; }

  sync(): void {
    const b = this.#base;
    if (!this.#forceRebuild && b.version === this.#seenVersion) return;
    const struct = b.structVersion !== this.#seenStruct;
    const appendOnly = struct && this.#seenN > 0 && b.n >= this.#seenN &&
      b.t[0] === this.#seenFirst && b.t[this.#seenN - 1] === this.#seenLast;
    if (this.#forceRebuild || (struct && !appendOnly)) this.#rebuild();
    else {
      const from = Math.min(b.dirtyFrom, Math.max(0, this.#seenN - 1));
      if (from < b.n) this.#recomputeFrom(from);
    }
    b.dirtyFrom = Infinity;
    this.#forceRebuild = false;
    this.#seenStruct = b.structVersion; this.#seenVersion = b.version; this.#seenN = b.n;
    this.#seenFirst = b.n ? b.t[0] : NaN; this.#seenLast = b.n ? b.t[b.n - 1] : NaN;
  }

  #rebuild(): void {
    this.store.clear();
    const b = this.#base;
    let i = 0;
    while (i < b.n) i = this.#emitBucket(i);
  }

  #recomputeFrom(j: number): void {
    const b = this.#base;
    let i = b.lowerBound(this.#cal.bucket(b.t[j], this.tf));
    while (i < b.n) i = this.#emitBucket(i);
  }

  /** Aggregates the bucket that starts at base index i. Returns the next base index. */
  #emitBucket(i: number): number {
    const b = this.#base, d = this.store, cal = this.#cal, tf = this.tf;
    const k = cal.bucket(b.t[i], tf);
    const end = k + tfMs(tf);
    let h = b.h[i], l = b.l[i], c = b.c[i], v = 0, f = 0, count = 0, allFinal = true;
    const o = b.o[i];
    let j = i;
    for (; j < b.n && b.t[j] < end; j++) {
      if (b.h[j] > h) h = b.h[j];
      if (b.l[j] < l) l = b.l[j];
      c = b.c[j]; v += b.v[j]; f |= b.f[j] & CARRY; count++;
      if (!(b.f[j] & F_FINAL)) allFinal = false;
    }
    let at = d.indexOf(k);
    if (at < 0) {
      at = d.insertAt(-at - 1);
      d.t[at] = k;
      d.gp[at] = at > 0 ? cal.missingSlots(d.t[at - 1], k, tf) : 0;
      if (at + 1 < d.n) d.gp[at + 1] = cal.missingSlots(k, d.t[at + 1], tf);
    }
    d.o[at] = o; d.h[at] = h; d.l[at] = l; d.c[at] = c; d.v[at] = v;
    const closed = j < b.n; // a later bucket has started
    d.f[at] = f | (allFinal && closed ? F_FINAL : 0);
    // Base slots expected in this bucket but absent. The very first bucket starts at the first base bar.
    const first = i === 0 ? b.t[0] : k;
    const expected = closed ? Math.round((end - first) / tfMs(this.#baseTf)) : count;
    d.miss[at] = Math.max(0, expected - count);
    d.touch(at);
    return j;
  }
}
