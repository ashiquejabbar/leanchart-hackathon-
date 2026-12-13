// Spikes S1 (Canvas vs SVG at 2k candles) and S2 (direct context paths vs reused Path2D).
// Each variant redraws 2,000 live-updating candles for N frames; we report median and p95 ms per frame.
import { createCore } from '../src/core/index.ts';
import { drawDisplayList } from '../src/web/canvas-renderer.ts';
import { DisplayList } from '../src/core/scene/display-list.ts';

const N = 2000, FRAMES = 200, W = 1200, H = 500;
type Bar = { t: number; o: number; h: number; l: number; c: number; v: number };
const bars: Bar[] = [];
let p = 100;
for (let i = 0; i < N; i++) { const o = p; p += (Math.random() - 0.5) * 2; bars.push({ t: 1_700_000_000_000 + i * 60_000, o, h: Math.max(o, p) + Math.random(), l: Math.min(o, p) - Math.random(), c: p, v: 1 + Math.random() * 9 }); }
const lo = Math.min(...bars.map((b) => b.l)), hi = Math.max(...bars.map((b) => b.h));
const y = (v: number) => ((hi - v) / (hi - lo)) * H;
const sx = W / N;

function stats(ms: number[]): { med: number; p95: number } {
  const s = [...ms].sort((a, b) => a - b);
  return { med: s[Math.floor(s.length / 2)], p95: s[Math.floor(s.length * 0.95)] };
}

// Synchronous timed frames: rAF is throttled when the window is occluded, so each frame forces
// its own flush instead (getImageData for canvas raster, layout for SVG). Measures CPU-side cost.
let flushCtx: CanvasRenderingContext2D | null = null;
async function frameLoop(step: (k: number) => void): Promise<number[]> {
  const out: number[] = [];
  for (let k = 0; k < FRAMES; k++) {
    const t0 = performance.now();
    step(k);
    if (flushCtx) flushCtx.getImageData(0, 0, 1, 1); else void document.getElementById('host')!.getBoundingClientRect().height;
    out.push(performance.now() - t0);
    if (k % 20 === 19) await new Promise((r) => setTimeout(r, 0));
  }
  return out;
}

function tickLast(k: number): void { const b = bars[N - 1]; b.c = b.o + Math.sin(k / 5); b.h = Math.max(b.h, b.c); b.l = Math.min(b.l, b.c); }

async function leanchart(host: HTMLElement) {
  const canvas = document.createElement('canvas'); canvas.width = W; canvas.height = H; host.appendChild(canvas);
  const ctx = canvas.getContext('2d', { willReadFrequently: false })!; flushCtx = ctx;
  const core = createCore({ width: W, height: H, dpr: 1, measureText: (t, f) => { ctx.font = f; return ctx.measureText(t).width; } });
  const s = core.addSeries({ type: 'candles', ordering: 'arrival' });
  core.setHistory(s, bars);
  core.dispatch({ type: 'fit' });
  const base = new DisplayList(), ov = new DisplayList();
  const ms = await frameLoop((k) => { tickLast(k); core.push(s, { ...bars[N - 1] }); core.render(base, ov); drawDisplayList(ctx, base); });
  canvas.remove();
  return stats(ms);
}

async function svg(host: HTMLElement) {
  const NS = 'http://www.w3.org/2000/svg'; flushCtx = null;
  const root = document.createElementNS(NS, 'svg'); root.setAttribute('width', String(W)); root.setAttribute('height', String(H)); host.appendChild(root);
  const wicks: SVGLineElement[] = [], bodies: SVGRectElement[] = [];
  for (let i = 0; i < N; i++) {
    const w = document.createElementNS(NS, 'line'), r = document.createElementNS(NS, 'rect');
    root.appendChild(w); root.appendChild(r); wicks.push(w); bodies.push(r);
  }
  const ms = await frameLoop((k) => {
    tickLast(k);
    for (let i = 0; i < N; i++) {  // full update, as a pan/zoom frame would need
      const b = bars[i], x = i * sx + sx / 2, up = b.c >= b.o, col = up ? '#0E8F6A' : '#D6333D';
      const w = wicks[i], r = bodies[i];
      w.setAttribute('x1', String(x)); w.setAttribute('x2', String(x)); w.setAttribute('y1', String(y(b.h))); w.setAttribute('y2', String(y(b.l))); w.setAttribute('stroke', col);
      r.setAttribute('x', String(x - sx * 0.34)); r.setAttribute('width', String(sx * 0.68)); r.setAttribute('y', String(y(Math.max(b.o, b.c)))); r.setAttribute('height', String(Math.max(1, Math.abs(y(b.o) - y(b.c))))); r.setAttribute('fill', col);
    }
  });
  root.remove();
  return stats(ms);
}

async function canvasDirect(host: HTMLElement, usePath2D: boolean) {
  const canvas = document.createElement('canvas'); canvas.width = W; canvas.height = H; host.appendChild(canvas);
  const ctx = canvas.getContext('2d')!; flushCtx = ctx;
  const ms = await frameLoop((k) => {
    tickLast(k);
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, W, H);
    for (const up of [true, false]) {
      ctx.strokeStyle = ctx.fillStyle = up ? '#0E8F6A' : '#D6333D';
      const path = usePath2D ? new Path2D() : null;
      if (!path) ctx.beginPath();
      for (let i = 0; i < N; i++) {
        const b = bars[i]; if ((b.c >= b.o) !== up) continue;
        const x = Math.round(i * sx + sx / 2) + 0.5;
        if (path) { path.moveTo(x, y(b.h)); path.lineTo(x, y(b.l)); } else { ctx.moveTo(x, y(b.h)); ctx.lineTo(x, y(b.l)); }
      }
      if (path) ctx.stroke(path); else ctx.stroke();
      for (let i = 0; i < N; i++) { const b = bars[i]; if ((b.c >= b.o) !== up) continue; ctx.fillRect(i * sx + sx * 0.16, y(Math.max(b.o, b.c)), Math.max(1, sx * 0.68), Math.max(1, Math.abs(y(b.o) - y(b.c)))); }
    }
  });
  canvas.remove();
  return stats(ms);
}

async function run() {
  const host = document.getElementById('host')!, out = document.getElementById('out')!;
  const rows: Array<[string, { med: number; p95: number }]> = [];
  const show = () => { out.innerHTML = '<tr><th>variant (2,000 candles, full redraw)</th><th>median ms</th><th>p95 ms</th></tr>' + rows.map(([n, s]) => `<tr><td>${n}</td><td>${s.med.toFixed(2)}</td><td>${s.p95.toFixed(2)}</td></tr>`).join(''); };
  rows.push(['S1 LeanChart pipeline (core + DisplayList + Canvas)', await leanchart(host)]); show();
  rows.push(['S1 SVG, 4,000 nodes, attributes updated', await svg(host)]); show();
  rows.push(['S2 Canvas, direct context paths', await canvasDirect(host, false)]); show();
  rows.push(['S2 Canvas, Path2D per colour run', await canvasDirect(host, true)]); show();
  (window as unknown as { benchResult: unknown }).benchResult = rows;
  document.getElementById('status')!.textContent = `done · ${navigator.userAgent.match(/(Chrome|Firefox|Safari)\/[\d.]+/)?.[0] ?? ''} · ${FRAMES} frames each`;
}
run();
