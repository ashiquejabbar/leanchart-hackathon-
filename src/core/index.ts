// Headless core entry: zero DOM. Runs in Node, workers, tests, or as the reference for the Dart port.
import type { CoreOptions, Platform } from './core.ts';
import { ChartCore } from './core.ts';

export { ChartCore, CoreSeries, coalesce } from './core.ts';
export type { ChartEvents, CoreOptions, LinePoint, Platform, SeriesDefinition } from './core.ts';
export { DisplayList, OP } from './scene/display-list.ts';
export { LIGHT, DARK, cvd } from './scene/theme.ts';
export { continuousCalendar, tfMs, TIMEFRAMES } from './data/calendar.ts';
export type { Calendar } from './data/calendar.ts';
export { sessionCalendar, fx24x5, usEquities, NYSE_HOLIDAYS, NYSE_EARLY_CLOSES } from './data/sessions.ts';
export { displayDecimals } from './format.ts';
export type { SessionCalendar, SessionCalendarOptions, SessionSpec } from './data/sessions.ts';
export { Reconciler } from './data/reconciler.ts';
export { SeriesStore } from './data/store.ts';
export { TimeIndex } from './data/time-index.ts';
export { createChaos, mulberry32 } from './chaos.ts';
export { rangeStats, countMissing, INCOMPLETE_THRESHOLD } from './range-stats.ts';
export type { RangeStats, RangeStatsOptions } from './range-stats.ts';
export type { Chaos, ChaosCounts, ChaosOptions } from './chaos.ts';
export type { ApplyResult, Bar, BarEvent, LiveEvent, Ms, OrderingKey, Timeframe, TimeRange, TradeEvent } from './types.ts';
export { F_BACKFILL, F_FINAL, F_HISTORY, F_LIVE, F_REVISED, F_UNCONFIRMED } from './types.ts';

/**
 * Creates a headless chart. Only `now` is required; text is measured with a width
 * approximation unless a real measurer is supplied, and timers default to globalThis.
 */
export function createCore(opts: Partial<CoreOptions> & Partial<Platform> = {}): ChartCore {
  const g = globalThis as unknown as { setTimeout(fn: () => void, ms: number): unknown; clearTimeout(h: unknown): void };
  const platform: Platform = {
    now: opts.now ?? (() => Date.now()),
    measureText: opts.measureText ?? ((text: string, font: string) => {
      const m = /(\d+(?:\.\d+)?)px/.exec(font);
      return text.length * (m ? parseFloat(m[1]) : 11) * 0.58;
    }),
    setTimer: opts.setTimer ?? ((fn, ms) => g.setTimeout(fn, ms)),
    clearTimer: opts.clearTimer ?? ((h) => g.clearTimeout(h)),
    requestRender: opts.requestRender ?? (() => {}),
  };
  return new ChartCore(platform, opts);
}
