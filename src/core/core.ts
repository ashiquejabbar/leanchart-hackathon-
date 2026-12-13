// ChartCore: the headless chart (§11.5). Owns series, the shared TimeIndex, view state, gap tracking,
// liveness and scene building. Everything platform-specific arrives through `Platform`, so this file
// runs unchanged in Node, a worker, or (transliterated) Dart.
import { Aggregator } from './data/aggregator.ts';
import type { Calendar } from './data/calendar.ts';
import { continuousCalendar, isTimeframe, tfMs } from './data/calendar.ts';
import type { HistoryOptions } from './data/reconciler.ts';
import { Reconciler } from './data/reconciler.ts';
import type { SeriesStore } from './data/store.ts';
import type { IndexSource } from './data/time-index.ts';
import { TimeIndex } from './data/time-index.ts';
import { Emitter } from './emitter.ts';
import { displayDecimals, Formatter } from './format.ts';
import type { Extent, PriceMode, PriceRange } from './scale/price-scale.ts';
import { candleExtent, settle, withMargins } from './scale/price-scale.ts';
import type { TimeTick } from './scale/ticks.ts';
import { TzReader } from './scale/ticks.ts';
import { anchorSlot, atLive, clampView, iOf, visibleSlots, xOf } from './scale/time-scale.ts';
import type { FeedStatus, Frame, FrameSeries, Hit } from './scene/builder.ts';
import type { FrameMeasure } from './scene/builder.ts';
import { buildBase, buildOverlay } from './scene/builder.ts';
import type { RangeStats } from './range-stats.ts';
import { countMissing, rangeStats, withMissing } from './range-stats.ts';
import { DisplayList } from './scene/display-list.ts';
import type { Theme } from './scene/theme.ts';
import { LIGHT } from './scene/theme.ts';
import type { ViewAction, ViewState } from './state/view.ts';
import { DEFAULT_RIGHT_OFFSET, initialView, reduce } from './state/view.ts';
import type { ApplyResult, Bar, EmptyIntervals, IngestStats, LiveEvent, Ms, OrderingKey, RevisionEvent, Timeframe, TimeRange, Warning } from './types.ts';
import { emptyStats, F_UNCONFIRMED } from './types.ts';

export type { FeedStatus, Hit } from './scene/builder.ts';

/** Everything the core needs from its host platform. */
export interface Platform {
  now(): Ms;
  /** Width in CSS px of `text` drawn with a CSS font string. */
  measureText(text: string, font: string): number;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  /** Ask the host to schedule a frame (coalesced by the host). */
  requestRender(): void;
}

export interface CoreOptions {
  width: number;
  height: number;
  dpr: number;
  timeframe: Timeframe;
  baseTimeframe: Timeframe;
  calendar: Calendar;
  theme: Theme;
  hollowUp: boolean;
  timeZone: 'local' | 'UTC';
  locale?: string;
  symbol: string;
  /** Optional per-user watermark text drawn faintly behind the data (§13.1). Empty = none. */
  watermark: string;
  /** Draw the Range Inspector's stats panel on the chart. A host that shows the stats in its own UI
   *  (from the 'rangeSelect' event) turns it off; the selected band and its handles stay. Default true. */
  inspectorPanel: boolean;
  priceMode: PriceMode;
  robustK: number;
  staleAfterMs: number;
  maxBars: number;
  maxBarsPerRequest: number;
}

export interface SeriesDefinition {
  id?: string;
  type: 'candles' | 'line';
  name?: string;
  ordering?: OrderingKey;
  emptyIntervals?: EmptyIntervals;
  provisionalWindow?: number;
  priceFormat?: { precision?: number; tickSize?: number };
  /** Candles only: draw the volume overlay. Default true. */
  volume?: boolean;
  color?: string;
  lineWidth?: number;
}

export interface LinePoint { t: Ms; value: number; eventTime?: Ms; seq?: number; final?: boolean }

export interface ChartEvents extends Record<string, unknown> {
  crosshair: { time: Ms | null; price: number | null; bar: Bar | null };
  viewChange: { from: Ms; to: Ms; barSpacing: number; atLive: boolean };
  needHistory: { seriesId: string; before: Ms; suggestedCount: number };
  gap: { seriesId: string; ranges: TimeRange[]; reason: 'missing' | 'verify'; attempt: number };
  gapFilled: { seriesId: string; range: TimeRange };
  revision: RevisionEvent;
  stale: { since: Ms };
  feedStatus: { status: FeedStatus; stale: boolean };
  resume: { pausedMs: number };
  warning: Warning;
  priceMode: { mode: PriceMode };
  retry: Record<string, never>;
  /** A range was measured (Range Inspector), or cleared (null). */
  rangeSelect: RangeStats | null;
}

export class CoreSeries {
  readonly id: string;
  readonly def: SeriesDefinition & { type: 'candles' | 'line'; ordering: OrderingKey; emptyIntervals: EmptyIntervals };
  readonly rec: Reconciler;
  confirmedEmpty: TimeRange[] = [];
  visible = true;
  hasHistory = false;
  #aggs = new Map<Timeframe, Aggregator>();
  #baseTf: Timeframe;
  #cal: Calendar;

  constructor(id: string, def: CoreSeries['def'], baseTf: Timeframe, cal: Calendar, now: () => Ms) {
    this.id = id; this.def = def; this.#baseTf = baseTf; this.#cal = cal;
    this.rec = new Reconciler({ tf: baseTf, calendar: cal, ordering: def.ordering, provisionalWindow: Math.max(1, def.provisionalWindow ?? 2), now });
  }

  get base(): SeriesStore { return this.rec.store; }

  /** Store for a timeframe; derived timeframes are cached (LRU of 3) and synced on access. */
  storeFor(tf: Timeframe, activate = false): SeriesStore {
    if (tf === this.#baseTf) return this.rec.store;
    let a = this.#aggs.get(tf);
    if (!a) {
      a = new Aggregator(this.rec.store, this.#baseTf, tf, this.#cal);
      if (this.#aggs.size >= 3) this.#aggs.delete(this.#aggs.keys().next().value as Timeframe);
    } else this.#aggs.delete(tf);
    this.#aggs.set(tf, a);
    if (activate) a.invalidate();
    a.sync();
    return a.store;
  }

  isConfirmedEmpty(from: Ms, to: Ms): boolean {
    for (const r of this.confirmedEmpty) if (r.from <= from && r.to >= to) return true;
    return false;
  }

  addConfirmedEmpty(r: TimeRange, tf: number): void {
    const all = [...this.confirmedEmpty, r].sort((a, b) => a.from - b.from);
    const out: TimeRange[] = [];
    for (const x of all) {
      const last = out[out.length - 1];
      if (last && x.from <= last.to + tf) last.to = Math.max(last.to, x.to); else out.push({ ...x });
    }
    this.confirmedEmpty = out;
  }
}

const D_BASE = 1, D_OVERLAY = 2;
const OLDER_TIMEOUT_MS = 15_000;
const TIME_AXIS_H = 26;
const NEED_HISTORY_EDGE = 50;
const GAP_DEBOUNCE_MS = 250;
const GAP_RETRY_MS = [2000, 4000, 8000, 16000, 30000];
/** After the back-off schedule: keep asking, slowly, and at once on reconnect or wake (never give up for good). */
const GAP_SLOW_RETRY_MS = 300_000;

interface Inflight { timer: unknown; attempt: number; s: CoreSeries; r: TimeRange; reason: 'missing' | 'verify' }

export class ChartCore {
  readonly events = new Emitter<ChartEvents>();
  readonly series: CoreSeries[] = [];
  readonly index = new TimeIndex();
  #p: Platform;
  #o: CoreOptions;
  #tf: Timeframe;
  #view: ViewState;
  #shown: PriceRange | null = null;
  #ext: Extent = { min: 0, max: 0, clipT: Infinity };
  #axisW = 64;
  #dirty = D_BASE | D_OVERLAY;
  #frame: Frame | null = null;
  #baseHits: Hit[] = [];
  #ovHits: Hit[] = [];
  #ticks: number[] = [];
  #tticks: TimeTick[] = [];
  #fmt: Formatter;
  #tz: TzReader;
  #seq = 0;
  // state flags
  #viewChanged = true;
  #axisMayShrink = true;
  #anchor: { t: Ms; x: number; live: boolean } | null = null;
  #goLive = false;
  #error: { message: string; canRetry: boolean } | null = null;
  #historyCalls = 0;
  #newSinceAway = 0;
  #needHistoryFor = NaN;
  #olderTimer: unknown = null;   // the strip clears on the prepend, or after OLDER_TIMEOUT_MS if the host has nothing
  #loadingOlder = false;
  /** Older history was requested (needHistory) and has not arrived yet. */
  get loadingOlder(): boolean { return this.#loadingOlder; }
  #lastViewSig = '';
  // liveness
  #feed: FeedStatus = 'live';
  #lastBeat = 0;
  #staleShown = 0;
  #staleEmitted = false;
  // gap tracking
  #gapTimer: unknown = null;
  #gapPending = new Map<CoreSeries, { missing: TimeRange[]; verify: TimeRange[] }>();
  #inflight = new Map<string, Inflight>();
  #retryDue = new Map<string, { s: CoreSeries; reason: 'missing' | 'verify'; ranges: TimeRange[]; attempt: number }>();
  #retryTimer: unknown = null;
  #destroyed = false;
  // Range Inspector (C): the selection is kept as times, so it survives timeframe switches and prepends
  #sel: { from: Ms; end: Ms; live: boolean } | null = null;
  #selAnchor: Ms | null = null;
  #selDragging = false;
  #armed: 'none' | 'fresh' | 'extend' = 'none';
  #statsRev = 0;
  #selCache: { key: string; m: FrameMeasure | null } | null = null;

  constructor(platform: Platform, opts: Partial<CoreOptions> = {}) {
    this.#p = platform;
    const o: CoreOptions = {
      width: 800, height: 400, dpr: 1, timeframe: '1m', baseTimeframe: '1m', calendar: continuousCalendar,
      theme: LIGHT, hollowUp: true, timeZone: 'local', symbol: '', watermark: '', inspectorPanel: true, priceMode: 'robust', robustK: 6,
      staleAfterMs: 10_000, maxBars: 50_000, maxBarsPerRequest: 1000, ...opts,
    };
    if (!isTimeframe(o.timeframe) || !isTimeframe(o.baseTimeframe)) throw codeError('E_TIMEFRAME', 'Unsupported timeframe');
    if (tfMs(o.timeframe) < tfMs(o.baseTimeframe)) throw codeError('E_TIMEFRAME', 'timeframe is finer than baseTimeframe');
    this.#o = o;
    this.#tf = o.timeframe;
    this.#view = initialView(o.priceMode);
    this.#fmt = new Formatter(o.locale);
    this.#tz = new TzReader(o.timeZone);
  }

  // ------------------------------------------------------------------ options & series
  get options(): Readonly<CoreOptions> { return this.#o; }
  get timeframe(): Timeframe { return this.#tf; }
  get view(): Readonly<ViewState> { return this.#view; }
  get feedStatus(): FeedStatus { return this.#feed; }

  setOptions(patch: Partial<CoreOptions>): void {
    const tzChanged = patch.timeZone && patch.timeZone !== this.#o.timeZone;
    this.#o = { ...this.#o, ...patch };
    if (tzChanged) this.#tz = new TzReader(this.#o.timeZone);
    if (patch.locale !== undefined) this.#fmt = new Formatter(this.#o.locale);
    if (patch.priceMode) this.#view = { ...this.#view, priceMode: patch.priceMode, manual: null };
    this.#axisMayShrink = true; this.#viewChanged = true;
    this.#mark(D_BASE);
  }

  addSeries(def: SeriesDefinition): CoreSeries {
    if (!def || (def.type !== 'candles' && def.type !== 'line')) throw codeError('E_SERIES_TYPE', "type must be 'candles' or 'line'");
    const ordering: OrderingKey = def.ordering ?? (def.type === 'line' ? 'arrival' : 'eventTime');
    if (!['seq', 'eventTime', 'volume', 'arrival'].includes(ordering)) throw codeError('E_ORDERING_UNAVAILABLE', `Unknown ordering '${ordering}'`);
    if (ordering === 'volume' && (def.type === 'line' || def.volume === false)) {
      throw codeError('E_ORDERING_UNAVAILABLE', "ordering 'volume' needs a series with cumulative volume");
    }
    const id = def.id ?? `s${++this.#seq}`;
    if (this.series.some((s) => s.id === id)) throw codeError('E_SERIES_ID', `Series '${id}' already exists`);
    const full = { ...def, ordering, emptyIntervals: def.emptyIntervals ?? 'gap', type: def.type } as CoreSeries['def'];
    const s = new CoreSeries(id, full, this.#o.baseTimeframe, this.#o.calendar, () => this.#p.now());
    this.series.push(s);
    this.#mark(D_BASE);
    return s;
  }

  removeSeries(id: string): boolean {
    const i = this.series.findIndex((s) => s.id === id);
    if (i < 0) return false;
    const [s] = this.series.splice(i, 1);
    this.#gapPending.delete(s);
    for (const [k, v] of this.#inflight) if (k.startsWith(id + '|')) { this.#p.clearTimer(v.timer); this.#inflight.delete(k); }
    this.#mark(D_BASE);
    return true;
  }

  // ------------------------------------------------------------------ data in
  push(s: CoreSeries, input: LiveEvent | LinePoint | ReadonlyArray<LiveEvent | LinePoint>): ApplyResult {
    const before = { ...s.rec.stats };
    const list = Array.isArray(input) ? input : [input];
    for (const e of list) s.rec.apply(s.def.type === 'line' ? lineToBar(e as LinePoint) : (e as LiveEvent));
    this.#beat(); // any delivered event proves the feed is alive, heartbeats or not
    return this.#afterIngest(s, before, false);
  }

  setHistory(s: CoreSeries, bars: ReadonlyArray<Bar | LinePoint>, opts: HistoryOptions = {}): ApplyResult {
    const before = { ...s.rec.stats };
    const rows = s.def.type === 'line' ? bars.map((b) => lineToBar(b as LinePoint)) : (bars as ReadonlyArray<Bar>);
    s.rec.setHistory(rows as Bar[], opts);
    s.hasHistory = true; this.#historyCalls++;
    if ((opts.mode ?? 'replace') === 'replace') { this.#goLive = true; this.#axisMayShrink = true; this.#newSinceAway = 0; }
    if (opts.range && opts.authoritative) this.#confirmEmpty(s, opts.range);
    return this.#afterIngest(s, before, true);
  }

  #afterIngest(s: CoreSeries, before: IngestStats, history: boolean): ApplyResult {
    const out = s.rec.drain();
    for (const r of out.revisions) this.events.emit('revision', { seriesId: s.id, t: r.t, before: r.before, after: r.after });
    for (const w of out.warnings) this.events.emit('warning', { ...w, seriesId: s.id });
    if (out.filled.length) {
      const from = Math.min(...out.filled), to = Math.max(...out.filled);
      this.events.emit('gapFilled', { seriesId: s.id, range: { from, to } });
    }
    const missing = s.def.emptyIntervals === 'gap' ? out.holes : [];
    if (missing.length || out.verify.length) this.#queueGaps(s, missing, history ? [] : out.verify);
    this.#retain(s);
    this.#mark(D_BASE);
    const res = { structural: out.structural } as ApplyResult;
    for (const k of Object.keys(before) as Array<keyof IngestStats>) res[k] = s.rec.stats[k] - before[k];
    return res;
  }

  /** Retention (§6.2): trim the oldest half past maxBars, never inside the visible range + 500 bars. */
  #retain(s: CoreSeries): void {
    const st = s.base;
    if (st.n <= this.#o.maxBars) return;
    const firstVisible = this.#frame && this.index.n ? this.index.times[Math.max(0, this.#frame.i0)] : st.lastT;
    const protectFrom = st.lowerBound(firstVisible) - 500;
    const count = Math.min(st.n - Math.floor(this.#o.maxBars / 2), protectFrom);
    if (count > 0) st.trimFront(count);
  }

  #confirmEmpty(s: CoreSeries, range: TimeRange): void {
    const st = s.base, tf = tfMs(this.#o.baseTimeframe);
    for (let i = 1; i < st.n; i++) {
      if (st.gp[i] <= 0) continue;
      const from = Math.max(range.from, st.t[i - 1] + tf), to = Math.min(range.to, st.t[i] - tf);
      if (from <= to) s.addConfirmedEmpty({ from, to }, tf);
    }
  }

  // ------------------------------------------------------------------ gaps: coalesce, chunk, back off (RT3)
  #queueGaps(s: CoreSeries, missing: TimeRange[], verify: TimeRange[]): void {
    let p = this.#gapPending.get(s);
    if (!p) { p = { missing: [], verify: [] }; this.#gapPending.set(s, p); }
    p.missing.push(...missing); p.verify.push(...verify);
    if (this.#gapTimer === null) this.#gapTimer = this.#p.setTimer(() => this.#flushGaps(), GAP_DEBOUNCE_MS);
  }

  #flushGaps(): void {
    this.#gapTimer = null;
    if (this.#destroyed) return;
    const tf = tfMs(this.#o.baseTimeframe);
    for (const [s, p] of this.#gapPending) {
      for (const reason of ['missing', 'verify'] as const) {
        const ranges = coalesce(reason === 'missing' ? p.missing : p.verify, tf, this.#o.maxBarsPerRequest)
          .filter((r) => !s.isConfirmedEmpty(r.from, r.to));
        const fresh: TimeRange[] = [];
        for (const r of ranges) {
          const key = `${s.id}|${reason}|${r.from}|${r.to}`;
          if (this.#inflight.has(key)) continue;
          fresh.push(r);
          this.#inflight.set(key, { attempt: 0, s, r, reason, timer: this.#p.setTimer(() => this.#recheck(s, key, r, reason), GAP_RETRY_MS[0]) });
        }
        if (fresh.length) this.events.emit('gap', { seriesId: s.id, ranges: fresh, reason, attempt: 0 });
      }
    }
    this.#gapPending.clear();
  }

  #recheck(s: CoreSeries, key: string, r: TimeRange, reason: 'missing' | 'verify'): void {
    const f = this.#inflight.get(key);
    if (!f || this.#destroyed) return;
    const open = reason === 'missing' ? this.#missingIn(s, r) > 0 && !s.isConfirmedEmpty(r.from, r.to) : this.#unconfirmedIn(s, r);
    if (!open) { this.#inflight.delete(key); return; }
    f.attempt++;
    if (f.attempt === GAP_RETRY_MS.length) {
      // Back-off exhausted: say so once, keep the band visible, and drop to slow retries.
      this.events.emit('warning', { code: 'W_GAP_BACKOFF', message: `Range ${r.from}-${r.to} still ${reason === 'missing' ? 'missing' : 'unconfirmed'} after ${f.attempt} requests; retrying every ${GAP_SLOW_RETRY_MS / 60_000} min and on reconnect`, seriesId: s.id });
      f.timer = this.#p.setTimer(() => this.#recheck(s, key, r, reason), GAP_SLOW_RETRY_MS);
      return;
    }
    // Ranges that come due together are re-requested in one event.
    const dk = `${s.id}|${reason}`;
    const due = this.#retryDue.get(dk);
    if (due) { due.ranges.push(r); due.attempt = Math.max(due.attempt, f.attempt); } else this.#retryDue.set(dk, { s, reason, ranges: [r], attempt: f.attempt });
    if (this.#retryTimer === null) this.#retryTimer = this.#p.setTimer(() => this.#flushRetries(), 0);
    f.timer = this.#p.setTimer(() => this.#recheck(s, key, r, reason), f.attempt < GAP_RETRY_MS.length ? GAP_RETRY_MS[f.attempt] : GAP_SLOW_RETRY_MS);
  }

  /** Ranges in slow retry are asked for again now (the feed came back, or the page woke up). */
  #retrySlowGapsNow(): void {
    for (const [key, f] of this.#inflight) {
      if (f.attempt < GAP_RETRY_MS.length) continue;
      this.#p.clearTimer(f.timer);
      f.timer = this.#p.setTimer(() => this.#recheck(f.s, key, f.r, f.reason), 0);
    }
  }

  #flushRetries(): void {
    this.#retryTimer = null;
    if (this.#destroyed) return;
    for (const d of this.#retryDue.values()) {
      if (this.events.has('gap')) this.events.emit('gap', { seriesId: d.s.id, ranges: d.ranges.sort((a, b) => a.from - b.from), reason: d.reason, attempt: d.attempt });
    }
    this.#retryDue.clear();
  }

  #missingIn(s: CoreSeries, r: TimeRange): number {
    const st = s.base, tf = tfMs(this.#o.baseTimeframe);
    const expected = this.#o.calendar.missingSlots(r.from - tf, r.to + tf, this.#o.baseTimeframe);
    return expected - (st.lowerBound(r.to + 1) - st.lowerBound(r.from));
  }

  #unconfirmedIn(s: CoreSeries, r: TimeRange): boolean {
    const st = s.base;
    for (let i = st.lowerBound(r.from); i < st.n && st.t[i] <= r.to; i++) if (st.f[i] & F_UNCONFIRMED) return true;
    return false;
  }

  /** Bars of a series at the current (or given) timeframe, as plain objects with provenance flags. */
  getBars(s: CoreSeries, range?: TimeRange, tf: Timeframe = this.#tf): Array<Bar & { flags: number }> {
    const st = s.storeFor(tf);
    const a = range ? st.lowerBound(range.from) : 0, b = range ? st.lowerBound(range.to + 1) : st.n;
    const out: Array<Bar & { flags: number }> = [];
    for (let i = a; i < b; i++) out.push({ ...st.read(i), flags: st.f[i] });
    return out;
  }

  /** Open time of the newest bar confirmed final: the reconnect backfill starts here (§6.7). */
  lastConfirmedTime(s: CoreSeries): Ms | null { return s.rec.lastConfirmedTime(); }

  /** Open feed holes (slots expected but absent, not confirmed empty). */
  openGaps(s: CoreSeries): number {
    if (s.def.emptyIntervals !== 'gap') return 0;
    const st = s.base, tf = tfMs(this.#o.baseTimeframe);
    let n = 0;
    for (let i = 1; i < st.n; i++) if (st.gp[i] > 0 && !s.isConfirmedEmpty(st.t[i - 1] + tf, st.t[i] - tf)) n += st.gp[i];
    return n;
  }

  // ------------------------------------------------------------------ feed status & liveness (RT2)
  setFeedStatus(status: FeedStatus): void {
    if (status !== 'live' && status !== 'reconnecting' && status !== 'down') throw codeError('E_FEED_STATUS', 'status must be live | reconnecting | down');
    if (status === 'reconnecting') for (const s of this.series) s.rec.newEpoch();
    if (status === 'live') this.#beat();
    if (status === this.#feed) return;
    if (status === 'live') this.#retrySlowGapsNow();
    this.#feed = status;
    this.events.emit('feedStatus', { status, stale: false });
    this.#mark(D_BASE);
  }

  /** Liveness without data: lets a quiet market read as healthy. Events count too. */
  heartbeat(): void { this.#beat(); }

  #beat(): void {
    this.#lastBeat = this.#p.now();
    if (this.#staleShown) { this.#staleShown = 0; this.#staleEmitted = false; this.events.emit('feedStatus', { status: this.#feed, stale: false }); this.#mark(D_BASE); }
  }

  /** Called about once a second by the host scheduler. */
  tick(): void {
    if (this.#destroyed) return;
    const st = this.#staleFor();
    const shown = Math.floor(st / 1000);
    if (shown !== Math.floor(this.#staleShown / 1000)) { this.#staleShown = st; this.#mark(D_BASE); }
    if (st > 0 && !this.#staleEmitted) {
      this.#staleEmitted = true;
      this.events.emit('stale', { since: this.#lastBeat });
      this.events.emit('feedStatus', { status: this.#feed, stale: true });
    }
  }

  resume(pausedMs: number): void {
    this.#retrySlowGapsNow();
    this.tick();
    this.#viewChanged = true;
    this.#mark(D_BASE);
    this.events.emit('resume', { pausedMs });
  }

  #staleFor(): number {
    if (this.#feed !== 'live' || this.#lastBeat === 0) return 0;
    const d = this.#p.now() - this.#lastBeat;
    return d > this.#o.staleAfterMs ? d : 0;
  }

  setError(err: { message: string; retry?: boolean } | null): void {
    this.#error = err ? { message: String(err.message).slice(0, 200), canRetry: !!err.retry } : null;
    this.#mark(D_BASE);
  }

  // ------------------------------------------------------------------ timeframe & view
  setTimeframe(tf: Timeframe): void {
    if (!isTimeframe(tf)) throw codeError('E_TIMEFRAME', `Unsupported timeframe '${String(tf)}'`);
    if (tfMs(tf) < tfMs(this.#o.baseTimeframe)) throw codeError('E_TIMEFRAME', `Timeframe ${tf} is finer than the base ${this.#o.baseTimeframe}`);
    if (tf === this.#tf) return;
    const fr = this.#frame;
    if (fr && this.index.n > 0) {
      const live = atLive(this.#view.tv);
      const x = this.#view.crosshair ? this.#view.crosshair.x : fr.plotW - this.#view.tv.s * 2;
      const slot = Math.max(0, Math.min(this.index.last, Math.round(iOf(x, this.index.last, this.#view.tv, fr.plotW))));
      this.#anchor = { t: this.index.times[slot], x, live };
    }
    this.#tf = tf;
    for (const s of this.series) s.storeFor(tf, true);
    this.#axisMayShrink = true; this.#viewChanged = true;
    this.#mark(D_BASE);
  }

  dispatch(a: ViewAction): void {
    const fr = this.#frame;
    const W = fr ? fr.plotW : this.#o.width - this.#axisW, H = fr ? fr.plotH : this.#o.height - TIME_AXIS_H;
    const prev = this.#view;
    this.#view = reduce(prev, a, { L: this.index.last, W, H, shown: this.#shown });
    if (this.#view === prev) return;
    if (prev.tv !== this.#view.tv || prev.priceMode !== this.#view.priceMode || prev.manual !== this.#view.manual) {
      this.#viewChanged = true;
      if (atLive(this.#view.tv)) this.#newSinceAway = 0;
      if (prev.priceMode !== this.#view.priceMode) this.events.emit('priceMode', { mode: this.#view.priceMode });
      this.#mark(D_BASE);
    } else this.#mark(D_OVERLAY);
    if (a.type === 'crosshair' || a.type === 'crosshairOff') this.#emitCrosshair();
    if (a.type === 'gesture' && !a.active) { this.#viewChanged = true; this.#mark(D_BASE); }
  }

  // ------------------------------------------------------------------ Range Inspector (C, §10.3)
  get measureArmed(): boolean { return this.#armed !== 'none'; }
  #help = false;
  get help(): boolean { return this.#help; }
  #hint = '';
  setHint(text: string): void { const t = String(text).slice(0, 80); if (t !== this.#hint) { this.#hint = t; this.#mark(D_OVERLAY); } }
  showHelp(on: boolean): void { if (on !== this.#help) { this.#help = on; this.#mark(D_OVERLAY); } }

  /** The Measure button: the next press (or drag) on the plot selects a range. */
  armMeasure(on: boolean): void {
    const next = on ? 'fresh' : 'none';
    if (next === this.#armed) return;
    this.#armed = next;
    this.#mark(D_OVERLAY);
  }

  #slotTime(x: number): Ms | null {
    const fr = this.#frame;
    if (!fr || this.index.n === 0) return null;
    const slot = Math.max(0, Math.min(this.index.last, Math.round(iOf(x, this.index.last, this.#view.tv, fr.plotW))));
    return this.index.times[slot];
  }

  #setSel(a: Ms, b: Ms): void {
    const lo = Math.min(a, b), hi = Math.max(a, b);
    this.#sel = { from: lo, end: this.#o.calendar.next(hi, this.#tf) - 1, live: hi >= this.index.times[this.index.last] };
    this.#selCache = null;
    this.#mark(D_OVERLAY);
  }

  /** Pointer input for the inspector: start (optionally on an edge), move, end. */
  measure(phase: 'start' | 'move' | 'end', x: number, edge?: 'a' | 'b'): void {
    if (phase === 'start') {
      const t = this.#slotTime(x);
      if (t === null) return;
      const cur = edge ? this.#measureState()?.stats : null;
      if (cur) this.#selAnchor = edge === 'a' ? cur.to : cur.from;
      else if (this.#armed !== 'extend' || this.#selAnchor === null) this.#selAnchor = t;
      this.#armed = 'none';
      this.#selDragging = true;
      this.#setSel(this.#selAnchor, t);
      return;
    }
    if (!this.#selDragging || this.#selAnchor === null) return;
    const t = Number.isFinite(x) ? this.#slotTime(x) : null;
    if (t !== null) this.#setSel(this.#selAnchor, t);
    if (phase === 'end') { this.#selDragging = false; this.#selCache = null; this.#mark(D_OVERLAY); this.#emitRange(); }
  }

  /** Touch: 'Measure from here' anchors at the crosshair bar; the next tap or drag sets the other end. */
  measureFromCrosshair(): void {
    const ch = this.#view.crosshair;
    const t = ch ? this.#slotTime(ch.x) : null;
    if (t === null) return;
    this.#selAnchor = t;
    this.#armed = 'extend';
    this.#setSel(t, t);
    this.dispatch({ type: 'crosshairOff' });
  }

  /** Keyboard (M, then arrows): select index slots a..b; final emits rangeSelect. */
  measureSlots(a: number, b: number, final: boolean): void {
    if (this.index.n === 0) return;
    const c = (i: number) => this.index.times[Math.max(0, Math.min(this.index.last, i))];
    this.#selAnchor = c(a);
    this.#selDragging = !final;
    this.#setSel(c(a), c(b));
    if (final) this.#emitRange();
  }

  /** API: select a time range (bar open times, inclusive), or clear with null. */
  setMeasure(range: TimeRange | null): void {
    if (!range) {
      const had = this.#sel !== null;
      this.#sel = null; this.#selAnchor = null; this.#selDragging = false; this.#armed = 'none'; this.#selCache = null;
      this.#mark(D_OVERLAY);
      if (had) this.events.emit('rangeSelect', null);
      return;
    }
    if (!Number.isFinite(range.from) || !Number.isFinite(range.to)) throw codeError('E_INVALID_INPUT', 'range needs finite from and to');
    const cal = this.#o.calendar;
    this.#setSel(cal.bucket(range.from, this.#tf), cal.bucket(range.to, this.#tf));
    this.#emitRange();
  }

  /** Current inspector stats (null without a selection). */
  getMeasure(): RangeStats | null { return this.#measureState()?.stats ?? null; }

  /** Headless: stats of the main series for any range, without touching the selection. */
  rangeStats(range: TimeRange, tf: Timeframe = this.#tf): RangeStats | null {
    const cal = this.#o.calendar;
    return this.#statsFor(cal.bucket(range.from, tf), cal.next(cal.bucket(range.to, tf), tf) - 1, false, tf);
  }

  #emitRange(): void {
    if (this.events.has('rangeSelect')) this.events.emit('rangeSelect', this.getMeasure());
  }

  #statsFor(from: Ms, end: Ms, live: boolean, tf: Timeframe): RangeStats | null {
    const main = this.#main();
    if (!main) return null;
    const cal = this.#o.calendar, baseTf = this.#o.baseTimeframe, gaps = main.def.emptyIntervals === 'gap';
    const disp = main.storeFor(tf), conf = (a: Ms, b: Ms) => main.isConfirmedEmpty(a, b);
    const j0 = disp.lowerBound(cal.bucket(from, tf));
    const j1 = live ? disp.n - 1 : disp.lowerBound(end + 1) - 1;
    let s = rangeStats(disp, j0, j1, { countGaps: gaps && tf === baseTf, isConfirmedEmpty: conf, tfMs: tfMs(tf), barsPerYear: cal.slotsPerYear?.(tf), live: live && j1 === disp.n - 1 });
    if (s && gaps && tf !== baseTf) {
      // honest at any timeframe: count missing base bars, so the number does not change when the timeframe does
      const b = main.base, k0 = b.lowerBound(s.from), k1 = live ? b.n - 1 : b.lowerBound(end + 1) - 1;
      const missing = countMissing(b, k0, k1, tfMs(baseTf), conf);
      s = withMissing(s, missing, Math.max(0, k1 - k0 + 1) + missing);
    }
    return s;
  }

  #measureState(): FrameMeasure | null {
    const sel = this.#sel;
    if (!sel) return null;
    const key = `${this.#statsRev}|${this.#tf}|${sel.from}|${sel.end}|${sel.live}|${this.#selDragging}`;
    if (this.#selCache && this.#selCache.key === key) return this.#selCache.m;
    const stats = this.index.n ? this.#statsFor(sel.from, sel.end, sel.live, this.#tf) : null;
    const m: FrameMeasure | null = stats
      ? { stats, s0: this.index.floorSlot(stats.from), s1: this.index.floorSlot(stats.to), dragging: this.#selDragging, baseTf: this.#o.baseTimeframe }
      : null;
    this.#selCache = { key, m };
    return m;
  }

  #emitCrosshair(): void {
    if (!this.events.has('crosshair')) return;
    const fr = this.#frame, ch = this.#view.crosshair;
    if (!fr || !ch || !this.#shown || this.index.n === 0) { this.events.emit('crosshair', { time: null, price: null, bar: null }); return; }
    const slot = Math.max(0, Math.min(this.index.last, Math.round(iOf(ch.x, this.index.last, this.#view.tv, fr.plotW))));
    const t = this.index.times[slot];
    const m = this.#main();
    let bar: Bar | null = null;
    if (m) { const st = m.storeFor(this.#tf); const j = st.indexOf(t); if (j >= 0) bar = st.read(j); }
    const price = this.#shown.max - (ch.y / fr.plotH) * (this.#shown.max - this.#shown.min);
    this.events.emit('crosshair', { time: t, price, bar });
  }

  /** Visible time range of the last frame. */
  getVisibleRange(): TimeRange | null {
    const fr = this.#frame;
    if (!fr || this.index.n === 0 || fr.i1 < fr.i0) return null;
    return { from: this.index.times[fr.i0], to: this.index.times[fr.i1] };
  }

  setVisibleRange(r: TimeRange): void {
    const fr = this.#frame;
    if (!fr || this.index.n === 0 || !(r.to > r.from)) return;
    const a = this.index.floorSlot(r.from), b = this.index.floorSlot(r.to);
    const s = Math.max(1.5, Math.min(60, fr.plotW / Math.max(1, b - a + 1)));
    this.#view = { ...this.#view, tv: clampView(anchorSlot({ s, r: 0 }, b, fr.plotW - s / 2, this.index.last, fr.plotW), this.index.last, fr.plotW) };
    this.#viewChanged = true;
    this.#mark(D_BASE);
  }

  resize(width: number, height: number, dpr: number): void {
    if (width === this.#o.width && height === this.#o.height && dpr === this.#o.dpr) return;
    this.#o = { ...this.#o, width: Math.max(0, width), height: Math.max(0, height), dpr: Math.max(0.5, dpr) };
    this.#axisMayShrink = true; this.#viewChanged = true;
    this.#mark(D_BASE);
  }

  hitTest(x: number, y: number): Hit['id'] | null {
    for (const h of this.#ovHits) if (x >= h.x && x <= h.x + h.w && y >= h.y && y <= h.y + h.h) return h.id;
    for (const h of this.#baseHits) if (x >= h.x && x <= h.x + h.w && y >= h.y && y <= h.y + h.h) return h.id;
    return null;
  }

  get plotWidth(): number { return this.#frame ? this.#frame.plotW : this.#o.width - this.#axisW; }
  get plotHeight(): number { return this.#frame ? this.#frame.plotH : this.#o.height - TIME_AXIS_H; }

  /** x of slot i (CSS px) in the last frame; used by keyboard crosshair moves. */
  slotX(i: number): number { return this.#frame ? xOf(i, this.index.last, this.#view.tv, this.#frame.plotW) : 0; }
  slotAt(x: number): number { return this.#frame ? Math.round(iOf(x, this.index.last, this.#view.tv, this.#frame.plotW)) : 0; }

  // ------------------------------------------------------------------ frame
  get dirty(): boolean { return this.#dirty !== 0; }

  #mark(bits: number): void {
    if (this.#destroyed) return;
    const was = this.#dirty;
    this.#dirty |= bits;
    if (!was) this.#p.requestRender();
  }

  /** Builds the display lists for whatever is dirty. Returns which layers changed. */
  render(base: DisplayList, overlay: DisplayList): { base: boolean; overlay: boolean } {
    const d = this.#dirty;
    if (!d && this.#frame) return { base: false, overlay: false };
    this.#dirty = 0;
    let drewBase = false;
    if (d & D_BASE || !this.#frame) {
      this.#prepare();
      base.reset(); this.#baseHits = [];
      buildBase(base, this.#frame!, this.#baseHits);
      drewBase = true;
    }
    const fr = this.#frame!;
    fr.crosshair = this.#view.crosshair;
    fr.inspect = this.#measureState();
    fr.measureArmed = this.#armed !== 'none';
    fr.help = this.#help;
    fr.hint = this.#hint;
    overlay.reset(); this.#ovHits = [];
    buildOverlay(overlay, fr, this.#ovHits);
    return { base: drewBase, overlay: true };
  }

  /** Convenience for tests and headless use: builds both layers into fresh lists. */
  buildScene(): { base: DisplayList; overlay: DisplayList; hits: Hit[] } {
    const base = new DisplayList(), overlay = new DisplayList();
    this.#dirty |= D_BASE;
    this.render(base, overlay);
    return { base, overlay, hits: [...this.#ovHits, ...this.#baseHits] };
  }

  #main(): CoreSeries | null {
    return this.series.find((s) => s.visible && s.def.type === 'candles') ?? this.series.find((s) => s.visible) ?? null;
  }

  #prepare(): void {
    this.#statsRev++;
    if (this.#loadingOlder) {
      const m = this.#main();
      if (!m || m.base.n === 0 || m.base.firstT !== this.#needHistoryFor) {   // older bars arrived (or the series went away)
        this.#loadingOlder = false;
        if (this.#olderTimer !== null) { this.#p.clearTimer(this.#olderTimer); this.#olderTimer = null; }
      }
    }
    const o = this.#o, tf = this.#tf, tfm = tfMs(tf), cal = o.calendar;
    const visible = this.series.filter((s) => s.visible);
    const stores = visible.map((s) => s.storeFor(tf));
    const sources: IndexSource[] = visible.map((s, k) => ({
      store: stores[k], tfMs: tfm, reserveGaps: s.def.emptyIntervals === 'gap', next: cal.id === '24/7' ? undefined : (t: Ms) => cal.next(t, tf),
      isConfirmedEmpty: (a: Ms, b: Ms) => s.isConfirmedEmpty(a, b),
    }));
    const ceSig = visible.map((s) => s.confirmedEmpty.length).join('.');
    const wasEmpty = this.index.n === 0;
    const sync = this.index.sync(sources, tf + ':' + ceSig);
    const L = this.index.last;

    // layout
    const plotH = Math.max(10, o.height - TIME_AXIS_H);
    let plotW = Math.max(10, o.width - this.#axisW);
    let tv = this.#view.tv;
    if (sync.changed) {
      if (this.#anchor) {
        const a = this.#anchor;
        tv = a.live ? { s: tv.s, r: DEFAULT_RIGHT_OFFSET } : anchorSlot(tv, this.index.floorSlot(o.calendar.bucket(a.t, tf)), a.x, L, plotW);
        this.#anchor = null;
      } else if (this.#goLive || wasEmpty) {
        tv = { s: tv.s, r: DEFAULT_RIGHT_OFFSET };
      } else if (sync.appendedRight > 0 && !atLive(tv)) {
        tv = { s: tv.s, r: tv.r - sync.appendedRight };   // keep the bars the user is studying still
        this.#newSinceAway += sync.appendedRight;
      }
      this.#goLive = false;
    }
    tv = clampView(tv, L, plotW);
    if (tv !== this.#view.tv) this.#view = { ...this.#view, tv };
    let [i0, i1] = visibleSlots(L, tv, plotW);

    // price range
    const main = this.#main();
    const ext = this.#ext;
    let lo = Infinity, hi = -Infinity, clipT = Infinity, volMax = 0;
    visible.forEach((s, k) => {
      const st = stores[k];
      if (st.n === 0 || i1 < i0) return;
      const j0 = st.lowerBound(this.index.times[i0]);
      const j1 = st.lowerBound(this.index.times[i1] + 1) - 1;
      if (j1 < j0) return;
      if (s.def.type === 'candles') {
        candleExtent(st, j0, j1, this.#view.priceMode === 'robust' ? 'robust' : 'auto', o.robustK, ext);
        if (s === main) { clipT = ext.clipT; for (let j = j0; j <= j1; j++) if (st.v[j] > volMax) volMax = st.v[j]; }
        lo = Math.min(lo, ext.min); hi = Math.max(hi, ext.max);
      } else {
        for (let j = j0; j <= j1; j++) { if (st.c[j] < lo) lo = st.c[j]; if (st.c[j] > hi) hi = st.c[j]; }
      }
    });
    const withVol = !!main && main.def.type === 'candles' && main.def.volume !== false;
    let price: PriceRange | null = null;
    if (this.#view.priceMode === 'manual' && this.#view.manual) price = this.#view.manual;
    else if (lo <= hi) {
      const target = withMargins(lo, hi, 0.08, withVol ? 0.22 : 0.08);
      price = settle(this.#shown, target, this.#viewChanged || this.#view.gesture);
    } else if (this.#shown) price = this.#shown;
    this.#shown = price;

    // axis width with hysteresis (grow now, shrink only on resize / timeframe / replace)
    const mainStore = main ? main.storeFor(tf) : null;
    const decimals = displayDecimals(mainStore && mainStore.n ? mainStore.c[mainStore.n - 1] : price ? price.max : 1, main?.def.priceFormat?.precision, main?.def.priceFormat?.tickSize);
    if (price) {
      const f = `400 11px ${o.theme.font}`;
      const w = Math.max(this.#p.measureText(this.#fmt.price(price.max, decimals), f), this.#p.measureText(this.#fmt.price(price.min, decimals), f));
      const need = Math.max(56, Math.ceil(w + 18));
      if (need > this.#axisW || (this.#axisMayShrink && need < this.#axisW)) {
        this.#axisW = need;
        plotW = Math.max(10, o.width - this.#axisW);
        tv = clampView(tv, L, plotW);
        this.#view = { ...this.#view, tv };
        [i0, i1] = visibleSlots(L, tv, plotW);
      }
    }
    this.#axisMayShrink = false;
    this.#viewChanged = false;

    // state
    const hasData = stores.some((st) => st.n > 0);
    const state: Frame['state'] = this.#error ? 'error' : hasData ? 'ready' : this.#historyCalls > 0 ? 'empty' : 'loading';
    const live = atLive(tv);
    if (live) this.#newSinceAway = 0;

    this.#frame = {
      dpr: o.dpr, width: o.width, height: o.height, plotW, plotH, axisW: this.#axisW, timeH: TIME_AXIS_H,
      theme: o.theme, hollowUp: o.hollowUp, tf, tfMs: tfm, symbol: o.symbol, watermark: o.watermark, inspectorPanel: o.inspectorPanel,
      times: this.index.times, L, i0, i1, view: tv,
      price, clipT, volMax: withVol ? volMax : 0, decimals,
      series: visible.map((s, k): FrameSeries => ({
        id: s.id, type: s.def.type, name: s.def.name ?? s.id, store: stores[k],
        color: s.def.color ?? o.theme.accent, lineWidth: s.def.lineWidth ?? 1.5,
        volume: s.def.type === 'candles' && s.def.volume !== false && s === main,
        gapPolicy: s.def.emptyIntervals === 'gap',
        isConfirmedEmpty: (a, b) => s.isConfirmedEmpty(a, b),
      })),
      main: null,
      state, errorMessage: this.#error?.message ?? '', canRetry: this.#error?.canRetry ?? false,
      feed: this.#feed, staleForMs: this.#staleFor(),
      priceMode: this.#view.priceMode, newSinceAway: this.#newSinceAway, atLive: live,
      crosshair: this.#view.crosshair, inspect: null, measureArmed: false, help: false, hint: '', loadingOlder: this.#loadingOlder, fmt: this.#fmt, tz: this.#tz,
      measure: (t, f) => this.#p.measureText(t, f), ticks: this.#ticks, tticks: this.#tticks,
    };
    this.#frame.main = main ? this.#frame.series[visible.indexOf(main)] : null;

    // view events and infinite-history hook
    if (state === 'ready' && i1 >= i0) {
      const sig = `${this.index.times[i0]}|${this.index.times[i1]}|${tv.s.toFixed(3)}|${live}`;
      if (sig !== this.#lastViewSig) {
        this.#lastViewSig = sig;
        this.events.emit('viewChange', { from: this.index.times[i0], to: this.index.times[i1], barSpacing: tv.s, atLive: live });
      }
      // One request per distinct oldest bar: if the host has nothing older, it is never asked again in a loop.
      if (main && i0 <= NEED_HISTORY_EDGE && main.base.n > 0 && main.base.firstT !== this.#needHistoryFor && this.events.has('needHistory')) {
        this.#needHistoryFor = main.base.firstT;
        this.#loadingOlder = true;
        if (this.#olderTimer !== null) this.#p.clearTimer(this.#olderTimer);
        this.#olderTimer = this.#p.setTimer(() => { this.#olderTimer = null; this.#loadingOlder = false; this.#mark(D_BASE); }, OLDER_TIMEOUT_MS);
        this.#frame!.loadingOlder = true;
        // suggestedCount is in base-timeframe bars: two screens' worth at the current timeframe
        const ratio = Math.max(1, Math.round(tfMs(this.#tf) / tfMs(this.#o.baseTimeframe)));
        this.events.emit('needHistory', { seriesId: main.id, before: main.base.firstT, suggestedCount: Math.max(300, 2 * (i1 - i0)) * ratio });
      }
    }
  }

  // ------------------------------------------------------------------ stats & teardown
  stats(): Record<string, unknown> {
    const series: Record<string, unknown> = {};
    for (const s of this.series) {
      series[s.id] = { ...emptyStats(), ...s.rec.stats, bars: s.base.n, bytes: s.base.bytes(), gapsOpen: this.openGaps(s), epoch: s.rec.epoch };
    }
    return {
      series, listeners: this.events.count(), pendingTimers: this.#inflight.size + (this.#gapTimer ? 1 : 0),
      slots: this.index.n, timeframe: this.#tf, feed: this.#feed, stale: this.#staleFor() > 0, axisWidth: this.#axisW,
    };
  }

  destroy(): void {
    if (this.#destroyed) return;
    this.#destroyed = true;
    if (this.#gapTimer !== null) this.#p.clearTimer(this.#gapTimer);
    if (this.#retryTimer !== null) this.#p.clearTimer(this.#retryTimer);
    if (this.#olderTimer !== null) this.#p.clearTimer(this.#olderTimer);
    this.#retryDue.clear();
    for (const f of this.#inflight.values()) this.#p.clearTimer(f.timer);
    this.#inflight.clear(); this.#gapPending.clear();
    this.events.clear();
    this.series.length = 0;
    this.#frame = null;
  }

  get destroyed(): boolean { return this.#destroyed; }
}

function lineToBar(p: LinePoint | Bar): Bar & { eventTime?: Ms; seq?: number; final?: boolean } {
  if (p && typeof (p as LinePoint).value === 'number') {
    const q = p as LinePoint;
    return { t: q.t, o: q.value, h: q.value, l: q.value, c: q.value, v: 0, eventTime: q.eventTime, seq: q.seq, final: q.final };
  }
  return p as Bar;
}

/** Merges overlapping/adjacent ranges and splits them into request-sized chunks. */
export function coalesce(ranges: TimeRange[], tf: number, maxBars: number): TimeRange[] {
  if (!ranges.length) return [];
  const sorted = [...ranges].sort((a, b) => a.from - b.from);
  const merged: TimeRange[] = [];
  for (const r of sorted) {
    const last = merged[merged.length - 1];
    if (last && r.from <= last.to + tf) last.to = Math.max(last.to, r.to); else merged.push({ from: r.from, to: r.to });
  }
  const out: TimeRange[] = [];
  const span = maxBars * tf;
  for (const r of merged) for (let a = r.from; a <= r.to; a += span) out.push({ from: a, to: Math.min(r.to, a + span - tf) });
  return out;
}

export function codeError(code: string, message: string): Error {
  const e = new Error(`[${code}] ${message}`);
  (e as Error & { code: string }).code = code;
  return e;
}
