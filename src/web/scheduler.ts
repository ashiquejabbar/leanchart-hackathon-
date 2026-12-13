// One requestAnimationFrame and one 1 Hz tick for every chart on the page (§8.1, RT8).
// The scheduler stops itself when the last chart unregisters.
export interface FrameClient { frame(): void; tick(): void }

class SharedScheduler {
  #clients = new Set<FrameClient>();
  #pending = new Set<FrameClient>();
  #raf = 0;
  #interval: ReturnType<typeof setInterval> | 0 = 0;

  register(c: FrameClient): void {
    this.#clients.add(c);
    if (!this.#interval) this.#interval = setInterval(() => { for (const x of [...this.#clients]) x.tick(); }, 1000);
  }

  unregister(c: FrameClient): void {
    this.#clients.delete(c);
    this.#pending.delete(c);
    if (this.#clients.size === 0) {
      if (this.#interval) { clearInterval(this.#interval); this.#interval = 0; }
      if (this.#raf) { cancelAnimationFrame(this.#raf); this.#raf = 0; }
    }
  }

  request(c: FrameClient): void {
    if (!this.#clients.has(c)) return;
    this.#pending.add(c);
    if (!this.#raf) this.#raf = requestAnimationFrame(this.#run);
  }

  #run = (): void => {
    this.#raf = 0;
    const list = [...this.#pending];
    this.#pending.clear();
    for (const c of list) c.frame();
  };

  stats(): { charts: number; rafPending: boolean; tickRunning: boolean } {
    return { charts: this.#clients.size, rafPending: this.#raf !== 0, tickRunning: this.#interval !== 0 };
  }
}

export const scheduler = new SharedScheduler();
