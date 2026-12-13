// Number formatting with cached formatters and a bounded label cache (§8.3: text is the costliest call).
const LABEL_CACHE_MAX = 512;

export class Formatter {
  #nf = new Map<number, Intl.NumberFormat>();
  #cache = new Map<string, string>();
  #locale: string | undefined;
  constructor(locale?: string) { this.#locale = locale; }

  price(v: number, decimals: number): string {
    const key = decimals + '|' + v;
    let s = this.#cache.get(key);
    if (s === undefined) {
      let nf = this.#nf.get(decimals);
      if (!nf) { nf = new Intl.NumberFormat(this.#locale, { minimumFractionDigits: decimals, maximumFractionDigits: decimals, useGrouping: 'min2' as unknown as boolean }); this.#nf.set(decimals, nf); }
      s = nf.format(v === 0 ? 0 : v); // -0 prints as "-0.00"
      if (this.#cache.size >= LABEL_CACHE_MAX) this.#cache.delete(this.#cache.keys().next().value as string);
      this.#cache.set(key, s);
    }
    return s;
  }

  volume(v: number): string {
    const a = Math.abs(v);
    if (a >= 1e9) return (v / 1e9).toFixed(2) + 'B';
    if (a >= 1e6) return (v / 1e6).toFixed(2) + 'M';
    if (a >= 1e3) return (v / 1e3).toFixed(2) + 'K';
    return a >= 100 ? v.toFixed(0) : a >= 1 ? v.toFixed(2) : v.toFixed(4);
  }

  pct(v: number): string {
    const r = Math.round(v * 100) / 100; // no "-0.00%" for a change that rounds to zero
    return (r > 0 ? '+' : '') + (r === 0 ? '0.00' : r.toFixed(2)) + '%';
  }
}

/** Decimals for display: explicit precision, then tick size, then a magnitude heuristic. */
export function displayDecimals(price: number, precision?: number, tickSize?: number): number {
  if (precision !== undefined && precision >= 0) return Math.min(10, Math.floor(precision));
  if (tickSize && tickSize > 0) return Math.min(10, Math.max(0, Math.ceil(-Math.log10(tickSize) - 1e-9)));
  const a = Math.abs(price);
  return a >= 1000 ? 2 : a >= 10 ? 2 : a >= 1 ? 4 : a >= 0.01 ? 5 : 8;
}
