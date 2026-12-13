# LeanChart

A small, dependency-free financial chart for live data, written from scratch in TypeScript.
It loads history, applies a live WebSocket feed (around 1 event per second per symbol), and stays correct
when that feed misbehaves: duplicates, reordering, late finals, holes, reconnects and bad prints.

- **27 KB gzip**, zero runtime dependencies, no framework, one build tool (esbuild).
- **Headless core** (data, scales, state, scene) with no DOM and no Node types, ready for a Flutter port.
  It is enforced by `tsconfig.core.json` (lib ES2022 only).
- **56 tests**, including 2,000-run randomized property tests of the reconciler, a static hygiene audit, and a
  conformance file of 37 input/output cases that a Flutter port runs as-is (`fixtures/conformance.json`).

## Run it

```bash
npm install
npm test            # 56 tests (Node 23.6+ runs the .ts files directly; built and tested on Node 26)
npm run typecheck   # full project + the DOM-free core gate
npm run demo        # builds, then serves http://localhost:5173/demo/
```

The demo server is a zero-dependency mock exchange (`demo/server.mjs`). It provides:
- REST history and a WebSocket kline stream, implemented by hand from RFC 6455;
- a deterministic per-second price path, so backfill always agrees with live data;
- an illiquid symbol, and a 40-minute maintenance window;
- buttons for a bad print, a correction, and a history-API outage (so gap bands stay visible while retries back off).

The demo can also switch to the real public Binance stream (no API key).

| Page | Shows |
|---|---|
| `demo/` | Everything: chaos panel, clean-replay proof, `destroy()` × 1000 leak test, HUD, event log |
| `examples/vanilla.html` | One `<script>` tag (IIFE global `LeanChart`), about 25 lines of integration |
| `examples/esm.html` | ES module, two charts on one shared scheduler, destroy/recreate |
| `examples/iframe-host.html` | The chart in an iframe, driven only through the `postMessage` bridge (the WebView/Flutter path) |
| `examples/headless.ts` | `node examples/headless.ts`: the core in Node, a messy feed in, a drawing-command list out |
| `examples/harness.test.ts` | Wiring into a test harness with the public API only: virtual clock, seeded chaos, backfill, the reconnect protocol |
| `examples/csp.html` | The chart under a strict CSP with Trusted Types required: no violations |
| `spikes/bench.html` | Spikes S1/S2: Canvas vs SVG, direct paths vs Path2D |
| `spikes/webkit-check.mjs` | Spike S3: the browser proofs in WebKit (Playwright), desktop and a 2× touch phone |
| `spikes/analyze-binance.ts` | Spike S4: 20 minutes of the real Binance feed replayed through the reconciler |
| `spikes/lab-audit.mjs` | Clicks every test-lab control (chaos, faults, proofs) and prints what the page shows after each; pass a source key, e.g. `BTCUSD` |

## Use it

```js
import { createChart } from 'leanchart';

const chart = createChart(document.getElementById('chart'), { timeframe: '1m', baseTimeframe: '1m', symbol: 'BTCUSD' });
const series = chart.addSeries({ type: 'candles' });          // ordering: 'eventTime' by default

series.setHistory(await (await fetch('/api/klines')).json());  // [{t,o,h,l,c,v}], ms epoch, bar open time

ws.onmessage = (m) => {
  const x = JSON.parse(m.data);
  series.push({ ...x.k, eventTime: x.E, final: x.k.x });     // order, duplicates and finals are handled for you
};
ws.onclose = () => chart.setFeedStatus('down');
ws.onopen  = async () => {                                    // reconnect protocol
  chart.setFeedStatus('reconnecting');                        // also starts a new sequence epoch
  const from = series.lastConfirmedTime();
  series.setHistory(await fetchRange(from, Date.now()), { mode: 'merge', authoritative: true });
  chart.setFeedStatus('live');
};

chart.on('gap', ({ ranges }) => ranges.forEach(async (r) =>  // holes the chart found in the live feed
  series.setHistory(await fetchRange(r.from, r.to), { mode: 'merge', authoritative: true, range: r })));
chart.on('needHistory', ({ before, suggestedCount }) => { /* user scrolled to the oldest bar */ });

chart.destroy();                                              // removes every listener, observer, timer and node
```

**The host owns the socket.** The chart takes events, not URLs (see DECISIONS.md, D-10).

### Chart

| Method | Notes |
|---|---|
| `createChart(el, options)` | Options are copied into a null-prototype object against a key whitelist (prototype-pollution safe) |
| `addSeries(def)` / `removeSeries(id)` | `def`: `type` 'candles' or 'line', `ordering`, `emptyIntervals` 'gap' or 'noTrades', `provisionalWindow`, `volume`, `priceFormat`, `color` |
| `setTimeframe(tf)` / `getTimeframe()` | `1m 5m 15m 1h 4h 1D`, aggregated from `baseTimeframe`; the bar under the crosshair (or right edge) stays put |
| `setFeedStatus('live' \| 'reconnecting' \| 'down')`, `heartbeat()` | Liveness. Without heartbeats, it falls back to event silence (`staleAfterMs`, default 10 s) |
| `applyOptions({ watermark })` | Faint per-user text behind the data, e.g. the viewer's account id |
| `setError({message, retry?} \| null)` | Error panel with an optional Retry button. There are also loading-skeleton and empty states |
| `setVisibleRange`, `getVisibleRange`, `fitContent`, `scrollToLive`, `setPriceMode` | View control |
| `resize(w?, h?)`, `applyOptions(patch)` | Size follows the container automatically (ResizeObserver, device-pixel exact) |
| `inspectorPanel: false` (option) | Hide the Range Inspector's on-chart stats panel when your app shows the numbers itself from `rangeSelect`; the band, its handles and Esc keep working |
| `displayDecimals(price, precision?, tickSize?)` | The chart's own decimals rule, so host UI (like the demo's Analysis tab) formats prices exactly as the legend and axis do |
| `on(event, fn)` returns `off` | `crosshair viewChange needHistory gap gapFilled revision stale feedStatus resume warning priceMode retry` |
| `destroy()` | Idempotent; `chart.destroyed`; `debug.resources()` is all zeros afterwards |

### Series

`setHistory(bars, { mode: 'replace' | 'merge', authoritative, range, timeUnit: 'ms' | 's', barTime: 'open' | 'close' })`,
`push(event | event[])`, `lastConfirmedTime()`, `getBars(range?)` (every bar with provenance flags), `stats()`, `newEpoch()`,
`setVisible()`, `applyOptions()`, `remove()`.

Every `push`/`setHistory` returns an `ApplyResult` with counts: `applied duplicate outOfOrder revised filled prepended rejected`.
With `strict: true`, a rejected input throws instead (use it in development).

### Testing and harnesses

```js
import { createCore, createChaos } from 'leanchart/core';   // no DOM: Node, workers, test runners
const core = createCore({ now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
const chaos = createChaos({ dup: 0.2, reorder: 0.1, windowMs: 5000, drop: 0.05, seed: 7 }, clock.setTimer, clock.clearTimer);
chaos.deliver(event, (e) => core.push(series, e));
core.getBars(series);                                         // bars with provenance flags
```

In a browser, `createChart(el, { debug: true })` adds `chart.debug.stats()`, `debug.resources()` (all zero after
`destroy()`) and `debug.chaos({...})`, which routes every `push()` through the same seeded chaos layer.

### Data rules (what "correct" means here)

- **One total order per bar.** Updates to one bar are ordered by a key: `eventTime` (default), `seq` (with an epoch per
  connection), `volume`, or `arrival`. Ties are broken by payload. So any permutation of the same events gives the same
  chart. This is property-tested on 2,000 random runs with duplicates, reorders and holes.
- **Finals are confirmed, not assumed.** A bar that leaves the provisional window without its final message is marked
  *unconfirmed* and requested for verification. A later final confirms it; a different payload is a *revision*,
  which is drawn with a marker and listed in the legend.
- **Holes are shown, not hidden.** A missing range keeps its width as a hatched band labelled "n missing", and a `gap`
  event asks the host for exactly that range (coalesced, chunked, backed off at 2/4/8/16 s, then every 5 minutes and
  at once on reconnect). A range the venue confirms
  empty collapses to a dashed marker. A higher-timeframe bar built from incomplete data gets a ring.
- **Invalid input is rejected and counted, never guessed.** Non-finite OHLC, h < l, a missing ordering key, and bar events
  not aligned to the base bar are all rejected. History finer than the base timeframe is folded correctly, with a warning.

## Two capabilities other libraries lack

**A. Honest Data Layer.** Every bar carries its provenance: history, live, backfilled, revised, or unconfirmed. The
legend shows it, and so do gaps, revisions and partial higher-timeframe bars. The chart says when data is
missing, late or corrected instead of drawing a confident line through it. The stale feed gets its own badge
("No updates · 12s"), and a disconnected feed turns the last-price line grey.

**B. Robust autoscale.** The default `ROBUST` mode scales to the data, not to the one bad print. Wicks longer than
6 × the median bar range in view are clipped, with a chevron and a "true high" note in the legend. Bodies are never
clipped. One click on the badge switches between ROBUST and AUTO; dragging the axis makes it MANUAL. The scale
grows at once and shrinks only past a 20% hysteresis, so live updates don't make the chart breathe.

## Data protection: what the library does, and what it cannot do

**Does:**
- **No globals:** only `LeanChart` is exposed, and series data sits in private fields.
- **No data in the DOM:** two canvases and a hidden text node; no per-candle nodes or data attributes.
- **No persistence, network calls or telemetry.**
- **Defensive input:**
  - frozen getters;
  - pollution-safe options;
  - the bridge checks origin, size and rate;
  - no `innerHTML`/`eval`, so the chart runs under a strict CSP with Trusted Types (`examples/csp.html`).

These are checked by `test/hygiene.test.ts`, not just promised.

**Cannot:** anything drawn in a user's browser is available to that user, through DevTools, canvas readback or a
debugger. The measures above stop casual scraping and leaks to other scripts on the page, not a determined user. Real
protection of licensed data is server-side: entitlements, delayed feeds, limits on history depth and resolution, rate
limits, and per-user watermarking. The `watermark` option is the client half of that last item.

## Layout

```
src/core/            no DOM: portable to Dart line by line
  data/              calendar, columnar SeriesStore, Reconciler (rules R0–R8), Aggregator, TimeIndex
  scale/             time scale (index-based), price scale + robust extent, nice ticks
  state/view.ts      pure reducer: pan, zoom, crosshair, modes
  scene/             builder -> DisplayList (opcodes + Float32 args), themes
  core.ts            ChartCore: ties it together, gap tracker, liveness, events
src/web/             Canvas renderer (52 lines), gestures, shared rAF scheduler, disposables, chart facade, bridge
test/                node:test, run directly from .ts
```

A Flutter port reimplements only `src/web` (the CustomPainter replays the DisplayList, and gestures map to the same actions).
The core and its tests carry over as they are.

## Status

Tier 1 is built and checked against the acceptance script in the v1.2 design (§16.4), in Chrome 159 on Windows:
steps 1–7 and 10 pass. The Tier 1 part of step 9 (touch) passes with emulated touch input. Step 8's Range Inspector and
price lines are Tier 2/3. WebKit (Playwright 27.2): 13/13 browser checks pass (`spikes/webkit-check.mjs`). Not verified: Safari on real
macOS/iOS devices, and touch on real phones. See DECISIONS.md, which also
lists every design error the build exposed and how it was fixed.

## Tier 2 additions

- **Range Inspector:** Shift+drag, the ruler button, `M` + arrows, or (phone) long-press then *Measure from here*.
  The API is `chart.setMeasure(range)`, `getMeasure()` and `rangeStats(range)`, plus the `rangeSelect` event.
- **Session calendars:** `createChart(el, { calendar: 'us-equities' | 'fx-24x5' | sessionCalendar({...}) })`. `us-equities` includes the published NYSE holidays and 13:00 early closes (2026-2027, `NYSE_HOLIDAYS` / `NYSE_EARLY_CLOSES`); custom calendars take `holidays: ['YYYY-MM-DD']` and `earlyCloses: { 'YYYY-MM-DD': 'HH:MM' }`.
- **Keyboard:** `?` opens the shortcut sheet; the first keyboard focus shows a hint. The range result is announced.
- **Infinite history:** `needHistory` with a static loading strip at the left edge.
- **Tests:** 75 Node tests, including the real-feed replay. Browser tests run with `npm run test:browser`:
  WebKit proofs, inspector flows and pixel diffs. These need `node demo/server.mjs` running.

## Real data (Twelve Data)

1. Copy `.env.example` to `.env` and set `TWELVEDATA_API_KEY` (the client's key). `.env` is gitignored.
2. Run `node demo/server.mjs` and pick a *(real · Twelve Data)* source in the demo: BTC/USD, ETH/USD or AAPL.

The key is used only by the server, which proxies allowlisted symbols. It never reaches the browser. With no key,
the mock and Binance sources still work. `node spikes/twelvedata-check.mjs` runs the end-to-end check.
