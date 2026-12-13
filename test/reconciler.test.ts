import { test } from 'node:test';
import assert from 'node:assert/strict';
import { F_FINAL, F_REVISED, F_UNCONFIRMED } from '../src/core/types.ts';
import { MIN, T0, rec } from './helpers.ts';

const bar = (m: number, c: number, extra: Record<string, unknown> = {}) =>
  ({ t: T0 + m * MIN, o: 100, h: Math.max(100, c) + 1, l: Math.min(100, c) - 1, c, v: 10, ...extra });

test('R0 rejects invalid bars instead of repairing them', () => {
  const r = rec();
  assert.equal(r.apply({ ...bar(0, 101), h: 50, eventTime: 1 }), 'reject');
  assert.equal(r.apply({ ...bar(0, 101), c: NaN, eventTime: 1 }), 'reject');
  assert.equal(r.apply(bar(0, 101)), 'reject', 'missing eventTime ordering key');
  assert.equal(r.store.n, 0);
  assert.equal(r.stats.rejected, 3);
  assert.equal(r.drain().warnings[2].code, 'E_MISSING_ORDER_KEY');
});

test('R1 duplicate and R2 stale are dropped; R3 update applies newer key', () => {
  const r = rec();
  assert.equal(r.apply({ ...bar(0, 101), eventTime: T0 + 5000 }), 'append');
  assert.equal(r.apply({ ...bar(0, 101), eventTime: T0 + 5000 }), 'duplicate');
  assert.equal(r.apply({ ...bar(0, 99), eventTime: T0 + 3000 }), 'stale');
  assert.equal(r.store.c[0], 101);
  assert.equal(r.apply({ ...bar(0, 102), v: 12, eventTime: T0 + 7000 }), 'update');
  assert.equal(r.store.c[0], 102);
});

test('D1: a late "closed" message for the previous bar is applied, not dropped', () => {
  const r = rec();
  r.apply({ ...bar(0, 101), eventTime: T0 + 50_000 });
  r.apply({ ...bar(1, 102), eventTime: T0 + MIN + 1000 });            // next bar opens first
  const k = r.apply({ ...bar(0, 101.5), v: 11, eventTime: T0 + MIN, final: true }); // late close
  assert.equal(k, 'update');
  assert.equal(r.store.c[0], 101.5);
  assert.ok(r.store.f[0] & F_FINAL);
});

test('bars leaving the provisional window unconfirmed are flagged and requested for verification', () => {
  const r = rec();
  r.apply({ ...bar(0, 101), eventTime: T0 + 1000 });
  r.apply({ ...bar(1, 101), eventTime: T0 + MIN + 1000 });
  r.drain();
  r.apply({ ...bar(2, 101), eventTime: T0 + 2 * MIN + 1000 });
  assert.ok(r.store.f[0] & F_UNCONFIRMED);
  assert.deepEqual(r.drain().verify, [{ from: T0, to: T0 }]);
  // the late final still lands and confirms (no REVISED mark: it was never confirmed)
  assert.equal(r.apply({ ...bar(0, 100.5), v: 12, eventTime: T0 + MIN, final: true }), 'confirm');
  assert.equal(r.store.f[0] & (F_UNCONFIRMED | F_REVISED), 0);
});

test('R4: a newer update to a confirmed FINAL bar is a visible revision', () => {
  const r = rec();
  r.apply({ ...bar(0, 101), eventTime: T0 + MIN, final: true });
  for (let m = 1; m <= 3; m++) r.apply({ ...bar(m, 101), eventTime: T0 + m * MIN + 10 });
  r.drain();
  assert.equal(r.apply({ ...bar(0, 105), eventTime: T0 + 10 * MIN }), 'revise');
  assert.ok(r.store.f[0] & F_REVISED);
  const out = r.drain();
  assert.equal(out.revisions.length, 1);
  assert.equal(out.revisions[0].before.c, 101);
  assert.equal(out.revisions[0].after.c, 105);
});

test('R5 append detects a feed gap; R6 fill-hole closes it', () => {
  const r = rec();
  r.apply({ ...bar(0, 101), eventTime: T0 + 1 });
  r.apply({ ...bar(4, 101), eventTime: T0 + 4 * MIN + 1 });
  assert.equal(r.store.gp[1], 3);
  assert.deepEqual(r.drain().holes.at(-1), { from: T0 + MIN, to: T0 + 3 * MIN });
  r.setHistory([bar(1, 100), bar(2, 100), bar(3, 100)], { mode: 'merge', authoritative: true });
  assert.equal(r.store.n, 5);
  assert.deepEqual(Array.from(r.store.gp.subarray(0, 5)), [0, 0, 0, 0, 0]);
});

test('RT1: sequence numbers that restart after a reconnect are accepted in the new epoch', () => {
  const r = rec('seq');
  r.apply({ ...bar(0, 101), seq: 900 });
  assert.equal(r.apply({ ...bar(0, 102), v: 11, seq: 3 }), 'stale', 'same epoch: lower seq is older');
  r.newEpoch();
  assert.equal(r.apply({ ...bar(0, 102), v: 11, seq: 3 }), 'update', 'new epoch: restarted seq is newer');
  assert.equal(r.store.c[0], 102);
  r.newEpoch();
  r.apply({ ...bar(0, 103), v: 12, seq: 1 });
  assert.equal(r.store.c[0], 103);
});

test('D2: volume ordering is explicit; arrival ordering is opt-in', () => {
  const v = rec('volume');
  v.apply({ ...bar(0, 101), v: 20 });
  assert.equal(v.apply({ ...bar(0, 99), v: 15 }), 'stale');
  const a = rec('arrival');
  a.apply({ ...bar(0, 101) });
  assert.equal(a.apply({ ...bar(0, 99) }), 'update');
});

test('D3: trades fold by trade time, so arrival order does not change OHLC', () => {
  const trades = [
    { kind: 'trade' as const, t: T0 + 10, price: 100, qty: 1, id: 1 },
    { kind: 'trade' as const, t: T0 + 20, price: 105, qty: 1, id: 2 },
    { kind: 'trade' as const, t: T0 + 30, price: 98, qty: 2, id: 3 },
    { kind: 'trade' as const, t: T0 + 40, price: 101, qty: 1, id: 4 },
  ];
  const a = rec('arrival'); for (const t of trades) a.apply(t);
  const b = rec('arrival'); for (const t of [...trades].reverse()) b.apply(t); b.apply(trades[1]);
  for (const r of [a, b]) assert.deepEqual(r.store.read(0), { t: T0, o: 100, h: 105, l: 98, c: 101, v: 5 });
  assert.equal(b.stats.duplicate, 1);
});

test('setHistory replace keeps live bars that arrived before the history response', () => {
  const now = T0 + 3 * MIN + 30_000;
  const r = rec('eventTime', { now });
  r.apply({ ...bar(3, 104), eventTime: now - 100 });             // socket opened first
  r.setHistory([bar(0, 101), bar(1, 102), bar(2, 103), bar(3, 100)]);
  assert.equal(r.store.n, 4);
  assert.equal(r.store.c[3], 104, 'live forming bar wins over the REST snapshot');
  assert.ok(r.store.f[2] & F_FINAL);
});

test('timeUnit and barTime are declared, never guessed', () => {
  const r = rec();
  r.setHistory([{ t: (T0 + MIN) / 1000, o: 1, h: 2, l: 0.5, c: 1.5, v: 1 }], { timeUnit: 's', barTime: 'close' });
  assert.equal(r.store.t[0], T0);
});

test('history merge is idempotent (I2)', () => {
  const r = rec();
  const h = [bar(0, 101), bar(1, 102), bar(5, 103)];
  r.setHistory(h);
  const a = JSON.stringify(Array.from(r.store.c.subarray(0, r.store.n)));
  r.setHistory(h, { mode: 'merge', authoritative: true });
  r.setHistory(h, { mode: 'merge', authoritative: true });
  assert.equal(JSON.stringify(Array.from(r.store.c.subarray(0, r.store.n))), a);
  assert.equal(r.store.n, 3);
});

test('older history merged in is a prepend, not a gap fill; holes inside it are reported', () => {
  const r = rec();
  r.setHistory([10, 11, 12].map((m) => ({ t: T0 + m * MIN, o: 1, h: 1, l: 1, c: 1, v: 1 })));
  r.drain();
  // older chunk 0..9 with a hole at 4..5
  const res = r.setHistory([0, 1, 2, 3, 6, 7, 8, 9].map((m) => ({ t: T0 + m * MIN, o: 1, h: 1, l: 1, c: 1, v: 1 })), { mode: 'merge' });
  const out = r.drain();
  assert.equal(res.prepended, 8);
  assert.equal(res.filled, 0);
  assert.deepEqual(out.filled, []);
  assert.deepEqual(out.holes, [{ from: T0 + 4 * MIN, to: T0 + 5 * MIN }]);
  // now the hole is backfilled: that IS a fill
  r.setHistory([4, 5].map((m) => ({ t: T0 + m * MIN, o: 1, h: 1, l: 1, c: 1, v: 1 })), { mode: 'merge', authoritative: true });
  assert.deepEqual(r.drain().filled, [T0 + 4 * MIN, T0 + 5 * MIN]);
});

test('history finer than the base timeframe is folded, not silently dropped (W_FINER_THAN_BASE)', () => {
  const r = rec('eventTime', { tf: '15m' });
  const ones = Array.from({ length: 30 }, (_, m) => ({ t: T0 + m * MIN, o: 100 + m, h: 101 + m, l: 99 + m, c: 100.5 + m, v: 2 }));
  r.setHistory([...ones, { ...ones[3] }]); // plus one exact duplicate row
  assert.equal(r.store.n, 2);
  assert.deepEqual(r.store.read(0), { t: T0, o: 100, h: 115, l: 99, c: 114.5, v: 30 });
  assert.equal(r.drain().warnings.filter((w) => w.code === 'W_FINER_THAN_BASE').length, 1);
});

test('a live bar event not aligned to the base bar is rejected, not applied to the bucket', () => {
  const r = rec('eventTime', { tf: '15m' });
  r.setHistory([{ t: T0, o: 1, h: 2, l: 0.5, c: 1.5, v: 100 }]);
  assert.equal(r.apply({ t: T0 + 3 * MIN, o: 9, h: 9, l: 9, c: 9, v: 1, eventTime: T0 + 4 * MIN }), 'reject');
  assert.equal(r.store.c[0], 1.5);
  assert.equal(r.drain().warnings[0].code, 'E_EVENT_NOT_ALIGNED');
});

test('clock skew: a client clock behind the exchange still confirms bars that a later bar has closed', () => {
  const r = rec('eventTime', { now: T0 });       // local clock says the first bar has only just opened
  for (let m = 0; m < 6; m++) r.apply({ t: T0 + m * MIN, o: 1, h: 2, l: 0.5, c: 1.5, v: 1, eventTime: T0 + m * MIN + 30_000 }); // no finals
  const verify = r.drain().verify;
  assert.ok(verify.length > 0, 'bars that left the window unconfirmed are reported');
  r.setHistory([0, 1, 2, 3].map((m) => ({ t: T0 + m * MIN, o: 1, h: 2.2, l: 0.5, c: 1.6, v: 2 })), { mode: 'merge', authoritative: true });
  for (let i = 0; i < 4; i++) {
    assert.equal(r.store.f[i] & F_UNCONFIRMED, 0, `bar ${i} confirmed`);
    assert.ok(r.store.f[i] & F_FINAL);
    assert.equal(r.store.c[i], 1.6, 'the authoritative payload wins');
  }
});
