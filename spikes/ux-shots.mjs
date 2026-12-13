// UX review captures (Chrome, 2x): desktop light/dark, crosshair close-up, loading, phone.
import { chromium } from 'playwright';
import { fileURLToPath } from 'node:url';
const OUT = fileURLToPath(new URL('./ux/', import.meta.url));
const src = process.argv[2] ?? 'BTCUSD';
const b = await chromium.launch({ channel: 'chrome' }).catch(() => chromium.launch());
{
  const p = await b.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  const t0 = Date.now();
  await p.goto(`http://localhost:5173/demo/?source=${src}`);
  await p.waitForTimeout(60);
  await p.locator('#chart').screenshot({ path: OUT + 'loading.png' });
  await p.waitForFunction(() => /history: \d+ bars/.test(document.getElementById('log').innerText), null, { timeout: 30000 });
  await p.waitForTimeout(1500);
  await p.screenshot({ path: OUT + 'desktop-light.png' });
  const box = await p.locator('#chart').boundingBox();
  await p.mouse.move(box.x + box.width * 0.62, box.y + box.height * 0.4);
  await p.waitForTimeout(300);
  await p.screenshot({ path: OUT + 'crosshair.png', clip: { x: box.x, y: box.y, width: box.width, height: box.height } });
  await p.click('#theme'); await p.waitForTimeout(500);
  await p.screenshot({ path: OUT + 'desktop-dark.png' });
}
{
  const p = await b.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, hasTouch: true, isMobile: true });
  await p.goto(`http://localhost:5173/demo/?source=${src}`);
  await p.waitForFunction(() => /history: \d+ bars/.test(document.getElementById('log').innerText), null, { timeout: 30000 });
  await p.waitForTimeout(1200);
  await p.screenshot({ path: OUT + 'phone-demo.png' });
  await p.screenshot({ path: OUT + 'phone-demo-full.png', fullPage: true });
}
await b.close();
console.log('ok');
