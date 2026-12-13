import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Aggregator } from '../src/core/data/aggregator.ts';
import { continuousCalendar } from '../src/core/data/calendar.ts';
import { TimeIndex } from '../src/core/data/time-index.ts';
import type { SeriesStore } from '../src/core/data/store.ts';
import { MIN, T0, klineStream, prng, rec } from './helpers.ts';

const src = (store: SeriesStore, reserveGaps = false) => ({ store, tfMs: MIN, reserveGaps });

test('5m aggregation matches a direct computation, incrementally while live', () => {
  const r = rec('eventTime');
  const agg = new Aggregator(r.store, '1m', '5m', continuousCalendar);
  const events = klineStream(23, prng(7));
  for (const e of events) { r.apply(e); agg.sync(); }
  const s = r.store, d = agg.store;
  assert.equal(d.n, 5);
  for (let k = 0; k < d.n; k++) {
    const lo = k * 5, hi = Math.min(s.n, lo + 5);
    assert.equal(d.t[k], T0 + k * 5 * MIN);
    assert.equal(d.o[k], s.o[lo]);
    assert.equal(d.c[k], s.c[hi - 1]);
    assert.equal(d.h[k], Math.max(...s.h.subarray(lo, hi)));
    assert.equal(d.l[k], Math.min(...s.l.subarray(lo, hi)));
    assert.ok(Math.abs(d.v[k] - s.v.subarray(lo, hi).reduce((a, b) => a + b, 0)) < 1e-9);
  }
});

test('derived bars count missing base bars, and a deep revision propagates', () => {
  const r = rec('eventTime');
  const agg = new Aggregator(r.store, '1m', '5m', continuousCalendar);
  r.setHistory(klineStream(15, prng(3), T0, new Set([6, 7])).filter((e) => e.final));
  agg.sync();
  assert.equal(agg.store.miss[1], 2);
  r.setHistory([{ t: T0 + 2 * MIN, o: 100, h: 500, l: 90, c: 100, v: 1 }], { mode: 'merge', authoritative: true });
  agg.sync();
  assert.equal(agg.store.h[0], 500);
});

test('TimeIndex is the union of all series and reports right-edge appends', () => {
  const a = rec(), b = rec();
  a.setHistory([0, 1, 2, 4].map((m) => ({ t: T0 + m * MIN, o: 1, h: 1, l: 1, c: 1, v: 1 })));
  b.setHistory([1, 3, 4].map((m) => ({ t: T0 + m * MIN, o: 1, h: 1, l: 1, c: 1, v: 1 })));
  const ti = new TimeIndex();
  ti.sync([src(a.store), src(b.store)]);
  assert.deepEqual(Array.from(ti.times.subarray(0, ti.n)), [0, 1, 2, 3, 4].map((m) => T0 + m * MIN));
  a.apply({ t: T0 + 5 * MIN, o: 1, h: 1, l: 1, c: 1, v: 1, eventTime: T0 + 5 * MIN });
  const r = ti.sync([src(a.store), src(b.store)]);
  assert.equal(r.appendedRight, 1);
  assert.equal(ti.n, 6);
});

test('TimeIndex reserves slots for feed holes so a later backfill moves nothing', () => {
  const a = rec();
  a.setHistory([0, 1, 5].map((m) => ({ t: T0 + m * MIN, o: 1, h: 1, l: 1, c: 1, v: 1 })));
  const ti = new TimeIndex();
  ti.sync([src(a.store, true)]);
  assert.equal(ti.n, 6, 'slots 2,3,4 are reserved');
  const before = Array.from(ti.times.subarray(0, ti.n));
  a.setHistory([2, 3, 4].map((m) => ({ t: T0 + m * MIN, o: 1, h: 1, l: 1, c: 1, v: 1 })), { mode: 'merge', authoritative: true });
  ti.sync([src(a.store, true)]);
  assert.deepEqual(Array.from(ti.times.subarray(0, ti.n)), before, 'same slots after the backfill');
});
