// Infinite history (needHistory, Tier 2): asked once per oldest bar when the view reaches the left
// edge, sized in base bars, with a 'loading older' strip until the bars arrive (or a timeout).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCore } from '../src/core/index.ts';
import type { Bar } from '../src/core/types.ts';
import { MIN, T0 } from './helpers.ts';

const bars = (n: number, start: number): Bar[] =>
  Array.from({ length: n }, (_, m) => ({ t: start + m * MIN, o: 100, h: 101, l: 99, c: 100.5, v: 1 }));

function clock() {
  let now = T0 + 10_000 * MIN, id = 0;
  const q = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => now,
    setTimer: (fn: () => void, ms: number) => { q.set(++id, { at: now + ms, fn }); return id; },
    clearTimer: (h: unknown) => { q.delete(h as number); },
    advance(ms: number) { now += ms; for (const [k, e] of [...q]) if (e.at <= now) { q.delete(k); e.fn(); } },
    pending: () => q.size,
  };
}

test('needHistory fires once per oldest bar at the left edge; the strip clears when older bars arrive', () => {
  const c = clock();
  const core = createCore({ ...c, width: 800, height: 400 });
  const s = core.addSeries({ type: 'candles' });
  const asks: Array<{ before: number; suggestedCount: number }> = [];
  core.events.on('needHistory', (e) => asks.push(e));
  core.setHistory(s, bars(300, T0 + 1000 * MIN));
  core.buildScene();
  assert.equal(asks.length, 0, 'not at the left edge yet');
  core.dispatch({ type: 'keyPan', slots: -1000 });   // scroll to the oldest bar
  core.buildScene();
  assert.equal(asks.length, 1);
  assert.equal(asks[0].before, T0 + 1000 * MIN);
  assert.ok(asks[0].suggestedCount >= 300);
  assert.equal(core.loadingOlder, true);
  core.buildScene(); core.buildScene();
  assert.equal(asks.length, 1, 'no request loop while waiting');
  core.setHistory(s, bars(300, T0 + 700 * MIN), { mode: 'merge' });
  core.buildScene();
  assert.equal(core.loadingOlder, false, 'older bars arrived: strip gone');
  core.dispatch({ type: 'keyPan', slots: -1000 });
  core.buildScene();
  assert.equal(asks.length, 2); assert.equal(asks[1].before, T0 + 700 * MIN);
  core.destroy();
  assert.equal(c.pending(), 0, 'destroy clears the strip timer');
});

test('a host with nothing older: the strip times out and the chart never asks again for that bar', () => {
  const c = clock();
  const core = createCore({ ...c, width: 800, height: 400 });
  const s = core.addSeries({ type: 'candles' });
  let asks = 0;
  core.events.on('needHistory', () => asks++);
  core.setHistory(s, bars(50, T0));
  core.buildScene();
  assert.equal(asks, 1); assert.equal(core.loadingOlder, true);
  c.advance(15_000);
  core.buildScene();
  assert.equal(core.loadingOlder, false);
  core.dispatch({ type: 'keyPan', slots: -5 }); core.buildScene();
  assert.equal(asks, 1);
  core.destroy();
});

test('suggestedCount is in base bars: two screens at 1h on a 1m base', () => {
  const core = createCore({ width: 800, height: 400, timeframe: '1h', baseTimeframe: '1m' });
  const s = core.addSeries({ type: 'candles' });
  let ask = 0;
  core.events.on('needHistory', (e) => { ask = e.suggestedCount; });
  core.setHistory(s, bars(60 * 40, T0));
  core.buildScene();
  assert.ok(ask >= 300 * 60 && ask % 60 === 0, String(ask));
  core.destroy();
});
