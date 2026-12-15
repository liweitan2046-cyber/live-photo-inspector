import assert from 'node:assert/strict';
import test from 'node:test';
import { verifySamples } from '../scripts/verify-samples.mjs';

test('public test samples: 7/7 verified through the CLI', () => {
  const { results, failures, total } = verifySamples();
  assert.equal(total, 7);
  assert.equal(results.length, 7);
  assert.deepEqual(
    failures,
    [],
    failures.map((f) => `${f.file}: ${f.message}`).join('\n'),
  );
});
