// Gesture recognizer (§9.1-9.2). Normalized pointer input in, semantic actions out.
// Claiming policy (same as Flutter's gesture arena): horizontal drag after a slop is ours,
// vertical drags go to the page (touch-action: pan-y), pinch is ours immediately, long-press
// enters crosshair mode with a haptic tick. Measuring will be an explicit mode (Tier 2), never a 2-finger tap.
import type { Hit } from '../core/core.ts';
import type { ViewAction } from '../core/state/view.ts';

export interface PointerIn { id: number; x: number; y: number; type: 'mouse' | 'touch' | 'pen'; button: number; t: number; shift?: boolean }

export interface GestureSink {
  hit(x: number, y: number): Hit['id'] | null;
  dispatch(a: ViewAction): void;
  click(id: Hit['id'], x: number, y: number): void;
  doubleClick(region: Hit['id'] | null, x: number, y: number): void;
  capture(id: number): void;
  haptic(): void;
  timer(fn: () => void, ms: number): () => void;
  animate(step: (dt: number) => boolean): () => void;
  reducedMotion(): boolean;
  plotWidth(): number;
  manualPrice(): boolean;
  /** The Measure button or the 'Measure from here' chip armed the next press on the plot. */
  measureArmed(): boolean;
  measure(phase: 'start' | 'move' | 'end', x: number, edge?: 'a' | 'b'): void;
}

type Mode = 'idle' | 'pressed' | 'pan' | 'pinch' | 'axisPrice' | 'axisTime' | 'touchCrosshair' | 'measure';

const CLICKABLE = new Set<Hit['id']>(['mode', 'live', 'retry', 'measure-btn', 'measure-chip', 'measure-close']);

const SLOP_TOUCH = 6, SLOP_MOUSE = 3, LONG_PRESS = 450, DOUBLE_MS = 320;

export class GestureRecognizer {
  #sink: GestureSink;
  #mode: Mode = 'idle';
  #pts = new Map<number, PointerIn & { x0: number; y0: number; px: number; py: number }>();
  #region: Hit['id'] | null = null;
  #cancelLong: (() => void) | null = null;
  #cancelFling: (() => void) | null = null;
  #vel: Array<{ dx: number; t: number }> = [];
  #pinchDist = 0;
  #pinchMid = 0;
  #lastUp = { t: 0, x: 0, y: 0 };
  #touchCrosshairOn = false;

  constructor(sink: GestureSink) { this.#sink = sink; }

  down(p: PointerIn): void {
    this.#cancelFling?.(); this.#cancelFling = null;
    if (p.type === 'mouse' && p.button !== 0) return;
    this.#pts.set(p.id, { ...p, x0: p.x, y0: p.y, px: p.x, py: p.y });
    if (this.#pts.size === 2 && p.type === 'touch') {
      this.#cancelLong?.(); this.#cancelLong = null;
      const [a, b] = [...this.#pts.values()];
      this.#pinchDist = Math.hypot(a.x - b.x, a.y - b.y) || 1;
      this.#pinchMid = (a.x + b.x) / 2;
      this.#mode = 'pinch';
      this.#sink.dispatch({ type: 'gesture', active: true });
      this.#sink.dispatch({ type: 'crosshairOff' });
      return;
    }
    if (this.#pts.size > 1) return;
    this.#region = this.#sink.hit(p.x, p.y);
    if (this.#region === 'price-axis') { this.#mode = 'axisPrice'; this.#sink.capture(p.id); this.#sink.dispatch({ type: 'gesture', active: true }); return; }
    if (this.#region === 'time-axis') { this.#mode = 'axisTime'; this.#sink.capture(p.id); this.#sink.dispatch({ type: 'gesture', active: true }); return; }
    // Range Inspector: drag an edge, Shift+drag, or any press after Measure / 'Measure from here'
    const edge = this.#region === 'measure-a' ? 'a' : this.#region === 'measure-b' ? 'b' : undefined;
    if (edge || (this.#region === 'plot' && ((p.type === 'mouse' && p.shift) || this.#sink.measureArmed()))) {
      this.#mode = 'measure'; this.#sink.capture(p.id);
      this.#sink.measure('start', p.x, edge);
      return;
    }
    this.#mode = 'pressed';
    this.#vel = [];
    if (p.type === 'mouse') this.#sink.capture(p.id);
    if (p.type !== 'mouse' && this.#region === 'plot') {
      this.#cancelLong = this.#sink.timer(() => {
        this.#cancelLong = null;
        if (this.#mode !== 'pressed') return;
        this.#mode = 'touchCrosshair';
        this.#touchCrosshairOn = true;
        this.#sink.capture(p.id);
        this.#sink.haptic();
        this.#sink.dispatch({ type: 'crosshair', x: p.x, y: p.y, touch: true });
      }, LONG_PRESS);
    }
  }

  move(p: PointerIn): void {
    const st = this.#pts.get(p.id);
    if (!st) {
      // hover (mouse / pen without buttons)
      if (p.type !== 'touch') {
        const r = this.#sink.hit(p.x, p.y);
        if (r === 'plot' || (r && CLICKABLE.has(r))) this.#sink.dispatch({ type: 'crosshair', x: p.x, y: p.y });
        else this.#sink.dispatch({ type: 'crosshairOff' });
      }
      return;
    }
    const dx = p.x - st.px, dy = p.y - st.py;
    st.px = p.x; st.py = p.y; st.x = p.x; st.y = p.y;
    switch (this.#mode) {
      case 'pressed': {
        const tx = p.x - st.x0, ty = p.y - st.y0, slop = p.type === 'mouse' ? SLOP_MOUSE : SLOP_TOUCH;
        if (Math.hypot(tx, ty) < slop) return;
        this.#cancelLong?.(); this.#cancelLong = null;
        if (p.type !== 'mouse' && Math.abs(ty) > Math.abs(tx) && !this.#sink.manualPrice()) { this.#mode = 'idle'; this.#pts.delete(p.id); return; } // vertical: the page scrolls
        this.#mode = 'pan';
        this.#sink.capture(p.id);
        this.#sink.dispatch({ type: 'gesture', active: true });
        if (p.type === 'mouse') this.#sink.dispatch({ type: 'crosshairOff' });
        this.#sink.dispatch({ type: 'pan', dx: tx, dy: this.#sink.manualPrice() ? ty : 0 });
        this.#vel.push({ dx: tx, t: p.t });
        return;
      }
      case 'pan':
        this.#sink.dispatch({ type: 'pan', dx, dy: this.#sink.manualPrice() ? dy : 0 });
        this.#vel.push({ dx, t: p.t });
        if (this.#vel.length > 8) this.#vel.shift();
        return;
      case 'touchCrosshair':
        this.#sink.dispatch({ type: 'crosshair', x: p.x, y: p.y, touch: true });
        return;
      case 'measure':
        this.#sink.measure('move', p.x);
        return;
      case 'axisPrice':
        if (dy) this.#sink.dispatch({ type: 'scalePrice', factor: Math.exp(dy * 0.004) });
        return;
      case 'axisTime':
        if (dx) this.#sink.dispatch({ type: 'zoomAt', x: this.#sink.plotWidth(), factor: Math.exp(dx * 0.006) });
        return;
      case 'pinch': {
        if (this.#pts.size < 2) return;
        const [a, b] = [...this.#pts.values()];
        const dist = Math.hypot(a.x - b.x, a.y - b.y) || 1, mid = (a.x + b.x) / 2;
        this.#sink.dispatch({ type: 'zoomAt', x: mid, factor: dist / this.#pinchDist });
        this.#sink.dispatch({ type: 'pan', dx: mid - this.#pinchMid });
        this.#pinchDist = dist; this.#pinchMid = mid;
        return;
      }
      default:
    }
  }

  up(p: PointerIn, cancelled = false): void {
    const st = this.#pts.get(p.id);
    this.#pts.delete(p.id);
    this.#cancelLong?.(); this.#cancelLong = null;
    if (!st) return;
    const mode = this.#mode;
    if (mode === 'pinch') { if (this.#pts.size === 0) { this.#mode = 'idle'; this.#sink.dispatch({ type: 'gesture', active: false }); } else this.#mode = 'idle'; return; }
    this.#mode = 'idle';
    if (mode === 'measure') { this.#sink.measure('end', p.x); return; }
    if (mode === 'pan' || mode === 'axisPrice' || mode === 'axisTime') {
      if (mode === 'pan' && p.type === 'touch' && !cancelled) this.#fling(p.t);
      else this.#sink.dispatch({ type: 'gesture', active: false });
      if (mode !== 'pan' && !cancelled && Math.hypot(p.x - st.x0, p.y - st.y0) < 3) this.axisRelease(p);
      return;
    }
    if (cancelled) return;
    if (mode === 'touchCrosshair') return; // crosshair stays until a tap elsewhere
    if (mode === 'pressed') {
      const region = this.#region;
      const dbl = p.t - this.#lastUp.t < DOUBLE_MS && Math.hypot(p.x - this.#lastUp.x, p.y - this.#lastUp.y) < 16;
      this.#lastUp = { t: dbl ? 0 : p.t, x: p.x, y: p.y };
      if (region && CLICKABLE.has(region)) { this.#sink.click(region, p.x, p.y); return; }
      if (dbl) { this.#sink.doubleClick(region, p.x, p.y); return; }
      if (p.type === 'touch' && this.#touchCrosshairOn) { this.#touchCrosshairOn = false; this.#sink.dispatch({ type: 'crosshairOff' }); }
    }
  }

  /** Axis double-clicks arrive here too (axis presses never enter 'pressed'). */
  axisRelease(p: PointerIn): void {
    const dbl = p.t - this.#lastUp.t < DOUBLE_MS && Math.hypot(p.x - this.#lastUp.x, p.y - this.#lastUp.y) < 16;
    this.#lastUp = { t: dbl ? 0 : p.t, x: p.x, y: p.y };
    if (dbl) this.#sink.doubleClick(this.#sink.hit(p.x, p.y), p.x, p.y);
  }

  /** Touch-only momentum (trackpads already deliver momentum wheel events). */
  #fling(t: number): void {
    const recent = this.#vel.filter((v) => t - v.t < 100);
    const span = recent.length > 1 ? Math.max(16, t - recent[0].t) : 0;
    let v = span ? recent.reduce((a, b) => a + b.dx, 0) / span : 0; // px per ms
    if (Math.abs(v) < 0.25 || this.#sink.reducedMotion()) { this.#sink.dispatch({ type: 'gesture', active: false }); return; }
    this.#cancelFling = this.#sink.animate((dt) => {
      this.#sink.dispatch({ type: 'pan', dx: v * dt });
      v *= Math.pow(0.995, dt);
      if (Math.abs(v) < 0.02) { this.#sink.dispatch({ type: 'gesture', active: false }); return false; }
      return true;
    });
  }

  get mode(): Mode { return this.#mode; }

  reset(): void {
    this.#cancelLong?.(); this.#cancelFling?.();
    if (this.#mode === 'measure') this.#sink.measure('end', NaN);
    this.#pts.clear(); this.#mode = 'idle';
  }
}
