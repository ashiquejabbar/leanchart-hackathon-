// Differentiator C, Range Inspector (§10.3): pure stats, selection kept as times (survives timeframe
// switches and prepends), live-aware, honest missing counts, and the gesture paths that start it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCore, rangeStats } from '../src/core/index.ts';
import { SeriesStore } from '../src/core/data/store.ts';
import { GestureRecognizer } from '../src/web/gestures.ts';
import type { GestureSink, PointerIn } from '../src/web/gestures.ts';
import type { Bar } from '../src/core/types.ts';
import { MIN, T0 } from './helpers.ts';

const bars = (n: number, start = T0, skip: (m: number) => boolean = () => false): Bar[] => {
  const out: Bar[] = [];
  for (let m = 0; m < n; m++) if (!skip(m)) out.push({ t: start + m * MIN, o: 100 + m, h: 101 + m, l: 99 + m, c: 100.5 + m, v: 10 });
  return out;
};

function store(rows: Bar[]): SeriesStore {
  const s = new SeriesStore();
  rows.forEach((b, i) => { s.insertAt(i); s.write(i, b); });
  return s;
}

test('rangeStats: hand-checked numbers on a five-bar series', () => {
  const st = store([
    { t: 0, o: 10, h: 12, l: 9, c: 11, v: 1 },
    { t: 1, o: 11, h: 13, l: 10, c: 12, v: 2 },
    { t: 2, o: 12, h: 12, l: 8, c: 9, v: 1 },
    { t: 3, o: 9, h: 10, l: 8, c: 9, v: 0 },
    { t: 4, o: 9, h: 15, l: 9, c: 14, v: 4 },
  ]);
  const s = rangeStats(st, 0, 4, { countGaps: false, tfMs: 1, barsPerYear: 100 })!;
  assert.equal(s.bars, 5); assert.equal(s.open, 10); assert.equal(s.close, 14);
  assert.equal(s.change, 4); assert.equal(s.changePct, 40);
  assert.equal(s.high, 15); assert.equal(s.highTime, 4); assert.equal(s.low, 8); assert.equal(s.lowTime, 2);
  assert.equal(s.volume, 8);
  const vw = (1 * (32 / 3) + 2 * (35 / 3) + 1 * (29 / 3) + 4 * (38 / 3)) / 8;
  assert.ok(Math.abs(s.vwap! - vw) < 1e-12);
  assert.ok(Math.abs(s.maxDrawdown - (9 / 12 - 1)) < 1e-12);   // 12 -> 9
  assert.ok(Math.abs(s.maxRunUp - (14 / 9 - 1)) < 1e-12);      // 9 -> 14
  assert.equal(s.up, 3); assert.equal(s.down, 1);
  const r = [Math.log(12 / 11), Math.log(9 / 12), Math.log(1), Math.log(14 / 9)];
  const mean = r.reduce((a, b) => a + b) / 4, sd = Math.sqrt(r.reduce((a, b) => a + (b - mean) ** 2, 0) / 3);
  assert.ok(Math.abs(s.volPerBar! - sd) < 1e-12);
  assert.ok(Math.abs(s.volAnnual! - sd * 10) < 1e-12);
  assert.equal(rangeStats(st, 3, 2, { countGaps: false, tfMs: 1 }), null);
  assert.equal(rangeStats(store([{ t: 0, o: 1, h: 1, l: 1, c: 1, v: 0 }]), 0, 0, { countGaps: false, tfMs: 1 })!.vwap, null);
});

test('selection survives a timeframe switch and back, and a prepend of older history', () => {
  const core = createCore({ timeframe: '1m', baseTimeframe: '1m', width: 900, height: 400 });
  const s = core.addSeries({ type: 'candles' });
  core.setHistory(s, bars(600, T0 + 300 * MIN));
  core.buildScene();
  const range = { from: T0 + 360 * MIN, to: T0 + 419 * MIN };
  core.setMeasure(range);
  const a = core.getMeasure()!;
  assert.equal(a.bars, 60); assert.equal(a.from, range.from); assert.equal(a.to, range.to);
  core.setTimeframe('15m'); core.buildScene();
  const b = core.getMeasure()!;
  assert.equal(b.bars, 4);                 // 06:00..06:59 = four 15m bars
  assert.equal(b.open, a.open); assert.equal(b.close, a.close); assert.equal(b.high, a.high); assert.equal(b.volume, a.volume);
  core.setTimeframe('1m'); core.buildScene();
  assert.deepEqual(core.getMeasure(), a);  // exact round trip
  core.setHistory(s, bars(300, T0), { mode: 'merge' }); core.buildScene();
  assert.deepEqual(core.getMeasure(), a);  // older bars do not move a selection kept as times
  core.destroy();
});

test('missing bars are counted in base bars, so the number does not change with the timeframe', () => {
  const core = createCore({ timeframe: '1m', baseTimeframe: '1m', width: 900, height: 400 });
  const s = core.addSeries({ type: 'candles', emptyIntervals: 'gap' });
  core.setHistory(s, bars(120, T0, (m) => (m >= 30 && m < 37) || (m >= 70 && m < 75)));   // 7 + 5 missing
  core.buildScene();
  core.setMeasure({ from: T0, to: T0 + 59 * MIN });
  const a = core.getMeasure()!;
  assert.equal(a.missing, 7); assert.equal(a.bars, 53); assert.equal(a.slots, 60); assert.equal(a.quality, 'incomplete');
  core.setTimeframe('1h'); core.buildScene();
  const b = core.getMeasure()!;
  assert.equal(b.bars, 1); assert.equal(b.missing, 7); assert.equal(b.quality, 'incomplete');
  core.setTimeframe('1m'); core.buildScene();
  core.setMeasure({ from: T0 + 60 * MIN, to: T0 + 119 * MIN });
  assert.equal(core.getMeasure()!.missing, 5); assert.equal(core.getMeasure()!.quality, 'complete'); // 5/60 < 10%
  core.destroy();
});

test('a range ending at the forming bar is live: it extends and updates with each event', () => {
  let now = T0 + 100 * MIN + 10_000;
  const core = createCore({ timeframe: '1m', baseTimeframe: '1m', width: 900, height: 400, now: () => now });
  const s = core.addSeries({ type: 'candles' });
  core.setHistory(s, bars(100));
  core.buildScene();
  core.setMeasure({ from: T0 + 90 * MIN, to: T0 + 99 * MIN });
  assert.equal(core.getMeasure()!.live, true);
  core.push(s, { t: T0 + 100 * MIN, o: 200, h: 260, l: 199, c: 250, v: 3, eventTime: T0 + 100 * MIN + 5000 });
  core.buildScene();
  const m = core.getMeasure()!;
  assert.equal(m.bars, 11); assert.equal(m.close, 250); assert.equal(m.high, 260); assert.equal(m.live, true);
  core.setMeasure({ from: T0 + 10 * MIN, to: T0 + 20 * MIN });
  assert.equal(core.getMeasure()!.live, false);
  core.destroy();
});

test('pointer path: start, move, end selects by bar and emits rangeSelect once; edge drag resizes', () => {
  const core = createCore({ timeframe: '1m', baseTimeframe: '1m', width: 900, height: 400 });
  const s = core.addSeries({ type: 'candles' });
  core.setHistory(s, bars(300));
  core.buildScene();
  const seen: unknown[] = [];
  core.events.on('rangeSelect', (e) => seen.push(e));
  const x = (i: number) => core.slotX(i);
  core.measure('start', x(250)); core.measure('move', x(260)); core.measure('move', x(240));
  assert.equal(seen.length, 0);
  core.measure('end', x(240));
  assert.equal(seen.length, 1);
  const r = core.getMeasure()!;
  assert.equal(r.from, T0 + 240 * MIN); assert.equal(r.to, T0 + 250 * MIN); assert.equal(r.bars, 11);
  core.buildScene();
  core.measure('start', x(250), 'b'); core.measure('end', x(280));      // drag the right edge
  assert.equal(core.getMeasure()!.to, T0 + 280 * MIN); assert.equal(core.getMeasure()!.from, T0 + 240 * MIN);
  core.measure('start', x(240), 'a'); core.measure('end', x(270));      // drag the left edge past... inside
  assert.deepEqual([core.getMeasure()!.from, core.getMeasure()!.to], [T0 + 270 * MIN, T0 + 280 * MIN]);
  core.setMeasure(null);
  assert.equal(seen.at(-1), null); assert.equal(core.getMeasure(), null);
  core.destroy();
});

test('touch path: long-press crosshair, "Measure from here", then a tap sets the other end', () => {
  const core = createCore({ timeframe: '1m', baseTimeframe: '1m', width: 390, height: 600 });
  const s = core.addSeries({ type: 'candles' });
  core.setHistory(s, bars(200));
  core.buildScene();
  core.dispatch({ type: 'crosshair', x: core.slotX(195), y: 200, touch: true });
  const scene = core.buildScene();
  assert.ok(scene.hits.some((h) => h.id === 'measure-chip'), 'chip shown for a touch crosshair');
  core.measureFromCrosshair();
  assert.equal(core.measureArmed, true);
  assert.equal(core.view.crosshair, null);
  core.buildScene();
  core.measure('start', core.slotX(185)); core.measure('end', core.slotX(185));
  const r = core.getMeasure()!;
  assert.deepEqual([r.from, r.to, r.bars], [T0 + 185 * MIN, T0 + 195 * MIN, 11]);
  assert.equal(core.measureArmed, false);
  const hits = core.buildScene().hits.map((h) => h.id);
  for (const id of ['measure-a', 'measure-b', 'measure-close', 'measure-btn'] as const) assert.ok(hits.includes(id), id);
  for (const h of core.buildScene().hits) if (h.id === 'measure-close' || h.id === 'measure-btn' || h.id === 'measure-chip') assert.ok(h.w >= 44 && h.h >= 44, `${h.id} is a 44 px target`);
  core.destroy();
});

test('headless rangeStats() leaves the selection alone; keyboard slots select and finish', () => {
  const core = createCore({ timeframe: '1m', baseTimeframe: '1m', width: 900, height: 400 });
  const s = core.addSeries({ type: 'candles' });
  core.setHistory(s, bars(100));
  core.buildScene();
  assert.equal(core.rangeStats({ from: T0, to: T0 + 9 * MIN })!.bars, 10);
  assert.equal(core.getMeasure(), null);
  let n = 0; core.events.on('rangeSelect', () => n++);
  core.measureSlots(50, 55, false); core.measureSlots(50, 60, false);
  assert.equal(n, 0);
  core.measureSlots(50, 60, true);
  assert.equal(n, 1); assert.equal(core.getMeasure()!.bars, 11);
  core.destroy();
});

test('gestures: Shift+drag and the armed Measure button measure; an edge press resizes; plain drag pans', () => {
  const log: string[] = [];
  let armed = false;
  const sink: GestureSink = {
    hit: (x) => (x > 500 ? 'price-axis' : x >= 290 && x <= 310 ? 'measure-b' : 'plot'),
    dispatch: (a) => log.push(a.type),
    click: (id) => log.push('click:' + id), doubleClick: () => {}, capture: () => {}, haptic: () => {},
    timer: () => () => {}, animate: () => () => {}, reducedMotion: () => true, plotWidth: () => 500, manualPrice: () => false,
    measureArmed: () => armed, measure: (ph, x, edge) => { log.push(`m:${ph}:${x}${edge ? ':' + edge : ''}`); if (ph === 'start') armed = false; },
  };
  const g = new GestureRecognizer(sink);
  const P = (x: number, o: Partial<PointerIn> = {}): PointerIn => ({ id: 1, x, y: 100, type: 'mouse', button: 0, t: 0, ...o });
  g.down(P(100, { shift: true })); g.move(P(150, { shift: true })); g.up(P(150));
  assert.deepEqual(log.filter((e) => e.startsWith('m:')), ['m:start:100', 'm:move:150', 'm:end:150']);
  log.length = 0; armed = true;
  g.down(P(100, { type: 'touch' })); g.up(P(100, { type: 'touch' }));
  assert.deepEqual(log.filter((e) => e.startsWith('m:')), ['m:start:100', 'm:end:100']);
  log.length = 0;
  g.down(P(300)); g.move(P(340)); g.up(P(340));
  assert.deepEqual(log.filter((e) => e.startsWith('m:')), ['m:start:300:b', 'm:move:340', 'm:end:340']);
  log.length = 0;
  g.down(P(100)); g.move(P(140)); g.up(P(140));
  assert.ok(log.includes('pan') && !log.some((e) => e.startsWith('m:')));
});

test('inspectorPanel: false hides only the stats panel; band, handles and stats stay', () => {
  const core = createCore({ timeframe: '1m', baseTimeframe: '1m', width: 900, height: 400 });
  const s = core.addSeries({ type: 'candles' });
  core.setHistory(s, bars(300, T0));
  core.buildScene();
  core.setMeasure({ from: T0 + 200 * MIN, to: T0 + 249 * MIN });
  const ids = () => new Set(core.buildScene().hits.map((h) => h.id));
  let h = ids();
  assert.ok(h.has('measure-close'), 'panel (with its close button) is drawn by default');
  assert.ok(h.has('measure-a') && h.has('measure-b'));
  core.setOptions({ inspectorPanel: false });
  h = ids();
  assert.ok(!h.has('measure-close'), 'no panel');
  assert.ok(h.has('measure-a') && h.has('measure-b'), 'the band keeps its drag handles');
  assert.equal(core.getMeasure()?.bars, 50, 'stats are still there for the host');
  core.setOptions({ inspectorPanel: true });
  assert.ok(ids().has('measure-close'), 'and it comes back');
});
