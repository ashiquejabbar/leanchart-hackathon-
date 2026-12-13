// Shared conformance suite for ports (§15, C16). Every case stores its INPUTS and the EXPECTED outputs
// of the reference TypeScript core. A Dart/Flutter port loads fixtures/conformance.json, runs each case
// through its own implementation, and must produce identical outputs (numbers compared exactly unless
// a case says otherwise). test/fixtures.test.ts recomputes every case here, so the file cannot drift.
//
// Regenerate after an intentional behaviour change:  npm run fixtures
import { Reconciler } from '../src/core/data/reconciler.ts';
import type { HistoryOptions } from '../src/core/data/reconciler.ts';
import { Aggregator } from '../src/core/data/aggregator.ts';
import { continuousCalendar } from '../src/core/data/calendar.ts';
import { clampView, iOf, pan, xOf, zoomAt } from '../src/core/scale/time-scale.ts';
import { candleExtent, settle, withMargins } from '../src/core/scale/price-scale.ts';
import { decimalsForStep, niceStep, priceTicks } from '../src/core/scale/ticks.ts';
import { createCore } from '../src/core/index.ts';
import type { Bar, BarEvent, OrderingKey, Timeframe } from '../src/core/types.ts';
import { mulberry32 } from '../src/core/chaos.ts';
import { rangeStats } from '../src/core/range-stats.ts';
import { fx24x5, usEquities } from '../src/core/data/sessions.ts';

const MIN = 60_000;
const T0 = Date.UTC(2026, 0, 5, 0, 0, 0);

type Step = { op: 'apply'; event: BarEvent } | { op: 'history'; bars: Bar[]; opts?: HistoryOptions } | { op: 'newEpoch' };
interface RecCase { name: string; config: { tf: Timeframe; ordering: OrderingKey; provisionalWindow: number; now: number }; steps: Step[] }

// ------------------------------------------------------------------ inputs
function stream(n: number, seed: number, skip: number[] = []): BarEvent[] {
  const rnd = mulberry32(seed), out: BarEvent[] = [];
  let p = 100, seq = 0;
  for (let b = 0; b < n; b++) {
    if (skip.includes(b)) { p += rnd() - 0.5; continue; }
    const t = T0 + b * MIN, o = p;
    let h = p, l = p, v = 0;
    const ticks = 3 + Math.floor(rnd() * 4);
    for (let k = 0; k < ticks; k++) {
      p = Math.round((p + (rnd() - 0.5) * 0.8) * 100) / 100;
      h = Math.max(h, p); l = Math.min(l, p); v = Math.round((v + rnd() * 3) * 1000) / 1000;
      const last = k === ticks - 1;
      out.push({ t, o, h, l, c: p, v, eventTime: t + (last ? MIN : Math.floor(((k + 1) * (MIN - 1000)) / ticks)), seq: ++seq, final: last });
    }
  }
  return out;
}

function shuffleWithin(ev: BarEvent[], seed: number, window: number, dupRate: number): BarEvent[] {
  const rnd = mulberry32(seed), out = ev.map((e) => ({ ...e }));
  for (let i = 0; i < out.length; i++) {
    const j = Math.min(out.length - 1, i + Math.floor(rnd() * window));
    [out[i], out[j]] = [out[j], out[i]];
  }
  const res: BarEvent[] = [];
  for (const e of out) { res.push(e); if (rnd() < dupRate) res.push({ ...e }); }
  return res;
}

const hist = (n: number, start = T0, step = MIN): Bar[] =>
  Array.from({ length: n }, (_, i) => ({ t: start + i * step, o: 100 + i, h: 101.5 + i, l: 99 + i, c: 100.5 + i, v: 10 + (i % 5) }));

const cfg = (ordering: OrderingKey, tf: Timeframe = '1m') => ({ tf, ordering, provisionalWindow: 2, now: T0 + 10_000 * MIN });

const RECONCILER_CASES: RecCase[] = [
  { name: 'in-order kline stream (eventTime)', config: cfg('eventTime'), steps: stream(12, 1).map((event) => ({ op: 'apply', event })) },
  { name: 'reordered within 6 events + 20% duplicates (eventTime): same result as in-order', config: cfg('eventTime'), steps: shuffleWithin(stream(12, 1), 7, 6, 0.2).map((event) => ({ op: 'apply', event })) },
  { name: 'reordered + duplicates (seq)', config: cfg('seq'), steps: shuffleWithin(stream(12, 2), 9, 5, 0.2).map((event) => ({ op: 'apply', event })) },
  { name: 'hole in the live feed is reported; finals missing become unconfirmed', config: cfg('eventTime'), steps: stream(10, 3, [4, 5]).filter((e, i) => !(e.final && i % 2)).map((event) => ({ op: 'apply', event })) },
  {
    name: 'history replace, live tail, authoritative merge revises a final bar', config: cfg('eventTime'),
    steps: [
      { op: 'history', bars: hist(5) },
      { op: 'apply', event: { t: T0 + 5 * MIN, o: 105, h: 106, l: 104.5, c: 105.5, v: 3, eventTime: T0 + 5 * MIN + 1000 } },
      { op: 'history', bars: [{ t: T0 + 2 * MIN, o: 102, h: 109, l: 101, c: 102.5, v: 12 }], opts: { mode: 'merge', authoritative: true } },
    ],
  },
  {
    name: 'seq epoch: reconnect restarts sequence numbers', config: cfg('seq'),
    steps: [
      { op: 'apply', event: { t: T0, o: 1, h: 2, l: 0.5, c: 1.5, v: 1, seq: 900 } },
      { op: 'newEpoch' },
      { op: 'apply', event: { t: T0, o: 1, h: 2.5, l: 0.5, c: 2, v: 2, seq: 1 } },
      { op: 'apply', event: { t: T0, o: 1, h: 2.5, l: 0.5, c: 1.9, v: 2.5, seq: 0 } },
    ],
  },
  {
    name: 'invalid input is rejected and counted', config: cfg('eventTime'),
    steps: [
      { op: 'apply', event: { t: T0, o: 1, h: 0.5, l: 1, c: 1, v: 1, eventTime: T0 + 1 } },
      { op: 'apply', event: { t: T0, o: NaN, h: 1, l: 1, c: 1, v: 1, eventTime: T0 + 1 } as BarEvent },
      { op: 'apply', event: { t: T0, o: 1, h: 1, l: 1, c: 1, v: 1 } },
      { op: 'apply', event: { t: T0 + 1000, o: 1, h: 1, l: 1, c: 1, v: 1, eventTime: T0 + 2000 } },
    ],
  },
  { name: 'history finer than the base is folded (15m base)', config: cfg('eventTime', '15m'), steps: [{ op: 'history', bars: hist(40) }] },
  { name: 'older history merged in is a prepend; its hole is reported', config: cfg('eventTime'), steps: [
    { op: 'history', bars: hist(3, T0 + 10 * MIN) },
    { op: 'history', bars: hist(10).filter((_, i) => i !== 4 && i !== 5), opts: { mode: 'merge' } },
  ] },
];

function runReconciler(c: RecCase) {
  const r = new Reconciler({ ...c.config, calendar: continuousCalendar, now: () => c.config.now });
  const warnings: string[] = [], holes: Array<[number, number]> = [], verify: Array<[number, number]> = [], filled: number[] = [];
  let revisions = 0;
  for (const s of c.steps) {
    if (s.op === 'apply') r.apply(s.event);
    else if (s.op === 'history') r.setHistory(s.bars, s.opts);
    else r.newEpoch();
    const o = r.drain();
    warnings.push(...o.warnings.map((w) => w.code));
    holes.push(...o.holes.map((h) => [h.from, h.to] as [number, number]));
    verify.push(...o.verify.map((h) => [h.from, h.to] as [number, number]));
    filled.push(...o.filled);
    revisions += o.revisions.length;
  }
  const st = r.store, rows: number[][] = [];
  for (let i = 0; i < st.n; i++) rows.push([st.t[i], st.o[i], st.h[i], st.l[i], st.c[i], st.v[i], st.f[i], st.gp[i]]);
  const { events, applied, rejected, duplicate, outOfOrder, revised, appended, filled: fill, prepended, dropped } = r.stats;
  return { rows, stats: { events, applied, rejected, duplicate, outOfOrder, revised, appended, filled: fill, prepended, dropped }, warnings, holes, verify, filled, revisions };
}

// ------------------------------------------------------------------ build
export function compute() {
  const reconciler = RECONCILER_CASES.map((c) => ({ ...c, steps: c.steps.map(stepJson), expect: runReconciler(c) }));

  const aggInput = hist(37, T0 + 3 * MIN).filter((_, i) => i !== 20);
  const aggregator = (['5m', '15m', '1h'] as Timeframe[]).map((tf) => {
    const r = new Reconciler({ ...cfg('eventTime'), calendar: continuousCalendar, now: () => T0 + 10_000 * MIN });
    r.setHistory(aggInput);
    const a = new Aggregator(r.store, '1m', tf, continuousCalendar);
    a.sync();
    const d = a.store, rows: number[][] = [];
    for (let i = 0; i < d.n; i++) rows.push([d.t[i], d.o[i], d.h[i], d.l[i], d.c[i], d.v[i], d.f[i], d.miss[i]]);
    return { name: `1m -> ${tf}, one base bar missing`, input: { baseTf: '1m', tf, bars: aggInput }, expect: { rows } };
  });

  const rnd = mulberry32(42);
  const timeScale = Array.from({ length: 12 }, () => {
    const L = 100 + Math.floor(rnd() * 5000), W = 300 + Math.floor(rnd() * 1200);
    const v = { s: 1.5 + rnd() * 40, r: rnd() * 30 - 10 };
    const i = Math.floor(rnd() * L), x = rnd() * W, factor = 0.5 + rnd() * 1.5, dx = rnd() * 400 - 200;
    return {
      input: { L, W, view: v, i, x, factor, dx },
      expect: { xOf: xOf(i, L, v, W), iOf: iOf(x, L, v, W), zoomAt: zoomAt(v, x, factor, L, W), pan: pan(v, dx), clampFar: clampView({ s: v.s, r: 1e6 }, L, W), clampBack: clampView({ s: v.s, r: -1e6 }, L, W) },
    };
  });

  const tickInputs: Array<[number, number, number]> = [[101.3, 108.9, 6], [0.000123, 0.000189, 5], [97_000, 97_350, 8], [-3.2, 4.7, 7], [1, 1.0004, 4], [12_345, 98_765, 5]];
  const ticks = tickInputs.map(([min, max, target]) => {
    const out: number[] = [];
    const step = priceTicks(min, max, target, out);
    return { input: { min, max, target }, expect: { ticks: out, step, decimals: decimalsForStep(step), niceStep: niceStep((max - min) / target) } };
  });

  const robust = (['robust', 'auto'] as const).map((mode) => {
    const bars = hist(60).map((b) => ({ ...b, o: 100, h: 100.6, l: 99.4, c: 100.2 }));
    bars[30] = { ...bars[30], h: 160 };
    bars[40] = { ...bars[40], h: 104, c: 103.9 };
    bars[45] = { ...bars[45], l: 70 };
    const r = new Reconciler({ ...cfg('arrival'), calendar: continuousCalendar, now: () => T0 + 10_000 * MIN });
    r.setHistory(bars);
    const e = candleExtent(r.store, 0, 59, mode, 6, { min: 0, max: 0, clipT: 0 });
    return { input: { mode, k: 6, i0: 0, i1: 59, bars }, expect: { min: e.min, max: e.max, clipT: e.clipT, withMargins: withMargins(e.min, e.max, 0.08, 0.22) } };
  });

  const settleCases = [
    { cur: { min: 90, max: 110 }, target: { min: 95, max: 112 }, allowShrink: false },
    { cur: { min: 90, max: 110 }, target: { min: 99, max: 101 }, allowShrink: false },
    { cur: { min: 90, max: 110 }, target: { min: 92, max: 108 }, allowShrink: false },
    { cur: { min: 90, max: 110 }, target: { min: 92, max: 108 }, allowShrink: true },
  ].map((input) => ({ input, expect: settle(input.cur, input.target, input.allowShrink) }));

  // A full frame: the exact command stream a renderer replays. Text widths use the reference
  // approximation (chars × px × 0.58), so the port does not need a font engine to match.
  const sceneBars = hist(80).map((b, i) => ({ ...b, h: b.h + (i % 7) * 0.3, l: b.l - (i % 5) * 0.2, c: i % 3 ? b.c : b.o - 0.4 }));
  const core = createCore({ width: 480, height: 240, symbol: 'TEST', timeZone: 'UTC', locale: 'en-US', now: () => T0 + 80 * MIN + 5000, setTimer: () => 0, clearTimer: () => {} });
  const s = core.addSeries({ type: 'candles' });
  core.setHistory(s, sceneBars);
  const frame = core.buildScene();
  const scene = [{ name: 'candles + volume, 480x240 @1x, UTC, en-US, ROBUST', input: { width: 480, height: 240, dpr: 1, timeZone: 'UTC', locale: 'en-US', now: T0 + 80 * MIN + 5000, bars: sceneBars }, expect: { base: frame.base.toJSON(), overlay: frame.overlay.toJSON() } }];
  core.setMeasure({ from: T0 + 60 * MIN, to: T0 + 72 * MIN });
  const measured = core.buildScene();
  scene.push({ name: 'same frame with a Range Inspector selection 01:00-01:12', input: { ...scene[0].input, measure: { from: T0 + 60 * MIN, to: T0 + 72 * MIN } } as typeof scene[0]['input'], expect: { base: measured.base.toJSON(), overlay: measured.overlay.toJSON() } });
  core.destroy();

  // Range Inspector (C): stats over store index ranges; gap counting on a series with holes
  const holes = hist(90).filter((_, i) => !((i >= 20 && i < 27) || i === 61));
  const statBars = holes.map((b, i) => ({ ...b, c: b.c + Math.sin(i / 4) * 0.8, h: b.h + Math.abs(Math.sin(i / 4)) * 0.9 }));
  const rr = new Reconciler({ ...cfg('arrival'), calendar: continuousCalendar, now: () => T0 + 10_000 * MIN });
  rr.setHistory(statBars);
  const ranges: Array<[number, number]> = [[0, 0], [0, 9], [10, 40], [0, statBars.length - 1], [50, 70]];
  const inspector = ranges.map(([a, b]) => ({
    input: { bars: statBars, tfMs: MIN, countGaps: true, barsPerYear: 525_960, a, b },
    expect: rangeStats(rr.store, a, b, { countGaps: true, tfMs: MIN, barsPerYear: 525_960 }),
  }));

  // Session calendars: the port needs the same IANA zone rules (Dart: package:timezone)
  const nyse = usEquities(), fx = fx24x5();
  const sessionProbe = [Date.parse('2026-03-06T15:59:00-05:00'), Date.parse('2026-03-09T09:30:00-04:00'), Date.parse('2026-03-09T12:07:00-04:00'), Date.parse('2026-03-07T12:00:00Z'), Date.parse('2026-11-02T10:45:00-05:00')];
  const sessions = [{ name: 'us-equities', cal: nyse }, { name: 'fx-24x5', cal: fx }].map(({ name, cal }) => ({
    name,
    expect: sessionProbe.map((t) => ({
      t,
      bucket: (['1m', '1h', '1D'] as Timeframe[]).map((tf) => cal.bucket(t, tf)),
      next: (['1m', '1h', '1D'] as Timeframe[]).map((tf) => cal.next(cal.bucket(t, tf), tf)),
      missingTo: sessionProbe.filter((u) => u > t).map((u) => [u, cal.missingSlots(cal.bucket(t, '1m'), cal.bucket(u, '1m'), '1m')]),
    })),
  }));

  return {
    format: 'leanchart-conformance',
    version: 1,
    notes: [
      'Times are ms since the Unix epoch (UTC). Bars are {t,o,h,l,c,v}; t is the bar open time.',
      'Store rows are [t,o,h,l,c,v,flags,gapBefore]; flags: LIVE=1 BACKFILL=2 REVISED=4 FINAL=8 HISTORY=16 UNCONFIRMED=32.',
      'Aggregator rows are [t,o,h,l,c,v,flags,missingBaseBars].',
      'Scene: ops are opcodes from src/core/scene/display-list.ts (OP), args are float32 values, strs the string table.',
      'Numbers compare exactly (IEEE-754 doubles; float32 for scene args).',
      'inspector: rangeStats(store, a, b) over the store built from bars; a and b are store indices (inclusive).',
      'sessions: us-equities = 09:30-16:00 America/New_York Mon-Fri; fx-24x5 = Sun 22:00 to Fri 22:00 UTC.',
    ],
    reconciler, aggregator, timeScale, ticks, robust, settle: settleCases, scene, inspector, sessions,
  };
}

function stepJson(s: Step) {
  // NaN is not JSON: encode invalid numbers as strings the port decodes back ("NaN").
  return JSON.parse(JSON.stringify(s, (_k, v) => (typeof v === 'number' && !Number.isFinite(v) ? String(v) : v)));
}

export function stringify(o: unknown): string {
  return JSON.stringify(o, (_k, v) => (typeof v === 'number' && !Number.isFinite(v) ? String(v) : v), 1);
}
