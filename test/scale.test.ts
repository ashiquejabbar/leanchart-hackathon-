import { test } from 'node:test';
import assert from 'node:assert/strict';
import { iOf, xOf, zoomAt, pan, clampView } from '../src/core/scale/time-scale.ts';
import { candleExtent, settle, withMargins } from '../src/core/scale/price-scale.ts';
import { niceStep, priceTicks } from '../src/core/scale/ticks.ts';
import { prng, rec, T0, MIN } from './helpers.ts';

test('x(i) and i(x) are exact inverses', () => {
  const v = { s: 7.3, r: 2.4 }, L = 999, W = 812;
  for (const i of [0, 10.5, 500, 999]) assert.ok(Math.abs(iOf(xOf(i, L, v, W), L, v, W) - i) < 1e-9);
});

test('zoom keeps the slot under the cursor fixed', () => {
  const rnd = prng(11);
  for (let k = 0; k < 500; k++) {
    const v = { s: 2 + rnd() * 30, r: rnd() * 20 - 5 }, L = 2000, W = 900, x = rnd() * W;
    const before = iOf(x, L, v, W);
    const v2 = zoomAt(v, x, 0.5 + rnd() * 1.5, L, W);
    assert.ok(Math.abs(iOf(x, L, v2, W) - before) < 1e-9);
  }
});

test('dragging right reveals older bars; prepending history does not move the view', () => {
  const v = { s: 8, r: 3 }, W = 800;
  const v2 = pan(v, 80);
  assert.ok(iOf(0, 1000, v2, W) < iOf(0, 1000, v, W), 'left edge now shows an older slot');
  // prepend m slots: L grows by m and every existing slot index grows by m: x unchanged
  const m = 250;
  assert.equal(xOf(900, 1000, v, W), xOf(900 + m, 1000 + m, v, W));
});

test('clampView keeps at least two bars on screen', () => {
  const W = 800, L = 100;
  const far = clampView({ s: 8, r: 1e6 }, L, W);
  assert.ok(xOf(L, L, far, W) >= 2 * 8 - 1e-9);
  const back = clampView({ s: 8, r: -1e6 }, L, W);
  assert.ok(xOf(0, L, back, W) <= W - 2 * 8 + 1e-9);
});

test('robust autoscale clips a single bad-tick wick, never bodies; AUTO includes it', () => {
  const r = rec('arrival');
  const bars = [];
  for (let m = 0; m < 60; m++) bars.push({ t: T0 + m * MIN, o: 100, h: 100.6, l: 99.4, c: 100.2, v: 1 });
  bars[30] = { t: T0 + 30 * MIN, o: 100, h: 160, l: 99.5, c: 100.3, v: 1 }; // bad tick
  bars[40] = { t: T0 + 40 * MIN, o: 100, h: 104, l: 99.5, c: 103.9, v: 1 }; // real move: big body
  r.setHistory(bars);
  const e = { min: 0, max: 0, clipT: 0 };
  candleExtent(r.store, 0, 59, 'robust', 6, e);
  assert.ok(e.max < 112, `robust max ${e.max}`);
  assert.ok(e.max >= 103.9, 'the real body move stays fully visible');
  candleExtent(r.store, 0, 59, 'auto', 6, e);
  assert.equal(e.max, 160);
});

test('price scale grows at once and shrinks only past the hysteresis threshold', () => {
  const cur = { min: 90, max: 110 };
  assert.deepEqual(settle(cur, { min: 95, max: 112 }, false), { min: 90, max: 112 });
  assert.deepEqual(settle(cur, { min: 99, max: 101 }, false), { min: 99, max: 101 });
  assert.deepEqual(settle(cur, { min: 92, max: 108 }, false), cur);
  const m = withMargins(100, 200, 0.08, 0.22);
  assert.ok(Math.abs((200 - m.min) / (m.max - m.min) - (1 - 0.08)) < 1e-9);
});

test('nice ticks', () => {
  assert.equal(niceStep(0.37), 0.5);
  assert.equal(niceStep(2.3), 2.5);
  const out: number[] = [];
  priceTicks(101.3, 108.9, 6, out);
  assert.deepEqual(out, [102, 103, 104, 105, 106, 107, 108]);
});
