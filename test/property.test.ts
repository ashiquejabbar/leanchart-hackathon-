// The central property test (§16.2). Plain seeded generator, no dependency: every failure prints its seed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { BarEvent } from '../src/core/types.ts';
import { F_UNCONFIRMED } from '../src/core/types.ts';
import { klineStream, prng, rec, snapshot } from './helpers.ts';

const RUNS = Number(process.env.PROPERTY_RUNS ?? 2000);

function noisy(events: BarEvent[], rnd: () => number): BarEvent[] {
  const out: Array<{ e: BarEvent; at: number }> = [];
  events.forEach((e, i) => {
    out.push({ e, at: i + rnd() * 5 });                           // reorder within a 5-event (~5 s) window
    if (rnd() < 0.2) out.push({ e: { ...e }, at: i + rnd() * 5 }); // 20% duplicates
  });
  return out.sort((a, b) => a.at - b.at).map((x) => x.e);
}

for (const ordering of ['eventTime', 'seq'] as const) {
  test(`I1-I3, I6 over ${RUNS} random streams (ordering: ${ordering})`, () => {
    for (let seed = 1; seed <= RUNS; seed++) {
      const rnd = prng(seed);
      const skip = new Set<number>();
      for (let b = 0; b < 30; b++) if (rnd() < 0.08) skip.add(b);  // real feed holes
      const events = klineStream(30, rnd, undefined, skip);
      const clean = rec(ordering); for (const e of events) clean.apply(e);
      const chaos = rec(ordering);
      for (const e of noisy(events, rnd)) chaos.apply(e);
      for (const e of noisy(events, rnd).slice(0, 10)) chaos.apply(e); // I2: re-applying is harmless

      const msg = `seed ${seed}`;
      const s = chaos.store;
      for (let i = 1; i < s.n; i++) assert.ok(s.t[i] > s.t[i - 1], `I1 sorted/unique, ${msg}`);
      // I3: same final OHLCV and gap sizes as a clean in-order replay
      assert.equal(snapshot(chaos), snapshot(clean), `I3 ${msg}`);
      // I6: every bar has its final values (nothing newer was lost), so nothing remains unconfirmed
      for (let i = 0; i < s.n; i++) assert.equal(s.f[i] & F_UNCONFIRMED, 0, `I6 ${msg} bar ${i}`);
      assert.equal(s.n, 30 - skip.size, msg);
    }
  });
}

test('I3 survives a reconnect in the middle with restarted sequence numbers', () => {
  for (let seed = 1; seed <= 300; seed++) {
    const rnd = prng(seed);
    const events = klineStream(20, rnd);
    const cut = Math.floor(events.length / 2);
    const r = rec('seq');
    noisy(events.slice(0, cut), rnd).forEach((e) => r.apply(e));
    r.newEpoch();
    const after = events.slice(cut).map((e, i) => ({ ...e, seq: i + 1 })); // the feed restarts numbering
    noisy(after, rnd).forEach((e) => r.apply(e));
    const clean = rec('arrival'); events.forEach((e) => clean.apply(e));
    assert.equal(snapshot(r), snapshot(clean), `seed ${seed}`);
  }
});
