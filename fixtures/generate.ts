// Writes fixtures/conformance.json from the reference implementation.  Run: npm run fixtures
import { writeFileSync } from 'node:fs';
import { compute, stringify } from './conformance.ts';

const out = new URL('./conformance.json', import.meta.url);
const data = compute();
writeFileSync(out, stringify(data) + '\n');
const n = data.reconciler.length + data.aggregator.length + data.timeScale.length + data.ticks.length + data.robust.length + data.settle.length + data.scene.length;
console.log(`wrote ${n} cases to fixtures/conformance.json`);
