// Headless core: runs in Node with no DOM (C28). Covers follow-live, timeframe anchoring,
// gap events with coalescing/back-off, liveness, scene output and teardown.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCore } from '../src/core/index.ts';
import { OP } from '../src/core/scene/display-list.ts';
import type { Bar } from '../src/core/types.ts';
import { MIN, T0 } from './helpers.ts';

function fakeTimers() {
  let now = T0 + 500 * MIN, id = 0;
  const q = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => now,
    setTimer: (fn: () => void, ms: number) => { q.set(++id, { at: now + ms, fn }); return id; },
    clearTimer: (h: unknown) => { q.delete(h as number); },
    advance(ms: number) {
      const end = now + ms;
      for (;;) {
        let next: [number, { at: number; fn: () => void }] | null = null;
        for (const e of q) if (e[1].at <= end && (!next || e[1].at < next[1].at)) next = e;
        if (!next) break;
        q.delete(next[0]); now = next[1].at; next[1].fn();
      }
      now = end;
    },
    pending: () => q.size,
  };
}

const hist = (n: number, start = T0): Bar[] =>
  Array.from({ length: n }, (_, m) => ({ t: start + m * MIN, o: 100 + Math.sin(m / 9), h: 101 + Math.sin(m / 9), l: 99 + Math.sin(m / 9), c: 100.5 + Math.sin(m / 9), v: 5 + (m % 7) }));

test('headless scene: no DOM needed, deterministic DisplayList', () => {
  const ft = fakeTimers();
  const a = createCore({ ...ft, width: 600, height: 300, symbol: 'TEST' });
  const s = a.addSeries({ type: 'candles' });
  a.setHistory(s, hist(300));
  const one = a.buildScene().base.toJSON();
  const b = createCore({ ...ft, width: 600, height: 300, symbol: 'TEST' });
  b.setHistory(b.addSeries({ type: 'candles' }), hist(300));
  assert.deepEqual(b.buildScene().base.toJSON(), one, 'same input, same commands');
  assert.ok(one.ops.filter((o) => o === OP.RECT).length > 50, 'candle bodies emitted');
  const rangeBefore = a.getVisibleRange()!;
  assert.equal(rangeBefore.to, T0 + 299 * MIN, 'starts at live');
});

test('follow-live scrolls at live; when panned away the view stays put and the pill counts', () => {
  const ft = fakeTimers();
  const c = createCore({ ...ft, width: 600, height: 300 });
  const s = c.addSeries({ type: 'candles' });
  c.setHistory(s, hist(300));
  c.buildScene();
  const push = (m: number) => c.push(s, { t: T0 + m * MIN, o: 100, h: 101, l: 99, c: 100.5, v: 1, eventTime: T0 + m * MIN + 1 });
  push(300); c.buildScene();
  assert.equal(c.getVisibleRange()!.to, T0 + 300 * MIN, 'at live: the new bar is in view');
  c.dispatch({ type: 'pan', dx: 400 }); c.buildScene();
  const away = c.getVisibleRange()!;
  push(301); push(302); c.buildScene();
  assert.deepEqual(c.getVisibleRange(), away, 'panned away: visible bars do not move');
  const ops = c.buildScene().overlay.toJSON();
  assert.ok(ops.strs.some((t) => t.includes('Jump to live · 2 new')), 'pill shows the count');
  c.dispatch({ type: 'scrollToLive' }); c.buildScene();
  assert.equal(c.getVisibleRange()!.to, T0 + 302 * MIN);
});

test('timeframe switch keeps the place: anchor slot stays under the crosshair', () => {
  const ft = fakeTimers();
  const c = createCore({ ...ft, width: 800, height: 400, baseTimeframe: '1m', timeframe: '1m' });
  const s = c.addSeries({ type: 'candles' });
  c.setHistory(s, hist(3000));
  c.buildScene();
  c.dispatch({ type: 'pan', dx: 1500 }); c.buildScene();
  c.dispatch({ type: 'crosshair', x: 300, y: 100 }); c.buildScene();
  const t1 = c.index.times[c.slotAt(300)];
  c.setTimeframe('15m'); c.buildScene();
  const t2 = c.index.times[c.slotAt(300)];
  assert.ok(Math.abs(t2 - t1) < 15 * MIN, `anchor ${new Date(t1).toISOString()} -> ${new Date(t2).toISOString()}`);
  assert.throws(() => c.setTimeframe('1s'), /E_TIMEFRAME/);
});

test('gap events are coalesced, chunked, retried with back-off, and stop when filled', () => {
  const ft = fakeTimers();
  const c = createCore({ ...ft, maxBarsPerRequest: 100 });
  const s = c.addSeries({ type: 'candles' });
  const got: Array<{ ranges: Array<{ from: number; to: number }>; attempt: number }> = [];
  c.events.on('gap', (e) => got.push(e));
  c.setHistory(s, hist(10));
  // the feed resumes 250 bars later: one hole of 249 bars
  c.push(s, { t: T0 + 259 * MIN, o: 100, h: 101, l: 99, c: 100, v: 1, eventTime: T0 + 259 * MIN + 1 });
  ft.advance(300);
  assert.equal(got.length, 1);
  assert.equal(got[0].ranges.length, 3, '249 bars in chunks of 100');
  ft.advance(2100);
  assert.equal(got.length, 2, 'retried once while still missing (one batched event)');
  assert.equal(got[1].ranges.length, 3);
  assert.equal(got[1].attempt, 1);
  c.setHistory(s, hist(249, T0 + 10 * MIN), { mode: 'merge', authoritative: true });
  ft.advance(60_000);
  assert.equal(got.length, 2, 'no more requests once filled');
  assert.equal(c.openGaps(s), 0);
});

test('an authoritative empty answer marks the range confirmed-empty and ends the loop', () => {
  const ft = fakeTimers();
  const c = createCore({ ...ft });
  const s = c.addSeries({ type: 'candles' });
  let calls = 0;
  c.events.on('gap', () => calls++);
  c.setHistory(s, [...hist(5), ...hist(5, T0 + 20 * MIN)]);
  ft.advance(300);
  assert.equal(calls, 1);
  c.setHistory(s, [], { mode: 'merge', authoritative: true, range: { from: T0 + 5 * MIN, to: T0 + 19 * MIN } });
  ft.advance(60_000);
  assert.equal(calls, 1);
  assert.equal(c.openGaps(s), 0);
});

test('emptyIntervals "noTrades" never reports feed gaps', () => {
  const ft = fakeTimers();
  const c = createCore({ ...ft });
  const s = c.addSeries({ type: 'candles', emptyIntervals: 'noTrades' });
  let calls = 0;
  c.events.on('gap', () => calls++);
  c.setHistory(s, [...hist(5), ...hist(5, T0 + 20 * MIN)]);
  ft.advance(10_000);
  assert.equal(calls, 0);
});

test('liveness comes from heartbeats: a quiet but healthy feed is not stale', () => {
  const ft = fakeTimers();
  const c = createCore({ ...ft, staleAfterMs: 5000 });
  const s = c.addSeries({ type: 'candles' });
  c.setHistory(s, hist(10));
  const stale: number[] = [];
  c.events.on('stale', (e) => stale.push(e.since));
  c.heartbeat();
  for (let k = 0; k < 10; k++) { ft.advance(1000); c.heartbeat(); c.tick(); }
  assert.equal(stale.length, 0, 'no events for 10 s, but heartbeats arrive');
  ft.advance(6000); c.tick();
  assert.equal(stale.length, 1, 'heartbeats stopped');
  const overlay = c.buildScene();
  assert.ok(overlay.base.strs.some((t) => t.startsWith('No updates')));
});

test('reconnecting starts a new sequence epoch for every series', () => {
  const c = createCore({ ...fakeTimers() });
  const s = c.addSeries({ type: 'candles', ordering: 'seq' });
  c.push(s, { t: T0, o: 1, h: 2, l: 0.5, c: 1.5, v: 1, seq: 500 });
  c.setFeedStatus('reconnecting');
  c.push(s, { t: T0, o: 1, h: 2.5, l: 0.5, c: 2, v: 2, seq: 1 });
  assert.equal(s.base.c[0], 2);
});

test('volume ordering is refused for a series without volume (E_ORDERING_UNAVAILABLE)', () => {
  const c = createCore({ ...fakeTimers() });
  assert.throws(() => c.addSeries({ type: 'candles', ordering: 'volume', volume: false }), /E_ORDERING_UNAVAILABLE/);
});

test('destroy releases every timer and listener', () => {
  const ft = fakeTimers();
  const c = createCore({ ...ft });
  const s = c.addSeries({ type: 'candles' });
  c.events.on('gap', () => {});
  c.setHistory(s, [...hist(5), ...hist(5, T0 + 20 * MIN)]);
  assert.ok(ft.pending() > 0);
  c.destroy();
  assert.equal(ft.pending(), 0);
  assert.equal(c.events.count(), 0);
  c.destroy(); // idempotent
});

test('loading, empty and error states', () => {
  const c = createCore({ ...fakeTimers(), symbol: 'X' });
  const s = c.addSeries({ type: 'candles' });
  assert.equal(c.buildScene().base.toJSON().ops.filter((o) => o === OP.TEXT).length, 0, 'loading: skeleton only, no text');
  c.setHistory(s, []);
  assert.ok(c.buildScene().base.strs.some((t) => t.startsWith('No data for X')));
  c.setError({ message: 'Feed unavailable', retry: true });
  const st = c.buildScene();
  assert.ok(st.base.strs.includes('Retry'));
  assert.ok(st.hits.some((h) => h.id === 'retry'));
});

test('a feed that stops sending heartbeats but keeps sending events is not stale (switching sources)', () => {
  const ft = fakeTimers();
  const c = createCore({ ...ft, staleAfterMs: 5000 });
  const s = c.addSeries({ type: 'candles' });
  c.setHistory(s, hist(10));
  const stale: number[] = [];
  c.events.on('stale', (e) => stale.push(e.since));
  c.heartbeat();                       // source 1 had heartbeats
  for (let k = 0; k < 15; k++) {       // source 2 has none, but data every 2 s
    ft.advance(2000);
    c.push(s, { t: T0 + 10 * MIN, o: 100, h: 101, l: 99, c: 100 + k / 10, v: 1 + k, eventTime: ft.now() });
    c.tick();
  }
  assert.equal(stale.length, 0);
});

test('a gap is never given up for good: slow retries after back-off, and at once on reconnect', () => {
  const ft = fakeTimers();
  const c = createCore({ ...ft });
  const s = c.addSeries({ type: 'candles' });
  const got: number[] = [];
  const warnings: string[] = [];
  c.events.on('gap', (e) => got.push(e.attempt));
  c.events.on('warning', (w) => warnings.push(w.code));
  c.setHistory(s, [...hist(5), ...hist(5, T0 + 20 * MIN)]);
  ft.advance(70_000);                       // the history API is down: nobody answers
  assert.deepEqual(got, [0, 1, 2, 3, 4]);
  assert.ok(warnings.includes('W_GAP_BACKOFF'));
  ft.advance(300_000);
  assert.equal(got.length, 6, 'one slow retry after 5 minutes');
  c.setFeedStatus('down'); c.setFeedStatus('live');
  ft.advance(10);
  assert.equal(got.length, 7, 'asked again as soon as the feed is back');
  c.setHistory(s, hist(15, T0 + 5 * MIN), { mode: 'merge', authoritative: true });
  ft.advance(600_000);
  assert.equal(got.length, 7, 'filled: no more requests');
  assert.equal(c.openGaps(s), 0);
});
