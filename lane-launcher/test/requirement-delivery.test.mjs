import test from 'node:test';
import assert from 'node:assert/strict';
import {parsePublication} from '../requirement-state.mjs';
import '../test-support/requirement-dependencies.cases.mjs';

test('requirement publication evidence needs one exact SHA and target', () => {
  const sha = 'a'.repeat(40);
  assert.deepEqual(parsePublication(`Landed SHA: ${sha}\nTarget: req/example\n`),
    {sha, target: 'req/example', kind: 'landed', verified: false});
  assert.equal(parsePublication(`Landed SHA: ${sha}\nTarget: req/example\n`, sha).sha, sha);
  assert.equal(parsePublication(`Landed SHA: ${sha}\nTarget: req/example\n`, null).sha, sha);
  assert.throws(() => parsePublication(`Landed SHA: ${sha}\nTarget: req/example\n`, 'b'.repeat(40)), /Task commit differs/);
  for (const evidence of ['Landed SHA: abc\nTarget: develop',
    `Landed SHA: ${sha}\nVerified existing SHA: ${sha}\nTarget: develop`,
    `Landed SHA: ${sha}\nTarget: develop\nTarget: other`,
    `Landed SHA: ${sha}\nTarget: refs/heads/main`]) assert.throws(() => parsePublication(evidence));
});
