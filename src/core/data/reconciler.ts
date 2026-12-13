import type { ApplyKind, ApplyResult, Bar, BarEvent, IngestStats, LiveEvent, Ms, OrderingKey, Timeframe, TimeRange, TradeEvent } from '../types.ts';
import { emptyStats, F_BACKFILL, F_FINAL, F_HISTORY, F_LIVE, F_REVISED, F_UNCONFIRMED } from '../types.ts';
import type { Calendar } from './calendar.ts';
import { tfMs } from './calendar.ts';
import { SeriesStore } from './store.ts';

export interface ReconcilerConfig {
  tf: Timeframe;
  calendar: Calendar;
  ordering: OrderingKey;
  /** Newest N bars stay provisional (§6.3). Default 2. */
  provisionalWindow: number;
  now: () => Ms;
}

export interface HistoryOptions {
  mode?: 'replace' | 'merge';
  /** Authoritative merges may overwrite FINAL bars (backfill, corrections). */
  authoritative?: boolean;
  timeUnit?: 's' | 'ms';
  barTime?: 'open' | 'close';
  /** Range the request covered; slots in it that come back empty become 'confirmed empty'. */
  range?: TimeRange;
}

export interface RevisionRecord { t: Ms; before: Bar; after: Bar; at: Ms }

export interface ReconcilerOutput {
  revisions: RevisionRecord[];
  /** Missing slots detected at append time (feed holes, subject to the emptyIntervals policy). */
  holes: TimeRange[];
  /** Bars that left the provisional window without a 'final' confirmation (verify by backfill). */
  verify: TimeRange[];
  filled: Ms[];
  warnings: Array<{ code: string; message: string }>;
  /** Bars appended at the right edge by live events since the last drain. */
  appendedLive: number;
  structural: boolean;
}

const TRADE_ID_LRU = 4096;
const REVISION_LOG = 200;

function finite(x: unknown): x is number { return typeof x === 'number' && Number.isFinite(x); }

/** Rejects instead of repairing: non-finite values or inconsistent OHLC (§6.1). */
export function validBar(b: Bar): boolean {
  return finite(b.t) && finite(b.o) && finite(b.h) && finite(b.l) && finite(b.c) && finite(b.v) &&
    b.h >= b.o && b.h >= b.c && b.l <= b.o && b.l <= b.c && b.v >= 0;
}

/**
 * The feed reconciler: a pure, idempotent decision table (§6.4) over a columnar store.
 *
 *   R0 reject     invalid values                         -> drop, counted
 *   R1 duplicate  same bar, identical payload             -> drop (silent)
 *   R2 stale      same bar, older ordering key            -> drop, counted
 *   R3 update     same bar, provisional, newer key        -> overwrite (FINAL if e.final)
 *   R4 revise     same bar, FINAL, newer key / authority  -> overwrite, REVISED, logged
 *   R5 append     newer than last bar                     -> append, gap check, window exit
 *   R6 fill-hole  between first and last                  -> insert, gap recompute
 *   R7 prepend    older than first bar                    -> insert at 0 (gap recomputed)
 *
 * Invariants (tested in test/property.test.ts): I1 sorted unique, I2 idempotent,
 * I3 order-independent final OHLCV within an epoch, I6 no lost provisional updates.
 */
export class Reconciler {
  readonly store = new SeriesStore();
  readonly cfg: ReconcilerConfig;
  readonly tfMs: number;
  epoch = 0;
  readonly stats: IngestStats = emptyStats();
  readonly revisionLog: RevisionRecord[] = [];
  out: ReconcilerOutput = Reconciler.#emptyOut();
  #arrival = 0;
  #tradeIds = new Map<string | number, true>();
  #scratch: Bar = { t: 0, o: 0, h: 0, l: 0, c: 0, v: 0 };
  #warnedFiner = false;
  #latest = -Infinity;   // newest bar time known during a setHistory call

  constructor(cfg: ReconcilerConfig) {
    this.cfg = cfg;
    this.tfMs = tfMs(cfg.tf);
  }

  static #emptyOut(): ReconcilerOutput {
    return { revisions: [], holes: [], verify: [], filled: [], warnings: [], appendedLive: 0, structural: false };
  }

  /** Returns and resets the side outputs accumulated since the last call. */
  drain(): ReconcilerOutput { const o = this.out; this.out = Reconciler.#emptyOut(); return o; }

  /** Starts a new sequence epoch (reconnect). Only 'seq' ordering uses it. */
  newEpoch(): void { this.epoch++; }

  /** Key of the newest bar that is FINAL and confirmed. Backfill starts from here after a reconnect. */
  lastConfirmedTime(): Ms | null {
    const s = this.store;
    for (let i = s.n - 1; i >= 0; i--) if ((s.f[i] & F_FINAL) && !(s.f[i] & F_UNCONFIRMED)) return s.t[i];
    return null;
  }

  // ------------------------------------------------------------------ live events
  apply(e: LiveEvent): ApplyKind {
    this.stats.events++;
    if (e && (e as TradeEvent).kind === 'trade') return this.#applyTrade(e as TradeEvent);
    const be = e as BarEvent;
    if (!be || !validBar(be)) return this.#reject('E_INVALID_BAR', 'Non-finite or inconsistent OHLCV; event rejected');
    let key: number;
    switch (this.cfg.ordering) {
      case 'eventTime': key = be.eventTime as number; break;
      case 'seq': key = be.seq as number; break;
      case 'volume': key = be.v; break;
      default: key = ++this.#arrival;
    }
    if (!finite(key)) return this.#reject('E_MISSING_ORDER_KEY', `Event lacks its '${this.cfg.ordering}' ordering key; rejected`);
    const b = this.#scratch;
    b.t = this.cfg.calendar.bucket(be.t, this.cfg.tf);
    // A bar event must describe a whole base bar. A finer bar (a 1m kline into a 15m base) would
    // silently overwrite the bucket with one minute's values, so it is rejected, loudly.
    if (b.t !== be.t) return this.#reject('E_EVENT_NOT_ALIGNED', `Bar event t is not the start of a ${this.cfg.tf} bar: is the feed finer than baseTimeframe?`);
    b.o = be.o; b.h = be.h; b.l = be.l; b.c = be.c; b.v = be.v;
    const ep = this.cfg.ordering === 'seq' ? this.epoch : 0;
    return this.#count(this.#applyBar(b, ep, key, be.final === true, F_LIVE, true));
  }

  #applyBar(b: Bar, ep: number, key: number, final: boolean, src: number, allowPrepend: boolean): ApplyKind {
    const s = this.store;
    const i = s.indexOf(b.t);
    if (i >= 0) {
      if (s.samePayload(i, b)) {                                             // R1
        if (ep > s.ep[i] || (ep === s.ep[i] && key > s.key[i])) { s.key[i] = key; s.ep[i] = ep; }
        if (final) this.#confirm(i);
        return 'duplicate';
      }
      if (this.#cmp(i, ep, key, b) <= 0) return 'stale';                      // R2
      const f = s.f[i];
      if (!(f & F_FINAL) || (f & F_UNCONFIRMED)) {                            // R3 (provisional or awaiting confirmation)
        s.write(i, b); s.key[i] = key; s.ep[i] = ep;
        s.f[i] = (f & ~F_HISTORY) | src;
        if (final) { this.#confirm(i); return (f & F_UNCONFIRMED) ? 'confirm' : 'update'; }
        return 'update';
      }
      return this.#revise(i, b, key, ep, src);                                // R4
    }
    return this.#insert(b, ep, key, final, src, allowPrepend, -i - 1);
  }

  #revise(i: number, b: Bar, key: number, ep: number, src: number): ApplyKind {
    const s = this.store;
    const before = s.read(i);
    s.write(i, b); s.key[i] = key; s.ep[i] = ep;
    s.f[i] = (s.f[i] & ~F_UNCONFIRMED) | F_REVISED | F_FINAL | src;
    const rec: RevisionRecord = { t: b.t, before, after: s.read(i), at: this.cfg.now() };
    this.revisionLog.push(rec);
    if (this.revisionLog.length > REVISION_LOG) this.revisionLog.shift();
    this.out.revisions.push(rec);
    return 'revise';
  }

  #insert(b: Bar, ep: number, key: number, final: boolean, src: number, allowPrepend: boolean, pos: number): ApplyKind {
    const s = this.store, cal = this.cfg.calendar, tf = this.cfg.tf;
    let kind: ApplyKind;
    if (s.n === 0 || pos === s.n) kind = 'append';                           // R5
    else if (pos === 0) { if (!allowPrepend) return 'drop'; kind = 'prepend'; } // R7
    else kind = 'fill';                                                       // R6
    s.insertAt(pos);
    s.write(pos, b); s.key[pos] = key; s.ep[pos] = ep; s.f[pos] = src;
    if (final) s.f[pos] |= F_FINAL;
    if (src === F_LIVE && kind !== 'append' && !final && pos < s.n - this.cfg.provisionalWindow) s.f[pos] |= F_FINAL | F_UNCONFIRMED;
    s.gp[pos] = pos > 0 ? cal.missingSlots(s.t[pos - 1], b.t, tf) : 0;
    if (pos + 1 < s.n) s.gp[pos + 1] = cal.missingSlots(b.t, s.t[pos + 1], tf);
    this.out.structural = true;
    if (kind === 'append') {
      if (s.gp[pos] > 0) this.out.holes.push({ from: s.t[pos - 1] + this.tfMs, to: b.t - this.tfMs });
      if (src === F_LIVE) this.out.appendedLive++;
      this.#finalizeOutsideWindow();
    } else if (kind === 'prepend') {
      // a hole inside older history (e.g. loaded via needHistory) is reported like any other
      if (s.n > 1 && s.gp[1] > 0) this.out.holes.push({ from: b.t + this.tfMs, to: s.t[1] - this.tfMs });
    } else this.out.filled.push(b.t);
    return kind;
  }

  /** Bars leaving the provisional window become FINAL; without a 'final' event they are UNCONFIRMED (verify by backfill). */
  #finalizeOutsideWindow(): void {
    const s = this.store;
    for (let i = s.n - 1 - this.cfg.provisionalWindow; i >= 0; i--) {
      if (s.f[i] & F_FINAL) break;
      s.f[i] |= F_FINAL | F_UNCONFIRMED;
      s.touch(i);
      this.out.verify.push({ from: s.t[i], to: s.t[i] });
    }
  }

  #confirm(i: number): void {
    const s = this.store;
    const f = s.f[i];
    if ((f & F_FINAL) && !(f & F_UNCONFIRMED)) return;
    s.f[i] = (f & ~F_UNCONFIRMED) | F_FINAL;
    s.touch(i);
  }

  /** Total order over updates to one bar: (epoch, key), then a payload tie-break, so any arrival order gives the same winner. */
  #cmp(i: number, ep: number, key: number, b: Bar): number {
    const s = this.store;
    if (ep !== s.ep[i]) return ep > s.ep[i] ? 1 : -1;
    if (key !== s.key[i]) return key > s.key[i] ? 1 : -1;
    if (b.v !== s.v[i]) return b.v > s.v[i] ? 1 : -1;
    if (b.h !== s.h[i]) return b.h > s.h[i] ? 1 : -1;
    if (b.l !== s.l[i]) return b.l < s.l[i] ? 1 : -1;
    if (b.c !== s.c[i]) return b.c > s.c[i] ? 1 : -1;
    if (b.o !== s.o[i]) return b.o > s.o[i] ? 1 : -1;
    return 0;
  }

  // ------------------------------------------------------------------ trades
  #applyTrade(e: TradeEvent): ApplyKind {
    if (!finite(e.t) || !finite(e.price) || !finite(e.qty) || e.qty < 0) return this.#reject('E_INVALID_TRADE', 'Invalid trade; rejected');
    if (e.id !== undefined && e.id !== null) {
      if (this.#tradeIds.has(e.id)) return this.#count('duplicate');
      this.#tradeIds.set(e.id, true);
      if (this.#tradeIds.size > TRADE_ID_LRU) this.#tradeIds.delete(this.#tradeIds.keys().next().value as string | number);
    }
    const s = this.store;
    const k = this.cfg.calendar.bucket(e.t, this.cfg.tf);
    const i = s.indexOf(k);
    if (i < 0) {
      const b: Bar = { t: k, o: e.price, h: e.price, l: e.price, c: e.price, v: e.qty };
      const kind = this.#insert(b, 0, -Infinity, false, F_LIVE, true, -i - 1);
      if (kind !== 'drop') { const j = s.indexOf(k); s.ft[j] = e.t; s.lt[j] = e.t; }
      return this.#count(kind);
    }
    const fin = (s.f[i] & F_FINAL) && !(s.f[i] & F_UNCONFIRMED);
    const before = fin ? s.read(i) : null;
    // Fold by trade time, not arrival order (D3). Ties resolve by price so the result is order-free.
    if (e.t < s.ft[i] || (e.t === s.ft[i] && e.price > s.o[i])) { s.o[i] = e.price; s.ft[i] = e.t; }
    if (e.t > s.lt[i] || (e.t === s.lt[i] && e.price > s.c[i])) { s.c[i] = e.price; s.lt[i] = e.t; }
    if (e.price > s.h[i]) s.h[i] = e.price;
    if (e.price < s.l[i]) s.l[i] = e.price;
    s.v[i] += e.qty;
    s.f[i] |= F_LIVE;
    s.touch(i);
    if (before) {
      s.f[i] |= F_REVISED;
      const rec: RevisionRecord = { t: k, before, after: s.read(i), at: this.cfg.now() };
      this.revisionLog.push(rec); if (this.revisionLog.length > REVISION_LOG) this.revisionLog.shift();
      this.out.revisions.push(rec);
      return this.#count('revise');
    }
    return this.#count('update');
  }

  // ------------------------------------------------------------------ history
  setHistory(input: ReadonlyArray<Bar>, opts: HistoryOptions = {}): ApplyResult {
    const before = { ...this.stats };
    const cal = this.cfg.calendar, tf = this.cfg.tf;
    const unit = opts.timeUnit === 's' ? 1000 : 1;
    const rows: Array<{ raw: Ms; b: Bar }> = [];
    for (const raw of input) {
      if (!raw || !validBar({ ...raw, t: raw.t * unit })) { this.#reject('E_INVALID_BAR', 'Invalid history bar; rejected'); continue; }
      const t = raw.t * unit;
      rows.push({ raw: t, b: { t: cal.bucket(opts.barTime === 'close' ? t - 1 : t, tf), o: raw.o, h: raw.h, l: raw.l, c: raw.c, v: raw.v } });
    }
    rows.sort((a, b) => a.raw - b.raw || b.b.v - a.b.v);
    // Rows with the same timestamp are duplicates: the larger-volume row (sorted first) wins.
    // Distinct rows in one base bucket are finer than the base timeframe: fold them (o first,
    // h max, l min, c last, v sum) rather than drop all but one, and say so once.
    const bars: Bar[] = [];
    let lastRaw = NaN, folded = 0;
    for (const r of rows) {
      if (r.raw === lastRaw) continue;
      lastRaw = r.raw;
      const p = bars.length ? bars[bars.length - 1] : null;
      if (p && p.t === r.b.t) { p.h = Math.max(p.h, r.b.h); p.l = Math.min(p.l, r.b.l); p.c = r.b.c; p.v += r.b.v; folded++; }
      else bars.push(r.b);
    }
    if (folded && !this.#warnedFiner) {
      this.#warnedFiner = true;
      this.out.warnings.push({ code: 'W_FINER_THAN_BASE', message: `History is finer than the ${tf} base timeframe; ${folded} rows were folded into ${tf} bars. Set baseTimeframe to the feed's bar size to keep the detail.` });
    }
    const now = this.cfg.now();
    // A bar with a later bar after it has closed, whatever the local clock says (clients run fast or slow).
    const lastBatch = bars.length ? bars[bars.length - 1].t : -Infinity;
    if ((opts.mode ?? 'replace') === 'replace') {
      this.#latest = lastBatch;
      const keep = this.#liveRows();
      this.store.clear();
      for (const b of bars) this.#count(this.#applyHistoryBar(b, now, true, F_HISTORY));
      this.#latest = -Infinity;
      for (const r of keep) this.#applyBar(r.bar, r.ep, r.key, r.final, F_LIVE, true);
      this.out.structural = true;
    } else {
      // Bars older than everything stored are applied newest-first so each one is a real prepend:
      // applied oldest-first, all but the first would land "between" bars and look like gap fills.
      const src = F_BACKFILL, auth = opts.authoritative === true;
      this.#latest = Math.max(lastBatch, this.store.n ? this.store.t[this.store.n - 1] : -Infinity);
      const first = this.store.n ? this.store.firstT : Infinity;
      let split = 0;
      while (split < bars.length && bars[split].t < first) split++;
      for (let j = split - 1; j >= 0; j--) this.#count(this.#applyHistoryBar(bars[j], now, auth, src));
      for (let j = split; j < bars.length; j++) this.#count(this.#applyHistoryBar(bars[j], now, auth, src));
      this.#latest = -Infinity;
    }
    const res = { structural: this.out.structural } as ApplyResult;
    for (const k of Object.keys(before) as Array<keyof IngestStats>) res[k] = this.stats[k] - before[k];
    return res;
  }

  /** Bar close (session calendars end the last bar of a session at the close, not t + tf). */
  #end(t: Ms): Ms { const c = this.cfg.calendar; return c.barEnd ? c.barEnd(t, this.cfg.tf) : t + this.tfMs; }

  #histKey(b: Bar, closed: boolean): number {
    if (!closed) return -Infinity;
    switch (this.cfg.ordering) {
      case 'eventTime': return this.#end(b.t) - 1; // a closed bar's state is as of its close time
      case 'volume': return b.v;
      default: return Infinity;
    }
  }

  #applyHistoryBar(b: Bar, now: Ms, authoritative: boolean, src: number): ApplyKind {
    const s = this.store;
    const closed = this.#end(b.t) <= now || b.t < this.#latest;
    const key = this.#histKey(b, closed);
    const ep = this.cfg.ordering === 'seq' ? this.epoch : 0;
    const i = s.indexOf(b.t);
    if (i < 0) {
      const kind = this.#insert(b, ep, key, closed, src, true, -i - 1);
      return kind;
    }
    if (s.samePayload(i, b)) {
      if (closed && authoritative) this.#confirm(i);
      return 'duplicate';
    }
    if (!authoritative) return 'stale';
    const f = s.f[i];
    if (!closed) {
      // Forming bar: live data is fresher than a REST snapshot unless the row itself came from history.
      if (s.key[i] !== -Infinity) return 'stale';
      s.write(i, b); s.f[i] = (f & ~F_FINAL) | src;
      return 'update';
    }
    if (!(f & F_FINAL) || (f & F_UNCONFIRMED)) {
      s.write(i, b); s.key[i] = Math.max(key, s.key[i]); s.ep[i] = Math.max(ep, s.ep[i]);
      s.f[i] = (f & ~F_UNCONFIRMED) | F_FINAL | src;
      return (f & F_UNCONFIRMED) ? 'confirm' : 'update';
    }
    return this.#revise(i, b, Math.max(key, s.key[i]), Math.max(ep, s.ep[i]), src);
  }

  #liveRows(): Array<{ bar: Bar; key: number; ep: number; final: boolean }> {
    const s = this.store, rows = [];
    for (let i = 0; i < s.n; i++) {
      if (s.f[i] & F_LIVE) rows.push({ bar: s.read(i), key: s.key[i], ep: s.ep[i], final: (s.f[i] & F_FINAL) !== 0 && !(s.f[i] & F_UNCONFIRMED) });
    }
    return rows;
  }

  // ------------------------------------------------------------------ helpers
  #reject(code: string, message: string): ApplyKind {
    this.stats.rejected++;
    this.out.warnings.push({ code, message });
    return 'reject';
  }

  #count(kind: ApplyKind): ApplyKind {
    const st = this.stats;
    switch (kind) {
      case 'duplicate': st.duplicate++; break;
      case 'stale': st.outOfOrder++; break;
      case 'update': case 'confirm': st.applied++; break;
      case 'revise': st.applied++; st.revised++; break;
      case 'append': st.applied++; st.appended++; break;
      case 'fill': st.applied++; st.filled++; break;
      case 'prepend': st.applied++; st.prepended++; break;
      case 'drop': st.dropped++; break;
      default: break;
    }
    return kind;
  }
}
