import type { Bar, Ms } from '../types.ts';

/**
 * Columnar OHLCV store (§6.2, ADR-003). Parallel typed arrays, growth by doubling,
 * so append is amortized O(1) and visible-range loops touch contiguous memory.
 * Maps 1:1 onto Dart's Float64List / Uint8List.
 */
export class SeriesStore {
  t!: Float64Array; o!: Float64Array; h!: Float64Array; l!: Float64Array; c!: Float64Array; v!: Float64Array;
  /** Ordering key of the last applied update, and its connection epoch. */
  key!: Float64Array; ep!: Uint32Array;
  /** Flags (F_* in types.ts). */
  f!: Uint8Array;
  /** Missing expected slots immediately before this bar (gap size). */
  gp!: Float64Array;
  /** Trade-fed series: time of the earliest and latest trade folded into the bar. */
  ft!: Float64Array; lt!: Float64Array;
  /** Derived (aggregated) stores: base bars expected but absent inside this bar. */
  miss!: Float64Array;
  n = 0;
  cap = 0;
  /** Bumps on every change (redraw trigger). */
  version = 0;
  /** Bumps when bars are inserted or removed (TimeIndex rebuild trigger). */
  structVersion = 0;
  /** Lowest index modified since the consumer (the active Aggregator) last reset it. */
  dirtyFrom = Infinity;

  /** Records an in-place change at index i. */
  touch(i: number): void { if (i < this.dirtyFrom) this.dirtyFrom = i; this.version++; }

  constructor(capacity = 256) { this.#alloc(Math.max(16, capacity)); }

  #alloc(cap: number): void {
    const old = this.cap > 0 ? this : null;
    const grow = <T extends Float64Array | Uint8Array | Uint32Array>(Ctor: new (n: number) => T, src: T | null): T => {
      const a = new Ctor(cap);
      if (src) a.set(src.subarray(0, this.n));
      return a;
    };
    this.t = grow(Float64Array, old && this.t); this.o = grow(Float64Array, old && this.o);
    this.h = grow(Float64Array, old && this.h); this.l = grow(Float64Array, old && this.l);
    this.c = grow(Float64Array, old && this.c); this.v = grow(Float64Array, old && this.v);
    this.key = grow(Float64Array, old && this.key); this.ep = grow(Uint32Array, old && this.ep);
    this.f = grow(Uint8Array, old && this.f); this.gp = grow(Float64Array, old && this.gp);
    this.ft = grow(Float64Array, old && this.ft); this.lt = grow(Float64Array, old && this.lt);
    this.miss = grow(Float64Array, old && this.miss);
    this.cap = cap;
  }

  #ensure(extra: number): void {
    if (this.n + extra <= this.cap) return;
    let cap = this.cap;
    while (cap < this.n + extra) cap *= 2;
    this.#alloc(cap);
  }

  get firstT(): Ms { return this.n ? this.t[0] : NaN; }
  get lastT(): Ms { return this.n ? this.t[this.n - 1] : NaN; }

  /** Binary search. Returns the index, or -(insertionPoint + 1) when absent. O(log n). */
  indexOf(t: Ms): number {
    let lo = 0, hi = this.n - 1;
    const a = this.t;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const x = a[mid];
      if (x < t) lo = mid + 1; else if (x > t) hi = mid - 1; else return mid;
    }
    return -(lo + 1);
  }

  /** First index with t >= x. */
  lowerBound(x: Ms): number { const i = this.indexOf(x); return i >= 0 ? i : -i - 1; }

  /** Opens an empty row at position i (O(n - i)); returns i. */
  insertAt(i: number): number {
    this.#ensure(1);
    if (i < this.n) {
      for (const col of this.#cols()) col.copyWithin(i + 1, i, this.n);
    }
    this.n++;
    this.#clearRow(i);
    this.structVersion++; this.touch(i);
    return i;
  }

  append(): number { return this.insertAt(this.n); }

  /** Removes `count` rows from the front (retention). */
  trimFront(count: number): void {
    if (count <= 0) return;
    count = Math.min(count, this.n);
    for (const col of this.#cols()) col.copyWithin(0, count, this.n);
    this.n -= count;
    if (this.n > 0) this.gp[0] = 0;
    this.structVersion++; this.touch(0);
  }

  clear(): void { this.n = 0; this.structVersion++; this.touch(0); }

  write(i: number, b: Bar): void {
    this.t[i] = b.t; this.o[i] = b.o; this.h[i] = b.h; this.l[i] = b.l; this.c[i] = b.c; this.v[i] = b.v;
    this.touch(i);
  }

  read(i: number): Bar {
    return { t: this.t[i], o: this.o[i], h: this.h[i], l: this.l[i], c: this.c[i], v: this.v[i] };
  }

  samePayload(i: number, b: Bar): boolean {
    return this.o[i] === b.o && this.h[i] === b.h && this.l[i] === b.l && this.c[i] === b.c && this.v[i] === b.v;
  }

  #clearRow(i: number): void {
    this.t[i] = 0; this.o[i] = 0; this.h[i] = 0; this.l[i] = 0; this.c[i] = 0; this.v[i] = 0;
    this.key[i] = -Infinity; this.ep[i] = 0; this.f[i] = 0; this.gp[i] = 0; this.ft[i] = 0; this.lt[i] = 0; this.miss[i] = 0;
  }

  #cols(): Array<Float64Array | Uint8Array | Uint32Array> {
    return [this.t, this.o, this.h, this.l, this.c, this.v, this.key, this.ep, this.f, this.gp, this.ft, this.lt, this.miss];
  }

  /** Approximate bytes held (for the HUD and the memory budget). */
  bytes(): number { return this.cap * (8 * 12 + 4 + 1); }
}
