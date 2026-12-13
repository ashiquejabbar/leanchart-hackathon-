// View-state reducer (§5.3 state/View). Gestures, keys and API calls all become these actions,
// so interaction logic is testable without a DOM and ports to Flutter as a sealed Action class.
import type { PriceMode, PriceRange } from '../scale/price-scale.ts';
import type { TimeView } from '../scale/time-scale.ts';
import { clampView, pan, zoomAt } from '../scale/time-scale.ts';

export const DEFAULT_SPACING = 8;
export const DEFAULT_RIGHT_OFFSET = 3;

export interface ViewState {
  tv: TimeView;
  /** touch: entered by long-press (shows the 'Measure from here' chip). */
  crosshair: { x: number; y: number; touch?: boolean } | null;
  priceMode: PriceMode;
  manual: PriceRange | null;
  /** A pointer gesture is in progress (the price scale may shrink freely). */
  gesture: boolean;
}

export type ViewAction =
  | { type: 'pan'; dx: number; dy?: number }
  | { type: 'zoomAt'; x: number; factor: number }
  | { type: 'keyPan'; slots: number }
  | { type: 'crosshair'; x: number; y: number; touch?: boolean }
  | { type: 'crosshairOff' }
  | { type: 'scalePrice'; factor: number }
  | { type: 'cycleMode' }
  | { type: 'setMode'; mode: PriceMode }
  | { type: 'scrollToLive' }
  | { type: 'fit' }
  | { type: 'reset' }
  | { type: 'gesture'; active: boolean };

export interface ViewContext {
  /** Last slot index. */
  L: number;
  /** Plot width and height, CSS px. */
  W: number;
  H: number;
  /** Price range currently on screen (for manual scaling). */
  shown: PriceRange | null;
}

export function initialView(mode: PriceMode): ViewState {
  return { tv: { s: DEFAULT_SPACING, r: DEFAULT_RIGHT_OFFSET }, crosshair: null, priceMode: mode, manual: null, gesture: false };
}

export function reduce(st: ViewState, a: ViewAction, ctx: ViewContext): ViewState {
  switch (a.type) {
    case 'pan': {
      let manual = st.manual;
      if (st.priceMode === 'manual' && manual && a.dy) {
        const d = (a.dy * (manual.max - manual.min)) / ctx.H;
        manual = { min: manual.min + d, max: manual.max + d };
      }
      return { ...st, tv: clampView(pan(st.tv, a.dx), ctx.L, ctx.W), manual };
    }
    case 'zoomAt': return { ...st, tv: clampView(zoomAt(st.tv, a.x, a.factor, ctx.L, ctx.W), ctx.L, ctx.W) };
    case 'keyPan': return { ...st, tv: clampView({ s: st.tv.s, r: st.tv.r + a.slots }, ctx.L, ctx.W) };
    case 'crosshair': return { ...st, crosshair: { x: a.x, y: a.y, touch: !!a.touch } };
    case 'crosshairOff': return st.crosshair ? { ...st, crosshair: null } : st;
    case 'scalePrice': {
      const base = st.manual ?? ctx.shown;
      if (!base) return st;
      const mid = (base.max + base.min) / 2, half = ((base.max - base.min) / 2) * a.factor;
      if (!(half > 0) || !Number.isFinite(half)) return st;
      return { ...st, priceMode: 'manual', manual: { min: mid - half, max: mid + half } };
    }
    case 'cycleMode': {
      const next: PriceMode = st.priceMode === 'robust' ? 'auto' : 'robust';
      return { ...st, priceMode: next, manual: null };
    }
    case 'setMode': return { ...st, priceMode: a.mode, manual: a.mode === 'manual' ? (st.manual ?? ctx.shown) : null };
    case 'scrollToLive': return { ...st, tv: clampView({ s: st.tv.s, r: DEFAULT_RIGHT_OFFSET }, ctx.L, ctx.W) };
    case 'fit': {
      const n = Math.max(1, ctx.L + 1);
      const s = Math.max(1.5, Math.min(60, ctx.W / (n + DEFAULT_RIGHT_OFFSET + 1)));
      return { ...st, tv: clampView({ s, r: DEFAULT_RIGHT_OFFSET }, ctx.L, ctx.W) };
    }
    case 'reset': return { ...st, tv: clampView({ s: DEFAULT_SPACING, r: DEFAULT_RIGHT_OFFSET }, ctx.L, ctx.W), priceMode: 'robust', manual: null };
    case 'gesture': return st.gesture === a.active ? st : { ...st, gesture: a.active };
    default: return st;
  }
}
