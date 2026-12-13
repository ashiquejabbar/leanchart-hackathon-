import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fx24x5, sessionCalendar, usEquities } from '../src/core/data/sessions.ts';
import { createCore } from '../src/core/index.ts';

const M = 60_000;
const ny = (s: string) => Date.parse(s); // ISO with offset

test('US equities: 1h bars align to the 09:30 open, the last bar is the 15:30 half hour', () => {
  const c = usEquities();
  assert.equal(c.bucket(ny('2026-03-02T10:45:00-05:00'), '1h'), ny('2026-03-02T10:30:00-05:00'));
  assert.equal(c.next(ny('2026-03-02T14:30:00-05:00'), '1h'), ny('2026-03-02T15:30:00-05:00'));
  assert.equal(c.next(ny('2026-03-02T15:30:00-05:00'), '1h'), ny('2026-03-03T09:30:00-05:00'));
  assert.equal(c.sessionAt(ny('2026-03-02T17:00:00-05:00')), null);
});

test('US equities: Friday close to Monday open is not missing data; DST is followed', () => {
  const c = usEquities();
  const fri = ny('2026-03-06T15:59:00-05:00'), mon = ny('2026-03-09T09:30:00-04:00'); // DST starts 8 Mar
  assert.equal(c.missingSlots(fri, mon, '1m'), 0);
  assert.equal(c.next(fri, '1m'), mon);
  assert.equal(c.bucket(mon + 5 * M, '1D'), mon);
  assert.equal(c.missingSlots(ny('2026-03-10T10:00:00-04:00'), ny('2026-03-10T10:05:00-04:00'), '1m'), 4);
  assert.equal(c.missingSlots(ny('2026-03-10T15:57:00-04:00'), ny('2026-03-11T09:32:00-04:00'), '1m'), 2 + 2);
  assert.equal(c.missingSlots(ny('2026-03-09T09:30:00-04:00'), ny('2026-03-12T09:30:00-04:00'), '1D'), 2);
  // without a holiday list a Mon-Fri calendar has 5 x 52.18 = 260.9 sessions a year
  const plain = sessionCalendar({ timeZone: 'America/New_York', sessions: [{ days: [1, 2, 3, 4, 5], open: '09:30', close: '16:00' }] });
  assert.ok(Math.abs(plain.slotsPerYear('1D') - 260.9) < 1);
});

test('FX 24x5: the weekend is closed, 1D bars start at 22:00 UTC', () => {
  const c = fx24x5();
  const fri = Date.UTC(2026, 2, 6, 21, 59), sun = Date.UTC(2026, 2, 8, 22, 0);
  assert.equal(c.next(fri, '1m'), sun);
  assert.equal(c.missingSlots(fri, sun, '1m'), 0);
  assert.equal(c.bucket(Date.UTC(2026, 2, 10, 3, 0), '1D'), Date.UTC(2026, 2, 9, 22, 0));
});

test('sessionCalendar validates its input', () => {
  assert.throws(() => sessionCalendar({ sessions: [] }), /E_SESSION/);
  assert.throws(() => sessionCalendar({ sessions: [{ days: [7], open: '09:00', close: '10:00' }] }), /E_SESSION/);
  assert.throws(() => sessionCalendar({ sessions: [{ days: [1], open: '9am', close: '10:00' }] }), /E_SESSION/);
});

test('a chart on US equities shows a weekend as adjacent bars and a midday hole as a gap', () => {
  const core = createCore({ calendar: usEquities(), timeframe: '1m', baseTimeframe: '1m', width: 800, height: 400 });
  const s = core.addSeries({ id: 'AAPL', type: 'candles', emptyIntervals: 'gap' });
  const bars = [];
  for (const [day, off] of [['2026-03-06', '-05:00'], ['2026-03-09', '-04:00']]) {
    const open = Date.parse(`${day}T09:30:00${off}`);
    for (let k = 0; k < 390; k++) if (!(day === '2026-03-09' && k >= 100 && k < 103)) bars.push({ t: open + k * M, o: 1, h: 2, l: 0.5, c: 1.5, v: 1 });
  }
  core.setHistory(s, bars);
  assert.equal(core.openGaps(s), 3);
  core.buildScene();
  assert.equal(core.index.n, 780);
  core.setTimeframe('1h');
  core.buildScene();
  assert.equal(core.index.n, 14);    // 7 hourly bars per session (the 15:30 one is half an hour)
  core.destroy();
});

test('the last bar of a session closes at the session close, not at t + timeframe', async () => {
  const { F_FINAL } = await import('../src/core/types.ts');
  const c = usEquities();
  const last = ny('2026-03-02T15:30:00-05:00');
  assert.equal(c.barEnd(last, '1h'), ny('2026-03-02T16:00:00-05:00'));
  assert.equal(c.barEnd(ny('2026-03-02T09:30:00-05:00'), '1D'), ny('2026-03-02T16:00:00-05:00'));
  const now = ny('2026-03-02T16:00:30-05:00');
  const core = createCore({ calendar: c, timeframe: '1h', baseTimeframe: '1h', now: () => now });
  const s = core.addSeries({ type: 'candles' });
  core.setHistory(s, [{ t: ny('2026-03-02T14:30:00-05:00'), o: 1, h: 2, l: 0.5, c: 1.5, v: 1 }, { t: last, o: 1.5, h: 2, l: 1, c: 1.8, v: 1 }]);
  assert.ok(core.getBars(s).at(-1)!.flags & F_FINAL, 'closed at 16:00, half an hour before t + 1h');
  core.destroy();
});

test('NYSE holidays: Thanksgiving 2026 is closed, the next day closes at 13:00, and neither is missing data', () => {
  const c = usEquities();
  assert.equal(c.sessionAt(ny('2026-11-26T11:00:00-05:00')), null, 'Thanksgiving: no session');
  // last 1m bar on Wednesday -> first bar on Friday, Thanksgiving skipped
  assert.equal(c.next(ny('2026-11-25T15:59:00-05:00'), '1m'), ny('2026-11-27T09:30:00-05:00'));
  // Friday half day: the 12:59 bar ends at 13:00, nothing after, then Monday
  assert.equal(c.barEnd(ny('2026-11-27T12:59:00-05:00'), '1m'), ny('2026-11-27T13:00:00-05:00'));
  assert.equal(c.sessionAt(ny('2026-11-27T13:30:00-05:00')), null);
  assert.equal(c.next(ny('2026-11-27T12:59:00-05:00'), '1m'), ny('2026-11-30T09:30:00-05:00'));
  // Wednesday's last bar to Friday's first, and Friday's last to Monday's first: zero missing slots
  assert.equal(c.missingSlots(ny('2026-11-25T15:59:00-05:00'), ny('2026-11-27T09:30:00-05:00'), '1m'), 0);
  assert.equal(c.missingSlots(ny('2026-11-27T12:59:00-05:00'), ny('2026-11-30T09:30:00-05:00'), '1m'), 0);
  // ...while Friday's half day itself is real trading time: 210 open minutes are missing if skipped
  assert.equal(c.missingSlots(ny('2026-11-25T15:59:00-05:00'), ny('2026-11-30T09:30:00-05:00'), '1m'), 210);
  // daily bars: Wednesday -> Friday, and Friday's daily bar ends at the early close
  assert.equal(c.next(ny('2026-11-25T09:30:00-05:00'), '1D'), ny('2026-11-27T09:30:00-05:00'));
  assert.equal(c.barEnd(ny('2026-11-27T09:30:00-05:00'), '1D'), ny('2026-11-27T13:00:00-05:00'));
  // Independence Day observed on Friday 3 July 2026 (the 4th is a Saturday)
  assert.equal(c.next(ny('2026-07-02T15:59:00-04:00'), '1m'), ny('2026-07-06T09:30:00-04:00'));
});

test('holidays: about 252 trading days a year, and bad dates are refused', () => {
  const d = usEquities().slotsPerYear('1D');
  assert.ok(d > 248 && d < 254, `trading days per year ${d}`);
  const base = { timeZone: 'America/New_York', sessions: [{ days: [1, 2, 3, 4, 5], open: '09:30', close: '16:00' }] };
  assert.throws(() => sessionCalendar({ ...base, holidays: ['2026-13-01'] }), /E_SESSION/);
  assert.throws(() => sessionCalendar({ ...base, holidays: ['26-11-26'] }), /E_SESSION/);
  assert.throws(() => sessionCalendar({ ...base, earlyCloses: { '2026-11-27': '1pm' } }), /E_SESSION/);
});

test('holidays in the live path: a feed spanning Thanksgiving opens no gap', () => {
  const core = createCore({ timeframe: '1m', baseTimeframe: '1m', width: 900, height: 400, calendar: usEquities() });
  const s = core.addSeries({ type: 'candles', emptyIntervals: 'gap' });
  const bar = (t: number) => ({ t, o: 100, h: 101, l: 99, c: 100, v: 1 });
  const wed = ny('2026-11-25T15:50:00-05:00'), fri = ny('2026-11-27T09:30:00-05:00');
  const rows = [];
  for (let k = 0; k < 10; k++) rows.push(bar(wed + k * M));
  for (let k = 0; k < 10; k++) rows.push(bar(fri + k * M));
  core.setHistory(s, rows);
  core.buildScene();
  assert.equal(core.openGaps(s), 0, 'no false gap across the holiday and half day');
  assert.equal(core.index.n, 20, 'and the closed time takes no room on the axis');
});
