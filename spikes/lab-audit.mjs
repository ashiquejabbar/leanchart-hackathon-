// Walks every test-lab control like a reviewer would and prints what the page shows after each step.
// Usage: node spikes/lab-audit.mjs [sourceKey]   (needs the demo server on :5173)
import { chromium } from 'playwright';

const src = process.argv[2] ?? '';
const b = await chromium.launch({ channel: 'chrome' });
const p = await b.newPage({ viewport: { width: 1440, height: 1000 } });
const errs = []; p.on('pageerror', (e) => errs.push(e.message));
await p.goto(`http://localhost:5173/demo/${src ? '?source=' + encodeURIComponent(src) : ''}`);
await p.waitForFunction(() => /history: \d+ bars/.test(document.getElementById('log').innerText), null, { timeout: 30000 });

let seen = 0;
const state = async (step) => {
  const s = await p.evaluate(() => {
    const lines = document.getElementById('log').innerText.split('\n');
    const hud = Object.fromEntries([...document.querySelectorAll('#hud div')].map((d) => [d.children[0]?.textContent, d.children[1]?.textContent]));
    const btn = (id) => { const e = document.getElementById(id); return e ? `${e.textContent.trim()}${e.disabled ? ' [disabled]' : ''}` : '-'; };
    return { lines, feed: hud.feed, chaos: hud['chaos dup/reorder/drop'] ?? hud.chaos, gaps: hud['gaps open (bars)'],
      buttons: ['kill', 'history-down', 'badtick', 'correct', 'error-btn', 'burst', 'preset'].map(btn).join(' | '),
      ordering: (document.getElementById('ordering')).disabled ? 'disabled' : 'enabled',
      replay: document.getElementById('replay').innerText, destroy: document.getElementById('destroy-result').innerText };
  });
  const fresh = s.lines.slice(0, Math.max(0, s.lines.length - seen));
  seen = s.lines.length;
  console.log(`\n## ${step}\n  feed=${s.feed} chaos=${s.chaos} gaps=${s.gaps} ordering=${s.ordering}\n  buttons: ${s.buttons}`);
  if (s.replay) console.log('  replay: ' + s.replay.replace(/\n/g, ' / '));
  if (s.destroy) console.log('  destroy: ' + s.destroy.replace(/\n/g, ' / '));
  for (const l of fresh.slice(0, 8)) console.log('  log> ' + l);
};
const shot = (n) => p.screenshot({ path: `spikes/ux/lab-${n}.png`, clip: { x: 1060, y: 60, width: 380, height: 940 } });

await state('loaded');
console.log('  tabs:', await p.$$eval('[role=tab]', (ts) => ts.map((t) => t.textContent + (t.getAttribute('aria-selected') === 'true' ? '*' : '')).join(' ')));
await shot('0-loaded');
await p.click('#tab-chaos'); await p.click('#preset'); await p.waitForTimeout(4000); await state('brief preset 20/10/5');
await p.click('#tab-chaos'); await p.click('#burst'); await p.waitForTimeout(500); await state('burst 500 old');
await p.click('#tab-faults'); await p.fill('#kill-secs', '8'); await p.click('#tab-faults'); await p.click('#kill'); await p.waitForTimeout(1500); await state('kill socket 8 s (after 1.5 s)');
await shot('1-killed');
await p.waitForTimeout(10000); await state('kill socket (after 11.5 s)');
await p.click('#tab-faults'); await p.fill('#kill-secs', '60'); await p.click('#tab-faults'); await p.click('#kill'); await p.waitForTimeout(1200); await state('kill 60 s');
await p.click('#tab-faults'); await p.click('#kill'); await p.waitForTimeout(2500); await state('restore early');
await p.click('#tab-faults'); if (await p.isDisabled('#badtick')) console.log('\n## bad tick: disabled on this source'); else { await p.click('#tab-faults'); await p.click('#badtick'); await p.waitForTimeout(2500); await state('bad tick'); }
await p.click('#tab-faults'); if (await p.isDisabled('#correct')) console.log('## correction: disabled on this source'); else { await p.click('#tab-faults'); await p.click('#correct'); await p.waitForTimeout(2500); await state('correction'); }
await p.click('#tab-faults'); await p.click('#error-btn'); await p.waitForTimeout(500); await state('error state');
await p.screenshot({ path: 'spikes/ux/lab-2-error.png', clip: { x: 0, y: 60, width: 1060, height: 700 } });
await p.click('#tab-faults'); await p.click('#history-down'); await p.waitForTimeout(500); await state('history toggle 1');
await shot('3-history');
await p.click('#tab-faults'); await p.click('#history-down'); await p.waitForTimeout(500); await state('history toggle 2');
await p.click('#tab-proofs'); await p.click('#replay-btn'); await p.waitForTimeout(3000); await state('clean replay');
await p.click('#tab-proofs'); await p.click('#destroy-btn'); await p.waitForTimeout(8000); await state('destroy x1000');
await p.click('#tab-faults'); if (await p.isDisabled('#ordering')) console.log('\n## ordering: disabled on this source'); else { await p.click('#tab-faults'); await p.selectOption('#ordering', 'seq'); }
await p.waitForTimeout(3000); await state('ordering -> seq');
console.log('\npage errors:', errs);
await b.close();
