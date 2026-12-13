// Time-scale math (§7.1-7.2). Pure functions of the view state; x is linear in the slot index,
// so the inverse is exact and zoom anchoring is closed-form. Units: CSS pixels.
//
//   x(i) = W - (L + r - i) * s - s/2        L = last slot, s = bar spacing, r = right offset (slots)

export interface TimeView {
  /** Bar spacing, CSS px per slot. */
  s: number;
  /** Empty slots to the right of the last slot (may be fractional or negative). */
  r: number;
}

export const MIN_SPACING = 1.5;
export const MAX_SPACING = 60;

export function xOf(i: number, L: number, v: TimeView, W: number): number {
  return W - (L + v.r - i) * v.s - v.s / 2;
}

export function iOf(x: number, L: number, v: TimeView, W: number): number {
  return L + v.r - (W - x - v.s / 2) / v.s;
}

/** Inclusive slot range to draw, with one bar of overscan on each side. Empty when L < 0. */
export function visibleSlots(L: number, v: TimeView, W: number): [number, number] {
  if (L < 0) return [0, -1];
  const a = Math.max(0, Math.floor(iOf(0, L, v, W)) - 1);
  const b = Math.min(L, Math.ceil(iOf(W, L, v, W)) + 1);
  return [a, b];
}

export function pan(v: TimeView, dx: number): TimeView {
  // Dragging right (dx > 0) moves content right and reveals older bars.
  return { s: v.s, r: v.r - dx / v.s };
}

/** Zoom keeping the slot under x fixed: solve x'(i*) = x for r'. */
export function zoomAt(v: TimeView, x: number, factor: number, L: number, W: number): TimeView {
  const s2 = Math.min(MAX_SPACING, Math.max(MIN_SPACING, v.s * factor));
  if (s2 === v.s) return v;
  const iStar = iOf(x, L, v, W);
  const r2 = iStar - L + (W - x - s2 / 2) / s2;
  return { s: s2, r: r2 };
}

/** Keeps at least two bars on screen: r in [1.5 - L, W/s - 2.5]. */
export function clampView(v: TimeView, L: number, W: number): TimeView {
  const s = Math.min(MAX_SPACING, Math.max(MIN_SPACING, v.s));
  const lo = 1.5 - L, hi = W / s - 2.5;
  let r = v.r;
  if (lo <= hi) r = Math.min(hi, Math.max(lo, r));
  if (r === v.r && s === v.s) return v;
  return { s, r };
}

/** Sets r so that slot i lands at x (anchoring across timeframe switches and setVisibleRange). */
export function anchorSlot(v: TimeView, i: number, x: number, L: number, W: number): TimeView {
  return { s: v.s, r: i - L + (W - x - v.s / 2) / v.s };
}

/** Follow-live: the user is 'at live' when the last bar is on screen near the right edge. */
export function atLive(v: TimeView): boolean { return v.r >= -0.5; }
