// The committed conformance file must equal what the reference core computes today.
// If this fails after an intentional change, run `npm run fixtures` and review the diff.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { compute, stringify } from '../fixtures/conformance.ts';

test('fixtures/conformance.json matches the reference implementation', () => {
  const onDisk = JSON.parse(readFileSync(new URL('../fixtures/conformance.json', import.meta.url), 'utf8'));
  const now = JSON.parse(stringify(compute()));
  for (const k of Object.keys(now)) assert.deepEqual(onDisk[k], now[k], `section ${k} drifted`);
});

test('reordered + duplicated input gives the same bars as in-order input (from the fixture file)', () => {
  const f = JSON.parse(readFileSync(new URL('../fixtures/conformance.json', import.meta.url), 'utf8'));
  const [inOrder, shuffled] = f.reconciler;
  assert.deepEqual(shuffled.expect.rows, inOrder.expect.rows);
});
