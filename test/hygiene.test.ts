// Static audit of the library source (§13.1, C30/C12): what the design promises never to do is checked,
// not assumed. Covers src/ only (the demo and examples may use what they like).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = new URL('../src/', import.meta.url);
function files(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? files(p) : p.endsWith('.ts') ? [p] : [];
  });
}
const all = files(ROOT.pathname.replace(/^\/([A-Za-z]:)/, '$1'));
// strip comments so prose that names an API does not count
const code = (p: string) => readFileSync(p, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');

const FORBIDDEN: Array<[RegExp, string]> = [
  [/\binnerHTML\b|\bouterHTML\b|insertAdjacentHTML|document\.write/, 'HTML injection sinks (CSP / Trusted Types)'],
  [/\beval\s*\(|new\s+Function\s*\(|setTimeout\s*\(\s*['"`]/, 'dynamic code (CSP unsafe-eval)'],
  [/\blocalStorage\b|\bsessionStorage\b|\bindexedDB\b|\bcaches\.|document\.cookie/, 'persistence (no data at rest in the browser)'],
  [/\bfetch\s*\(|XMLHttpRequest|new\s+WebSocket|sendBeacon|new\s+EventSource/, 'network calls (the host owns transport, no telemetry)'],
  [/setAttribute\(\s*['"]style['"]|\.style\.cssText\s*=/, 'inline style attributes (CSP style-src)'],
  [/\bdataset\.|setAttribute\(\s*['"]data-/, 'data attributes (no market data in the DOM)'],
  [/\bwindow\.[A-Za-z_$]+\s*=(?!=)|globalThis\.[A-Za-z_$]+\s*=(?!=)/, 'global assignments'],
];

for (const [re, why] of FORBIDDEN) {
  test(`src/ never uses ${why}`, () => {
    const hits = all.filter((p) => re.test(code(p))).map((p) => p.slice(p.indexOf('src')));
    assert.deepEqual(hits, []);
  });
}

test('src/core references no DOM or Node globals (portable to Dart line by line)', () => {
  const core = all.filter((p) => /[\\/]core[\\/]/.test(p));
  const re = /\b(window|document|navigator|HTMLElement|HTMLCanvasElement|requestAnimationFrame|ResizeObserver|process|Buffer|require)\b/;
  const hits = core.filter((p) => re.test(code(p))).map((p) => p.slice(p.indexOf('src')));
  assert.deepEqual(hits, []);
});

test('zero runtime dependencies', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(Object.keys(pkg.dependencies ?? {}).length, 0);
});
