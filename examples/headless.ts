// The core runs without a browser (portability proof, and the basis for server-side tests).
// Run: node examples/headless.ts
// It ingests a messy feed (duplicates, reorders, a hole), prints what the reconciler did,
// and dumps the first drawing commands a Flutter/Skia renderer would replay.
import { createCore } from '../src/core/index.ts';
import { OP } from '../src/core/scene/display-list.ts';

const MIN = 60_000, T0 = Date.UTC(2026, 0, 5, 9, 0);
let now = T0 + 40 * MIN;
const core = createCore({ width: 640, height: 320, symbol: 'DEMO', now: () => now, setTimer: (fn, ms) => setTimeout(fn, ms), clearTimer: (h) => clearTimeout(h as number) });
const s = core.addSeries({ type: 'candles' });

core.events.on('gap', (e) => console.log('gap ->', e.ranges.map((r) => `${new Date(r.from).toISOString().slice(11, 16)}..${new Date(r.to).toISOString().slice(11, 16)}`).join(', ')));

core.setHistory(s, Array.from({ length: 30 }, (_, i) => ({ t: T0 + i * MIN, o: 100 + i, h: 101 + i, l: 99 + i, c: 100.5 + i, v: 10 })));
const ev = (m: number, c: number, at: number, final = false) => ({ t: T0 + m * MIN, o: 130, h: Math.max(130, c), l: Math.min(130, c), c, v: 3, eventTime: T0 + m * MIN + at, final });
const feed = [ev(30, 131, 10_000), ev(30, 132, 20_000), ev(30, 131.5, 15_000) /* late, older */, ev(30, 132, 20_000) /* duplicate */, ev(30, 133, 60_000, true), ev(34, 129, 5_000) /* hole 31..33 */];
const r = core.push(s, feed);
console.log(`applied ${r.applied}, duplicates ${r.duplicate}, out-of-order ${r.outOfOrder}, rejected ${r.rejected}`);
console.log('bar 09:30 close =', s.base.c[s.base.indexOf(T0 + 30 * MIN)], '(the newest event wins, not the last to arrive)');

const { base } = core.buildScene();
const names = Object.fromEntries(Object.entries(OP).map(([k, v]) => [v, k]));
console.log(`scene: ${base.toJSON().ops.length} commands, first 12:`, base.toJSON().ops.slice(0, 12).map((o) => names[o]).join(' '));
setTimeout(() => { core.destroy(); console.log('destroyed'); }, 400);
