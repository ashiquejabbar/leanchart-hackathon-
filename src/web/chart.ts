// createChart: the public facade and DOM adapter (§11). The DOM holds two canvases, a focusable
// wrapper and a visually hidden text node for on-demand announcements. No series data ever
// lands in the DOM or on window (§13).
import type { ChartEvents, LinePoint, SeriesDefinition } from '../core/core.ts';
import { ChartCore, codeError, CoreSeries } from '../core/core.ts';
import type { Chaos, ChaosOptions } from '../core/chaos.ts';
import { createChaos } from '../core/chaos.ts';
import type { Calendar } from '../core/data/calendar.ts';
import { continuousCalendar, isTimeframe } from '../core/data/calendar.ts';
import { fx24x5, usEquities } from '../core/data/sessions.ts';
import type { HistoryOptions } from '../core/data/reconciler.ts';
import type { PriceMode } from '../core/scale/price-scale.ts';
import { DisplayList } from '../core/scene/display-list.ts';
import { SHORTCUTS } from '../core/scene/builder.ts';
import type { RangeStats } from '../core/range-stats.ts';
import type { Theme } from '../core/scene/theme.ts';
import { cvd, DARK, LIGHT, mergeTheme } from '../core/scene/theme.ts';
import { fullTimeLabel, TzReader } from '../core/scale/ticks.ts';
import type { ApplyResult, Bar, LiveEvent, Ms, Timeframe, TimeRange } from '../core/types.ts';
import { emptyStats } from '../core/types.ts';
import { drawDisplayList } from './canvas-renderer.ts';
import { Disposables } from './disposables.ts';
import type { PointerIn } from './gestures.ts';
import { GestureRecognizer } from './gestures.ts';
import type { FrameClient } from './scheduler.ts';
import { scheduler } from './scheduler.ts';

export interface ChartOptions {
  /** Display timeframe. Default '1m'. */
  timeframe?: Timeframe;
  /** Resolution of the stored data; display timeframes are aggregated from it. Default = timeframe. */
  baseTimeframe?: Timeframe;
  theme?: 'light' | 'dark' | (Partial<Theme> & { base?: 'light' | 'dark' });
  palette?: 'classic' | 'cvd';
  candleStyle?: 'hollow' | 'filled';
  timeZone?: 'local' | 'UTC';
  locale?: string;
  symbol?: string;
  /**
   * Market hours: '24/7' (default, crypto), 'fx-24x5', 'us-equities', or a calendar from sessionCalendar().
   * Closed hours are neither slots nor gaps. Fixed at creation.
   */
  calendar?: '24/7' | 'fx-24x5' | 'us-equities' | Calendar;
  /** Per-user watermark text drawn faintly behind the data, e.g. the viewer's account id. */
  watermark?: string;
  /**
   * Draw the Range Inspector's stats panel on the chart (default true). Set false when your app shows
   * the stats itself from the 'rangeSelect' event; the selected band, its handles and Esc still work.
   */
  inspectorPanel?: boolean;
  priceMode?: PriceMode;
  robustK?: number;
  staleAfterMs?: number;
  maxBars?: number;
  maxBarsPerRequest?: number;
  /** Mouse wheel zooms (default true). */
  wheelZoom?: boolean;
  /** Full-screen hosts: capture every touch (touch-action: none) instead of letting vertical swipes scroll the page. */
  captureAllTouch?: boolean;
  /** Bad data throws instead of being counted (development). */
  strict?: boolean;
  /** Exposes chart.debug (stats and counters) for test harnesses. */
  debug?: boolean;
  /** Fixed size instead of following the container (autoSize). */
  width?: number;
  height?: number;
}

export interface SeriesApi {
  readonly id: string;
  setHistory(bars: ReadonlyArray<Bar | LinePoint>, opts?: HistoryOptions): ApplyResult;
  push(event: LiveEvent | LinePoint | ReadonlyArray<LiveEvent | LinePoint>): ApplyResult;
  newEpoch(): void;
  lastConfirmedTime(): Ms | null;
  getBars(range?: TimeRange): ReadonlyArray<Readonly<Bar & { flags: number }>>;
  stats(): Readonly<Record<string, unknown>>;
  setVisible(visible: boolean): void;
  applyOptions(patch: Partial<Pick<SeriesDefinition, 'color' | 'lineWidth' | 'volume' | 'priceFormat' | 'name'>>): void;
  remove(): void;
}

export interface ChartApi {
  addSeries(def: SeriesDefinition): SeriesApi;
  removeSeries(id: string): boolean;
  setTimeframe(tf: Timeframe): void;
  getTimeframe(): Timeframe;
  setFeedStatus(status: 'live' | 'reconnecting' | 'down'): void;
  heartbeat(): void;
  setError(err: { message: string; retry?: () => void } | null): void;
  setVisibleRange(range: TimeRange): void;
  getVisibleRange(): TimeRange | null;
  fitContent(): void;
  /** Range Inspector: select bars from..to (open times, inclusive), or clear with null. Emits 'rangeSelect'. */
  setMeasure(range: TimeRange | null): void;
  /** Stats of the current selection (live-updating when it ends at the forming bar). */
  getMeasure(): RangeStats | null;
  /** Range stats for any range of the main series, without selecting it. */
  rangeStats(range: TimeRange): RangeStats | null;
  scrollToLive(): void;
  setPriceMode(mode: PriceMode): void;
  resize(width?: number, height?: number): void;
  applyOptions(patch: ChartOptions): void;
  on<K extends keyof ChartEvents>(type: K, fn: (e: ChartEvents[K]) => void): () => void;
  destroy(): void;
  readonly destroyed: boolean;
  readonly debug?: ChartDebug;
}

export interface ChartDebug {
  stats(): Record<string, unknown>;
  /** Live resource counts; all zero after destroy(). */
  resources(): Record<string, number>;
  /**
   * Seeded chaos on this chart's live input (test harnesses and demos): duplicates, reorders within
   * windowMs, drops. Applies to every series' push(). Pass null to turn it off. Returns the counters.
   */
  chaos(options: ChaosOptions | null): Readonly<Chaos['counts']> | null;
}

function css(el: HTMLElement, props: Record<string, string>): void {
  const st = el.style as unknown as Record<string, string>;
  for (const k in props) st[k] = props[k];
}

const OPTION_KEYS: ReadonlyArray<keyof ChartOptions> = ['timeframe', 'baseTimeframe', 'theme', 'palette', 'candleStyle', 'timeZone', 'locale', 'symbol', 'watermark', 'inspectorPanel', 'calendar',
  'priceMode', 'robustK', 'staleAfterMs', 'maxBars', 'maxBarsPerRequest', 'wheelZoom', 'captureAllTouch', 'strict', 'debug', 'width', 'height'];

/** Copies only known keys into a null-prototype object; __proto__ / constructor / prototype can never pass (S1). */
function sanitize(input: unknown): ChartOptions {
  const out = Object.create(null) as ChartOptions;
  if (!input || typeof input !== 'object') return out;
  for (const k of OPTION_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(input, k)) continue;
    const v = (input as Record<string, unknown>)[k];
    if (k === 'theme' && v && typeof v === 'object') {
      const t = Object.create(null) as Record<string, unknown>;
      for (const tk of Object.keys(v)) if (tk !== '__proto__' && tk !== 'constructor' && tk !== 'prototype') t[tk] = (v as Record<string, unknown>)[tk];
      (out as Record<string, unknown>)[k] = t;
    } else (out as Record<string, unknown>)[k] = v;
  }
  return out;
}

function resolveTheme(o: ChartOptions): Theme {
  const t = o.theme;
  let base = LIGHT;
  if (t === 'dark' || (t && typeof t === 'object' && t.base === 'dark')) base = DARK;
  let theme = t && typeof t === 'object' ? mergeTheme(base, t) : base;
  if (o.palette === 'cvd') theme = cvd(theme);
  return theme;
}

function resolveCalendar(c: unknown): Calendar {
  if (c === undefined || c === '24/7') return continuousCalendar;
  if (c === 'fx-24x5') return fx24x5();
  if (c === 'us-equities') return usEquities();
  const k = c as Partial<Calendar> | null;
  if (k && typeof k === 'object' && typeof k.bucket === 'function' && typeof k.next === 'function' && typeof k.missingSlots === 'function') return k as Calendar;
  throw codeError('E_CALENDAR', "calendar must be '24/7', 'fx-24x5', 'us-equities' or a sessionCalendar()");
}

const num = (v: unknown, d: number, lo: number, hi: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d);

export function createChart(container: HTMLElement, options: ChartOptions = {}): ChartApi {
  if (!container || typeof (container as HTMLElement).appendChild !== 'function') throw codeError('E_CONTAINER', 'createChart needs a container element');
  let opts = sanitize(options);
  const tf = opts.timeframe ?? '1m';
  if (!isTimeframe(tf)) throw codeError('E_TIMEFRAME', `Unsupported timeframe '${String(tf)}'`);
  const reg = new Disposables();
  const doc = container.ownerDocument;
  const win = doc.defaultView ?? window;

  // ---------------------------------------------------------------- DOM
  const root = doc.createElement('div');
  // CSSOM property writes only: allowed under a strict style-src CSP (no style attributes)
  css(root, { position: 'relative', width: '100%', height: '100%', overflow: 'hidden', userSelect: 'none', webkitUserSelect: 'none', outline: 'none', webkitTapHighlightColor: 'transparent' });
  root.style.touchAction = opts.captureAllTouch ? 'none' : 'pan-y';
  root.tabIndex = 0;
  root.setAttribute('role', 'img');
  root.setAttribute('aria-roledescription', 'interactive price chart');
  const mkCanvas = () => {
    const c = doc.createElement('canvas');
    css(c, { position: 'absolute', left: '0', top: '0', width: '100%', height: '100%', display: 'block' });
    c.setAttribute('aria-hidden', 'true');
    root.appendChild(c);
    return c;
  };
  const baseCanvas = mkCanvas(), overlayCanvas = mkCanvas();
  const live = doc.createElement('div');
  live.setAttribute('aria-live', 'polite');
  css(live, { position: 'absolute', width: '1px', height: '1px', margin: '-1px', overflow: 'hidden', clip: 'rect(0 0 0 0)', whiteSpace: 'nowrap' });
  root.appendChild(live);
  container.appendChild(root);
  reg.add('other', () => { root.remove(); });
  const baseCtx = baseCanvas.getContext('2d', { alpha: false }) as CanvasRenderingContext2D;
  const ovCtx = overlayCanvas.getContext('2d') as CanvasRenderingContext2D;

  // text measurement with a bounded cache
  const measureCtx = doc.createElement('canvas').getContext('2d') as CanvasRenderingContext2D;
  const mcache = new Map<string, number>();
  const measureText = (text: string, font: string): number => {
    const key = font + '\u0000' + text;
    let w = mcache.get(key);
    if (w === undefined) {
      measureCtx.font = font;
      w = measureCtx.measureText(text).width;
      if (mcache.size > 1024) mcache.delete(mcache.keys().next().value as string);
      mcache.set(key, w);
    }
    return w;
  };

  // ---------------------------------------------------------------- core
  let theme = resolveTheme(opts);
  const client: FrameClient = { frame: () => frame(), tick: () => core.tick() };
  const core = new ChartCore({
    now: () => Date.now(),
    measureText,
    setTimer: (fn, ms) => reg.timeout(fn, ms),
    clearTimer: (h) => reg.clearTimeout(h),
    requestRender: () => scheduler.request(client),
  }, {
    calendar: resolveCalendar(opts.calendar),
    timeframe: tf, baseTimeframe: opts.baseTimeframe ?? tf, theme, hollowUp: opts.candleStyle !== 'filled',
    timeZone: opts.timeZone === 'UTC' ? 'UTC' : 'local', locale: opts.locale, symbol: typeof opts.symbol === 'string' ? opts.symbol.slice(0, 40) : '',
    watermark: typeof opts.watermark === 'string' ? opts.watermark.slice(0, 80) : '',
    inspectorPanel: opts.inspectorPanel !== false,
    priceMode: opts.priceMode === 'auto' || opts.priceMode === 'manual' ? opts.priceMode : 'robust',
    robustK: num(opts.robustK, 6, 2, 50), staleAfterMs: num(opts.staleAfterMs, 10_000, 1000, 3_600_000),
    maxBars: num(opts.maxBars, 50_000, 1000, 5_000_000), maxBarsPerRequest: num(opts.maxBarsPerRequest, 1000, 10, 100_000),
  });
  scheduler.register(client);
  reg.add('other', () => scheduler.unregister(client));
  const strict = opts.strict === true;
  const checkStrict = (r: ApplyResult): ApplyResult => {
    if (strict && r.rejected > 0) throw codeError('E_INVALID_BAR', `${r.rejected} event(s) rejected (strict mode)`);
    return r;
  };

  const baseDL = new DisplayList(), ovDL = new DisplayList();
  let frames = 0, lastFrameMs = 0, destroyed = false;

  function frame(): void {
    if (destroyed || baseCanvas.width === 0 || baseCanvas.height === 0) return;
    const t0 = performance.now();
    const r = core.render(baseDL, ovDL);
    if (r.base) drawDisplayList(baseCtx, baseDL);
    if (r.overlay) { ovCtx.setTransform(1, 0, 0, 1, 0, 0); ovCtx.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height); drawDisplayList(ovCtx, ovDL); }
    frames++; lastFrameMs = performance.now() - t0;
  }

  function label(): void {
    const s = core.series[0];
    const n = s ? s.base.n : 0;
    const last = n ? s.base.c[n - 1] : null;
    root.setAttribute('aria-label', `${opts.symbol ? opts.symbol + ' ' : ''}${core.timeframe} chart${last !== null ? `, last ${last}` : ''}. Press S for a summary, arrow keys to inspect, M to measure, ? for shortcuts.`);
  }

  // ---------------------------------------------------------------- size: synchronous redraw inside ResizeObserver (no blank frame)
  let cssW = 0, cssH = 0;
  const applySize = (w: number, h: number, devW?: number, devH?: number) => {
    const dpr = win.devicePixelRatio || 1;
    const dw = devW ?? Math.round(w * dpr), dh = devH ?? Math.round(h * dpr);
    if (dw === baseCanvas.width && dh === baseCanvas.height && w === cssW && h === cssH) return;
    cssW = w; cssH = h;
    baseCanvas.width = overlayCanvas.width = dw;
    baseCanvas.height = overlayCanvas.height = dh;
    core.resize(w, h, w > 0 ? dw / w : dpr);
    frame(); // before paint: setting width cleared the canvas, so draw now, not next rAF
  };
  const autoSize = !(typeof opts.width === 'number' && typeof opts.height === 'number');
  if (autoSize && typeof ResizeObserver !== 'undefined') {
    const ro = new ResizeObserver((entries) => {
      const e = entries[entries.length - 1];
      const box = e.devicePixelContentBoxSize?.[0], dpr = win.devicePixelRatio || 1;
      const { width: w, height: h } = e.contentRect;
      // Exact device pixels when the browser reports them, but only if they agree with CSS size x DPR:
      // DPR emulation (DevTools, Playwright) reports 1x boxes at DPR 2, which would render soft at 1x.
      const exact = !!box && Math.abs(box.inlineSize - w * dpr) <= 1.5 && Math.abs(box.blockSize - h * dpr) <= 1.5;
      applySize(w, h, exact ? box.inlineSize : undefined, exact ? box.blockSize : undefined);
    });
    try { ro.observe(root, { box: 'device-pixel-content-box' }); } catch { ro.observe(root); }
    reg.add('observer', () => ro.disconnect());
  } else applySize(opts.width ?? 600, opts.height ?? 400);

  // DPR changes (moving between monitors)
  let mq: MediaQueryList | null = null;
  const watchDpr = () => {
    mq = win.matchMedia(`(resolution: ${win.devicePixelRatio}dppx)`);
    const onChange = () => { applySize(cssW, cssH); watchDpr(); };
    mq.addEventListener('change', onChange, { once: true });
    reg.add('media', () => mq?.removeEventListener('change', onChange));
  };
  if (typeof win.matchMedia === 'function') watchDpr();

  // ---------------------------------------------------------------- input
  const rect = () => root.getBoundingClientRect();
  const norm = (e: PointerEvent): PointerIn => {
    const r = rect();
    return { id: e.pointerId, x: e.clientX - r.left, y: e.clientY - r.top, type: (e.pointerType || 'mouse') as PointerIn['type'], button: e.button, t: e.timeStamp, shift: e.shiftKey };
  };
  let retryFn: (() => void) | null = null;
  const reduced = typeof win.matchMedia === 'function' ? win.matchMedia('(prefers-reduced-motion: reduce)') : null;
  const gestures = new GestureRecognizer({
    hit: (x, y) => core.hitTest(x, y),
    dispatch: (a) => core.dispatch(a),
    click: (id) => {
      if (id === 'mode') core.dispatch({ type: 'cycleMode' });
      else if (id === 'live') core.dispatch({ type: 'scrollToLive' });
      else if (id === 'retry' && retryFn) retryFn();
      else if (id === 'measure-btn') core.armMeasure(!core.measureArmed);
      else if (id === 'measure-chip') core.measureFromCrosshair();
      else if (id === 'measure-close') core.setMeasure(null);
    },
    doubleClick: (region) => {
      if (region === 'price-axis') core.dispatch({ type: 'setMode', mode: 'robust' });
      else if (region === 'time-axis') core.dispatch({ type: 'fit' });
      else core.dispatch({ type: 'reset' });
    },
    capture: (id) => { try { root.setPointerCapture(id); } catch { /* pointer already gone */ } },
    haptic: () => { try { (win.navigator as Navigator & { vibrate?: (n: number) => boolean }).vibrate?.(8); } catch { /* unsupported */ } },
    timer: (fn, ms) => { const h = reg.timeout(fn, ms); return () => reg.clearTimeout(h); },
    animate: (step) => reg.animate(step),
    reducedMotion: () => !!reduced?.matches,
    plotWidth: () => core.plotWidth,
    manualPrice: () => core.view.priceMode === 'manual',
    measureArmed: () => core.measureArmed,
    measure: (phase, x, edge) => core.measure(phase, x, edge),
  });
  reg.listen(root, 'pointerdown', ((e: PointerEvent) => { root.focus({ preventScroll: true }); gestures.down(norm(e)); }) as EventListener);
  const CURSOR: Partial<Record<string, string>> = { 'price-axis': 'ns-resize', 'time-axis': 'ew-resize', 'measure-a': 'col-resize', 'measure-b': 'col-resize', plot: 'crosshair' };
  let cursor = '';
  reg.listen(root, 'pointermove', ((e: PointerEvent) => {
    const p = norm(e);
    gestures.move(p);
    if (p.type === 'mouse') {
      const r = gestures.mode === 'measure' ? 'measure-a' : core.hitTest(p.x, p.y);
      const c = r === 'plot' && (core.measureArmed || e.shiftKey) ? 'col-resize' : r ? CURSOR[r] ?? 'pointer' : '';
      if (c !== cursor) { cursor = c; root.style.cursor = c; }
    }
  }) as EventListener);
  reg.listen(root, 'pointerup', ((e: PointerEvent) => gestures.up(norm(e))) as EventListener);
  reg.listen(root, 'pointercancel', ((e: PointerEvent) => gestures.up(norm(e), true)) as EventListener);
  reg.listen(root, 'pointerleave', ((e: PointerEvent) => { if (e.pointerType === 'mouse' && gestures.mode === 'idle') core.dispatch({ type: 'crosshairOff' }); }) as EventListener);
  reg.listen(root, 'contextmenu', ((e: Event) => { if ((e as PointerEvent).pointerType === 'touch') e.preventDefault(); }) as EventListener);

  let wheelEnd: ReturnType<typeof setTimeout> | null = null;
  reg.listen(root, 'wheel', ((e: WheelEvent) => {
    if (opts.wheelZoom === false && !e.ctrlKey) return;
    e.preventDefault();
    const r = rect();
    const scale = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? r.height : 1;
    const dx = e.deltaX * scale, dy = e.deltaY * scale;
    core.dispatch({ type: 'gesture', active: true });
    if (e.ctrlKey) core.dispatch({ type: 'zoomAt', x: e.clientX - r.left, factor: Math.exp(-dy * 0.01) });       // trackpad pinch
    else if (Math.abs(dx) > Math.abs(dy)) core.dispatch({ type: 'pan', dx: -dx });                               // horizontal swipe
    else core.dispatch({ type: 'zoomAt', x: Math.min(e.clientX - r.left, core.plotWidth), factor: Math.exp(-dy * 0.0015) });
    reg.clearTimeout(wheelEnd);
    wheelEnd = reg.timeout(() => core.dispatch({ type: 'gesture', active: false }), 160);
  }) as EventListener, { passive: false });

  // keyboard: only while the chart has focus, so host shortcuts never collide
  let keyCrosshair = -1;
  let keyMeasure: { a: number; b: number } | null = null;
  const announce = (text: string) => { live.textContent = ''; reg.timeout(() => { live.textContent = text; }, 30); };
  const tzr = new TzReader(opts.timeZone === 'UTC' ? 'UTC' : 'local');
  const describeSlot = (slot: number): string => {
    const t = core.index.times[slot];
    const s = core.series.find((x) => x.visible);
    if (!s || t === undefined) return 'No data';
    const st = s.storeFor(core.timeframe), j = st.indexOf(t);
    const when = fullTimeLabel(t, tzr, 60_000);
    if (j < 0) return `${when}: no bar (missing data)`;
    return `${when}: open ${st.o[j]}, high ${st.h[j]}, low ${st.l[j]}, close ${st.c[j]}, volume ${st.v[j]}`;
  };
  reg.listen(root, 'keydown', ((e: KeyboardEvent) => {
    core.setHint('');
    const L = core.index.last;
    const stepSlots = e.shiftKey ? 10 : 1;
    let handled = true;
    switch (e.key) {
      case 'ArrowLeft': case 'ArrowRight': {
        const dir = e.key === 'ArrowLeft' ? -1 : 1;
        if (keyMeasure) {
          keyMeasure.b = Math.max(0, Math.min(L, keyMeasure.b + dir * stepSlots));
          keyCrosshair = keyMeasure.b;
          core.measureSlots(keyMeasure.a, keyMeasure.b, false);
          core.dispatch({ type: 'crosshair', x: core.slotX(keyCrosshair), y: core.plotHeight / 2 });
          announce(`${Math.abs(keyMeasure.b - keyMeasure.a) + 1} bars`);
        } else if (keyCrosshair >= 0) {
          keyCrosshair = Math.max(0, Math.min(L, keyCrosshair + dir * stepSlots));
          core.dispatch({ type: 'crosshair', x: core.slotX(keyCrosshair), y: core.plotHeight / 2 });
          announce(describeSlot(keyCrosshair));
        } else core.dispatch({ type: 'keyPan', slots: dir * stepSlots });
        break;
      }
      case 'ArrowUp': case 'ArrowDown':
        if (e.shiftKey) core.dispatch({ type: 'scalePrice', factor: e.key === 'ArrowUp' ? 0.9 : 1.1 }); else handled = false;
        break;
      case '+': case '=': core.dispatch({ type: 'zoomAt', x: core.plotWidth, factor: 1.25 }); break;
      case '-': case '_': core.dispatch({ type: 'zoomAt', x: core.plotWidth, factor: 0.8 }); break;
      case 'Home': core.dispatch({ type: 'fit' }); break;
      case 'End': core.dispatch({ type: 'scrollToLive' }); break;
      case 'a': case 'A': core.dispatch({ type: 'cycleMode' }); announce(`Price scale ${core.view.priceMode}`); break;
      case 'm': case 'M':
        if (keyMeasure) { finishKeyMeasure(); break; }
        if (L < 0) break;
        if (keyCrosshair < 0) keyCrosshair = Math.min(L, Math.max(0, core.slotAt(core.plotWidth - core.view.tv.s * (core.view.tv.r + 0.5))));
        keyMeasure = { a: keyCrosshair, b: keyCrosshair };
        core.measureSlots(keyCrosshair, keyCrosshair, false);
        core.dispatch({ type: 'crosshair', x: core.slotX(keyCrosshair), y: core.plotHeight / 2 });
        announce('Measuring. Arrow keys move the end, M or Enter finishes, Escape cancels.');
        break;
      case '?': core.showHelp(!core.help); if (core.help) announce(SHORTCUTS.map(([k, v]) => `${k}: ${v}`).join('. ')); break;
      case 'Enter': case ' ':
        if (keyMeasure) { finishKeyMeasure(); break; }
        if (keyCrosshair < 0 && L >= 0) {
          keyCrosshair = Math.min(L, Math.max(0, core.slotAt(core.plotWidth - core.view.tv.s * (core.view.tv.r + 0.5))));
          core.dispatch({ type: 'crosshair', x: core.slotX(keyCrosshair), y: core.plotHeight / 2 });
          announce(describeSlot(keyCrosshair));
        } else { keyCrosshair = -1; core.dispatch({ type: 'crosshairOff' }); }
        break;
      case 'Escape':
        // leaves one mode at a time: sheet, then measuring, then the selection, then the crosshair
        if (core.help) core.showHelp(false);
        else if (keyMeasure) { keyMeasure = null; core.setMeasure(null); }
        else if (core.measureArmed) core.armMeasure(false);
        else if (core.getMeasure()) core.setMeasure(null);
        else { keyCrosshair = -1; core.dispatch({ type: 'crosshairOff' }); }
        break;
      case 's': case 'S': announce(summary()); break;
      default: handled = false;
    }
    if (handled) e.preventDefault();
  }) as EventListener);
  let hinted = false;
  reg.listen(root, 'focus', () => {
    root.style.boxShadow = `inset 0 0 0 2px ${theme.accent}`;
    // once per chart, keyboard focus only (a click also focuses, and needs no hint); any key dismisses it
    let kb = false;
    try { kb = root.matches(':focus-visible'); } catch { /* old engines */ }
    if (!hinted && kb) { hinted = true; core.setHint('Press ? for keyboard shortcuts'); reg.timeout(() => core.setHint(''), 6000); }
  });
  reg.listen(root, 'blur', () => { root.style.boxShadow = ''; keyCrosshair = -1; if (keyMeasure) finishKeyMeasure(); core.showHelp(false); });

  function finishKeyMeasure(): void {
    if (!keyMeasure) return;
    core.measureSlots(keyMeasure.a, keyMeasure.b, true);
    keyMeasure = null;
    const s = core.getMeasure();
    if (s) announce(describeRange(s));
  }
  function describeRange(s: RangeStats): string {
    const p = (v: number) => (v * 100).toFixed(2) + ' percent';
    return `Range of ${s.bars} bars from ${fullTimeLabel(s.from, tzr, 60_000)} to ${fullTimeLabel(s.to, tzr, 60_000)}. ` +
      `Change ${s.changePct >= 0 ? 'up' : 'down'} ${Math.abs(s.changePct).toFixed(2)} percent, high ${s.high}, low ${s.low}. ` +
      `Max drawdown ${p(s.maxDrawdown)}, max run-up ${p(s.maxRunUp)}. ${s.up} up and ${s.down} down bars. ` +
      `${s.missing} missing, data ${s.quality}${s.live ? ', live' : ''}.`;
  }
  // pointer measures are announced too
  reg.add('listener', core.events.on('rangeSelect', (s) => { if (s && !keyMeasure) announce(describeRange(s)); }));

  function summary(): string {
    const r = core.getVisibleRange();
    const s = core.series.find((x) => x.visible);
    if (!r || !s) return 'No data loaded';
    const st = s.storeFor(core.timeframe);
    const a = st.lowerBound(r.from), b = st.lowerBound(r.to + 1) - 1;
    if (b < a) return 'No bars in view';
    let hi = -Infinity, lo = Infinity;
    for (let i = a; i <= b; i++) { hi = Math.max(hi, st.h[i]); lo = Math.min(lo, st.l[i]); }
    const ch = ((st.c[b] - st.o[a]) / st.o[a]) * 100;
    return `${opts.symbol ?? ''} ${core.timeframe}. ${b - a + 1} bars from ${fullTimeLabel(r.from, tzr, 60_000)} to ${fullTimeLabel(r.to, tzr, 60_000)}. ` +
      `Open ${st.o[a]}, high ${hi}, low ${lo}, last ${st.c[b]}, ${ch >= 0 ? 'up' : 'down'} ${Math.abs(ch).toFixed(2)} percent. Feed ${core.feedStatus}.`;
  }

  // sleep / wake and background tabs
  let hiddenAt = 0;
  reg.listen(doc, 'visibilitychange', () => {
    if (doc.visibilityState === 'hidden') hiddenAt = Date.now();
    else { core.resume(hiddenAt ? Date.now() - hiddenAt : 0); hiddenAt = 0; }
  });
  reg.listen(win, 'pageshow', ((e: PageTransitionEvent) => { if (e.persisted) core.resume(0); }) as EventListener);

  // ---------------------------------------------------------------- API
  const seriesApis = new Map<string, SeriesApi>();
  let chaos: Chaos | null = null;
  const liveSeries = new Set<CoreSeries>();   // identity, not id: a new series may reuse a removed one's id
  // Under chaos, delivery is deferred, so push() reports nothing synchronously; use debug.stats() instead.
  const emptyResult = (): ApplyResult => ({ ...emptyStats(), structural: false });
  const guard = () => { if (destroyed) throw codeError('E_DESTROYED', 'Chart was destroyed'); };

  function wrap(s: CoreSeries): SeriesApi {
    const api: SeriesApi = {
      id: s.id,
      setHistory: (bars, o) => { guard(); if (!Array.isArray(bars)) throw codeError('E_INVALID_INPUT', 'setHistory expects an array'); const r = core.setHistory(s, bars, o ?? {}); label(); return checkStrict(r); },
      push: (e) => {
        guard();
        if (chaos) {                       // debug only: route each event through the seeded chaos layer
          const c = chaos;
          for (const ev of Array.isArray(e) ? e : [e]) c.deliver(ev as object, (x) => { if (!destroyed && liveSeries.has(s)) checkStrict(core.push(s, x as LiveEvent)); });
          return emptyResult();
        }
        return checkStrict(core.push(s, e));
      },
      newEpoch: () => { guard(); s.rec.newEpoch(); },
      lastConfirmedTime: () => core.lastConfirmedTime(s),
      getBars: (range) => Object.freeze(core.getBars(s, range).map((b) => Object.freeze(b))),
      stats: () => Object.freeze({ ...(core.stats().series as Record<string, Record<string, unknown>>)[s.id] }),
      setVisible: (v) => { s.visible = !!v; core.setOptions({}); },
      applyOptions: (p) => {
        if (!p || typeof p !== 'object') return;
        if (typeof p.color === 'string') s.def.color = p.color.slice(0, 64);
        if (typeof p.lineWidth === 'number') s.def.lineWidth = num(p.lineWidth, 1.5, 0.5, 8);
        if (typeof p.volume === 'boolean') s.def.volume = p.volume;
        if (typeof p.name === 'string') s.def.name = p.name.slice(0, 40);
        if (p.priceFormat && typeof p.priceFormat === 'object') s.def.priceFormat = { precision: p.priceFormat.precision, tickSize: p.priceFormat.tickSize };
        core.setOptions({});
      },
      remove: () => { liveSeries.delete(s); core.removeSeries(s.id); seriesApis.delete(s.id); },
    };
    return Object.freeze(api);
  }

  const api: ChartApi = {
    addSeries(def) { guard(); const s = core.addSeries(def); liveSeries.add(s); const a = wrap(s); seriesApis.set(s.id, a); label(); return a; },
    removeSeries(id) { guard(); for (const x of liveSeries) if (x.id === id) liveSeries.delete(x); seriesApis.delete(id); return core.removeSeries(id); },
    setTimeframe(t) { guard(); core.setTimeframe(t); label(); },
    getTimeframe: () => core.timeframe,
    setFeedStatus(st) { guard(); core.setFeedStatus(st); },
    heartbeat() { if (!destroyed) core.heartbeat(); },
    setError(err) {
      guard();
      retryFn = err && typeof err.retry === 'function' ? err.retry : null;
      core.setError(err ? { message: err.message, retry: !!retryFn } : null);
    },
    setVisibleRange(r) { guard(); core.setVisibleRange(r); },
    getVisibleRange: () => core.getVisibleRange(),
    fitContent() { guard(); core.dispatch({ type: 'fit' }); },
    setMeasure(range) { guard(); core.setMeasure(range); },
    getMeasure() { return destroyed ? null : core.getMeasure(); },
    rangeStats(range) { guard(); return core.rangeStats(range); },
    scrollToLive() { guard(); core.dispatch({ type: 'scrollToLive' }); },
    setPriceMode(m) { guard(); core.dispatch({ type: 'setMode', mode: m }); },
    resize(w, h) {
      guard();
      if (typeof w === 'number' && typeof h === 'number') applySize(w, h);
      else { const r = rect(); applySize(r.width, r.height); }
    },
    applyOptions(patch) {
      guard();
      const p = sanitize(patch);
      opts = { ...opts, ...p };
      theme = resolveTheme(opts);
      if (p.captureAllTouch !== undefined) root.style.touchAction = opts.captureAllTouch ? 'none' : 'pan-y';
      if (p.timeframe) core.setTimeframe(p.timeframe);
      core.setOptions({
        theme, hollowUp: opts.candleStyle !== 'filled',
        ...(p.timeZone ? { timeZone: p.timeZone === 'UTC' ? 'UTC' : 'local' } : {}),
        ...(p.symbol !== undefined ? { symbol: String(p.symbol).slice(0, 40) } : {}),
        ...(p.watermark !== undefined ? { watermark: String(p.watermark).slice(0, 80) } : {}),
        ...(p.inspectorPanel !== undefined ? { inspectorPanel: p.inspectorPanel !== false } : {}),
        ...(p.priceMode ? { priceMode: p.priceMode } : {}),
        ...(p.robustK !== undefined ? { robustK: num(p.robustK, 6, 2, 50) } : {}),
        ...(p.staleAfterMs !== undefined ? { staleAfterMs: num(p.staleAfterMs, 10_000, 1000, 3_600_000) } : {}),
        ...(p.locale !== undefined ? { locale: p.locale } : {}),
      });
      label();
    },
    on(type, fn) {
      guard();
      const off = core.events.on(type, fn);
      return off;
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      gestures.reset();
      reg.dispose();               // listeners, timers, observers, media queries, animations, scheduler slot, DOM node
      core.destroy();
      baseCanvas.width = baseCanvas.height = overlayCanvas.width = overlayCanvas.height = 0; // release backing stores (iOS memory)
      chaos?.clear(); chaos = null;
      seriesApis.clear(); liveSeries.clear(); mcache.clear();
      live.textContent = '';
    },
    get destroyed() { return destroyed; },
  };
  if (opts.debug) {
    Object.defineProperty(api, 'debug', {
      value: Object.freeze({
        stats: () => ({ ...core.stats(), frames, lastFrameMs, resources: { ...reg.counts(), schedulerCharts: scheduler.stats().charts } }),
        resources: () => ({ ...reg.counts(), coreListeners: core.events.count(), destroyed: destroyed ? 1 : 0 }),
        chaos: (o: ChaosOptions | null) => {
          chaos?.clear();
          chaos = o ? createChaos(o, (fn, ms) => reg.timeout(fn, ms), (h) => reg.clearTimeout(h)) : null;
          return chaos ? chaos.counts : null;
        },
      }),
    });
  }
  label();
  return Object.freeze(api);
}

/** Global resource counts across all charts on the page (for leak checks). */
export function schedulerStats(): ReturnType<typeof scheduler.stats> { return scheduler.stats(); }
