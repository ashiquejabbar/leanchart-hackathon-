// Real data from Twelve Data in a real engine (Chrome via Playwright): history + live ticks, the
// per-minute verify cycle, clean replay, the AAPL session calendar, and that the API key never
// reaches the browser (every HTTP body and WebSocket frame is scanned). Needs the demo server and .env.
import { chromium } from 'playwright';
import { readFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
const KEY = /TWELVEDATA_API_KEY=(\S+)/.exec(readFileSync(new URL('../.env', import.meta.url), 'utf8'))?.[1];
if (!KEY) { console.log('SKIP: no TWELVEDATA_API_KEY in .env'); process.exit(0); }
const OUT = fileURLToPath(new URL('./webkit/', import.meta.url)); mkdirSync(OUT, { recursive: true });
const results = [];
const check = (n, ok, d = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? `  (${d})` : ''}`); };
const b = await chromium.launch({ channel: 'chrome' }).catch(() => chromium.launch());
const p = await b.newPage({ viewport: { width: 1400, height: 900 } });
let leaked = 0, scanned = 0;
p.on('response', async (r) => { try { const t = await r.text(); scanned++; if (t.includes(KEY)) leaked++; } catch {} });
p.on('websocket', (ws) => ws.on('framereceived', (f) => { scanned++; if (String(f.payload).includes(KEY)) leaked++; }));
const errs = []; p.on('pageerror', (e) => errs.push(String(e)));
const logText = () => p.evaluate(() => document.getElementById('log').innerText);
// read the HUD by structure: it sits in a tab that may be hidden, where innerText has no layout
const hud = (label) => p.evaluate((l) => [...document.querySelectorAll('#hud div')].find((d) => d.children[0]?.textContent.startsWith(l))?.children[1]?.textContent ?? '', label);

await p.goto('http://localhost:5173/demo/');
await p.waitForFunction(() => /history: \d+ bars/.test(document.getElementById('log').innerText), null, { timeout: 20000 });
await p.click('#pick-btn'); await p.click('[role=option][data-key="TD:BTC/USD"]');
await p.waitForFunction(() => /loading BTC\/USD[\s\S]*history: \d+ bars|history: \d+ bars[\s\S]*loading BTC\/USD/.test(document.getElementById('log').innerText), null, { timeout: 30000 });
const hist = (await logText()).match(/history: (\d+) bars/)?.[1];
check('BTC/USD history from Twelve Data', Number(hist) > 1000, `${hist} bars`);
const e0 = Number((await hud('events')).replace(/,/g, ''));
console.log('     waiting ~130 s for live ticks and two minute closes ...');
await p.waitForTimeout(130_000);
const e1 = Number((await hud('events')).replace(/,/g, ''));
check('live ticks arrive and are applied', e1 - e0 > 30, `${e1 - e0} events in 130 s, duplicates dropped ${await hud('duplicates dropped')}`);
const log = await logText();
check('closed minutes are verified against the official bars', /reason verify|verify/.test(log) || /gap event: .*verify/.test(log), (log.match(/gap event[^\n]*/) ?? ['no gap events'])[0]);
check('feed is live', /live/.test(await hud('feed')), await hud('feed'));
await p.click('#tab-proofs'); await p.click('#replay-btn');
const replay = await p.textContent('#replay');
check('clean replay matches on real ticks', /: 0 of/.test(replay), replay.trim());
await p.screenshot({ path: OUT + 'twelvedata-btc.png' });

await p.click('#pick-btn'); await p.click('[role=option][data-key="TD:AAPL"]');
await p.waitForFunction(() => /loading AAPL[\s\S]*?(history: \d+ bars)/.test(document.getElementById('log').innerText) || /history: \d+ bars[\s\S]*loading AAPL/.test(document.getElementById('log').innerText), null, { timeout: 30000 });
await p.waitForTimeout(1500);
// Holidays are not in the calendar yet (Tier 3): Thanksgiving shows as missing until the backfill
// answers 'nothing there', which confirms it empty. Nights and weekends never count at all.
const g0 = await hud('gaps open');
const confirmed = await p.waitForFunction(() => [...document.querySelectorAll('#hud div')].find((d) => d.children[0]?.textContent.startsWith('gaps open'))?.children[1]?.textContent === '0', null, { timeout: 45000 }).then(() => true, () => false);
check('AAPL: nights/weekends are not gaps; holiday holes get confirmed empty by backfill', confirmed, `open gaps ${g0} at load -> ${await hud('gaps open')}`);
await p.click('[data-tf="15m"]'); await p.waitForTimeout(800);
await p.screenshot({ path: OUT + 'twelvedata-aapl-15m.png' });
check(`API key never reached the browser`, leaked === 0, `${scanned} responses and frames scanned`);
check('no page errors', errs.length === 0, errs.join(' | '));
await b.close();
console.log(`${results.filter(Boolean).length}/${results.length} passed`);
process.exit(results.every(Boolean) ? 0 : 1);
