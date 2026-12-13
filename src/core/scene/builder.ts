// Scene builder (§8): pure functions Frame -> DisplayList. No DOM, no canvas.
// All geometry is emitted in device pixels, snapped so 1-px lines are crisp (§7.6).
import type { SeriesStore } from '../data/store.ts';
import type { Formatter } from '../format.ts';
import type { PriceMode, PriceRange } from '../scale/price-scale.ts';
import type { TimeView } from '../scale/time-scale.ts';
import type { TimeTick, TzReader } from '../scale/ticks.ts';
import { fullTimeLabel, priceTicks, shortTimeLabel, timeTicks } from '../scale/ticks.ts';
import type { RangeStats } from '../range-stats.ts';
import type { Timeframe } from '../types.ts';
import { F_BACKFILL, F_HISTORY, F_LIVE, F_REVISED, F_UNCONFIRMED } from '../types.ts';
import type { DisplayList } from './display-list.ts';
import type { Theme } from './theme.ts';
import { withAlpha } from './theme.ts';
import { tfMs as tfMsOf } from '../data/calendar.ts';

export interface FrameSeries {
  id: string;
  type: 'candles' | 'line';
  name: string;
  store: SeriesStore;
  color: string;
  lineWidth: number;
  volume: boolean;
  gapPolicy: boolean;
  isConfirmedEmpty: (from: number, to: number) => boolean;
}

export interface Hit {
  id: 'mode' | 'live' | 'retry' | 'price-axis' | 'time-axis' | 'plot' | 'measure-btn' | 'measure-chip' | 'measure-close' | 'measure-a' | 'measure-b';
  x: number; y: number; w: number; h: number;
}

/** Range Inspector state for one overlay frame. */
export interface FrameMeasure {
  stats: RangeStats | null;
  /** Index slots of the first and last selected bar. */
  s0: number; s1: number;
  dragging: boolean;
  /** Missing counts are in base-timeframe bars when the display timeframe is coarser. */
  baseTf: Timeframe;
}

export type FeedStatus = 'live' | 'reconnecting' | 'down';

export interface Frame {
  dpr: number;
  width: number; height: number;          // CSS px, whole chart
  plotW: number; plotH: number;           // CSS px
  axisW: number; timeH: number;
  theme: Theme;
  hollowUp: boolean;
  tf: Timeframe; tfMs: number; symbol: string; watermark: string; inspectorPanel: boolean;
  times: Float64Array; L: number; i0: number; i1: number; view: TimeView;
  price: PriceRange | null; clipT: number; volMax: number; decimals: number;
  series: readonly FrameSeries[]; main: FrameSeries | null;
  state: 'loading' | 'empty' | 'error' | 'ready'; errorMessage: string; canRetry: boolean;
  feed: FeedStatus; staleForMs: number;
  priceMode: PriceMode; newSinceAway: number; atLive: boolean;
  crosshair: { x: number; y: number; touch?: boolean } | null;
  inspect: FrameMeasure | null;
  /** Measure button pressed or chip tapped: the next press on the plot measures. */
  measureArmed: boolean;
  /** Keyboard shortcut sheet ('?'). */
  help: boolean;
  /** One-line hint (e.g. 'Press ? for keyboard shortcuts' on the first keyboard focus). */
  hint: string;
  /** needHistory was emitted and the older bars have not arrived yet (§9.8 'fetching older history'). */
  loadingOlder: boolean;
  fmt: Formatter; tz: TzReader;
  /** Text width in CSS px for a CSS-px font string. */
  measure: (text: string, font: string) => number;
  /** Price ticks used by the base layer, reused by the overlay. */
  ticks: number[];
  tticks: TimeTick[];
}

export const VOLUME_ZONE = 0.2;

const x0 = (f: Frame, i: number) => f.plotW - (f.L + f.view.r - i) * f.view.s - f.view.s / 2;
const yP = (f: Frame, p: number) => (f.price ? ((f.price.max - p) / (f.price.max - f.price.min)) * f.plotH : 0);
const font = (f: Frame, px: number, weight = 400) => `${weight} ${Math.round(px * f.dpr)}px ${f.theme.font}`;
const cssFont = (f: Frame, px: number, weight = 400) => `${weight} ${px}px ${f.theme.font}`;

/** Snaps a CSS coordinate to the centre of a device pixel (for 1-device-px lines). */
const snap = (f: Frame, v: number) => Math.floor(v * f.dpr) + 0.5;

// ===================================================================== base layer
export function buildBase(dl: DisplayList, f: Frame, hits: Hit[]): void {
  const d = f.dpr, W = f.width * d, H = f.height * d, PW = f.plotW * d, PH = f.plotH * d;
  dl.fill(f.theme.bg); dl.rect(0, 0, W, H);
  hits.push({ id: 'plot', x: 0, y: 0, w: f.plotW, h: f.plotH });
  hits.push({ id: 'price-axis', x: f.plotW, y: 0, w: f.axisW, h: f.plotH });
  hits.push({ id: 'time-axis', x: 0, y: f.plotH, w: f.plotW, h: f.timeH });

  // An error over data already on screen keeps that data visible, dimmed: the user still sees what they had (§9.8).
  const veiled = f.state === 'error' && !!f.price && !!f.main && f.main.store.n > 0;
  if (!f.price || !f.main || (f.state !== 'ready' && !veiled)) { stateLayer(dl, f, hits); axesFrame(dl, f); return; }

  // grid
  priceTicks(f.price.min, f.price.max, Math.max(2, Math.floor(f.plotH / 48)), f.ticks);
  timeTicks(f.times, f.i0, f.i1, (i) => x0(f, i), f.tfMs, f.view.s, 80, f.tz, f.tticks);
  dl.stroke(f.theme.grid, 1); dl.dash(0, 0); dl.begin();
  for (const p of f.ticks) { const y = snap(f, yP(f, p)); if (y > 0 && y < PH) { dl.move(0, y); dl.line(PW, y); } }
  for (const tk of f.tticks) { const x = snap(f, x0(f, tk.slot)); dl.move(x, 0); dl.line(x, PH); }
  dl.strokePath();

  dl.clip(0, 0, PW, PH);
  if (f.watermark) {
    // Per-user watermark behind the data: deters casual screenshots leaking, traceable to the viewer (§13.2).
    dl.alpha(0.07); dl.font(font(f, Math.max(14, Math.min(36, f.plotW / 18)), 700)); dl.fill(f.theme.text);
    dl.text(f.watermark.slice(0, 80), PW / 2, PH / 2, 1, 1);
    dl.alpha(1);
  }
  gapLayer(dl, f);
  if (f.loadingOlder && f.i0 === 0) olderStrip(dl, f);
  for (const s of f.series) if (s.type === 'candles' && s.volume) volumeLayer(dl, f, s);
  for (const s of f.series) {
    if (s.type === 'candles') candleLayer(dl, f, s);
    else lineLayer(dl, f, s);
  }
  lastPriceLine(dl, f);
  dl.unclip();
  axesFrame(dl, f);
  priceAxis(dl, f, hits);
  timeAxis(dl, f);
  if (veiled) {
    dl.fill(withAlpha(f.theme.bg, 0.72)); dl.rect(0, 0, W, H);
    errorCard(dl, f, hits);
  }
}

/**
 * Older history on its way: skeleton candles in the muted token left of the oldest bar. Static on
 * purpose (no animation loop), so an idle chart still draws zero frames and reduced motion holds.
 */
function olderStrip(dl: DisplayList, f: Frame): void {
  const d = f.dpr, sp = Math.max(6, f.view.s), right = x0(f, 0) - f.view.s / 2;
  if (right <= 2) return;
  const left = Math.max(0, right - 64);
  dl.fill(withAlpha(f.theme.muted, 0.06)); dl.rect(left * d, 0, (right - left) * d, f.plotH * d);
  dl.fill(withAlpha(f.theme.muted, 0.22));
  const mid = f.plotH * 0.45, bw = Math.max(2, sp * 0.6);
  for (let k = 1, x = right - sp / 2; x > left + bw && k <= 6; k++, x -= sp) {
    const h = f.plotH * (0.06 + ((k * 37) % 9) / 90);
    dl.rect((x - bw / 2) * d, (mid - h / 2 + ((k * 23) % 7) * 3) * d, bw * d, h * d);
  }
}

/** Merge-walk: calls fn(slot, barIndex) for every visible slot where the series has a bar. O(visible). */
function forVisible(f: Frame, s: SeriesStore, fn: (slot: number, j: number) => void): void {
  if (f.i1 < f.i0) return;
  let j = s.lowerBound(f.times[f.i0]);
  for (let i = f.i0; i <= f.i1 && j < s.n; i++) {
    const t = f.times[i];
    while (j < s.n && s.t[j] < t) j++;
    if (j < s.n && s.t[j] === t) fn(i, j);
  }
}

// --------------------------------------------------------------- A. Honest Data Layer: gaps
function gapLayer(dl: DisplayList, f: Frame): void {
  const m = f.main;
  if (!m || !m.gapPolicy || f.i1 < f.i0) return;
  const s = m.store, d = f.dpr, PH = f.plotH * d, sp = f.view.s;
  let runStart = -1;
  let j = s.lowerBound(f.times[f.i0]);
  const flush = (a: number, b: number, nextBar: number) => {
    if (nextBar <= 0 || nextBar >= s.n || s.gp[nextBar] <= 0) return;
    const xa = (x0(f, a) - sp / 2) * d, xb = (x0(f, b) + sp / 2) * d;
    const missing = s.gp[nextBar];
    const from = s.t[nextBar - 1] + f.tfMs, to = s.t[nextBar] - f.tfMs;
    hatch(dl, f, xa, xb, PH);
    const label = `${missing} missing`;
    const fz = cssFont(f, 10, 600);
    const tw = f.measure(label, fz);
    if ((xb - xa) / d > tw + 8) {
      dl.font(font(f, 10, 600)); dl.fill(f.theme.muted);
      dl.text(label, (xa + xb) / 2, 16 * d, 1, 1);
      const range = `${shortTimeLabel(from, f.tz, f.tfMs)}–${shortTimeLabel(to, f.tz, f.tfMs)}`;
      if ((xb - xa) / d > f.measure(range, cssFont(f, 9)) + 8) { dl.font(font(f, 9)); dl.text(range, (xa + xb) / 2, 29 * d, 1, 1); }
    }
  };
  for (let i = f.i0; i <= f.i1; i++) {
    const t = f.times[i];
    while (j < s.n && s.t[j] < t) j++;
    const has = j < s.n && s.t[j] === t;
    if (!has) { if (runStart < 0) runStart = i; continue; }
    if (runStart >= 0) { flush(runStart, i - 1, j); runStart = -1; }
    // Collapsed gap (confirmed empty, or larger than the reserved-slot cap): thin marker between bars.
    if (j > 0 && s.gp[j] > 0 && i > 0 && f.times[i - 1] === s.t[j - 1]) {
      const x = snap(f, x0(f, i) - sp / 2);
      const confirmed = m.isConfirmedEmpty(s.t[j - 1] + f.tfMs, s.t[j] - f.tfMs);
      dl.stroke(confirmed ? f.theme.axisLine : f.theme.gap, 1); dl.dash(confirmed ? 0 : 3 * d, confirmed ? 0 : 3 * d);
      dl.begin(); dl.move(x, 0); dl.line(x, PH); dl.strokePath(); dl.dash(0, 0);
      if (!confirmed) { dl.font(font(f, 10, 600)); dl.fill(f.theme.muted); dl.text(`${s.gp[j]} missing`, x + 4 * d, 16 * d, 0, 1); }
    }
  }
  if (runStart >= 0 && j < s.n) flush(runStart, f.i1, j);
}

function hatch(dl: DisplayList, f: Frame, xa: number, xb: number, PH: number): void {
  const d = f.dpr;
  dl.fill(withAlpha(f.theme.gap, 0.1)); dl.rect(xa, 0, xb - xa, PH);
  dl.clip(xa, 0, xb - xa, PH);
  dl.stroke(withAlpha(f.theme.gap, 0.35), 1); dl.begin();
  const stepH = 7 * d;
  for (let x = xa - PH; x < xb; x += stepH) { dl.move(x, PH); dl.line(x + PH, 0); }
  dl.strokePath();
  dl.unclip(); // restores the enclosing plot clip
}

// --------------------------------------------------------------- volume, candles, lines
function bodyWidth(f: Frame): number {
  let w = Math.max(1, Math.floor(f.view.s * f.dpr * 0.68));
  if (w % 2 === 0) w -= 1;
  return w;
}

function volumeLayer(dl: DisplayList, f: Frame, s: FrameSeries): void {
  if (!(f.volMax > 0)) return;
  const d = f.dpr, st = s.store, PH = f.plotH * d, zone = PH * VOLUME_ZONE * 0.92, bw = bodyWidth(f);
  for (const up of [true, false]) {
    dl.fill(withAlpha(up ? f.theme.up : f.theme.down, 0.35));
    forVisible(f, st, (i, j) => {
      if ((st.c[j] >= st.o[j]) !== up) return;
      const h = Math.max(1, Math.round((st.v[j] / f.volMax) * zone));
      const cx = Math.round(x0(f, i) * d);
      dl.rect(cx - (bw - 1) / 2, PH - h, bw, h);
    });
  }
}

const chevrons: number[] = [];

function candleLayer(dl: DisplayList, f: Frame, s: FrameSeries): void {
  const d = f.dpr, st = s.store, bw = bodyWidth(f), T = f.clipT;
  const tickMode = f.view.s * d < 3;
  chevrons.length = 0;
  const yy = (p: number) => Math.round(yP(f, p) * d);
  for (const up of [true, false]) {
    const color = up ? f.theme.up : f.theme.down;
    // wicks: one path per colour run
    dl.stroke(color, Math.max(1, Math.round(d))); dl.begin();
    forVisible(f, st, (i, j) => {
      const o = st.o[j], c = st.c[j];
      if ((c >= o) !== up) return;
      const top = Math.max(o, c), bot = Math.min(o, c);
      let hi = st.h[j], lo = st.l[j];
      if (hi - top > T) { hi = top + T; chevrons.push(i, j, 1); }
      if (bot - lo > T) { lo = bot - T; chevrons.push(i, j, -1); }
      const cx = Math.round(x0(f, i) * d) + 0.5;
      if (tickMode || bw <= 1) { dl.move(cx, yy(hi)); dl.line(cx, yy(lo) + 1); return; }
      const yt = yy(top), yb = yy(bot);
      dl.move(cx, yy(hi)); dl.line(cx, yt);
      dl.move(cx, yb); dl.line(cx, yy(lo) + 1);
    });
    dl.strokePath();
    if (tickMode || bw <= 1) continue;
    // bodies
    const hollow = up && f.hollowUp;
    if (hollow) dl.stroke(color, Math.max(1, Math.round(d))); else dl.fill(color);
    forVisible(f, st, (i, j) => {
      const o = st.o[j], c = st.c[j];
      if ((c >= o) !== up) return;
      const cx = Math.round(x0(f, i) * d);
      const yt = yy(Math.max(o, c)), yb = yy(Math.min(o, c));
      const h = Math.max(1, yb - yt);
      if (hollow) dl.srect(cx - (bw - 1) / 2 + 0.5, yt + 0.5, bw - 1, Math.max(0, h - 1));
      else dl.rect(cx - (bw - 1) / 2, yt, bw, h);
    });
  }
  // B. Robust autoscale: clipped wicks end in a chevron in the series colour (never hidden silently).
  for (let k = 0; k < chevrons.length; k += 3) {
    const i = chevrons[k], j = chevrons[k + 1], dir = chevrons[k + 2];
    const up = st.c[j] >= st.o[j];
    const cx = Math.round(x0(f, i) * d) + 0.5;
    const p = dir > 0 ? Math.max(st.o[j], st.c[j]) + T : Math.min(st.o[j], st.c[j]) - T;
    const y = yy(p), a = 4 * d;
    dl.fill(up ? f.theme.up : f.theme.down); dl.begin();
    if (dir > 0) { dl.move(cx - a, y + a * 0.2); dl.line(cx + a, y + a * 0.2); dl.line(cx, y - a); }
    else { dl.move(cx - a, y - a * 0.2); dl.line(cx + a, y - a * 0.2); dl.line(cx, y + a); }
    dl.close(); dl.fillPath();
  }
  // A. Revisions (filled dot) and partially missing aggregated bars (hollow ring) under the bar.
  const r = 2.2 * d;
  forVisible(f, st, (i, j) => {
    const flags = st.f[j];
    const partial = s.gapPolicy && st.miss[j] > 0;
    if (!(flags & F_REVISED) && !partial) return;
    const cx = Math.round(x0(f, i) * d) + 0.5;
    const lowClip = Math.min(st.o[j], st.c[j]) - st.l[j] > T ? Math.min(st.o[j], st.c[j]) - T : st.l[j];
    let y = yy(lowClip) + 7 * d;
    if (flags & F_REVISED) { dl.fill(f.theme.muted); circle(dl, cx, y, r); dl.fillPath(); y += 6 * d; }
    if (partial) { dl.stroke(f.theme.gap, Math.max(1, d)); circle(dl, cx, y, r); dl.strokePath(); }
  });
}

function circle(dl: DisplayList, cx: number, cy: number, r: number): void {
  dl.begin();
  const n = Math.max(10, Math.min(48, Math.round(r * 1.2))); // small dots stay cheap; big rings stay round
  for (let k = 0; k <= n; k++) {
    const a = (k / n) * Math.PI * 2, x = cx + Math.cos(a) * r, y = cy + Math.sin(a) * r;
    if (k === 0) dl.move(x, y); else dl.line(x, y);
  }
  dl.close();
}

function lineLayer(dl: DisplayList, f: Frame, s: FrameSeries): void {
  const d = f.dpr, st = s.store;
  dl.stroke(s.color, Math.max(1, s.lineWidth * d)); dl.begin();
  let first = true;
  forVisible(f, st, (i, j) => {
    const x = x0(f, i) * d, y = yP(f, st.c[j]) * d;
    if (first) { dl.move(x, y); first = false; } else dl.line(x, y);
  });
  dl.strokePath();
}

function lastPriceLine(dl: DisplayList, f: Frame): void {
  const m = f.main;
  if (!m || m.store.n === 0) return;
  const st = m.store, n = st.n - 1, d = f.dpr;
  const stale = f.feed !== 'live' || f.staleForMs > 0;
  const color = stale ? f.theme.gap : st.c[n] >= st.o[n] ? f.theme.up : f.theme.down;
  const y = snap(f, yP(f, st.c[n]));
  dl.stroke(color, 1); dl.dash(stale ? 2 * d : 4 * d, stale ? 4 * d : 3 * d);
  dl.begin(); dl.move(0, y); dl.line(f.plotW * d, y); dl.strokePath(); dl.dash(0, 0);
}

// --------------------------------------------------------------- axes
function axesFrame(dl: DisplayList, f: Frame): void {
  const d = f.dpr;
  dl.fill(f.theme.bg); dl.rect(f.plotW * d, 0, f.axisW * d, f.height * d); dl.rect(0, f.plotH * d, f.plotW * d, f.timeH * d);
  dl.stroke(f.theme.axisLine, 1); dl.begin();
  const x = snap(f, f.plotW), y = snap(f, f.plotH);
  dl.move(x, 0); dl.line(x, f.height * d); dl.move(0, y); dl.line(f.plotW * d, y);
  dl.strokePath();
}

function priceAxis(dl: DisplayList, f: Frame, hits: Hit[]): void {
  const d = f.dpr, X = (f.plotW + 7) * d;
  const lm = f.main, lastY = lm && lm.store.n ? Math.min(f.plotH - 9, Math.max(9, yP(f, lm.store.c[lm.store.n - 1]))) : -1e9;
  dl.font(font(f, 11)); dl.fill(f.theme.muted);
  for (const p of f.ticks) {
    const y = yP(f, p);
    if (y < 30 || y > f.plotH - 8) continue; // the top 30 px belong to the mode badge
    if (Math.abs(y - lastY) < 15) continue;  // the last-price tag owns its row
    dl.text(f.fmt.price(p, f.decimals), X, y * d, 0, 1);
  }
  // Last-price label (and the 'No updates' badge, Differentiator A)
  const m = f.main;
  if (m && m.store.n) {
    const st = m.store, n = st.n - 1;
    const stale = f.feed !== 'live' || f.staleForMs > 0;
    const bg = stale ? f.theme.gap : st.c[n] >= st.o[n] ? f.theme.up : f.theme.down;
    const y = Math.min(f.plotH - 9, Math.max(9, yP(f, st.c[n])));
    dl.fill(bg); dl.rrect(f.plotW * d + 1, (y - 9) * d, (f.axisW - 2) * d, 18 * d, 2 * d);
    dl.font(font(f, 11, 600)); dl.fill('#FFFFFF');
    dl.text(f.fmt.price(st.c[n], f.decimals), X, y * d, 0, 1);
    if (f.feed === 'live' && f.staleForMs > 0) {
      const label = `No updates · ${Math.floor(f.staleForMs / 1000)}s`;
      const w = f.measure(label, cssFont(f, 10, 600)) + 12;
      dl.fill(f.theme.gap); dl.rrect((f.plotW - w - 4) * d, (y - 9) * d, w * d, 18 * d, 9 * d);
      dl.font(font(f, 10, 600)); dl.fill('#FFFFFF'); dl.text(label, (f.plotW - 4 - w / 2) * d, y * d, 1, 1);
    }
  }
  // Mode badge: AUTO / ROBUST / MANUAL (B), clickable
  const label = f.priceMode.toUpperCase();
  const bw = Math.min(f.axisW - 8, f.measure(label, cssFont(f, 9, 700)) + 10), bx = f.plotW + (f.axisW - bw) / 2, by = 6;
  const active = f.priceMode !== 'auto';
  dl.fill(active ? withAlpha(f.theme.accent, 0.12) : f.theme.bg); dl.rrect(bx * d, by * d, bw * d, 16 * d, 3 * d);
  dl.stroke(active ? f.theme.accent : f.theme.axisLine, Math.max(1, d)); dl.srrect(bx * d + 0.5, by * d + 0.5, bw * d - 1, 16 * d - 1, 3 * d);
  dl.font(font(f, 9, 700)); dl.fill(active ? f.theme.accent : f.theme.muted);
  dl.text(label, (bx + bw / 2) * d, (by + 8) * d, 1, 1);
  hits.unshift({ id: 'mode', x: bx - 4, y: by - 6, w: bw + 8, h: 28 }); // 44px-ish touch target incl. padding
}

function timeAxis(dl: DisplayList, f: Frame): void {
  const d = f.dpr, y = (f.plotH + f.timeH / 2) * d;
  let minLevel = 9;
  for (const t of f.tticks) if (t.level < minLevel) minLevel = t.level;
  for (const t of f.tticks) {
    const x = x0(f, t.slot);
    if (x < 12 || x > f.plotW - 12) continue;
    const strong = t.level > minLevel;
    dl.font(font(f, 11, strong ? 600 : 400)); dl.fill(strong ? f.theme.text : f.theme.muted);
    dl.text(t.label, x * d, y, 1, 1);
  }
}

// --------------------------------------------------------------- states (§9.8)
function stateLayer(dl: DisplayList, f: Frame, hits: Hit[]): void {
  const d = f.dpr, cx = (f.plotW / 2) * d, cy = (f.plotH / 2) * d;
  if (f.state === 'loading' || (f.state === 'ready' && !f.main)) {
    // skeleton candles, muted, no spinner
    dl.fill(withAlpha(f.theme.muted, 0.14));
    const n = Math.min(40, Math.floor(f.plotW / 14));
    for (let k = 0; k < n; k++) {
      const h = (30 + 40 * Math.abs(Math.sin(k * 1.7))) * d, x = (f.plotW / 2 + (k - n / 2) * 14) * d;
      dl.rect(x, cy - h / 2 + Math.sin(k * 0.6) * 30 * d, 7 * d, h);
    }
    return;
  }
  if (f.state === 'empty') {
    dl.font(font(f, 13, 600)); dl.fill(f.theme.muted);
    dl.text(`No data for ${f.symbol ? f.symbol + ' · ' : ''}${f.tf}`, cx, cy, 1, 1);
    return;
  }
  errorCard(dl, f, hits);
}

function errorCard(dl: DisplayList, f: Frame, hits: Hit[]): void {
  const d = f.dpr, cx = (f.plotW / 2) * d;
  const msg = f.errorMessage || 'Could not load data';
  const w = Math.min(f.plotW - 24, Math.max(240, f.measure(msg, cssFont(f, 12.5, 600)) + 40)), h = f.canRetry ? 118 : 78;
  const bx = (f.plotW - w) / 2, by = (f.plotH - h) / 2;
  dl.fill(f.theme.bg); dl.rrect(bx * d, by * d, w * d, h * d, 8 * d);      // opaque: nothing shows through the text
  dl.fill(f.theme.panel); dl.rrect(bx * d, by * d, w * d, h * d, 8 * d);
  dl.stroke(f.theme.panelBorder, Math.max(1, d)); dl.srrect(bx * d + 0.5, by * d + 0.5, w * d - 1, h * d - 1, 8 * d);
  // warning mark: a ring in the down colour with an exclamation point
  const iy = (by + 24) * d, r = 10 * d;
  dl.fill(withAlpha(f.theme.down, 0.14)); circle(dl, cx, iy, r); dl.fillPath();
  dl.font(font(f, 13, 700)); dl.fill(f.theme.down); dl.text('!', cx, iy + 0.5 * d, 1, 1);
  dl.font(font(f, 12.5, 600)); dl.fill(f.theme.text); dl.text(msg, cx, (by + 50) * d, 1, 1);
  if (f.canRetry) {
    const rw = 96, rx = f.plotW / 2 - rw / 2, ry = by + 72;
    dl.fill(f.theme.accent); dl.rrect(rx * d, ry * d, rw * d, 30 * d, 6 * d);
    dl.font(font(f, 12, 600)); dl.fill('#FFFFFF'); dl.text('Retry', cx, (ry + 15) * d, 1, 1);
    hits.unshift({ id: 'retry', x: rx - 4, y: ry - 7, w: rw + 8, h: 44 });
  }
}

// ===================================================================== overlay layer
export interface OverlayInfo {
  slot: number;           // crosshair slot (or last bar when idle)
  hovering: boolean;
}

export function buildOverlay(dl: DisplayList, f: Frame, hits: Hit[]): void {
  if (f.state !== 'ready' || !f.price || !f.main) return;
  const d = f.dpr;
  if (f.inspect?.stats) measureBand(dl, f, f.inspect, hits);
  let slot = -1;
  if (f.crosshair && f.crosshair.x <= f.plotW && f.crosshair.y <= f.plotH && f.L >= 0) {
    slot = Math.round(f.L + f.view.r - (f.plotW - f.crosshair.x - f.view.s / 2) / f.view.s);
    slot = Math.max(0, Math.min(f.L, slot));
    const x = snap(f, x0(f, slot)), y = snap(f, f.crosshair.y);
    dl.stroke(f.theme.crosshair, 1); dl.dash(4 * d, 4 * d); dl.begin();
    dl.move(x, 0); dl.line(x, f.plotH * d); dl.move(0, y); dl.line(f.plotW * d, y);
    dl.strokePath(); dl.dash(0, 0);
    // axis labels
    const inVol = f.main.volume && f.crosshair.y > f.plotH * (1 - VOLUME_ZONE);
    const pv = f.price.max - (f.crosshair.y / f.plotH) * (f.price.max - f.price.min);
    const plabel = inVol ? 'Vol ' + f.fmt.volume((1 - f.crosshair.y / f.plotH) / (VOLUME_ZONE * 0.92) * f.volMax) : f.fmt.price(pv, f.decimals);
    dl.fill(f.theme.text); dl.rrect(f.plotW * d + 1, (f.crosshair.y - 9) * d, (f.axisW - 2) * d, 18 * d, 2 * d);
    dl.font(font(f, 11, 600)); dl.fill(f.theme.bg); dl.text(plabel, (f.plotW + 7) * d, f.crosshair.y * d, 0, 1);
    const tl = fullTimeLabel(f.times[slot], f.tz, f.tfMs);
    const tw = f.measure(tl, cssFont(f, 11, 600)) + 14;
    const tx = Math.min(f.plotW - tw / 2, Math.max(tw / 2, x0(f, slot)));
    dl.fill(f.theme.text); dl.rrect((tx - tw / 2) * d, (f.plotH + 1) * d, tw * d, (f.timeH - 2) * d, 2 * d);
    dl.fill(f.theme.bg); dl.text(tl, tx * d, (f.plotH + f.timeH / 2) * d, 1, 1);
  }
  const legendH = legend(dl, f, slot);
  measureButton(dl, f, hits);
  if (f.inspect?.stats && f.inspectorPanel) measurePanel(dl, f, f.inspect.stats, legendH, hits);
  if (f.crosshair?.touch && slot >= 0 && !f.measureArmed) measureChip(dl, f, x0(f, slot), f.crosshair.y, hits);
  if (!f.atLive) pill(dl, f, hits);
  if (f.help) helpSheet(dl, f);
  else if (f.hint) {
    const w = f.measure(f.hint, cssFont(f, 12, 600)) + 20, x = 8, y = f.plotH - 34;
    dl.fill(f.theme.text); dl.rrect(x * d, y * d, w * d, 26 * d, 13 * d);
    dl.font(font(f, 12, 600)); dl.fill(f.theme.bg); dl.text(f.hint, (x + w / 2) * d, (y + 13) * d, 1, 1);
  }
}

export const SHORTCUTS: ReadonlyArray<[string, string]> = [
  ['← →', 'Pan (Shift: 10 bars)'], ['+ −', 'Zoom'], ['Home / End', 'Fit all / jump to live'],
  ['Enter', 'Keyboard crosshair (arrows move it)'], ['M', 'Measure from the crosshair; arrows extend, M or Enter ends'],
  ['Shift + drag', 'Measure with the mouse'], ['A', 'Price scale: robust / auto'], ['Shift + ↑ ↓', 'Scale prices (manual)'],
  ['S', 'Read a summary of the view'], ['Esc', 'Leave crosshair, measure or this sheet'], ['?', 'This sheet'],
];

function helpSheet(dl: DisplayList, f: Frame): void {
  const d = f.dpr, lh = 20, pad = 14;
  const kw = Math.max(...SHORTCUTS.map(([k]) => f.measure(k, cssFont(f, 12, 700)))) + 16;
  const W = Math.min(f.plotW - 16, kw + Math.max(...SHORTCUTS.map(([, v]) => f.measure(v, cssFont(f, 12)))) + pad * 2);
  const H = Math.min(f.plotH - 16, 34 + SHORTCUTS.length * lh + pad);
  const x = (f.plotW - W) / 2, y = Math.max(8, (f.plotH - H) / 2);
  dl.fill(f.theme.panel); dl.rrect(x * d, y * d, W * d, H * d, 8 * d);
  dl.stroke(f.theme.panelBorder, 1); dl.srrect(snap(f, x), snap(f, y), Math.round(W * d) - 1, Math.round(H * d) - 1, 8 * d);
  dl.font(font(f, 13, 700)); dl.fill(f.theme.text); dl.text('Keyboard shortcuts', (x + pad) * d, (y + 20) * d, 0, 1);
  dl.clip(x * d, y * d, W * d, H * d);
  SHORTCUTS.forEach(([k, v], i) => {
    const ry = y + 34 + i * lh + lh / 2;
    if (ry > y + H - 6) return;
    dl.font(font(f, 12, 700)); dl.fill(f.theme.accent); dl.text(k, (x + pad) * d, ry * d, 0, 1);
    dl.font(font(f, 12)); dl.fill(f.theme.text); dl.text(v, (x + pad + kw) * d, ry * d, 0, 1);
  });
  dl.unclip();
}

// ---------------------------------------------------------------- Range Inspector (C)
const MEASURE_FILL = 0.1;

function measureBand(dl: DisplayList, f: Frame, m: FrameMeasure, hits: Hit[]): void {
  const d = f.dpr, sp = f.view.s;
  const xa = Math.max(0, x0(f, m.s0) - sp / 2), xb = Math.min(f.plotW, x0(f, m.s1) + sp / 2);
  if (xb < 0 || xa > f.plotW) return;
  dl.fill(withAlpha(f.theme.accent, MEASURE_FILL)); dl.rect(xa * d, 0, (xb - xa) * d, f.plotH * d);
  dl.stroke(f.theme.accent, 1); dl.begin();
  for (const x of [xa, xb]) { const sx = snap(f, x); dl.move(sx, 0); dl.line(sx, f.plotH * d); }
  dl.strokePath();
  // grips: a visible handle on each edge; the hit target is 24 px wide and the full plot tall
  const gy = f.plotH / 2 - 14;
  dl.fill(f.theme.accent);
  for (const x of [xa, xb]) dl.rrect((x - 3) * d, gy * d, 6 * d, 28 * d, 3 * d);
  hits.push({ id: 'measure-a', x: xa - 12, y: 0, w: 24, h: f.plotH }, { id: 'measure-b', x: xb - 12, y: 0, w: 24, h: f.plotH });
}

/** Ruler button in the plot's top-right corner (§9.7): arms the next drag (or tap) to measure. */
function measureButton(dl: DisplayList, f: Frame, hits: Hit[]): void {
  const d = f.dpr, w = 30, h = 24, x = f.plotW - w - 8, y = 6;
  const on = f.measureArmed;
  dl.fill(on ? f.theme.accent : f.theme.panel); dl.rrect(x * d, y * d, w * d, h * d, 4 * d);
  dl.stroke(on ? f.theme.accent : f.theme.panelBorder, 1); dl.srrect(snap(f, x), snap(f, y), Math.round(w * d) - 1, Math.round(h * d) - 1, 4 * d);
  const c = on ? f.theme.bg : f.theme.text, cy = y + h / 2;
  dl.stroke(c, 1.5 * d); dl.begin();
  dl.move((x + 7) * d, (cy - 5) * d); dl.line((x + 7) * d, (cy + 5) * d);
  dl.move((x + w - 7) * d, (cy - 5) * d); dl.line((x + w - 7) * d, (cy + 5) * d);
  dl.move((x + 7) * d, cy * d); dl.line((x + w - 7) * d, cy * d);
  dl.strokePath();
  hits.unshift({ id: 'measure-btn', x: x - 7, y: 0, w: 44, h: 44 });
}

/** Touch only: after a long-press, 'Measure from here' starts a range at the crosshair bar. */
function measureChip(dl: DisplayList, f: Frame, cx: number, cy: number, hits: Hit[]): void {
  const d = f.dpr, label = 'Measure from here';
  const w = f.measure(label, cssFont(f, 13, 600)) + 24, h = 32;
  const x = Math.min(f.plotW - w - 4, Math.max(4, cx - w / 2));
  const y = cy - h - 48 >= 36 ? cy - h - 48 : Math.min(f.plotH - h - 4, cy + 48);
  dl.fill(f.theme.accent); dl.rrect(x * d, y * d, w * d, h * d, 16 * d);
  dl.font(font(f, 13, 600)); dl.fill(f.theme.bg); dl.text(label, (x + w / 2) * d, (y + h / 2) * d, 1, 1);
  hits.unshift({ id: 'measure-chip', x, y: y - (44 - h) / 2, w, h: 44 });
}

function measurePanel(dl: DisplayList, f: Frame, s: RangeStats, legendH: number, hits: Hit[]): void {
  const d = f.dpr, m = f.inspect!, fmtP = (v: number) => f.fmt.price(v, f.decimals);
  const pct = (v: number) => f.fmt.pct(v * 100);
  const theme = f.theme;
  const ratio = Math.max(1, Math.round(f.tfMs / tfMsOf(m.baseTf)));
  const miss = s.missing === 0 ? '0 missing' : ratio > 1 ? `${s.missing} × ${m.baseTf} missing` : `${s.missing} missing`;
  const rows: Array<[string, string, string?]> = [
    ['Bars', `${s.bars} (${miss})`],
    ['Change', `${s.change >= 0 ? '+' : ''}${fmtP(s.change)} (${f.fmt.pct(s.changePct)})`, s.change >= 0 ? theme.up : theme.down],
    ['High / Low', `${fmtP(s.high)} / ${fmtP(s.low)}`],
  ];
  // honest about Robust Autoscale (B): the true extremes are reported even when the scale clips them
  if (f.price && f.priceMode === 'robust' && (s.high > f.price.max || s.low < f.price.min)) {
    rows.push([s.high > f.price.max ? 'Wick clipped' : 'Low clipped', `true ${s.high > f.price.max ? 'high ' + fmtP(s.high) : 'low ' + fmtP(s.low)}`, theme.muted]);
  }
  if (s.vwap !== null) rows.push(['VWAP (bar approx.)', fmtP(s.vwap)]);
  rows.push(['Volume', f.fmt.volume(s.volume)]);
  if (s.volPerBar !== null) rows.push(['Realized vol', `${(s.volPerBar * 100).toFixed(2)}% / bar`]);
  rows.push(['Max drawdown', pct(s.maxDrawdown)], ['Max run-up', pct(s.maxRunUp)], ['Up / down', `${s.up} / ${s.down}`]);
  if (s.revised) rows.push(['Corrected bars', String(s.revised)]);
  if (s.unconfirmed) rows.push(['Unconfirmed bars', String(s.unconfirmed), theme.warn]);
  rows.push(['Data quality', s.quality, s.quality === 'incomplete' ? theme.warn : theme.up]);

  const pad = 8, lh = 17, head = 24, W = Math.min(236, f.plotW - 16);
  const room = Math.max(1, Math.floor((f.plotH - 60 - head - pad) / lh));
  const shown = rows.length > room ? rows.slice(0, room - 1).concat([rows[rows.length - 1]]) : rows; // quality row always stays
  const H = head + shown.length * lh + pad;
  // Opposite side to the selection, so the panel does not hide the bars it describes. A narrow plot
  // has no free side: the panel then sits at the bottom, over the volume zone, and covers the least.
  const mid = (x0(f, m.s0) + x0(f, m.s1)) / 2;
  const narrow = f.plotW < 2.2 * W;
  const left = mid > f.plotW * 0.55;
  const x = narrow ? (f.plotW - W) / 2 : left ? 6 : f.plotW - W - 8;
  const y = narrow ? Math.max(legendH + 8, f.plotH - H - 8) : left ? legendH + 12 : 38;
  dl.fill(theme.panel); dl.rrect(x * d, y * d, W * d, H * d, 6 * d);
  dl.stroke(theme.accent, 1); dl.srrect(snap(f, x), snap(f, y), Math.round(W * d) - 1, Math.round(H * d) - 1, 6 * d);
  dl.font(font(f, 11, 700)); dl.fill(theme.accent); dl.text('RANGE INSPECTOR', (x + pad) * d, (y + 13) * d, 0, 1);
  let tx = x + pad + f.measure('RANGE INSPECTOR', cssFont(f, 11, 700)) + 8;
  if (s.live) {
    const lw = f.measure('live', cssFont(f, 10, 700)) + 10;
    dl.fill(withAlpha(theme.up, 0.15)); dl.rrect(tx * d, (y + 5) * d, lw * d, 16 * d, 8 * d);
    dl.font(font(f, 10, 700)); dl.fill(theme.up); dl.text('live', (tx + lw / 2) * d, (y + 13) * d, 1, 1);
    tx += lw + 6;
  }
  // close (x): 44 x 44 target
  const cx = x + W - 14, cy = y + 13;
  dl.stroke(theme.muted, 1.5 * d); dl.begin();
  dl.move((cx - 4) * d, (cy - 4) * d); dl.line((cx + 4) * d, (cy + 4) * d); dl.move((cx + 4) * d, (cy - 4) * d); dl.line((cx - 4) * d, (cy + 4) * d);
  dl.strokePath();
  hits.unshift({ id: 'measure-close', x: cx - 22, y: cy - 22, w: 44, h: 44 });
  shown.forEach(([k, v, c], i) => {
    const ry = y + head + i * lh + lh / 2;
    dl.font(font(f, 12)); dl.fill(theme.muted); dl.text(k, (x + pad) * d, ry * d, 0, 1);
    dl.font(font(f, 12, 600)); dl.fill(c ?? theme.text); dl.text(v, (x + W - pad) * d, ry * d, 2, 1);
  });
}

function legend(dl: DisplayList, f: Frame, slot: number): number {
  const m = f.main!, st = m.store, d = f.dpr;
  let j = -1;
  if (slot >= 0) { const k = st.indexOf(f.times[slot]); j = k >= 0 ? k : -1; }
  const hoveringEmpty = slot >= 0 && j < 0;
  if (slot < 0) j = st.n - 1;
  const compact = f.plotW < 420;
  const runs: Array<[string, string, number]> = []; // text, color, weight
  const lines: Array<Array<[string, string, number]>> = [runs];
  const dot = f.feed === 'down' ? f.theme.gap : f.feed === 'reconnecting' || f.staleForMs > 0 ? f.theme.warn : f.theme.up;
  const status = f.feed === 'down' ? 'Offline' : f.feed === 'reconnecting' ? 'Reconnecting…' : f.staleForMs > 0 ? `No updates ${Math.floor(f.staleForMs / 1000)}s` : '';
  runs.push(['●', dot, 400], [`${f.symbol ? f.symbol + ' · ' : ''}${f.tf}`, f.theme.text, 600]);
  if (status) runs.push([status, dot === f.theme.gap ? f.theme.muted : f.theme.warn, 600]);
  let notes: Array<[string, string, number]> = [];
  if (j >= 0) {
    const up = st.c[j] >= st.o[j], col = up ? f.theme.up : f.theme.down;
    const ohlc: Array<[string, string, number]> = [
      ['O', f.theme.muted, 400], [f.fmt.price(st.o[j], f.decimals), col, 400],
      ['H', f.theme.muted, 400], [f.fmt.price(st.h[j], f.decimals), col, 400],
      ['L', f.theme.muted, 400], [f.fmt.price(st.l[j], f.decimals), col, 400],
      ['C', f.theme.muted, 400], [f.fmt.price(st.c[j], f.decimals), col, 400],
    ];
    const prev = j > 0 ? st.c[j - 1] : st.o[j];
    const ch = st.c[j] - prev;
    const vol: Array<[string, string, number]> = m.volume ? [['Vol', f.theme.muted, 400], [f.fmt.volume(st.v[j]), f.theme.text, 400]] : [];
    const change: [string, string, number] = [`${ch > 0 ? '+' : ''}${f.fmt.price(ch, f.decimals)} (${f.fmt.pct(prev ? (ch / prev) * 100 : 0)})`, col, 600];
    // provenance chip (A) sits on the first line, after the change
    const fl = st.f[j];
    const chip = fl & F_REVISED ? 'Corrected' : fl & F_UNCONFIRMED ? 'Unconfirmed' : fl & F_BACKFILL ? 'Backfilled' : fl & F_LIVE ? 'Live' : fl & F_HISTORY ? 'History' : '';
    const chipRun: Array<[string, string, number]> = chip ? [[chip, f.theme.accent, 600]] : [];
    if (compact) {
      // narrow plots: short lines that stay clear of the ruler button
      runs.push(change, ...chipRun);
      lines.push(ohlc.slice(0, 4), [...ohlc.slice(4), ...vol]);
    } else runs.push(...ohlc, ...vol, change, ...chipRun);
    // honesty notes (A) and clip notes (B)
    const top = Math.max(st.o[j], st.c[j]), bot = Math.min(st.o[j], st.c[j]);
    if (st.h[j] - top > f.clipT) notes.push([`High clipped · true high ${f.fmt.price(st.h[j], f.decimals)}`, f.theme.text, 400]);
    if (bot - st.l[j] > f.clipT) notes.push([`Low clipped · true low ${f.fmt.price(st.l[j], f.decimals)}`, f.theme.text, 400]);
    if (m.gapPolicy && st.gp[j] > 0 && slot >= 0) notes.push([`${st.gp[j]} bar${st.gp[j] > 1 ? 's' : ''} missing before this one`, f.theme.muted, 400]);
    if (m.gapPolicy && st.miss[j] > 0) notes.push([`${st.miss[j]} base bar${st.miss[j] > 1 ? 's' : ''} missing inside`, f.theme.muted, 400]);
  }
  if (hoveringEmpty) notes = [[m.gapPolicy ? 'Missing data: the feed delivered no bar here' : 'No trades', f.theme.muted, 600]];
  if (notes.length) lines.push(notes);

  // layout
  const pad = 6, gap = 6, lh = 17;
  let maxW = 0;
  for (const ln of lines) {
    let w = 0;
    for (const [t, , wt] of ln) w += f.measure(t, cssFont(f, 12, wt)) + gap;
    maxW = Math.max(maxW, w);
  }
  const bx = 6, by = 6, bh = lines.length * lh + pad;
  dl.fill(f.theme.panel); dl.rrect(bx * d, by * d, Math.min(f.plotW - 70, maxW + pad * 2) * d, bh * d, 4 * d);
  lines.forEach((ln, li) => {
    let x = bx + pad;
    const y = by + pad / 2 + li * lh + lh / 2;
    for (const [t, c, wt] of ln) {
      dl.font(font(f, 12, wt)); dl.fill(c); dl.text(t, x * d, y * d, 0, 1);
      x += f.measure(t, cssFont(f, 12, wt)) + gap;
    }
  });
  return by + bh;
}

function pill(dl: DisplayList, f: Frame, hits: Hit[]): void {
  const d = f.dpr;
  const label = f.newSinceAway > 0 ? `Jump to live · ${f.newSinceAway} new  »` : 'Jump to live  »';
  const w = f.measure(label, cssFont(f, 12, 600)) + 20, h = 26;
  const x = f.plotW - w - 10, y = f.plotH - h - 10;
  dl.fill(f.theme.text); dl.rrect(x * d, y * d, w * d, h * d, 13 * d);
  dl.font(font(f, 12, 600)); dl.fill(f.theme.bg); dl.text(label, (x + w / 2) * d, (y + h / 2) * d, 1, 1);
  hits.unshift({ id: 'live', x: x - 4, y: y - 9, w: w + 8, h: 44 });
}
