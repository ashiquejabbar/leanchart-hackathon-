// Pixel diffs (Tier 2): renders test/pixel/pixel.html scenes in real engines and compares each with
// its golden PNG. Goldens are per engine AND per OS (font rasterizers differ), in test/pixel/golden/.
//   node test/pixel/run-pixel.mjs            compare (a missing golden is written and reported as NEW)
//   node test/pixel/run-pixel.mjs --update   rewrite goldens after an intentional visual change
// Needs the demo server (node demo/server.mjs) and a build (npm run build).
import { chromium, webkit } from 'playwright';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const update = process.argv.includes('--update');
const MAX_CHANGED = 0.002;        // fail when more than 0.2% of pixels differ beyond the tolerance
const BASE = process.env.PIXEL_BASE ?? 'http://localhost:5173';
const dir = (p) => { mkdirSync(p, { recursive: true }); return p; };
const png = (url) => Buffer.from(url.split(',')[1], 'base64');
const engines = [['webkit', () => webkit.launch()], ['chrome', () => chromium.launch({ channel: 'chrome' }).catch(() => chromium.launch())]];
let failed = 0, created = 0, passed = 0;

for (const [name, launch] of engines) {
  let browser;
  try { browser = await launch(); } catch (e) { console.log(`SKIP  ${name}: ${String(e.message).split('\n')[0]}`); continue; }
  for (const dpr of [1, 2]) {
    const ctx = await browser.newContext({ viewport: { width: 700, height: 520 }, deviceScaleFactor: dpr });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto(`${BASE}/test/pixel/pixel.html`);
    const golden = dir(fileURLToPath(new URL(`./golden/${process.platform}-${name}/`, import.meta.url)));
    const out = dir(fileURLToPath(new URL(`./out/${process.platform}-${name}/`, import.meta.url)));
    for (const scene of await page.evaluate(() => window.sceneNames)) {
      const id = `${scene}@${dpr}x`;
      const actual = await page.evaluate((s) => window.renderScene(s), scene);
      const file = golden + id + '.png';
      if (update || !existsSync(file)) { writeFileSync(file, png(actual)); created++; console.log(`${update ? 'UPD ' : 'NEW '}  ${name} ${id}`); continue; }
      const goldenUrl = 'data:image/png;base64,' + readFileSync(file).toString('base64');
      const r = await page.evaluate(([a, g]) => window.comparePng(a, g), [actual, goldenUrl]);
      const ratio = r.sizeMismatch ? 1 : r.changed / r.total;
      if (ratio > MAX_CHANGED) {
        failed++;
        writeFileSync(out + id + '-actual.png', png(actual));
        if (r.diffUrl) writeFileSync(out + id + '-diff.png', png(r.diffUrl));
        console.log(`FAIL  ${name} ${id}: ${r.sizeMismatch ? 'size ' + r.sizeMismatch : `${r.changed} px (${(ratio * 100).toFixed(3)}%) changed`} -> see test/pixel/out/`);
      } else { passed++; console.log(`PASS  ${name} ${id}  (${r.changed} px over tolerance)`); }
    }
    if (errors.length) { failed++; console.log(`FAIL  ${name}: page errors ${errors.join(' | ')}`); }
    await ctx.close();
  }
  await browser.close();
}
console.log(`\n${passed} passed, ${failed} failed, ${created} golden${created === 1 ? '' : 's'} written`);
process.exit(failed ? 1 : 0);
