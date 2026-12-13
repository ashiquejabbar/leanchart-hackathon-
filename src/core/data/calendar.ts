import type { Ms, Timeframe } from '../types.ts';

const TF_MS: Readonly<Record<Timeframe, number>> = Object.freeze({
  '1s': 1_000, '1m': 60_000, '5m': 300_000, '15m': 900_000, '1h': 3_600_000, '4h': 14_400_000, '1D': 86_400_000,
});

export const TIMEFRAMES: readonly Timeframe[] = Object.freeze(Object.keys(TF_MS) as Timeframe[]);

export function isTimeframe(x: unknown): x is Timeframe {
  return typeof x === 'string' && Object.prototype.hasOwnProperty.call(TF_MS, x);
}

export function tfMs(tf: Timeframe): number { return TF_MS[tf]; }

/**
 * The Calendar owns bar alignment for every timeframe (§6.1, D5).
 * Tier 1 ships the continuous (24/7, UTC-aligned) calendar used by crypto venues.
 * Session calendars (exchange hours, holidays) implement the same interface in Tier 2.
 */
export interface Calendar {
  readonly id: string;
  /** Bar key (open time) of the bar containing t. */
  bucket(t: Ms, tf: Timeframe): Ms;
  /** Open slots strictly between two bar keys a < b that the market expected to be filled. */
  missingSlots(a: Ms, b: Ms, tf: Timeframe): number;
  /** Key of the bar after k. */
  next(k: Ms, tf: Timeframe): Ms;
  /** Close time of the bar keyed k (exclusive). Session calendars cut the last bar at the session close. */
  barEnd?(k: Ms, tf: Timeframe): Ms;
  /** Bars of this timeframe in an average year (annualized volatility). */
  slotsPerYear?(tf: Timeframe): number;
}

export const continuousCalendar: Calendar = Object.freeze({
  id: '24/7',
  bucket(t: Ms, tf: Timeframe): Ms { const m = TF_MS[tf]; return Math.floor(t / m) * m; },
  missingSlots(a: Ms, b: Ms, tf: Timeframe): number { return Math.max(0, Math.round((b - a) / TF_MS[tf]) - 1); },
  next(k: Ms, tf: Timeframe): Ms { return k + TF_MS[tf]; },
  barEnd(k: Ms, tf: Timeframe): Ms { return k + TF_MS[tf]; },
  slotsPerYear(tf: Timeframe): number { return (365.25 * 86_400_000) / TF_MS[tf]; },
});
