// Build: esbuild only. ESM + IIFE (global LeanChart) library bundles and the demo app.
import { build } from 'esbuild';
import { readFileSync, statSync } from 'node:fs';
import { gzipSync } from 'node:zlib';

const common = { bundle: true, target: 'es2020', sourcemap: true, logLevel: 'warning', legalComments: 'none' };
await Promise.all([
  build({ ...common, entryPoints: ['src/index.ts'], format: 'esm', outfile: 'dist/leanchart.esm.js' }),
  build({ ...common, entryPoints: ['src/index.ts'], format: 'esm', minify: true, outfile: 'dist/leanchart.esm.min.js' }),
  build({ ...common, entryPoints: ['src/index.ts'], format: 'iife', globalName: 'LeanChart', minify: true, outfile: 'dist/leanchart.iife.min.js' }),
  build({ ...common, entryPoints: ['src/core/index.ts'], format: 'esm', outfile: 'dist/leanchart-core.esm.js' }),
  build({ ...common, entryPoints: ['demo/app.ts'], format: 'esm', outfile: 'dist/demo.js' }),
  build({ ...common, entryPoints: ['spikes/bench.ts'], format: 'esm', outfile: 'dist/bench.js' }),
]);
for (const f of ['dist/leanchart.esm.min.js', 'dist/leanchart.iife.min.js', 'dist/leanchart-core.esm.js']) {
  const raw = statSync(f).size, gz = gzipSync(readFileSync(f)).length;
  console.log(`${f}  ${(raw / 1024).toFixed(1)} KB  (${(gz / 1024).toFixed(1)} KB gzip)`);
}
