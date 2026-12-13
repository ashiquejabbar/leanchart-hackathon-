// Seeded chaos feed (§16.3): duplicates, reorders within a time window, and drops, reproducible by seed.
// Pure core code: it takes the platform's timer functions, so it runs the same in a browser, in Node
// test harnesses, and (ported) in Dart. Exposed to hosts through createChart(el, { debug: true }).debug.chaos.
export interface ChaosOptions {
  /** Probability that an event is delivered twice (0..1). */
  dup?: number;
  /** Probability that an event is held back and delivered later (0..1). */
  reorder?: number;
  /** Maximum hold-back for reordered and duplicated events, ms. */
  windowMs?: number;
  /** Probability that an event is never delivered (0..1). */
  drop?: number;
  seed?: number;
}

export interface ChaosCounts { delivered: number; dup: number; reorder: number; drop: number; pending: number }

export interface Chaos {
  deliver<T extends object>(event: T, sink: (e: T) => void): void;
  readonly counts: Readonly<ChaosCounts>;
  readonly options: Readonly<Required<ChaosOptions>>;
  /** Cancels every held-back event. */
  clear(): void;
}

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const p01 = (v: unknown) => (typeof v === 'number' && v >= 0 && v <= 1 ? v : 0);

export function createChaos(
  o: ChaosOptions,
  setTimer: (fn: () => void, ms: number) => unknown,
  clearTimer: (h: unknown) => void,
): Chaos {
  const options = Object.freeze({
    dup: p01(o.dup), reorder: p01(o.reorder), drop: p01(o.drop),
    windowMs: typeof o.windowMs === 'number' && o.windowMs >= 0 ? Math.min(o.windowMs, 60_000) : 3000,
    seed: Number.isInteger(o.seed) ? (o.seed as number) : 1,
  });
  const rnd = mulberry32(options.seed);
  const counts: ChaosCounts = { delivered: 0, dup: 0, reorder: 0, drop: 0, pending: 0 };
  const timers = new Set<unknown>();
  const later = <T>(e: T, sink: (e: T) => void) => {
    counts.pending++;
    const h = setTimer(() => { timers.delete(h); counts.pending--; counts.delivered++; sink(e); }, rnd() * options.windowMs);
    timers.add(h);
  };
  return {
    deliver(e, sink) {
      if (rnd() < options.drop) { counts.drop++; return; }
      if (rnd() < options.reorder) { counts.reorder++; later(e, sink); } else { counts.delivered++; sink(e); }
      if (rnd() < options.dup) { counts.dup++; later({ ...e }, sink); }
    },
    counts,
    options,
    clear() { for (const h of timers) clearTimer(h); timers.clear(); counts.pending = 0; },
  };
}
