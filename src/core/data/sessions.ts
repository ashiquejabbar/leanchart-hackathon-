// Weekly session calendars (Tier 2, §6.1 D5): markets that close. Bars exist only inside sessions,
// so weekends and nights are neither slots on the axis nor "missing" data, and intraday bars align
// to the session open (NYSE 1h bars start 09:30, 10:30, ...). 1D bars are one bar per session.
//
// Uses Intl (ECMA-402) for IANA time zones, so DST shifts are handled; no DOM, no dependencies.
// The Dart port uses the timezone package for the same conversions (§15).
import type { Ms, Timeframe } from '../types.ts';
import type { Calendar } from './calendar.ts';
import { tfMs } from './calendar.ts';

export interface SessionSpec {
  /** Local weekdays the session OPENS on: 0 = Sunday ... 6 = Saturday. */
  days: number[];
  /** Local open time 'HH:MM'. */
  open: string;
  /** Local close time 'HH:MM'. If not after open, the session closes the next day ('22:00'-'22:00' = 24 h). */
  close: string;
}

export interface SessionCalendarOptions {
  id?: string;
  /** IANA zone such as 'America/New_York'. Default 'UTC'. */
  timeZone?: string;
  sessions: SessionSpec[];
}

export interface SessionCalendar extends Calendar {
  /** The session containing t, or null when the market is closed. */
  sessionAt(t: Ms): { start: Ms; end: Ms } | null;
  /** Close time of the bar keyed k: at most the session close. */
  barEnd(k: Ms, tf: Timeframe): Ms;
  /** Bars of this timeframe in an average year (for annualizing statistics). */
  slotsPerYear(tf: Timeframe): number;
}


const DAY = 86_400_000;
const hm = (s: string): number => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(s);
  if (!m || +m[1] > 24 || +m[2] > 59) throw new Error(`[E_SESSION] Bad time '${s}', expected HH:MM`);
  return (+m[1] * 60 + +m[2]) * 60_000;
};

/** Local wall-clock offset of an IANA zone at instant t (ms to add to UTC). */
function offsetReader(timeZone: string): (t: Ms) => number {
  if (timeZone === 'UTC' || timeZone === 'Etc/UTC') return () => 0;
  const fmt = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
  const cache = new Map<number, number>();
  return (t: Ms) => {
    const key = Math.floor(t / 900_000);               // offsets only change on quarter hours
    const hit = cache.get(key);
    if (hit !== undefined) return hit;
    const p: Record<string, number> = {};
    for (const x of fmt.formatToParts(t)) if (x.type !== 'literal') p[x.type] = +x.value;
    const off = Date.UTC(p.year, p.month - 1, p.day, p.hour === 24 ? 0 : p.hour, p.minute, p.second) - Math.floor(t / 1000) * 1000;
    if (cache.size > 4096) cache.clear();
    cache.set(key, off);
    return off;
  };
}

export function sessionCalendar(o: SessionCalendarOptions): SessionCalendar {
  const tz = o.timeZone ?? 'UTC';
  const offset = offsetReader(tz);
  if (!Array.isArray(o.sessions) || o.sessions.length === 0) throw new Error('[E_SESSION] At least one session is required');
  const specs = o.sessions.map((s) => {
    const open = hm(s.open), close = hm(s.close);
    const dur = close > open ? close - open : close - open + DAY;
    if (!s.days.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)) throw new Error('[E_SESSION] days are 0..6 (Sunday..Saturday)');
    return { days: new Set(s.days), open, dur };
  });
  /** Local midnight (as a UTC-epoch number on the local wall clock) -> real instant. */
  const toUtc = (localMs: number): Ms => {
    let t = localMs - offset(localMs);
    const o2 = offset(t);
    if (localMs - o2 !== t) t = localMs - o2;
    return t;
  };
  /** Sessions opening on the local day whose midnight is localDay (wall-clock ms). */
  const opensOn = (localDay: number): Array<{ start: Ms; end: Ms }> => {
    const wd = new Date(localDay).getUTCDay(), out: Array<{ start: Ms; end: Ms }> = [];
    for (const s of specs) if (s.days.has(wd)) { const start = toUtc(localDay + s.open); out.push({ start, end: start + s.dur }); }
    return out.sort((a, b) => a.start - b.start);
  };
  const localDayOf = (t: Ms) => Math.floor((t + offset(t)) / DAY) * DAY;

  function sessionAt(t: Ms): { start: Ms; end: Ms } | null {
    const d = localDayOf(t);
    for (let back = 0; back <= 2; back++) for (const s of opensOn(d - back * DAY)) if (s.start <= t && t < s.end) return s;
    return null;
  }
  /** First session that opens strictly after t. */
  function nextSession(t: Ms): { start: Ms; end: Ms } {
    const d = localDayOf(t);
    for (let k = 0; k <= 15; k++) for (const s of opensOn(d + k * DAY)) if (s.start > t) return s;
    throw new Error('[E_SESSION] No session within 15 days');
  }
  const intraday = (tf: Timeframe) => tfMs(tf) < DAY;

  const cal: SessionCalendar = {
    id: o.id ?? `sessions:${tz}`,
    sessionAt,
    bucket(t: Ms, tf: Timeframe): Ms {
      const s = sessionAt(t);
      if (!s) { const m = tfMs(tf); return Math.floor(t / m) * m; } // outside hours: never expected, aligned anyway
      if (!intraday(tf)) return s.start;
      const m = tfMs(tf);
      return s.start + Math.floor((t - s.start) / m) * m;
    },
    next(k: Ms, tf: Timeframe): Ms {
      const s = sessionAt(k);
      if (!s) return nextSession(k).start;
      if (!intraday(tf)) return nextSession(s.start).start;
      const n = k + tfMs(tf);
      return n < s.end ? n : nextSession(s.start).start;
    },
    missingSlots(a: Ms, b: Ms, tf: Timeframe): number {
      if (!(b > a)) return 0;
      const m = tfMs(tf);
      let n = 0, s = sessionAt(a) ?? nextSession(a);
      const perSession = (x: { start: Ms; end: Ms }) => (intraday(tf) ? Math.ceil((x.end - x.start) / m) : 1);
      // slots after a in its own session
      if (s.start <= a) {
        if (b < s.end) return intraday(tf) ? Math.max(0, Math.round((b - a) / m) - 1) : 0;
        if (intraday(tf)) n += Math.max(0, Math.ceil((s.end - a) / m) - 1);
        s = nextSession(s.start);
      }
      for (let guard = 0; guard < 100_000 && s.start < b; guard++) {
        if (b < s.end) { n += intraday(tf) ? Math.max(0, Math.round((b - s.start) / m)) : 0; return n; }
        n += perSession(s);
        s = nextSession(s.start);
      }
      return n;
    },
    barEnd(k: Ms, tf: Timeframe): Ms {
      const s = sessionAt(k);
      if (!s) return k + tfMs(tf);
      return intraday(tf) ? Math.min(k + tfMs(tf), s.end) : s.end;
    },
    slotsPerYear(tf: Timeframe): number {
      const ref = Date.UTC(2024, 0, 7);  // a plain week (no DST change in most zones)
      let n = 0;
      for (let s = nextSession(ref - 1); s.start < ref + 7 * DAY; s = nextSession(s.start)) n += intraday(tf) ? Math.ceil((s.end - s.start) / tfMs(tf)) : 1;
      return n * (365.25 / 7);
    },
  };
  return Object.freeze(cal);
}

/** FX: Sunday 22:00 UTC to Friday 22:00 UTC, five 24-hour sessions (one 1D bar each). */
export const fx24x5 = (): SessionCalendar => sessionCalendar({ id: 'fx-24x5', timeZone: 'UTC', sessions: [{ days: [0, 1, 2, 3, 4], open: '22:00', close: '22:00' }] });

/** US equities regular hours: 09:30-16:00 New York, Monday to Friday (holidays: Tier 3). */
export const usEquities = (): SessionCalendar => sessionCalendar({ id: 'us-equities', timeZone: 'America/New_York', sessions: [{ days: [1, 2, 3, 4, 5], open: '09:30', close: '16:00' }] });
