/** Minimal typed emitter. Observers only: internal data flow never goes through it (§5.4). */
export class Emitter<E extends Record<string, unknown>> {
  #m = new Map<keyof E, Set<(e: never) => void>>();

  on<K extends keyof E>(type: K, fn: (e: E[K]) => void): () => void {
    let set = this.#m.get(type);
    if (!set) { set = new Set(); this.#m.set(type, set); }
    set.add(fn as (e: never) => void);
    return () => { this.#m.get(type)?.delete(fn as (e: never) => void); };
  }

  has(type: keyof E): boolean { return (this.#m.get(type)?.size ?? 0) > 0; }

  emit<K extends keyof E>(type: K, e: E[K]): void {
    const set = this.#m.get(type);
    if (!set) return;
    for (const fn of [...set]) {
      try { (fn as (e: E[K]) => void)(e); } catch (err) { void Promise.reject(err); } // a host bug must not break the chart
    }
  }

  count(): number { let n = 0; for (const s of this.#m.values()) n += s.size; return n; }
  clear(): void { this.#m.clear(); }
}
