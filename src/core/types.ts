// Core types. Pure data: no DOM, no platform APIs. Mirrors §6.1 of the design.

/** UTC epoch milliseconds. Inputs are converted to this once, at ingest. */
export type Ms = number;
export type Timeframe = '1s' | '1m' | '5m' | '15m' | '1h' | '4h' | '1D';
/** How two updates to the same bar are ordered (§6.3). Declared per series, never guessed. */
export type OrderingKey = 'seq' | 'eventTime' | 'volume' | 'arrival';
/** Whether an absent bar means a feed hole ('gap') or simply no trades ('noTrades'). §6.6 */
export type EmptyIntervals = 'gap' | 'noTrades';

export interface Bar { t: Ms; o: number; h: number; l: number; c: number; v: number }

export interface BarEvent extends Bar {
  kind?: 'bar';
  seq?: number;
  eventTime?: Ms;
  final?: boolean;
}

export interface TradeEvent {
  kind: 'trade';
  t: Ms;
  price: number;
  qty: number;
  id?: string | number;
}

export type LiveEvent = BarEvent | TradeEvent;

export interface TimeRange { from: Ms; to: Ms }

/** Bit flags stored per bar (one byte). */
export const F_LIVE = 1;
export const F_BACKFILL = 2;
export const F_REVISED = 4;
export const F_FINAL = 8;
export const F_HISTORY = 16;
export const F_UNCONFIRMED = 32; // left the provisional window without a 'final' confirmation

export type ApplyKind =
  | 'reject' | 'duplicate' | 'stale' | 'update' | 'revise' | 'confirm'
  | 'append' | 'fill' | 'prepend' | 'drop';

export interface IngestStats {
  events: number;
  applied: number;
  rejected: number;
  duplicate: number;
  outOfOrder: number;
  revised: number;
  appended: number;
  filled: number;
  prepended: number;
  dropped: number;
}

export interface ApplyResult extends IngestStats {
  /** true when bars were inserted or removed (the shared TimeIndex must be rebuilt). */
  structural: boolean;
}

export interface RevisionEvent { seriesId: string; t: Ms; before: Bar; after: Bar }

export interface Warning { code: string; message: string; seriesId?: string }

export function emptyStats(): IngestStats {
  return { events: 0, applied: 0, rejected: 0, duplicate: 0, outOfOrder: 0, revised: 0, appended: 0, filled: 0, prepended: 0, dropped: 0 };
}
