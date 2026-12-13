// Spike S3 (substitute): the Tier 1 browser proofs in WebKit, the engine behind Safari, via Playwright.
// This is Playwright's WebKit build on Windows, not Safari on macOS/iOS. Run with the demo server up:
//   node demo/server.mjs   then   node spikes/webkit-check.mjs
import { webkit } from 'playwright';
import { mkdirSync } from 'node:fs';

const BASE = 'http://localhost:5173';
const OUT = new URL('./webkit/', import.meta.url);
mkdirSync(OUT, { recursive: true });
const shot = (p, name) => p.screenshot({ path: new URL(name, OUT).pathname.replace(/^\/([A-Za-z]:)/, '$1') });
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`); };

const browser = await webkit.launch();
console.log(`WebKit ${browser.version()}`);

// ---------------------------------------------------------------- desktop: demo proofs
{
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(`${BASE}/demo/?source=BTCUSD`);
  await page.waitForFunction(() => /history: \d+ bars/.test(document.getElementById('log').innerText), null, { timeout: 15000 });
  await page.waitForTimeout(1500);

  const pixels = await page.evaluate(() => {
    const c = document.querySelector('#chart canvas');
    const g = c.getContext('2d'), d = g.getImageData(0, 0, c.width, c.height).data;
    const colours = new Set();
    for (let i = 0; i < d.length; i += 4 * 97) colours.add((d[i] << 16) | (d[i + 1] << 8) | d[i + 2]);
    return { w: c.width, h: c.height, colours: colours.size };
  });
  check('demo renders candles (canvas has content)', pixels.colours > 20, `${pixels.w}x${pixels.h}, ${pixels.colours} distinct colours sampled`);
  const bars = await page.evaluate(() => [...document.querySelectorAll('#hud div')].find((d) => d.children[0]?.textContent === 'bars stored')?.children[1]?.textContent);
  check('5,000 bars of history loaded', Number(bars?.replace(/,/g, '')) >= 4900, `${bars} stored`);
  await shot(page, 'demo.png');

  // crosshair with a real mouse
  await page.mouse.move(500, 300); await page.waitForTimeout(300);
  await page.mouse.move(520, 310); await page.waitForTimeout(300);
  await shot(page, 'crosshair.png');

  // chaos preset (20/10/5) for 20 s, then the clean replay comparison
  await page.click('#tab-chaos'); await page.click('#preset');
  await page.waitForTimeout(20000);
  await page.click('#tab-proofs'); await page.click('#replay-btn');
  const replay = await page.textContent('#replay');
  check('clean replay under chaos 20/10/5', /: 0 of/.test(replay), replay.trim());

  // device-pixel exact resize (ResizeObserver devicePixelContentBoxSize, or the fallback)
  const support = await page.evaluate(() => typeof ResizeObserverEntry !== 'undefined' && 'devicePixelContentBoxSize' in ResizeObserverEntry.prototype);
  await page.setViewportSize({ width: 1013, height: 777 });
  await page.waitForTimeout(500);
  const size = await page.evaluate(() => {
    const c = document.querySelector('#chart canvas'), r = c.getBoundingClientRect();
    return { css: [r.width, r.height], backing: [c.width, c.height], dpr: devicePixelRatio };
  });
  const exact = Math.abs(size.backing[0] - Math.round(size.css[0] * size.dpr)) <= 1 && Math.abs(size.backing[1] - Math.round(size.css[1] * size.dpr)) <= 1;
  check('canvas backing store follows a resize', exact, `devicePixelContentBoxSize ${support ? 'supported' : 'NOT supported (fallback used)'}; css ${size.css.map((v) => v.toFixed(1))} -> ${size.backing}`);

  // destroy x1000
  await page.click('#tab-proofs'); await page.click('#destroy-btn');
  await page.waitForFunction(() => /destroy/.test(document.getElementById('destroy-result').innerText) && !/running/.test(document.getElementById('destroy-result').innerText), null, { timeout: 120000 });
  const destroy = await page.textContent('#destroy-result');
  check('destroy() x1000 leaves nothing behind', destroy.startsWith('✅'), destroy.replace(/\s+/g, ' ').slice(0, 170));

  // timeframe switch + dark theme
  await page.click('[data-tf="1h"]'); await page.click('#theme'); await page.waitForTimeout(1200);
  await shot(page, 'dark-1h.png');
  check('no page errors in the demo', errors.length === 0, errors.slice(0, 3).join(' | '));
  await ctx.close();
}

// ---------------------------------------------------------------- strict CSP + Trusted Types
{
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto(`${BASE}/examples/csp.html`);
  await page.waitForFunction(() => window.cspResult, null, { timeout: 15000 });
  const r = await page.evaluate(() => window.cspResult);
  check('strict CSP: no violations', r.violations.length === 0, r.violations.join(' | '));
  await ctx.close();
}

// ---------------------------------------------------------------- touch: a 2x touch device (iPhone-like viewport)
{
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true });
  const page = await ctx.newPage();
  await page.goto(`${BASE}/examples/vanilla.html`);
  await page.waitForTimeout(2500);
  const t = await page.evaluate(async () => {
    const root = document.getElementById('chart').firstElementChild, r = root.getBoundingClientRect();
    const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
    const fire = (type, id, x, y) => root.dispatchEvent(new PointerEvent(type, { pointerId: id, pointerType: 'touch', isPrimary: id === 1, clientX: r.left + x, clientY: r.top + y, bubbles: true, cancelable: true, button: 0, buttons: type === 'pointerup' ? 0 : 1 }));
    const range = () => JSON.stringify(chart.getVisibleRange());
    const width = () => { const v = chart.getVisibleRange(); return (v.to - v.from) / 60000; };
    const out = { touchAction: getComputedStyle(root).touchAction, dpr: devicePixelRatio, backing: [root.querySelector('canvas').width, Math.round(r.width * devicePixelRatio)] };
    const xs = []; chart.on('crosshair', (e) => xs.push(e.time));
    let a = range(); fire('pointerdown', 1, 100, 150); for (let i = 1; i <= 10; i++) { fire('pointermove', 1, 100 + i * 15, 152); await sleep(16); } fire('pointerup', 1, 250, 152); await sleep(1500);
    out.horizontalPans = a !== range();
    a = range(); fire('pointerdown', 1, 200, 100); for (let i = 1; i <= 10; i++) { fire('pointermove', 1, 201, 100 + i * 15); await sleep(16); } fire('pointerup', 1, 201, 250); await sleep(800);
    out.verticalLeftToPage = a === range();
    chart.scrollToLive(); await sleep(300);
    const w0 = width(); fire('pointerdown', 1, 150, 150); fire('pointerdown', 2, 230, 150); for (let i = 1; i <= 10; i++) { fire('pointermove', 1, 150 - i * 8, 150); fire('pointermove', 2, 230 + i * 8, 150); await sleep(16); } fire('pointerup', 1, 70, 150); fire('pointerup', 2, 310, 150); await sleep(600);
    out.pinch = [w0, width()];
    const n0 = xs.length; fire('pointerdown', 1, 200, 140); await sleep(600); out.longPress = xs.slice(n0).some((x) => x !== null);
    fire('pointerup', 1, 200, 140); fire('pointerdown', 1, 100, 60); fire('pointerup', 1, 100, 60); await sleep(400); out.tapClears = xs[xs.length - 1] === null;
    return out;
  });
  check('touch: touch-action pan-y', t.touchAction === 'pan-y', t.touchAction);
  check('touch: backing store at 2x', Math.abs(t.backing[0] - t.backing[1]) <= 1, `${t.backing[0]} vs ${t.backing[1]}`);
  check('touch: horizontal swipe pans', t.horizontalPans);
  check('touch: vertical swipe left to the page', t.verticalLeftToPage);
  check('touch: pinch zooms', t.pinch[1] < t.pinch[0], `${t.pinch[0]} -> ${t.pinch[1]} bars visible`);
  check('touch: long-press crosshair, tap clears', t.longPress && t.tapClears);
  await shot(page, 'phone.png');
  // a real Playwright touch tap must not throw or select text
  await page.touchscreen.tap(200, 200);
  await ctx.close();
}

await browser.close();
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed in WebKit`);
process.exit(failed.length ? 1 : 0);
