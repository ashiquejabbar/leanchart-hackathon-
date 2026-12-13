// Tick generation (§7.5). Price: Heckbert nice numbers. Time: calendar boundaries in the display timezone.
import type { Ms } from '../types.ts';

export function niceStep(rough: number): number {
  if (!(rough > 0)) return 1;
  const e = Math.floor(Math.log10(rough));
  const f = rough / 10 ** e;
  const nf = f < 1.5 ? 1 : f < 2.25 ? 2 : f < 3.5 ? 2.5 : f < 7.5 ? 5 : 10;
  return nf * 10 ** e;
}

export function decimalsForStep(step: number): number {
  if (!(step > 0)) return 2;
  let d = Math.max(0, -Math.floor(Math.log10(step) + 1e-9));
  if (Math.abs(Math.round(step * 10 ** d) - step * 10 ** d) > 1e-6) d++;
  return Math.min(d, 10);
}

/** Price ticks for [min,max] with roughly `target` lines. Returns step and the values. */
export function priceTicks(min: number, max: number, target: number, out: number[]): number {
  out.length = 0;
  const step = niceStep((max - min) / Math.max(1, target));
  for (let v = Math.ceil(min / step) * step; v <= max + step * 1e-9; v += step) out.push(Math.round(v / step) * step);
  return step;
}

const SEC = 1000, MIN = 60 * SEC, HOUR = 60 * MIN, DAY = 24 * HOUR;
/** Label step ladder; months and years use calendar fields. */
const LADDER = [SEC, 5 * SEC, 15 * SEC, 30 * SEC, MIN, 5 * MIN, 15 * MIN, 30 * MIN, HOUR, 2 * HOUR, 4 * HOUR, 6 * HOUR, 12 * HOUR, DAY, 7 * DAY, 30 * DAY, 91 * DAY, 365 * DAY];

export interface TimeTick { slot: number; t: Ms; level: number; label: string }

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad = (n: number) => (n < 10 ? '0' + n : '' + n);

export interface DateParts { y: number; mo: number; d: number; h: number; mi: number; s: number; off: number }

/** Reusable date-field reader (no allocation per call). */
export class TzReader {
  #d = new Date(0);
  #utc: boolean;
  readonly parts: DateParts = { y: 0, mo: 0, d: 0, h: 0, mi: 0, s: 0, off: 0 };
  constructor(timeZone: 'local' | 'UTC') { this.#utc = timeZone === 'UTC'; }
  read(t: Ms): DateParts {
    const d = this.#d, p = this.parts;
    d.setTime(t);
    if (this.#utc) { p.y = d.getUTCFullYear(); p.mo = d.getUTCMonth(); p.d = d.getUTCDate(); p.h = d.getUTCHours(); p.mi = d.getUTCMinutes(); p.s = d.getUTCSeconds(); p.off = 0; }
    else { p.y = d.getFullYear(); p.mo = d.getMonth(); p.d = d.getDate(); p.h = d.getHours(); p.mi = d.getMinutes(); p.s = d.getSeconds(); p.off = -d.getTimezoneOffset() * MIN; }
    return p;
  }
}

/**
 * Picks the smallest ladder step whose labels stay `minPx` apart, then marks calendar boundaries.
 * Levels: 5 year, 4 month, 3 day, 2 hour, 1 minute, 0 second. Higher levels win collisions.
 */
export function timeTicks(times: Float64Array, i0: number, i1: number, x: (i: number) => number, tf: number,
  spacing: number, minPx: number, tz: TzReader, out: TimeTick[]): void {
  out.length = 0;
  if (i1 < i0) return;
  const needMs = (minPx / spacing) * tf;
  let step = LADDER[LADDER.length - 1];
  for (const st of LADDER) if (st >= needMs && st >= tf) { step = st; break; }
  let py = 0, pmo = 0, pd = 0, pbucket = NaN, havePrev = false;
  const start = Math.max(0, i0 - 1);
  let lastX = -Infinity;
  for (let i = start; i <= i1; i++) {
    const t = times[i];
    const p = tz.read(t);
    const bucket = step < DAY ? Math.floor((t + p.off) / step) : step === 7 * DAY ? Math.floor((t + p.off - 4 * DAY) / (7 * DAY)) : 0;
    let level = -1;
    if (havePrev) {
      if (p.y !== py) level = 5;
      else if (p.mo !== pmo) level = step <= 91 * DAY && (step < 91 * DAY || p.mo % 3 === 0) ? 4 : -1;
      else if (p.d !== pd) level = step <= 7 * DAY ? (step === 7 * DAY ? (bucket !== pbucket ? 3 : -1) : 3) : -1;
      else if (step < DAY && bucket !== pbucket) level = step >= HOUR ? 2 : step >= MIN ? 1 : 0;
      if (level === 4 && step >= 365 * DAY) level = -1;
    }
    py = p.y; pmo = p.mo; pd = p.d; pbucket = bucket; havePrev = true;
    if (level < 0 || i < i0) continue;
    const xi = x(i);
    const label = level === 5 ? '' + p.y : level === 4 ? MONTHS[p.mo] : level === 3 ? '' + p.d
      : level === 0 ? pad(p.h) + ':' + pad(p.mi) + ':' + pad(p.s) : pad(p.h) + ':' + pad(p.mi);
    if (xi - lastX < minPx) {
      const prev = out[out.length - 1];
      if (prev && level > prev.level) { out[out.length - 1] = { slot: i, t, level, label }; lastX = xi; }
      continue;
    }
    out.push({ slot: i, t, level, label });
    lastX = xi;
  }
}

/** Crosshair / tooltip time label, e.g. "13 Jan '26 14:32" (seconds shown below 1m bars). */
export function fullTimeLabel(t: Ms, tz: TzReader, tf: number): string {
  const p = tz.read(t);
  const date = `${p.d} ${MONTHS[p.mo]} '${pad(p.y % 100)}`;
  if (tf >= DAY) return date;
  return `${date} ${pad(p.h)}:${pad(p.mi)}${tf < MIN ? ':' + pad(p.s) : ''}`;
}

/** Short time label for ranges, e.g. "14:02" or "13 Jan". */
export function shortTimeLabel(t: Ms, tz: TzReader, tf: number): string {
  const p = tz.read(t);
  return tf >= DAY ? `${p.d} ${MONTHS[p.mo]}` : `${pad(p.h)}:${pad(p.mi)}`;
}
