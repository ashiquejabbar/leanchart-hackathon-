// Disposable registry (§12): every listener, timer, observer and animation the DOM adapter
// creates is registered here, and destroy() releases them in reverse order. The live counts
// are exposed for the destroy() leak check.
type Kind = 'listener' | 'timer' | 'observer' | 'media' | 'animation' | 'other';

export class Disposables {
  #items: Array<{ kind: Kind; off: () => void }> = [];
  #timers = new Map<ReturnType<typeof setTimeout>, true>();
  #anims = new Set<number>();
  #disposed = false;

  listen<T extends EventTarget>(target: T, type: string, fn: EventListenerOrEventListenerObject, opts?: AddEventListenerOptions | boolean): void {
    if (this.#disposed) return;
    target.addEventListener(type, fn, opts);
    this.#items.push({ kind: 'listener', off: () => target.removeEventListener(type, fn, opts) });
  }

  add(kind: Kind, off: () => void): void {
    if (this.#disposed) { off(); return; }
    this.#items.push({ kind, off });
  }

  timeout(fn: () => void, ms: number): ReturnType<typeof setTimeout> | null {
    if (this.#disposed) return null;
    const h = setTimeout(() => { this.#timers.delete(h); fn(); }, ms);
    this.#timers.set(h, true);
    return h;
  }

  clearTimeout(h: unknown): void {
    if (h == null) return;
    clearTimeout(h as ReturnType<typeof setTimeout>);
    this.#timers.delete(h as ReturnType<typeof setTimeout>);
  }

  /** Frame-driven animation (fling). The step returns false to stop. */
  animate(step: (dtMs: number) => boolean): () => void {
    if (this.#disposed) return () => {};
    let last = performance.now(), id = 0;
    const loop = (now: number) => {
      this.#anims.delete(id);
      const go = step(Math.min(50, now - last));
      last = now;
      if (go && !this.#disposed) { id = requestAnimationFrame(loop); this.#anims.add(id); }
    };
    id = requestAnimationFrame(loop); this.#anims.add(id);
    return () => { cancelAnimationFrame(id); this.#anims.delete(id); };
  }

  counts(): Record<string, number> {
    const c: Record<string, number> = { listener: 0, timer: this.#timers.size, observer: 0, media: 0, animation: this.#anims.size, other: 0 };
    for (const it of this.#items) c[it.kind]++;
    return c;
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const h of this.#timers.keys()) clearTimeout(h);
    this.#timers.clear();
    for (const id of this.#anims) cancelAnimationFrame(id);
    this.#anims.clear();
    for (let i = this.#items.length - 1; i >= 0; i--) {
      try { this.#items[i].off(); } catch { /* keep releasing the rest */ }
    }
    this.#items.length = 0;
  }
}
