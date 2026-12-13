// Demo host app. Uses only the public API (the same thing a client integration would write).
// Owns the socket (ADR-004), the reconnect protocol (§6.7), backfill on gap events, and a seeded chaos layer.
import { createChart, createCore, schedulerStats, usEquities } from '../src/index.ts';
import type { Bar, Calendar, LiveEvent, ChartApi, SeriesApi, Timeframe } from '../src/index.ts';

const MIN = 60_000;
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

// ------------------------------------------------------------------ data sources
interface Source {
  key: string; label: string; symbol: string;
  emptyIntervals: 'gap' | 'noTrades';
  rest(from: number, to: number, limit: number): Promise<Bar[]>;
  wsUrl(): string;
  parse(raw: unknown): LiveEvent | 'hb' | null;
  note: string;
  /** Real exchange data: the mock-only admin buttons do nothing. */
  real?: boolean;
  /** Twelve Data: history comes as the latest N bars, ticks build the forming bar. */
  td?: boolean;
  volume?: boolean;
  calendar?: 'us-equities';
}

const calendarOf = (s: Source): Calendar | undefined => (s.calendar === 'us-equities' ? usEquities() : undefined);

const mock = (sym: string, emptyIntervals: 'gap' | 'noTrades', note: string): Source => ({
  key: sym, label: `${sym} (local mock)`, symbol: sym, emptyIntervals, note,
  async rest(from, to, limit) {
    const r = await fetch(`/api/klines?symbol=${sym}&from=${Math.floor(from)}&to=${Math.floor(to)}&limit=${limit}`);
    if (!r.ok) throw new Error(`History request failed (${r.status})`);
    return r.json();
  },
  wsUrl: () => `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws?symbols=${sym}`,
  parse(m) {
    const x = m as { e: string; E: number; seq: number; k: Bar & { x: boolean } };
    if (x.e === 'hb') return 'hb';
    if (x.e !== 'kline') return null;
    return { t: x.k.t, o: x.k.o, h: x.k.h, l: x.k.l, c: x.k.c, v: x.k.v, eventTime: x.E, seq: x.seq, final: x.k.x };
  },
});

const binance: Source = {
  key: 'BINANCE', label: 'BTCUSDT (real Binance stream)', symbol: 'BTCUSDT', emptyIntervals: 'gap', real: true,
  note: 'Public market data, no API key. No application heartbeat, so staleness falls back to event silence.',
  async rest(from, to, limit) {
    const u = `https://data-api.binance.vision/api/v3/klines?symbol=BTCUSDT&interval=1m&startTime=${Math.floor(from)}&endTime=${Math.floor(to)}&limit=${Math.min(1000, limit)}`;
    const r = await fetch(u);
    if (!r.ok) throw new Error(`Binance history failed (${r.status})`);
    const rows = (await r.json()) as Array<[number, string, string, string, string, string]>;
    return rows.map((k) => ({ t: k[0], o: +k[1], h: +k[2], l: +k[3], c: +k[4], v: +k[5] }));
  },
  wsUrl: () => 'wss://data-stream.binance.vision/ws/btcusdt@kline_1m',
  parse(m) {
    const x = m as { e: string; E: number; k: { t: number; o: string; h: string; l: string; c: string; v: string; x: boolean } };
    if (x.e !== 'kline') return null;
    return { t: x.k.t, o: +x.k.o, h: +x.k.h, l: +x.k.l, c: +x.k.c, v: +x.k.v, eventTime: x.E, final: x.k.x };
  },
};

// Twelve Data through the demo server: the API key never reaches this page. Live data are price
// ticks (whole-second timestamps, no size, repeats); the chart folds them into the forming bar, and
// each minute is verified against the official 1-minute bar once it leaves the live window.
const twelve = (symbol: string, label: string, note: string, extra: Partial<Source> = {}): Source => ({
  key: 'TD:' + symbol, label: `${label} (real · Twelve Data)`, symbol, emptyIntervals: 'gap', real: true, td: true, note, volume: false, ...extra,
  async rest(from, to, limit) {
    const r = await fetch(`/api/td/klines?symbol=${encodeURIComponent(symbol)}&from=${Math.floor(from)}&to=${Math.floor(to)}&limit=${limit}`);
    if (!r.ok) throw new Error(`Twelve Data history failed (${r.status}): ${((await r.json().catch(() => ({}))) as { error?: string }).error ?? ''}`);
    return r.json();
  },
  wsUrl: () => `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws-td?symbols=${encodeURIComponent(symbol)}`,
  parse(m) {
    const x = m as { e: string; t: number; p: number; s: string };
    if (x.e === 'hb') return 'hb';
    if (x.e !== 'trade' || x.s !== symbol) return null;
    return { kind: 'trade', t: x.t, price: x.p, qty: 0 };
  },
});

const SOURCES: Record<string, Source> = {
  // real market data first
  'TD:BTC/USD': twelve('BTC/USD', 'BTC/USD', 'Real data from Twelve Data. Live price ticks build the forming bar; each closed minute is checked against the official bar (gap events, reason verify).'),
  'TD:ETH/USD': twelve('ETH/USD', 'ETH/USD', 'Real data from Twelve Data, price ticks only (no volume for crypto).'),
  'TD:AAPL': twelve('AAPL', 'AAPL', 'Real NASDAQ data on the us-equities calendar: nights, weekends and NYSE holidays (Thanksgiving, the 13:00 half day after it) take no room and are not gaps. Live ticks only during market hours, New York time.', { volume: true, calendar: 'us-equities' }),
  BINANCE: binance,
  // the simulated exchange: deterministic, and the admin buttons (bad tick, correction, outage) work on it
  BTCUSD: mock('BTCUSD', 'gap', 'Simulated 24/7 market. Includes a 40-minute exchange maintenance window 2 days ago (confirmed empty).'),
  ETHUSD: mock('ETHUSD', 'gap', 'Simulated 24/7 market.'),
  ILLIQ: mock('ILLIQ', 'noTrades', "Simulated illiquid market: most minutes have no trades. emptyIntervals 'noTrades' means no false gap bands."),
};

// How each source looks in the market picker (symbol, plain name, where the data come from, short facts).
const PICK: Record<string, { sym: string; name: string; via: string; tags: string[]; mark: string; hue: number }> = {
  'TD:BTC/USD': { sym: 'BTC/USD', name: 'Bitcoin', via: 'Twelve Data', tags: ['24/7', 'ticks'], mark: 'BTC', hue: 32 },
  'TD:ETH/USD': { sym: 'ETH/USD', name: 'Ether', via: 'Twelve Data', tags: ['24/7', 'no volume'], mark: 'ETH', hue: 230 },
  'TD:AAPL': { sym: 'AAPL', name: 'Apple Inc.', via: 'Twelve Data', tags: ['NASDAQ hours'], mark: 'AA', hue: 210 },
  BINANCE: { sym: 'BTCUSDT', name: 'Bitcoin / Tether', via: 'Binance', tags: ['24/7', 'public'], mark: 'BTC', hue: 45 },
  BTCUSD: { sym: 'BTCUSD', name: 'Bitcoin', via: 'Local exchange', tags: ['outage window'], mark: 'BT', hue: 265 },
  ETHUSD: { sym: 'ETHUSD', name: 'Ether', via: 'Local exchange', tags: ['24/7'], mark: 'ET', hue: 265 },
  ILLIQ: { sym: 'ILLIQ', name: 'Illiquid market', via: 'Local exchange', tags: ['sparse trades'], mark: 'IL', hue: 265 },
};
const CHEV = '<svg class="chev" width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M3 4.5l3 3 3-3" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';
const TICK = '<svg class="tick" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const esc = (t: string) => t.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
const avatar = (m: { mark: string; hue: number }) => `<span class="av" aria-hidden="true" style="--hue:${m.hue}">${esc(m.mark)}</span>`;

/** A listbox popover over the hidden <select>: the select keeps the value and fires 'change'. */
function marketPicker(sel: HTMLSelectElement): void {
  const btn = $<HTMLButtonElement>('pick-btn'), pop = $('pick-pop'), list = $('pick-list');
  const keys = [...sel.options].map((o) => o.value);
  const meta = (k: string) => PICK[k] ?? { sym: SOURCES[k].symbol, name: SOURCES[k].label, via: '', tags: [], mark: SOURCES[k].symbol.slice(0, 2), hue: 220 };
  let active = 0;
  const groups: Array<[string, string, boolean]> = [['Real market data', 'live from the venue', true], ['Simulated exchange', 'edge-case lab', false]];
  list.innerHTML = groups.map(([title, hint, real]) => {
    const ks = keys.filter((k) => !!SOURCES[k].real === real);
    if (!ks.length) return '';
    return `<div class="grp" role="presentation">${title}<i>${hint}</i></div>` + ks.map((k) => {
      const m = meta(k);
      return `<div class="opt" role="option" id="opt-${keys.indexOf(k)}" data-key="${esc(k)}" aria-selected="false">${avatar(m)}` +
        `<span class="txt"><span class="sym">${esc(m.sym)}</span><span class="sub">${esc(m.name)}${m.via ? ' · ' + esc(m.via) : ''}</span></span>` +
        `<span class="tags">${m.tags.map((t) => `<span class="tag">${esc(t)}</span>`).join('')}</span>${TICK}</div>`;
    }).join('');
  }).join('') + '<div class="pick-foot" role="presentation">Real sources go through the demo server; the API key never reaches this page.</div>';
  const opts = [...list.querySelectorAll<HTMLElement>('[role=option]')];
  const paint = () => {
    const m = meta(sel.value);
    btn.innerHTML = `${avatar(m)}<span class="txt"><span class="sym">${esc(m.sym)}</span><span class="sub">${esc(m.name)}${m.via ? ' · ' + esc(m.via) : ''}</span></span>${CHEV}`;
    btn.setAttribute('aria-label', `Market: ${m.sym}, ${m.name}${m.via ? ', ' + m.via : ''}. Change market`);
    for (const o of opts) o.setAttribute('aria-selected', String(o.dataset.key === sel.value));
  };
  const setActive = (i: number) => {
    active = (i + opts.length) % opts.length;
    opts.forEach((o, j) => o.classList.toggle('active', j === active));
    list.setAttribute('aria-activedescendant', opts[active].id);
    opts[active].scrollIntoView({ block: 'nearest' });
  };
  const open = () => {
    pop.hidden = false; btn.setAttribute('aria-expanded', 'true');
    setActive(Math.max(0, opts.findIndex((o) => o.dataset.key === sel.value)));
    list.focus();
  };
  const close = (refocus = true) => {
    if (pop.hidden) return;
    pop.hidden = true; btn.setAttribute('aria-expanded', 'false');
    if (refocus) btn.focus();
  };
  const choose = (i: number) => {
    const k = opts[i].dataset.key!;
    close();
    if (k !== sel.value) { sel.value = k; paint(); sel.dispatchEvent(new Event('change')); }
  };
  btn.addEventListener('click', () => (pop.hidden ? open() : close()));
  btn.addEventListener('keydown', (e) => { if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); open(); } });
  list.addEventListener('keydown', (e) => {
    const k = e.key;
    if (k === 'ArrowDown') setActive(active + 1);
    else if (k === 'ArrowUp') setActive(active - 1);
    else if (k === 'Home') setActive(0);
    else if (k === 'End') setActive(opts.length - 1);
    else if (k === 'Enter' || k === ' ') choose(active);
    else if (k === 'Escape') close();
    else if (k === 'Tab') { close(false); return; }
    else return;
    e.preventDefault();
  });
  opts.forEach((o, i) => {
    o.addEventListener('pointermove', () => { if (active !== i) setActive(i); });
    o.addEventListener('click', () => choose(i));
  });
  document.addEventListener('pointerdown', (e) => { if (!pop.hidden && !(e.target as Element).closest('.picker')) close(false); });
  sel.addEventListener('change', paint);
  paint();
}

// ------------------------------------------------------------------ chaos: the library's own seeded layer (debug.chaos)
const chaosOpts = { dup: 0, reorder: 0, windowMs: 5000, drop: 0, seed: 1 };
let chaosCounts: Readonly<{ dup: number; reorder: number; drop: number }> = { dup: 0, reorder: 0, drop: 0 };
function applyChaos(): void {
  const on = chaosOpts.dup + chaosOpts.reorder + chaosOpts.drop > 0;
  chaosCounts = chart.debug!.chaos(on ? chaosOpts : null) ?? { dup: 0, reorder: 0, drop: 0 };
}

// ------------------------------------------------------------------ app state
type LogEntry = { k: 'h'; bars: Bar[]; opts: Parameters<SeriesApi['setHistory']>[1] } | { k: 'e'; e: LiveEvent } | { k: 'status'; s: 'reconnecting' };
let chart: ChartApi;
let series: SeriesApi | null = null;
let sma: SeriesApi | null = null;
let source: Source = SOURCES.BTCUSD;
let ordering: 'eventTime' | 'seq' = 'eventTime';
let ws: WebSocket | null = null;
let wsGen = 0;
let everConnected = false;
let reconnectDelay = 1000;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let killUntil = 0;
let feedNow: 'live' | 'reconnecting' | 'down' = 'live';
const setFeed = (f: 'live' | 'reconnecting' | 'down') => { feedNow = f; chart.setFeedStatus(f); };
let rawLog: LogEntry[] = [];
const log = (msg: string, cls = '') => {
  const el = $('log'), row = document.createElement('div');
  row.className = cls;
  const t = document.createElement('time');
  t.textContent = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  row.append(t, ' ', msg);
  el.prepend(row);
  while (el.childElementCount > 60) el.lastElementChild!.remove();
};

let mountedCalendar = '';
function mountChart(): void {
  mountedCalendar = source.calendar ?? '24/7';
  chart = createChart($('chart'), {
    calendar: calendarOf(source) ?? '24/7',
    timeframe: '1m', baseTimeframe: '1m', symbol: source.symbol, debug: true,
    theme: document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light', staleAfterMs: 6000,
    // beside the chart the sidebar shows the stats, so the chart stays clear; stacked, the chart shows them
    inspectorPanel: !SIDEBAR.matches,
  });
  chart.on('rangeSelect', (r) => {
    // a finished measure brings its numbers into view (desktop: they live only in the sidebar)
    if (r && SIDEBAR.matches && !wasSelected) showTab('tab-analysis');
    wasSelected = !!r;
    analysis(true);
  });
  chart.on('gap', ({ ranges, reason, attempt }) => {
    log(`gap event: ${ranges.length} range(s), ${reason}${attempt ? `, retry ${attempt}` : ''} → backfilling`, 'warn');
    for (const r of ranges) backfill(r.from, r.to, true);
  });
  chart.on('gapFilled', ({ range }) => log(`gap filled ${fmtT(range.from)}–${fmtT(range.to)}`, 'ok'));
  chart.on('revision', (e) => log(`revision ${fmtT(e.t)}: high ${e.before.h} → ${e.after.h}, close ${e.before.c} → ${e.after.c}`, 'warn'));
  chart.on('needHistory', ({ before, suggestedCount }) => {
    log(`needHistory before ${fmtT(before)} (${suggestedCount} bars)`);
    backfill(before - suggestedCount * MIN, before - MIN, false);
  });
  chart.on('stale', () => log('feed stale: no heartbeat', 'warn'));
  chart.on('warning', (w) => log(`warning ${w.code}: ${w.message}`, 'warn'));
  chart.on('rangeSelect', (r) => log(r ? `range ${fmtT(r.from)}–${fmtT(r.to)}: ${r.bars} bars, ${r.changePct >= 0 ? '+' : ''}${r.changePct.toFixed(2)}%, drawdown ${(r.maxDrawdown * 100).toFixed(2)}%, ${r.missing} missing (${r.quality})` : 'range cleared'));
}

async function backfill(from: number, to: number, authoritative: boolean): Promise<void> {
  const s = series, gen = wsGen;
  try {
    const bars: Bar[] = [];
    for (let a = from; a <= to; a += 1000 * MIN) bars.push(...(await source.rest(a, Math.min(to, a + 999 * MIN), 1000)));
    if (s !== series || gen !== wsGen || !s) return;
    const opts = { mode: 'merge' as const, authoritative, range: { from, to } };
    rawLog.push({ k: 'h', bars, opts });
    s.setHistory(bars, opts);
    updateSma(true);
  } catch (err) { log(`backfill failed: ${(err as Error).message}`, 'bad'); }
}

// ------------------------------------------------------------------ feed: the reconnect protocol from §6.7
function connect(): void {
  const gen = ++wsGen;
  const sock = new WebSocket(source.wsUrl());
  ws = sock;
  sock.onopen = async () => {
    if (gen !== wsGen) return;
    reconnectDelay = 1000;
    if (everConnected) {
      setFeed('reconnecting');             // also starts a new sequence epoch
      rawLog.push({ k: 'status', s: 'reconnecting' });
      const from = series!.lastConfirmedTime() ?? Date.now() - 60 * MIN;
      log(`reconnected: backfilling from ${fmtT(from)}`);
      await backfill(from, Date.now(), true);
    }
    everConnected = true;
    if (gen === wsGen) setFeed('live');
  };
  sock.onmessage = (m) => {
    if (gen !== wsGen || !series) return;
    let parsed: LiveEvent | 'hb' | null = null;
    try { parsed = source.parse(JSON.parse(m.data as string)); } catch { return; }
    if (parsed === 'hb') { chart.heartbeat(); return; }
    if (!parsed) return;
    rawLog.push({ k: 'e', e: parsed });
    series.push(parsed);   // through debug.chaos when the chaos panel is active
    updateSma(false);
  };
  sock.onclose = () => {
    if (gen !== wsGen) return;
    setFeed('down');
    const wait = Math.max(reconnectDelay, killUntil - Date.now());
    log(`socket closed; reconnecting in ${(wait / 1000).toFixed(1)} s`, 'bad');
    reconnectTimer = setTimeout(connect, wait);
    reconnectDelay = Math.min(15_000, reconnectDelay * 2);
  };
}

function stopFeed(): void {
  wsGen++;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = null;
  applyChaos();   // re-creating the chaos layer cancels events still held back
  if (ws) { ws.onclose = null; ws.close(); ws = null; }
}

async function start(key: string): Promise<void> {
  stopFeed();
  source = SOURCES[key];
  everConnected = false; rawLog = [];
  series?.remove(); sma?.remove(); series = null; sma = null;
  if ((source.calendar ?? '24/7') !== mountedCalendar) {   // the calendar is fixed per chart: remount
    const tf = chart.getTimeframe();
    chart.destroy(); mountChart(); applyChaos();
    if (tf !== '1m') chart.setTimeframe(tf);
  }
  chart.setError(null);
  chart.applyOptions({ symbol: source.symbol });
  series = chart.addSeries({ id: 'main', type: 'candles', ordering: source.real ? 'eventTime' : ordering, emptyIntervals: source.emptyIntervals, name: source.symbol, volume: source.volume !== false });
  if (($('sma') as HTMLInputElement).checked) addSma();
  $('source-note').textContent = source.note;
  const kind = $('data-kind');
  kind.dataset.kind = source.real ? 'real' : 'sim';
  kind.textContent = source.real ? 'Real market data' : 'Simulated';
  // bad ticks and corrections are injected into the simulated exchange; real feeds always order by event time
  const real = !!source.real;
  $('sim-only').hidden = !real;
  for (const id of ['badtick', 'correct']) { $<HTMLButtonElement>(id).disabled = real; $('f-' + id).classList.toggle('na', real); }
  $<HTMLSelectElement>('ordering').disabled = real;
  $('f-ordering').classList.toggle('na', real);
  $('ordering-desc').textContent = real ? 'Real feeds carry no sequence numbers, so updates are ordered by event time.' : 'How updates to the same bar are ordered.';
  log(`loading ${source.label}`);
  connect();  // the socket opens first on purpose: live events may beat the history response (the race is handled)
  try {
    const now = Date.now();
    let bars: Bar[];
    if (source.key === 'BINANCE') {             // Binance serves at most 1,000 bars per request
      bars = [];
      const m = Math.floor(now / MIN) * MIN;   // chunk on minute boundaries: [m-4999, m-4000] ... [m-999, m]
      for (let k = 4; k >= 0; k--) bars.push(...(await source.rest(m - (k * 1000 + 999) * MIN, m - k * 1000 * MIN, 1000)));
    } else if (source.td) bars = await source.rest(0, now, 5000);   // the latest 5,000 bars, whatever the sessions
    else bars = await source.rest(now - 4999 * MIN, now, 5000);
    rawLog.push({ k: 'h', bars, opts: { mode: 'replace' } });
    series.setHistory(bars, { mode: 'replace' });
    updateSma(true);
    log(`history: ${bars.length} bars`, 'ok');
  } catch (err) {
    chart.setError({ message: (err as Error).message, retry: () => start(key) });
  }
}

// ------------------------------------------------------------------ a second series on the shared time index (A1)
function addSma(): void {
  sma = chart.addSeries({ id: 'sma20', type: 'line', name: 'SMA 20', color: '#6741D9', lineWidth: 1.5 });
  updateSma(true);
}
function updateSma(full: boolean): void {
  if (!sma || !series) return;
  // incremental: only the last ~40 bars are copied, not the whole series
  const bars = full || chart.getTimeframe() !== '1m' ? series.getBars() : series.getBars({ from: Date.now() - 45 * MIN, to: Date.now() + MIN });
  if (bars.length < 20) return;
  if (full || chart.getTimeframe() !== '1m') {
    const pts = [];
    let sum = 0;
    for (let i = 0; i < bars.length; i++) { sum += bars[i].c; if (i >= 20) sum -= bars[i - 20].c; if (i >= 19) pts.push({ t: bars[i].t, value: sum / 20 }); }
    if (chart.getTimeframe() === '1m') sma.setHistory(pts, { mode: 'replace' });
    return;
  }
  const n = bars.length;
  let sum = 0;
  for (let i = n - 20; i < n; i++) sum += bars[i].c;
  sma.push({ t: bars[n - 1].t, value: sum / 20 });
}

// ------------------------------------------------------------------ clean replay comparison (I3 in the browser)
function compareClean(): void {
  if (!series) return;
  const tf = chart.getTimeframe();
  const cal = calendarOf(source);
  const core = createCore({ timeframe: tf, baseTimeframe: '1m', ...(cal ? { calendar: cal } : {}) });
  const s = core.addSeries({ type: 'candles', ordering: source.real ? 'eventTime' : ordering, emptyIntervals: source.emptyIntervals });
  for (const en of rawLog) {
    if (en.k === 'h') core.setHistory(s, en.bars, en.opts);
    else if (en.k === 'e') core.push(s, en.e);
    else core.setFeedStatus('reconnecting');
  }
  const clean = s.storeFor(tf);
  const mine = series.getBars();
  const tfMs = { '1m': 1, '5m': 5, '15m': 15, '1h': 60, '4h': 240, '1D': 1440, '1s': 1 / 60 }[tf] * MIN;
  const lastT = mine.length ? mine[mine.length - 1].t : 0;
  const cut = lastT - (3 + Math.ceil(chaosOpts.windowMs / tfMs)) * tfMs;   // bars still settling are excluded
  let diff = 0, compared = 0, first = '';
  const m = new Map(mine.map((b) => [b.t, b]));
  for (let j = 0; j < clean.n; j++) {
    const t = clean.t[j];
    if (t >= cut) continue;
    compared++;
    const b = m.get(t);
    if (!b || b.o !== clean.o[j] || b.h !== clean.h[j] || b.l !== clean.l[j] || b.c !== clean.c[j] || Math.abs(b.v - clean.v[j]) > 1e-9) {
      diff++; if (!first) first = `${fmtT(t)} chart ${b ? `${b.o}/${b.h}/${b.l}/${b.c}/${b.v}` : 'missing'} vs clean ${clean.o[j]}/${clean.h[j]}/${clean.l[j]}/${clean.c[j]}/${clean.v[j]}`;
    }
  }
  for (const b of mine) if (b.t < cut && clean.indexOf(b.t) < 0) { diff++; if (!first) first = `${fmtT(b.t)} only in chart`; }
  core.destroy();
  const ok = diff === 0;
  $('replay').innerHTML = `${ok ? '✅' : '❌'} Clean replay: <b>${diff}</b> of ${compared.toLocaleString()} settled bars differ` + (first ? `<br><small>${first}</small>` : '');
  log(`clean replay: ${diff} differing of ${compared}`, ok ? 'ok' : 'bad');
}

// ------------------------------------------------------------------ destroy() leak test, black-box
async function destroyTest(n: number): Promise<void> {
  const out = $('destroy-result');
  out.textContent = 'running…';
  await new Promise((r) => setTimeout(r, 30));
  const ET = EventTarget.prototype, origAdd = ET.addEventListener, origRemove = ET.removeEventListener;
  const RO = window.ResizeObserver, origST = window.setTimeout, origCT = window.clearTimeout;
  let listeners = 0, observers = 0;
  const timers = new Set<number>();
  ET.addEventListener = function (this: EventTarget, ...a: Parameters<EventTarget['addEventListener']>) { listeners++; return origAdd.apply(this, a); };
  ET.removeEventListener = function (this: EventTarget, ...a: Parameters<EventTarget['removeEventListener']>) { listeners--; return origRemove.apply(this, a); };
  window.ResizeObserver = class extends RO { constructor(cb: ResizeObserverCallback) { super(cb); observers++; } disconnect() { observers--; super.disconnect(); } };
  (window as unknown as { setTimeout: typeof setTimeout }).setTimeout = ((fn: () => void, ms?: number) => { const id = origST(() => { timers.delete(id as unknown as number); fn(); }, ms); timers.add(id as unknown as number); return id; }) as typeof setTimeout;
  (window as unknown as { clearTimeout: typeof clearTimeout }).clearTimeout = ((id?: number) => { timers.delete(id as number); origCT(id); }) as typeof clearTimeout;
  const host = $('destroy-host');
  const nodesBefore = host.getElementsByTagName('*').length;
  const heap0 = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize;
  const t0 = performance.now();
  const bars: Bar[] = Array.from({ length: 500 }, (_, i) => ({ t: 1_700_000_000_000 + i * MIN, o: 100, h: 101, l: 99, c: 100.5, v: 3 }));
  try {
    for (let i = 0; i < n; i++) {
      const c = createChart(host, { timeframe: '1m' });
      const s = c.addSeries({ type: 'candles' });
      c.on('gap', () => {}); c.on('crosshair', () => {});
      s.setHistory(bars);
      s.push({ t: bars[499].t + MIN, o: 100, h: 101, l: 99, c: 100, v: 1, eventTime: bars[499].t + MIN + 1 });
      c.resize(400, 200);
      c.destroy();
    }
  } finally {
    ET.addEventListener = origAdd; ET.removeEventListener = origRemove;
    window.ResizeObserver = RO; window.setTimeout = origST; window.clearTimeout = origCT;
  }
  const ms = performance.now() - t0;
  const nodesAfter = host.getElementsByTagName('*').length;
  const sched = schedulerStats();
  const heap1 = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize;
  const ok = listeners === 0 && observers === 0 && timers.size === 0 && nodesAfter === nodesBefore && sched.charts === 1;
  out.innerHTML = `${ok ? '✅' : '❌'} ${n} × create → load → push → destroy in ${ms.toFixed(0)} ms<br>` +
    `net listeners <b>${listeners}</b>, observers <b>${observers}</b>, pending timers <b>${timers.size}</b>, DOM nodes <b>${nodesAfter - nodesBefore}</b>, ` +
    `scheduled charts <b>${sched.charts}</b> (the live chart)` + (heap0 && heap1 ? `<br><small>heap ${(heap0 / 1e6).toFixed(1)} → ${(heap1 / 1e6).toFixed(1)} MB (before GC)</small>` : '');
  log(`destroy test: ${ok ? 'clean' : 'LEAK'}`, ok ? 'ok' : 'bad');
}

// ------------------------------------------------------------------ fault rows: live state
let historyUntil = 0;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function postJson(url: string): Promise<any> {
  try {
    const r = await fetch(url, { method: 'POST' });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return await r.json();
  } catch (e) { log(`demo server did not accept ${url.split('?')[0]}: ${(e as Error).message}`, 'bad'); return {}; }
}
const mmss = (ms: number) => { const s = Math.ceil(ms / 1000); return s >= 60 ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` : `${s} s`; };
function pill(id: string, text: string, cls = '') {
  const el = $(id);
  el.hidden = !text; el.textContent = text; el.className = 'pill' + (cls ? ' ' + cls : '');
}
function faults(): void {
  const now = Date.now(), down = killUntil - now;
  const kill = $<HTMLButtonElement>('kill');
  if (down > 0) { pill('socket-pill', `down · ${mmss(down)}`); kill.textContent = 'Restore'; kill.classList.add('primary'); }
  else {
    const feed = feedNow;
    pill('socket-pill', feed === 'reconnecting' ? 'backfilling' : feed === 'down' ? 'reconnecting' : '', 'warn');
    kill.textContent = 'Kill'; kill.classList.remove('primary');
  }
  $<HTMLInputElement>('kill-secs').disabled = down > 0;
  if (historyUntil && historyUntil <= now) { historyUntil = 0; log('history API outage switched itself off after 5 min', 'ok'); }
  $<HTMLInputElement>('history-down').checked = historyUntil > now;
  pill('history-pill', historyUntil > now ? `on · ${mmss(historyUntil - now)}` : '');
  const chaosOn = chaosOpts.dup > 0 || chaosOpts.reorder > 0 || chaosOpts.drop > 0;
  $('chaos-reset').hidden = !chaosOn;
  $('dot-chaos').hidden = !chaosOn;
  $('dot-faults').hidden = !(down > 0 || historyUntil > now);
}

// ------------------------------------------------------------------ analysis tab: the Range Inspector's numbers, host-rendered
const SIDEBAR = matchMedia('(min-width: 1101px)');
let wasSelected = false, anSig = '';
let showTab: (id: string) => void = () => {};
const decimalsOf = (xs: number[]) => {
  let d = 0;
  for (const x of xs) { const f = String(x).split('.')[1]; if (f) d = Math.max(d, f.length); }
  return Math.min(5, Math.max(2, d));
};
function analysis(force = false): void {
  if (!chart || !series) return;
  const sel = chart.getMeasure();
  const vr = sel ? null : chart.getVisibleRange();
  const st = sel ?? (vr ? chart.rangeStats(vr) : null);
  $('dot-analysis').hidden = !sel;
  $('an-clear').hidden = !sel;
  $('an-hint').hidden = !!sel;
  const mode = $('an-mode');
  mode.textContent = sel ? 'Selected range' : 'Visible range';
  mode.className = sel ? 'sel' : '';
  if (!st || st.bars === 0) { $('an-body').innerHTML = '<p class="an-hint">No bars in view yet.</p>'; $('an-span').textContent = ''; anSig = ''; return; }
  const sig = `${st.from}|${st.to}|${st.bars}|${st.close}|${st.high}|${st.low}|${st.volume}|${st.missing}|${!!sel}`;
  if (!force && sig === anSig) return;
  anSig = sig;
  const tail = series.getBars().slice(-60);
  const dp = decimalsOf(tail.flatMap((b) => [b.o, b.c]));
  const nf = new Intl.NumberFormat(undefined, { minimumFractionDigits: dp, maximumFractionDigits: dp, useGrouping: 'min2' as unknown as boolean });
  const P = (v: number) => nf.format(v === 0 ? 0 : v);
  const pct = (v: number, signed = true) => `${signed && v > 0 ? '+' : ''}${(Math.abs(v) < 0.005 ? 0 : v).toFixed(2)}%`;
  const utc = $<HTMLInputElement>('utc').checked;
  const tf = chart.getTimeframe();
  const T = (t: number) => new Date(t).toLocaleString(undefined, { ...(st.to - st.from > 20 * 3600_000 ? { month: 'short', day: 'numeric' } : {}), hour: '2-digit', minute: '2-digit', ...(utc ? { timeZone: 'UTC' } : {}) });
  const vol = (v: number) => (v >= 1e9 ? (v / 1e9).toFixed(2) + 'B' : v >= 1e6 ? (v / 1e6).toFixed(2) + 'M' : v >= 1e3 ? (v / 1e3).toFixed(2) + 'K' : v >= 100 ? v.toFixed(0) : v.toFixed(2));
  const dir = st.change > 0 ? 'up' : st.change < 0 ? 'down' : '';
  $('an-span').textContent = `${T(st.from)} – ${T(st.to)}${st.live ? ' · live' : ''}`;
  const span = Math.max(1e-12, st.high - st.low);
  const at = (v: number) => `${(((v - st.low) / span) * 100).toFixed(1)}%`;
  const cells: Array<[string, string, string?]> = [
    ['High', `${P(st.high)}<small>${T(st.highTime)}</small>`],
    ['Low', `${P(st.low)}<small>${T(st.lowTime)}</small>`],
    ['Max drawdown', pct(st.maxDrawdown * 100), st.maxDrawdown < 0 ? 'down' : ''],
    ['Max run-up', pct(st.maxRunUp * 100), st.maxRunUp > 0 ? 'up' : ''],
  ];
  if (st.vwap !== null) cells.push(['VWAP <small>bar approx.</small>', P(st.vwap)]);
  if (st.volume > 0) cells.push(['Volume', vol(st.volume)]);
  if (st.volPerBar !== null) cells.push(['Realized vol', `${(st.volPerBar * 100).toFixed(2)}%<small>/ bar${st.volAnnual !== null ? ` · ${(st.volAnnual * 100).toFixed(0)}% / yr` : ''}</small>`]);
  const ud = Math.max(1, st.up + st.down);
  cells.push(['Up / down bars', `${st.up} / ${st.down}<div class="updown"><i style="width:${(st.up / ud) * 100}%"></i><i style="width:${(st.down / ud) * 100}%"></i></div>`]);
  if (st.revised) cells.push(['Corrected bars', String(st.revised)]);
  if (st.unconfirmed) cells.push(['Unconfirmed bars', String(st.unconfirmed), 'down']);
  const missTxt = st.missing === 0 ? 'no bars missing' : `${st.missing} of ${st.slots} bars missing`;
  $('an-body').innerHTML =
    `<div class="an-hero"><div><b class="an-chg ${dir}">${pct(st.changePct)}</b>` +
    `<span class="an-sub">${st.change > 0 ? '+' : ''}${P(st.change)} · ${P(st.open)} → ${P(st.close)}</span></div>` +
    `<span class="chip">${st.bars.toLocaleString()} bars · ${tf}</span></div>` +
    `<div class="an-meter" title="Where open (small) and close (large) sit between the range low and high">` +
    `<div class="track"><i class="mk open" style="left:${at(st.open)}"></i><i class="mk" style="left:${at(st.close)}"></i></div>` +
    `<div class="ends"><span>low <b>${P(st.low)}</b></span><span>high <b>${P(st.high)}</b></span></div></div>` +
    `<dl class="an-grid">${cells.map(([k, v, c]) => `<div><dt>${k}</dt><dd${c ? ` class="${c}"` : ''}>${v}</dd></div>`).join('')}</dl>` +
    `<div class="an-q ${st.quality === 'complete' ? 'ok' : 'warn'}">${st.quality === 'complete' ? 'Complete data' : 'Incomplete data'} <span>· ${missTxt}</span></div>`;
}

// ------------------------------------------------------------------ HUD
let lastFrames = 0, lastHud = performance.now();
let longTasks = 0;
try { new PerformanceObserver((l) => { longTasks += l.getEntries().length; }).observe({ type: 'longtask', buffered: false }); } catch { /* not supported */ }
function hud(): void {
  if (!chart.debug) return;
  const st = chart.debug.stats() as Record<string, any>;
  const now = performance.now();
  const fps = ((st.frames - lastFrames) * 1000) / (now - lastHud);
  lastFrames = st.frames; lastHud = now;
  const s = st.series?.main ?? {};
  const mem = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
  const rows: Array<[string, string]> = [
    ['frames drawn / s', fps.toFixed(1)], ['last frame', `${(+st.lastFrameMs).toFixed(2)} ms`], ['long tasks', String(longTasks)],
    ['events', String(s.events ?? 0)], ['applied', String(s.applied ?? 0)], ['duplicates dropped', String(s.duplicate ?? 0)],
    ['out-of-order dropped', String(s.outOfOrder ?? 0)], ['revisions', String(s.revised ?? 0)], ['rejected', String(s.rejected ?? 0)],
    ['bars stored', (s.bars ?? 0).toLocaleString()], ['gaps open (bars)', String(s.gapsOpen ?? 0)], ['epoch', String(s.epoch ?? 0)],
    ['feed', `${st.feed}${st.stale ? ' (stale)' : ''}`], ['chaos dup/reorder/drop', `${chaosCounts.dup}/${chaosCounts.reorder}/${chaosCounts.drop}`],
    ['listeners / timers', `${st.resources?.listener ?? 0} / ${st.resources?.timer ?? 0}`], ['heap', mem ? `${(mem.usedJSHeapSize / 1e6).toFixed(1)} MB` : 'n/a'],
  ];
  $('hud').innerHTML = rows.map(([k, v]) => `<div><span>${k}</span><b>${v}</b></div>`).join('');
  // what chaos injected next to what the chart caught: the numbers that matter while breaking the feed
  const tiles: Array<[string, string, boolean]> = [
    [`${chaosCounts.dup}/${chaosCounts.reorder}/${chaosCounts.drop}`, 'chaos injected', false],
    [String(s.duplicate ?? 0), 'dupes ignored', (s.duplicate ?? 0) > 0],
    [String(s.outOfOrder ?? 0), 'stale ignored', (s.outOfOrder ?? 0) > 0],
    [String(s.gapsOpen ?? 0), 'bars missing', false],
  ];
  $('chaos-stats').innerHTML = tiles.map(([v, k, g]) => `<div class="stat${g ? ' good' : ''}" title="${k === 'chaos injected' ? 'duplicates / reorders / drops injected by the chaos layer' : k}"><b>${v}</b><span>${k}</span></div>`).join('');
}

function fmtT(t: number): string { return new Date(t).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }); }

// ------------------------------------------------------------------ wiring
function bindRange(id: string, apply: (v: number) => void, fmt: (v: number) => string): void {
  const el = $<HTMLInputElement>(id), out = $(id + '-v');
  const f = () => { apply(+el.value); out.textContent = fmt(+el.value); };
  el.addEventListener('input', f); f();
}

async function init(): Promise<void> {
  // real data needs the key on the server; without it the demo falls back to the simulated exchange
  const td = await fetch('/api/td/status').then((r) => r.json() as Promise<{ enabled: boolean }>).catch(() => ({ enabled: false }));
  if (!td.enabled) for (const k of Object.keys(SOURCES)) if (SOURCES[k].td) delete SOURCES[k];
  const asked = new URLSearchParams(location.search).get('source');
  const first = asked && SOURCES[asked] ? asked : td.enabled ? 'TD:BTC/USD' : 'BTCUSD';
  source = SOURCES[first];
  mountChart();
  const sel = $<HTMLSelectElement>('source');
  const group = (label: string, real: boolean) => {
    const g = document.createElement('optgroup');
    g.label = label;
    for (const s of Object.values(SOURCES)) if (!!s.real === real) g.append(new Option(s.label, s.key));
    if (g.childElementCount) sel.append(g);
  };
  group('Real market data', true);
  group('Simulated exchange (edge-case lab)', false);
  sel.value = first;
  sel.addEventListener('change', () => start(sel.value));
  marketPicker(sel);
  $<HTMLSelectElement>('ordering').addEventListener('change', (e) => { ordering = (e.target as HTMLSelectElement).value as 'eventTime' | 'seq'; start(sel.value); });
  document.querySelectorAll<HTMLButtonElement>('[data-tf]').forEach((b) => b.addEventListener('click', () => {
    chart.setTimeframe(b.dataset.tf as Timeframe);
    document.querySelectorAll('[data-tf]').forEach((x) => x.classList.toggle('on', x === b));
    updateSma(true);
  }));
  // test-lab tabs: one panel at a time, the event log stays in view
  const tabs = [...document.querySelectorAll<HTMLButtonElement>('[role=tab]')];
  const pick = (t: HTMLButtonElement, focus = false) => {
    for (const x of tabs) {
      const on = x === t;
      x.setAttribute('aria-selected', String(on)); x.tabIndex = on ? 0 : -1;
      $(x.getAttribute('aria-controls')!).hidden = !on;
    }
    if (focus) t.focus();
    try { sessionStorage.setItem('lab-tab', t.id); } catch { /* private mode */ }
  };
  showTab = (id) => { const t = tabs.find((x) => x.id === id); if (t) pick(t); };
  tabs.forEach((t, i) => {
    t.addEventListener('click', () => pick(t));
    t.addEventListener('keydown', (e) => {
      const j = e.key === 'ArrowRight' ? i + 1 : e.key === 'ArrowLeft' ? i - 1 : e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : -99;
      if (j === -99) return;
      e.preventDefault(); pick(tabs[(j + tabs.length) % tabs.length], true);
    });
  });
  try { const saved = sessionStorage.getItem('lab-tab'); const t = tabs.find((x) => x.id === saved); if (t) pick(t); } catch { /* private mode */ }
  $('an-clear').addEventListener('click', () => chart.setMeasure(null));
  SIDEBAR.addEventListener('change', () => chart.applyOptions({ inspectorPanel: !SIDEBAR.matches }));
  // the Display menu closes like a menu: outside click or Escape
  const menu = document.querySelector<HTMLDetailsElement>('details.menu')!;
  document.addEventListener('pointerdown', (e) => { if (menu.open && !menu.contains(e.target as Node)) menu.open = false; });
  menu.addEventListener('keydown', (e) => { if (e.key === 'Escape' && menu.open) { menu.open = false; menu.querySelector('summary')!.focus(); } });
  $('theme').addEventListener('click', () => {
    const dark = document.documentElement.dataset.theme !== 'dark';
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    document.querySelector('meta[name=theme-color]')?.setAttribute('content', dark ? '#0F1420' : '#FFFFFF');
    chart.applyOptions({ theme: dark ? 'dark' : 'light', palette: $<HTMLInputElement>('cvd').checked ? 'cvd' : 'classic' });
  });
  $('cvd').addEventListener('change', (e) => chart.applyOptions({ palette: (e.target as HTMLInputElement).checked ? 'cvd' : 'classic' }));
  $('filled').addEventListener('change', (e) => chart.applyOptions({ candleStyle: (e.target as HTMLInputElement).checked ? 'filled' : 'hollow' }));
  $('utc').addEventListener('change', (e) => { chart.applyOptions({ timeZone: (e.target as HTMLInputElement).checked ? 'UTC' : 'local' }); analysis(true); });
  $('wm').addEventListener('change', (e) => chart.applyOptions({ watermark: (e.target as HTMLInputElement).checked ? 'viewer: demo-user-4821' : '' }));
  $('sma').addEventListener('change', (e) => { if ((e.target as HTMLInputElement).checked) addSma(); else { sma?.remove(); sma = null; } });

  bindRange('dup', (v) => { chaosOpts.dup = v / 100; applyChaos(); }, (v) => `${v}%`);
  bindRange('reorder', (v) => { chaosOpts.reorder = v / 100; applyChaos(); }, (v) => `${v}%`);
  bindRange('window', (v) => { chaosOpts.windowMs = v * 1000; applyChaos(); }, (v) => `${v} s`);
  bindRange('drop', (v) => { chaosOpts.drop = v / 100; applyChaos(); }, (v) => `${v}%`);
  $<HTMLInputElement>('seed').addEventListener('change', (e) => { chaosOpts.seed = +(e.target as HTMLInputElement).value || 1; applyChaos(); });
  const hist = $<HTMLInputElement>('history-down');
  hist.addEventListener('change', async () => {
    const r = await postJson(`/api/admin/history?down=${hist.checked ? 1 : 0}`);
    historyUntil = r.historyDown ? Date.now() + r.msLeft : 0;
    hist.checked = r.historyDown;
    log(r.historyDown ? 'history API is down: gaps stay open, retries back off (2/4/8/16/30 s)' : 'history API restored', r.historyDown ? 'bad' : 'ok');
    faults();
  });
  // the outage is server-wide: show what the server says, not what this tab last did
  fetch('/api/admin/history').then((r) => r.json()).then((r: { historyDown: boolean; msLeft: number }) => {
    historyUntil = r.historyDown ? Date.now() + r.msLeft : 0;
    if (r.historyDown) log('history API outage is already on (set from another tab)', 'bad');
    faults();
  }).catch(() => {});
  $('go-sim').addEventListener('click', () => { const sel = $<HTMLSelectElement>('source'); sel.value = 'BTCUSD'; sel.dispatchEvent(new Event('change')); });
  $('chaos-reset').addEventListener('click', () => {
    for (const [id, v] of [['dup', 0], ['reorder', 0], ['window', 5], ['drop', 0]] as const) { const el = $<HTMLInputElement>(id); el.value = String(v); el.dispatchEvent(new Event('input')); }
    log('chaos off');
  });
  $('preset').addEventListener('click', () => {
    const set = (id: string, v: number) => { const el = $<HTMLInputElement>(id); el.value = String(v); el.dispatchEvent(new Event('input')); };
    set('dup', 20); set('reorder', 10); set('window', 5); set('drop', 5);
    log('chaos preset: 20% duplicates, 10% reorders within 5 s, 5% drops');
  });
  $('kill').addEventListener('click', () => {
    if (killUntil > Date.now()) {          // restore early
      killUntil = 0;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = null;
      log('socket outage ended early: reconnecting now', 'ok');
      connect();
    } else {
      const el = $<HTMLInputElement>('kill-secs');
      const secs = Math.min(600, Math.max(5, Math.round(+el.value) || 90));
      el.value = String(secs);
      killUntil = Date.now() + secs * 1000;
      log(`killing the socket for ${secs} s`, 'bad');
      ws?.close();
    }
    faults();
  });
  $('burst').addEventListener('click', () => {
    const evs = rawLog.filter((x): x is { k: 'e'; e: LiveEvent } => x.k === 'e').slice(-500).map((x) => x.e);
    const r = series?.push(evs);
    if (!evs.length) return log('burst: no live events received yet, try again in a few seconds', 'warn');
    log(`burst: re-sent ${evs.length === 500 ? 'the last 500' : `all ${evs.length}`} live events in one push() → ${r?.duplicate ?? 0} duplicates, ${r?.outOfOrder ?? 0} stale, one frame`);
  });
  $('badtick').addEventListener('click', async () => {
    if (source.real) return;
    await postJson(`/api/admin/badtick?symbol=${source.symbol}`);
    log('exchange printed a bad tick (+8%): watch ROBUST keep the chart readable', 'warn');
  });
  $('correct').addEventListener('click', async () => {
    if (source.real) return;
    const r = await postJson(`/api/admin/correct?symbol=${source.symbol}`);
    log(`exchange corrected ${r.corrected?.length ?? 0} bar(s): look for the dot under each one`, 'warn');
  });
  $('replay-btn').addEventListener('click', compareClean);
  $('destroy-btn').addEventListener('click', () => destroyTest(1000));
  $('error-btn').addEventListener('click', () => {
    chart.setError({ message: 'History service unavailable (simulated)', retry: () => { chart.setError(null); log('retry pressed: error cleared', 'ok'); } });
    log('error overlay shown over the dimmed chart: press Retry on the chart to clear it', 'warn');
  });
  setInterval(() => { hud(); faults(); analysis(); }, 500);
  start(first);
}

void init();
