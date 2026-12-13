// Range Inspector in a real engine (WebKit via Playwright): Shift+drag, timeframe switch, keyboard M,
// the '?' sheet, and the phone flow (long-press -> 'Measure from here' -> tap). Demo server must be up.
import { webkit } from 'playwright';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
const OUT = fileURLToPath(new URL('./webkit/', import.meta.url));
mkdirSync(OUT, { recursive: true });
const results = [];
const check = (n, ok, d = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? `  (${d})` : ''}`); };
const b = await webkit.launch();

{ // desktop demo
  const ctx = await b.newContext({ viewport: { width: 1400, height: 900 } });
  const p = await ctx.newPage();
  const errs = []; p.on('pageerror', (e) => errs.push(String(e)));
  await p.goto('http://localhost:5173/demo/?source=BTCUSD');
  await p.waitForFunction(() => /history: \d+ bars/.test(document.getElementById('log').innerText), null, { timeout: 15000 });
  await p.waitForTimeout(800);
  const box = await p.locator('#chart canvas').first().boundingBox();
  const y = box.y + box.height * 0.45;
  await p.keyboard.down('Shift');
  await p.mouse.move(box.x + box.width * 0.35, y); await p.mouse.down();
  for (let i = 1; i <= 10; i++) await p.mouse.move(box.x + box.width * (0.35 + i * 0.025), y);
  await p.mouse.up(); await p.keyboard.up('Shift');
  await p.waitForTimeout(400);
  const logged = await p.evaluate(() => [...document.querySelectorAll('#log *')].map((e) => e.textContent).find((t) => /^.*range .* bars/.test(t ?? '')) ?? '');
  check('Shift+drag measures and emits rangeSelect', /range .* bars/.test(logged), logged.trim().slice(0, 120));
  await p.screenshot({ path: OUT + 'inspector-1m.png' });
  await p.click('[data-tf="5m"]'); await p.waitForTimeout(700);
  await p.screenshot({ path: OUT + 'inspector-5m.png' });
  await p.click('[data-tf="1m"]'); await p.waitForTimeout(400);
  await p.evaluate(() => document.querySelector('#chart > div').focus());
  await p.keyboard.press('?'); await p.waitForTimeout(300);
  await p.screenshot({ path: OUT + 'shortcuts.png' });
  await p.keyboard.press('Escape');
  await p.keyboard.press('Escape');            // clears the selection
  await p.keyboard.press('m');
  for (let i = 0; i < 8; i++) await p.keyboard.press('ArrowLeft');
  await p.keyboard.press('m');
  await p.waitForTimeout(300);
  const spoken = await p.evaluate(() => document.querySelector('[aria-live]')?.textContent ?? '');
  check('keyboard M + arrows announces the range', /Range of 9 bars/.test(spoken), spoken.slice(0, 110));
  check('no page errors', errs.length === 0, errs.join(' | '));
  await ctx.close();
}
{ // phone
  const ctx = await b.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true });
  const p = await ctx.newPage();
  await p.goto('http://localhost:5173/examples/vanilla.html');
  await p.waitForTimeout(2500);
  const r = await p.evaluate(async () => {
    const root = document.getElementById('chart').firstElementChild, rc = root.getBoundingClientRect();
    const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
    const fire = (type, x, y) => root.dispatchEvent(new PointerEvent(type, { pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: rc.left + x, clientY: rc.top + y, bubbles: true, cancelable: true, buttons: type === 'pointerup' ? 0 : 1 }));
    let sel = null; chart.on('rangeSelect', (s) => { sel = s; });
    fire('pointerdown', 250, 300); await sleep(600); fire('pointerup', 250, 300); await sleep(200);  // long-press
    return { root: [rc.width, rc.height], sel, tapChip: async () => {} , ok: true, selAfter: sel };
  });
  await p.screenshot({ path: OUT + 'phone-chip.png' });
  // tap the chip: it sits 48 px + 32 px above the finger, centred on it
  const rc = await p.locator('#chart > div').boundingBox();
  await p.evaluate(async ([x, y]) => {
    const root = document.getElementById('chart').firstElementChild, rc = root.getBoundingClientRect();
    const fire = (type) => root.dispatchEvent(new PointerEvent(type, { pointerId: 2, pointerType: 'touch', isPrimary: true, clientX: rc.left + x, clientY: rc.top + y, bubbles: true, cancelable: true }));
    fire('pointerdown'); fire('pointerup');
  }, [250, 300 - 48 - 16]);
  await p.waitForTimeout(200);
  const sel = await p.evaluate(async () => {
    const root = document.getElementById('chart').firstElementChild, rc = root.getBoundingClientRect();
    const fire = (type, x) => root.dispatchEvent(new PointerEvent(type, { pointerId: 3, pointerType: 'touch', isPrimary: true, clientX: rc.left + x, clientY: rc.top + 300, bubbles: true, cancelable: true }));
    fire('pointerdown', 120); fire('pointerup', 120);
    await new Promise((r) => setTimeout(r, 200));
    const s = chart.getMeasure();
    return s && { bars: s.bars, quality: s.quality };
  });
  check('phone: long-press, chip, tap selects a range', !!sel && sel.bars > 5, JSON.stringify(sel) + ' ' + JSON.stringify(r.root));
  await p.screenshot({ path: OUT + 'phone-measured.png' });
  await ctx.close();
}
await b.close();
console.log(`${results.filter(Boolean).length}/${results.length} passed`);
process.exit(results.every(Boolean) ? 0 : 1);
