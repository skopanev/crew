// Offline synthetic tests for Lander repeat refusal, cross-process engine tag parity, and gateHold separation.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {execFileSync, spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {candidatePolicy, priorBuildRefusal} from '../lander/candidate-policy.mjs';
import {isolateCompiler} from '../lander/compiler-isolation.mjs';
import {guardedCandidate} from '../lander/interrupted-gate.mjs';
import {beforeClaim} from '../planning-joppa/refused-batch.mjs';

const engineRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'repeat-refusal-')));
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
Object.assign(env, {GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1'});
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Example', '-c', 'core.hooksPath=/dev/null',
  '-c', 'user.email=example@users.noreply.github.com', ...args], {cwd, env, encoding: 'utf8'}).trim();
const sha = n => '0'.repeat(24) + String(n).padStart(16, '0');
const sha256 = value => createHash('sha256').update(value).digest('hex');

try {
  const origin = path.join(root, 'origin.git'), checkout = path.join(root, 'repo');
  fs.mkdirSync(origin, {recursive: true});
  fs.mkdirSync(checkout, {recursive: true});
  git(origin, 'init', '--bare', '-q', '-b', 'main');
  git(checkout, 'init', '-q', '-b', 'main');
  git(checkout, 'remote', 'add', 'origin', origin);
  fs.writeFileSync(path.join(checkout, 'a.txt'), 'v1\n');
  git(checkout, 'add', 'a.txt');
  git(checkout, 'commit', '-qm', 'base');
  git(checkout, 'push', '-q', 'origin', 'main');
  const base1 = git(checkout, 'rev-parse', 'HEAD');

  const cache = path.join(root, 'red-candidates.json');
  const repo = {id: 'sample', path: checkout, targetBranch: 'main', gateCommands: ['echo test'], redCandidateCache: cache};
  const makeItem = (id, head) => ({address: `task:${id}`, revision: 1,
    document: {data: {repository: 'sample', commit: head, delivery: {branch: `b-${id}`, head, target: 'main'}}}});
  const makeHead = (id, head) => ({address: `task:${id}`, branch: `b-${id}`, head});
  const config = {batch: {by: 'data.repository', unit_field: 'data.delivery.branch', size: 2, min_size: 2}, repositories: [repo]};
  const asyncOf = rows => (async function* () { for (const row of rows) yield row; })();

  // 1. Repo with redCandidateCache (and no stopAfterReproduction) refuses exact and superset repeats; clean batch without broken head passes.
  const h1 = sha(1), h2 = sha(2), h3 = sha(3), h4 = sha(4);
  const pairHeads = [makeHead('a', h1), makeHead('b', h2)];
  const pairItems = [makeItem('a', h1), makeItem('b', h2)];
  let calls = 0;
  const r1 = candidatePolicy({base: base1}, repo, pairHeads, () => {
    calls++;
    return {accepted: [], failed: {}, deferred: [], pending: 'CANDIDATE_NOT_GREEN', checked: {passed: false}};
  });
  assert.equal(r1.pending, 'CANDIDATE_NOT_GREEN');
  assert.equal(calls, 1);
  assert.equal(await priorBuildRefusal(repo)?.([h1, h2]), 'CANDIDATE_NOT_GREEN');
  assert.deepEqual(await beforeClaim(config, pairItems, pairItems[0], new Set(), asyncOf([])), {pending: 'CANDIDATE_NOT_GREEN'});
  const r1Repeat = candidatePolicy({base: base1}, repo, pairHeads, () => { calls++; return {accepted: [], failed: {}}; });
  assert.equal(r1Repeat.pending, 'CANDIDATE_NOT_GREEN');
  assert.ok(r1Repeat.checked.skipped);
  assert.equal(calls, 1);

  const superItems = [...pairItems, makeItem('c', h3), makeItem('d', h4)];
  const superConfig = {...config, batch: {...config.batch, size: 4, min_size: 2}};
  assert.deepEqual(await beforeClaim(superConfig, superItems, superItems[0], new Set(), asyncOf([])), {pending: 'CANDIDATE_NOT_GREEN'});
  // Clean batch omitting h1 (e.g. broken branch removed) is NOT blocked.
  const withoutBroken = [makeItem('b', h2), makeItem('c', h3), makeItem('d', h4)];
  assert.equal((await beforeClaim(superConfig, withoutBroken, withoutBroken[0], new Set(), asyncOf([]))).length, 3);
  const fixedItems = [makeItem('a', sha(99)), makeItem('b', h2), makeItem('c', h3), makeItem('d', h4)];
  assert.equal((await beforeClaim(superConfig, fixedItems, fixedItems[0], new Set(), asyncOf([]))).length, 4);
  assert.equal(Boolean(await priorBuildRefusal(repo, undefined, async () => sha(500))?.([h1, h2, h3, h4])), false);
  assert.equal(Boolean(await priorBuildRefusal({...repo, gateCommands: ['echo test2']})?.([h1, h2])), false);

  // 2. Cross-process engine tag parity: child writes GATE_TIMEOUT with CREW_ENGINE_VERSION set; parent without it still refuses.
  fs.rmSync(cache, {force: true});
  const childScript = `import {candidatePolicy} from ${JSON.stringify(path.join(engineRoot, 'lander/candidate-policy.mjs'))};
const repo = ${JSON.stringify(repo)}, heads = ${JSON.stringify(pairHeads)};
candidatePolicy({base: ${JSON.stringify(base1)}}, repo, heads, () => ({accepted: [], failed: {}, deferred: [], pending: 'GATE_TIMEOUT', checked: {passed: false}}));`;
  const child = spawnSync(process.execPath, ['-e', childScript], {env: {...env, CREW_ENGINE_VERSION: 'child-only-env'}, encoding: 'utf8'});
  assert.equal(child.status, 0, child.stderr);
  delete process.env.CREW_ENGINE_VERSION;
  assert.equal(await priorBuildRefusal(repo)?.([h1, h2]), 'GATE_TIMEOUT');
  assert.deepEqual(await beforeClaim(superConfig, superItems, superItems[0], new Set(), asyncOf([])), {pending: 'GATE_TIMEOUT'});
  // Different saved engine hash (simulating engine update) clears infra refusal immediately.
  const mutated = JSON.parse(fs.readFileSync(cache, 'utf8'));
  const origEngine = Object.values(mutated)[0].engine;
  for (const row of Object.values(mutated)) row.engine = '0000000000000000';
  fs.writeFileSync(cache, JSON.stringify(mutated));
  assert.equal(Boolean(await priorBuildRefusal(repo)?.([h1, h2, h3, h4])), false);
  // Restoring engine hash re-enables; infraRefusalSeconds=0 or expired TTL clears it.
  for (const row of Object.values(mutated)) row.engine = origEngine;
  fs.writeFileSync(cache, JSON.stringify(mutated));
  assert.equal(await priorBuildRefusal(repo)?.([h1, h2]), 'GATE_TIMEOUT');
  assert.equal(Boolean(await priorBuildRefusal({...repo, infraRefusalSeconds: 0})?.([h1, h2])), false);
  for (const row of Object.values(mutated)) row.at = new Date(Date.now() - 10_000).toISOString();
  fs.writeFileSync(cache, JSON.stringify(mutated));
  assert.equal(Boolean(await priorBuildRefusal({...repo, infraRefusalSeconds: 5})?.([h1, h2])), false);

  // 3. GATE_BUDGET_LOW is NEVER cached and never blocks exact or superset batches on fresh budget.
  fs.rmSync(cache, {force: true});
  const rBudget = candidatePolicy({base: base1}, repo, pairHeads, () => ({accepted: [], failed: {}, deferred: [],
    pending: 'GATE_BUDGET_LOW', checked: {passed: false, infrastructure: 'GATE_BUDGET_LOW'}}));
  assert.equal(rBudget.pending, 'GATE_BUDGET_LOW');
  assert.equal(fs.existsSync(cache), false);
  assert.equal((await beforeClaim(superConfig, superItems, superItems[0], new Set(), asyncOf([]))).length, 4);

  // 4. Interrupted typed compiler isolation returns GATE_INTERRUPTED (not BUILD_FAILED), blames no branch, blocks superset.
  const gateDir = path.join(root, 'checks', 'g1'), compileDir = path.join(gateDir, 'compile-1');
  fs.mkdirSync(compileDir, {recursive: true});
  const diag = 'file.ts(1,1): error TS2459', logFile = path.join(gateDir, '1.log'), failFile = path.join(compileDir, 'failure.json');
  fs.writeFileSync(logFile, diag + '\n');
  const proofDoc = {schema: 1, base: base1, candidate: sha(10), tree: sha(11), step: 'typecheck', exitCode: 1, diagnostics: [diag]};
  fs.writeFileSync(failFile, JSON.stringify(proofDoc));
  const proofObj = {file: failFile, sha256: sha256(fs.readFileSync(failFile)), step: 'typecheck', exitCode: 1,
    candidate: sha(10), tree: sha(11), base: base1, diagnostics: [diag]};
  const receiptFile = path.join(gateDir, 'receipt.json');
  fs.writeFileSync(receiptFile, JSON.stringify({execution_finished: true, interrupted: false, base: sha(10), tree: sha(11),
    passed: false, unchanged: true, commands: ['typecheck'], compiler_failure: proofObj,
    checks: [{command: 'typecheck', exit_code: 1, timed_out: false, stdout_matches: true, started_at: 1,
      log: logFile, sha256: sha256(fs.readFileSync(logFile))}]}));
  const baseReceipt = path.join(root, 'base-receipt.json');
  fs.writeFileSync(baseReceipt, JSON.stringify({execution_finished: true, interrupted: false, base: base1, unchanged: true,
    passed: true, checks: [{command: 'typecheck', exit_code: 0, timed_out: false, stdout_matches: true}]}));
  let probeIdx = 0;
  const checked = {passed: false, commit: sha(10), receipt: receiptFile,
    compilerFailure: {code: 'BUILD_FAILED', proof: proofObj, heads: [h1, h2]}};
  const iso = isolateCompiler({base: base1, checkout}, {...repo, compilerCheckCommand: 'typecheck'}, pairHeads, root, checked, {
    branchUnits: list => list.map(item => [item]), merge: () => ({}), read: file => JSON.parse(fs.readFileSync(file, 'utf8')),
    git: () => (probeIdx === 0 ? base1 : sha(12)),
    runGate: () => (probeIdx++ === 0 ? {passed: true, receipt: baseReceipt}
      : {passed: false, infrastructure: 'GATE_INTERRUPTED', error: 'Gate exited 125'}),
  });
  assert.equal(iso.pending, 'GATE_INTERRUPTED');
  assert.equal(iso.unit, undefined);
  const rInfra = candidatePolicy({base: base1}, repo, pairHeads, () => ({accepted: [], failed: {}, deferred: [], pending: iso.pending, checked}));
  assert.deepEqual(rInfra.failed, {});
  assert.deepEqual(await beforeClaim(superConfig, superItems, superItems[0], new Set(), asyncOf([])), {pending: 'GATE_INTERRUPTED'});

  // 5. Existing gateHold (interruptedGateGuard) stays separate from redCandidateCache TTL and persists across base change and infraRefusalSeconds=0.
  fs.rmSync(cache, {force: true});
  const guardDir = path.join(root, 'guard');
  fs.mkdirSync(guardDir, {recursive: true});
  const guardedRepo = {...repo, infraRefusalSeconds: 0, interruptedGateGuard: {version: '1', folder: guardDir}};
  const guardState = {fullCheckCount: 1, fullCheckHistory: [{attempt: 'a1', preflight: false, infrastructure: 'GATE_INTERRUPTED', passed: false}]};
  guardedCandidate(guardState, guardedRepo, pairItems, 'run-hold-1', () => ({accepted: [], deferred: [], failed: {},
    pending: 'GATE_INTERRUPTED', checked: {passed: false, attempt: 'a1', infrastructure: 'GATE_INTERRUPTED'}}));
  assert.equal(await priorBuildRefusal(guardedRepo, undefined, async () => sha(777))?.([h1, h2]), 'GATE_INTERRUPTED run-hold-1');

  // 6. GATE_INCOMPLETE replaces a branch ONLY on a new batch, NEVER on a continuation; proven guilty branch is not cached as repeat refusal.
  candidatePolicy({base: base1}, repo, pairHeads, () => ({accepted: [], failed: {}, deferred: [], pending: 'GATE_INCOMPLETE', checked: {passed: false}}));
  const swapped = await beforeClaim(config, pairItems, pairItems[0], new Set(), asyncOf([[makeItem('c', h3)]]), null);
  assert.deepEqual(swapped.map(i => i.address), ['task:a', 'task:c']);
  assert.deepEqual(await beforeClaim(config, pairItems, pairItems[0], new Set(), asyncOf([[makeItem('c', h3)]]), {items: pairHeads}),
    {pending: 'GATE_INCOMPLETE'});

  fs.rmSync(cache, {force: true});
  candidatePolicy({base: base1}, repo, pairHeads, () => ({accepted: [], failed: {'task:a': 'BRANCH_GATE_FAIL'},
    deferred: [], pending: 'TASK_REJECTED', checked: {passed: false}}));
  assert.equal(fs.existsSync(cache), false);

  // 7. Legacy BUILD_FAILED cache entry (only compilerFailure.heads and proof.base) still blocks superset on same base.
  const legacyKey = sha256(JSON.stringify([base1, [h1, h2].toSorted(), repo]));
  const legacyBuildKey = sha256(JSON.stringify(['compiler-isolation-v1', repo, [h1, h2].toSorted()]));
  fs.writeFileSync(cache, JSON.stringify({[legacyKey]: {code: 'BUILD_FAILED', at: new Date().toISOString(),
    buildKey: legacyBuildKey, compilerFailure: {proof: {base: base1}, heads: [h1, h2]}}}));
  assert.equal(await priorBuildRefusal(repo)?.([h1, h2, h3, h4]), 'BUILD_FAILED');

  console.log('PASS repeat-refusal (exact, superset, clean-subset, cross-process engine tag, no GATE_BUDGET_LOW, gateHold separation, continuation guard, legacy entry)');
} finally {
  fs.rmSync(root, {recursive: true, force: true});
}
