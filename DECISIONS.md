# Decision log: what I tried, rejected, and why

Each entry gives the choice, the alternatives, and the evidence. Evidence is a test, a measurement, or a recording,
where one exists. Entries marked **found in build** are design errors the implementation exposed. They are kept on
purpose, because they show where the design changed.

Numbers come from Chrome 159 / Windows 11 / Node 26 on the development laptop.

---

### D-1 Rendering: Canvas 2D, not SVG, not WebGL
- **Tried:** spike S1 (`spikes/bench.html`), 2,000 candles, full redraw, 200 timed frames each.
- **Result:** LeanChart's full pipeline (core, scene, DisplayList, Canvas) took **5.1 ms median / 10.0 p95**. SVG with
  4,000 nodes took **40.5 / 56.3 ms**, about 8× slower and over the 16 ms frame budget on its own.
- **Rejected WebGL:** at around 2k bars, Canvas 2D is already about 5 ms. WebGL would add shader code, context-loss
  handling and text rendering, roughly tripling the renderer, with no visible benefit. Flutter's Canvas/Skia also
  maps one-to-one to Canvas 2D calls, which keeps the port simple.

### D-2 Paths: direct context calls, not Path2D
- **Tried:** spike S2, same data and drawing, both ways.
- **Result:** direct **4.0 ms median / 7.7 p95**; Path2D **4.6 / 6.9**. That's no meaningful gain, and Path2D objects would be
  per-frame garbage. Rejected.

### D-3 The seam: a DisplayList between core and renderer
- **Choice:** the core emits opcodes (`Uint8Array`), arguments (`Float32Array`) and a string table. The web
  renderer is a 52-line loop over them.
- **Cost measured:** the full pipeline is about 1.1 ms over raw canvas drawing (D-1 vs D-2). Accepted: the seam is what makes
  the core testable headless (`test/core.test.ts` asserts on the scene) and portable to Flutter.
- **Rejected:** a renderer interface with methods (`drawCandle`, ...). It is chattier, harder to snapshot-test, and
  every new mark would need a change on both sides.

### D-4 X axis by index, not by time, with reserved slots for holes (found in build)
- **Choice:** bars sit in slots (`x = W − (L + r − i)·s − s/2`), so closed periods (nights, weekends) don't leave
  empty space, and prepending history doesn't shift the view (`scale.test.ts`).
- **Problem found while building:** on a pure index axis, a *feed hole* collapses to zero width, and the honest gap
  band from differentiator A had nowhere to go. Worse, the later backfill inserted slots and every bar to the
  left moved.
- **Fix:** the TimeIndex reserves a slot for each missing bar in series with `emptyIntervals: 'gap'` (capped at 5,000 per
  hole). The hole keeps its width, and the backfill moves nothing (`aggregator.test.ts`). A range the venue confirms
  empty collapses to a marker instead. Series with `'noTrades'` (illiquid markets) reserve nothing and report no gaps.

### D-5 Pan direction (found in build)
- The design doc had `r + dx/s`. Dragging right must reveal older bars, so the correct formula is `r − dx/s`. Covered by a test.

### D-6 Ordering: an explicit key per series, not arrival order
- **Rejected arrival order as the default.** It makes the chart depend on network timing: a late older snapshot
  overwrites a newer one. The default is `eventTime`, with `seq` (with an epoch per connection, because a
  reconnect restarts sequence numbers), `volume` (a monotonic proxy for venues with no timestamps), and `arrival`
  available as explicit choices.
- **Tie-break:** equal keys are compared on the payload (v, h, −l, c, o), so the result is a total order and any permutation
  of the same events gives the same bar.
- **Evidence:** `property.test.ts`, 2,000 runs each for `eventTime` and `seq`, with 20% duplicates, reorders within 5 events
  and 8% holes, checked against a sorted replay. Plus 300 epoch-reset runs. In the browser, the demo's chaos preset (20/10/5)
  plus a 75-second socket kill: **0 of 2,960** settled bars differ from a clean replay.
- The gap tracker also caught a bug in my own demo. The Binance loader had an off-by-one at its 1,000-bar chunk
  boundaries; the chart detected exactly the two missing minutes and backfilled them, before I fixed the loader.
- `volume` ordering on a series without volume throws `E_ORDERING_UNAVAILABLE` instead of quietly falling back.

### D-7 Live events may prepend (found by the property test)
- The first rule set dropped a live event older than the first stored bar. The property test failed on seeds
  466 and 105: when the first bar's messages arrived after the second bar's, the first bar was lost for good.
- **Fix:** live events, trades and re-applied live rows may prepend; gaps are recomputed. The comment on rule R7 says why.

### D-8 Finals: a provisional window, then "unconfirmed", then verification
- **Evidence (spike S4, `spikes/analyze-binance.ts`):** 20 minutes of the real Binance kline stream, BTCUSDT + ETHUSDT,
  with a forced disconnect:
  - events every **2 s** (p50 2000 ms), not every second;
  - finals arrive **22 ms median, 54 ms max** after the bar closes;
  - **no** out-of-order events in 20 minutes;
  - the drop lost the **09:53 final** on both symbols.
- **Decision:** wait 2 bars for a final. A bar that leaves the window without one becomes `FINAL|UNCONFIRMED` and is
  requested with `reason: 'verify'`. A later final that matches is a *confirm*, not a revision. Replaying the recording
  flags exactly 09:53 on both symbols, and nothing else.
- Reorder handling stays even though Binance didn't reorder in this sample. The brief lists out-of-order updates, other
  venues and proxies do reorder, and the cost is one comparison per event.

### D-9 Liveness from heartbeats, not from data
- A quiet market isn't a dead feed. The chart counts `heartbeat()` calls when the host has them, and falls back to
  event silence otherwise. Binance has no application heartbeat that a browser can see (S4), so
  `staleAfterMs` defaults to 10 s: 5× its 2 s cadence. Tested: 10 s of heartbeats with no events is not stale
  (`core.test.ts`).
- **Found in build:** the first version switched to heartbeat-only liveness after the first heartbeat. When the demo
  switched from the mock feed (heartbeats) to Binance (none), the chart said "No updates" while data arrived every 2 s.
  Now any delivered event also counts as proof of life. Covered by a regression test.

### D-10 The host owns the socket (ADR-004)
- **Rejected:** `chart.connect(url)`. Every venue has different framing, auth, subscription messages and rate limits,
  and apps already have a connection layer. The chart instead exposes the reconnect protocol as calls
  (`setFeedStatus`, `lastConfirmedTime`, `gap` events, `setHistory` merge). The demo's `connect()` (about 40 lines)
  is the reference implementation.

### D-11 needHistory once per oldest bar; count in base bars (found in build, twice)
- The first version re-fired `needHistory` on every frame while the host had nothing older, which loops. It now fires
  once per distinct oldest-bar time.
- In the browser at 1h, `suggestedCount: 300` meant 300 *minutes*, so filling one screen took about 10 round trips.
  `suggestedCount` is now in base-timeframe bars (two screens at the current timeframe): **one request** at 1h.

### D-12 Merging older history is a prepend, not a fill (found in build)
- In the browser, every page of older history logged "gap filled". When older bars were applied oldest-first, all
  but the first landed "between" two bars and were counted as filling a hole. Bars older than the oldest stored bar are now
  applied newest-first. Holes *inside* that older history are now reported, too (before, only appends reported them).
  Covered by a regression test.

### D-13 Finer-than-base data: fold history, reject unaligned events (found in build)
- In the ESM example, a chart created at `15m` defaulted `baseTimeframe` to `15m`. The 1m history then collapsed to
  **one 1m bar per 15m bucket** (the dedupe kept the largest-volume row). That was silent data loss.
- **Now:** history rows with distinct timestamps in one bucket are folded correctly (o first, h max, l min, c last, v sum),
  with a one-time `W_FINER_THAN_BASE` warning. A live bar event not aligned to the base bar is rejected with
  `E_EVENT_NOT_ALIGNED`, because applying it would overwrite the bucket with one minute's values.
- **Rejected: auto-detecting the base timeframe** from the first history batch. A batch with holes or a single bar
  guesses wrong, and a wrong guess changes every later bar silently. An explicit option plus a loud warning is safer.

### D-14 Robust autoscale: median bar range, clip wicks only
- **Choice:** `T = 6 × median(h − l)` over the bars in view (quickselect, O(n)). Wicks beyond the body by more than T are
  clipped and marked; bodies never are, so real moves stay fully visible (test: a +4% body stays, a +60% wick is clipped).
- **Rejected:** percentile clipping of highs and lows (it clips real breakouts), and MAD of closes (it ignores wicks, which
  is where bad prints show up).
- **Hysteresis:** grow at once, shrink only below 80% of the current span. A unit test caught that the first version
  compared against the *grown* range and never shrank. Fixed.

### D-15 Gap requests: coalesced, chunked, batched retries
- Holes are debounced (250 ms), merged, and split by `maxBarsPerRequest`. Requests go out at 0/2/4/8/16 s, and the
  last one gets 30 s to be answered. Then `W_GAP_BACKOFF` is raised once and the band stays visible. The first version sent one retry event *per chunk* (a test expected 2 events and got 4). Retries
  that come due together are now one event.
- **Found in the browser:** in the scripted 3-minute outage (history API down too), the API came back 3 s after the fifth
  request. The first version had already stopped asking, and the band stayed forever. Now a range past back-off is
  retried every 5 minutes, and **at once** when the feed comes back live or the page wakes up. It is never given up
  for good. Covered by a regression test.

### D-16 Toolchain: esbuild plus Node's own TypeScript support
- **Rejected:** Vite/Rollup/Webpack/Jest. The brief asks for no bloated build chain. Node 23.6+ runs `.ts` tests directly
  (erasable syntax only: no enums, namespaces or parameter properties). esbuild builds ESM, minified ESM, an IIFE global
  and the demo in under a second.
- **Result:** **27 KB gzip**, zero runtime dependencies. Dev dependencies: `esbuild`, `typescript`, `@types/node`.

### D-17 "Closed" is decided by the data, not only the local clock (found by the harness)
- The harness example (`examples/harness.test.ts`) first ran with its clock 30 minutes behind the data, the same
  situation as a client whose clock is slow against the exchange. A bar that lost its final to a chaos drop was
  requested for verification. The authoritative answer then looked like a still-forming bar (`t + tf > now`), so
  it was never confirmed, and the request was retried until it gave up.
- **Now:** a history bar is closed if its period has ended by the local clock *or* any later bar exists, in the store
  or in the same batch. Covered by a clock-skew regression test; with the skewed clock, each verify request now
  resolves on its first attempt.

### D-18 Chaos lives in the library (debug only), not only in the demo
- The seeded chaos layer (duplicates, reorders, drops) is core code (`src/core/chaos.ts`, injectable timers). Hosts and
  graders reach it through `createChart(el, { debug: true }).debug.chaos({...})`, and headless harnesses through
  `createChaos` from `leanchart/core`. The demo uses the same API, so what the demo shows is what a harness gets.
- Held-back events are tied to the series *object*, not its id: an event delayed from a removed series never lands
  in a new series that reuses the id.

### D-19 Conformance file for ports
- `fixtures/conformance.json` (37 cases) stores inputs and the exact expected outputs for the reconciler, aggregator,
  time and price scales, ticks, robust autoscale, hysteresis, and a full frame's drawing commands. A Dart port runs
  the same file. `test/fixtures.test.ts` recomputes every case, and CI regenerates it and fails on any diff, so the
  file cannot drift.
- Text widths in the scene case use the core's reference approximation (chars × px × 0.58), so a port can match the
  frame byte for byte without a font engine.

---

## Not verified (honest gaps)
- **S3, Safari/WebKit:** run with Playwright's WebKit 27.2 build on Windows (`spikes/webkit-check.mjs`), **13/13 pass**.
  The demo renders; 5,000 bars load; under chaos 20/10/5 the clean replay shows 0 of 4,955 bars differing; destroy ×1000
  is clean; strict CSP has no violations. On a 2× touch context, swipe, vertical pass-through, pinch, long-press and tap
  all work. **Finding:** WebKit has no `devicePixelContentBoxSize`, so the `contentRect × dpr` fallback runs, and its
  backing store matched the CSS size. This is still not Safari on macOS/iOS: real-device input and iOS memory limits are
  unverified.
- **Touch:** verified in Chrome with synthetic touch-type pointer events through the real listeners: horizontal swipe
  pans, vertical swipe is left alone, pinch zooms both ways (63 → 27 → 75 bars visible), long-press shows the crosshair
  with a haptic pulse, the crosshair follows the finger, a tap clears it. Native page scrolling and real-device feel
  (iOS Safari, Android Chrome) are not verified.
- **Frame pacing:** Chrome was occluded during automated runs (rAF throttled to about 2/s), so S1/S2 use synchronous timed
  frames that measure CPU-side cost, not compositor time.
- **Binance in the demo:** the stream analysis (S4) used a recording. The live Binance option in the demo depends on
  network access to `data-stream.binance.vision`.
- **CI:** `.github/workflows/ci.yml` (typecheck, the DOM-free core gate, tests, build, fixture drift on Node 24 and 26)
  is written but has not run: the project has no remote repository yet. The same steps pass locally (`npm run check`).
- **Tier 2** (Range Inspector, C) and **Tier 3** (price lines, markers, log scale, more calendars) are not built yet.

## Tier 2 (13 Dec 2026)

- **D-20 Range Inspector (C).** The selection is stored as times (first bar open, last bar end), not slots, so it
  survives timeframe switches and prepends (tested both ways). Missing bars are counted on the *base* timeframe,
  so the number is the same at 1m and 1h. A range ending at the forming bar is live and follows new bars. Stats
  are one pure pass (`rangeStats`), so they run headless and are in the conformance fixtures. The panel always
  reports true extremes and says when Robust Autoscale clips them. Rejected: drawing the panel in the DOM (it would
  put series data in the DOM, §13). On narrow plots the panel sits over the volume zone, so some bars are covered.
- **D-21 Session calendars.** `sessionCalendar()` uses Intl for IANA zones (DST tested); closed hours are neither
  slots nor gaps. Presets: `fx-24x5`, `us-equities`. Holidays are Tier 3. Known limit: the "closed" rule still
  uses t + tf, so a short last bar (NYSE 15:30 1h) is treated as closed 30 minutes late.
- **D-22 Real-feed replay in CI.** `test/replay.test.ts` replays the recorded Binance stream clean and under seeded
  chaos plus the recorded disconnect; settled bars must match, and every exchange-final minute must match exactly.
- **D-23 Pixel diffs.** `test/pixel/run-pixel.mjs`: 5 scenes × 1×/2× × WebKit/Chrome, goldens per OS (fonts
  differ). Only win32 goldens are committed; the first Linux CI run writes its own goldens as an artifact.
