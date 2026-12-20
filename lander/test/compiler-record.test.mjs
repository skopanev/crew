import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {execFileSync} from 'node:child_process';
import {candidate} from '../git.mjs';
import {runGate} from '../gate-runner.mjs';
import {confirmedCompiler} from '../../lane/bin/compiler-record.mjs';

const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'compiler-')));
  const checkout = path.join(root, 'sample');
  const previous = process.env.PLANNING_JOPPA_CONFIG;
  process.env.PLANNING_JOPPA_CONFIG = path.join(root, 'config.json');
  fs.writeFileSync(process.env.PLANNING_JOPPA_CONFIG, JSON.stringify({history_folder: path.join(root, 'history')}));
  t.after(() => {
    if (previous === undefined) delete process.env.PLANNING_JOPPA_CONFIG;
    else process.env.PLANNING_JOPPA_CONFIG = previous;
    fs.rmSync(root, {recursive: true, force: true});
  });
  fs.mkdirSync(checkout);
  const git = (...args) => execFileSync('git', args, {cwd: checkout, encoding: 'utf8'}).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Example');
  git('config', 'user.email', 'example@users.noreply.github.com');
  git('commit', '-qm', 'Base', '--allow-empty');
  const base = git('rev-parse', 'HEAD');
  const heads = ['left', 'right'].map(branch => {
    git('switch', '-qc', branch, base);
    fs.writeFileSync(path.join(checkout, branch), 'example');
    git('add', branch);
    git('commit', '-qm', branch);
    return {branch, head: git('rev-parse', 'HEAD'), address: 'task:' + branch};
  });
  git('switch', '-q', '--detach', base);
  const repo = {path: checkout, gateTimeoutSeconds: 30, gateTimeouts: [10], gateResourceIndex: 0,
    gateCommands: [], redCandidateCache: path.join(root, 'red.json'),
    testReport: {format: 'junit', identity: '{name}', path: 'results.xml'}};
  const state = {checkout, base, failed: {}};
  const script = path.join(root, 'command.mjs');
  fs.writeFileSync(script, `import fs from 'node:fs';
const e = process.env, mode = process.argv[2], exists = fs.existsSync;
const diagnostic = 'right(1,2): error TS1234: incompatible argument';
if (mode === 'fast' && !(exists('right') && exists('left')) || mode === 'single' && !exists('right')) process.exit(0);
if (mode === 'resource') fs.writeFileSync(e.CREW_GATE_RESOURCE_FILE, JSON.stringify({acquired_at_ms: Date.now()}));
const proof = {schema: 1, step: 'compile', candidate: e.CREW_COMPILER_CANDIDATE, base: e.CREW_COMPILER_BASE,
  tree: e.CREW_COMPILER_TREE, diagnostics: [diagnostic], exitCode: 2};
if (mode === 'stale') proof.tree = '0'.repeat(40);
if (mode === 'changed') fs.writeFileSync('unexpected', 'file');
if (mode !== 'text') fs.writeFileSync(e.CREW_COMPILER_FAILURE_FILE, JSON.stringify(proof));
if (mode !== 'missing') console.log(diagnostic);
process.exit(mode === 'cancel' ? 125 : mode === 'one' ? 1 : 2);`);
  const command = mode => 'node "' + script + '" ' + mode;
  repo.gateCommands = [command('early')];
  return {root, state, repo, heads, command, git};
}

test('a compiler exit before or after allocation can only produce a failed receipt', t => {
  const {root, state, repo, command, git} = fixture(t);
  const pin = {tree: git('rev-parse', 'HEAD^{tree}'), commit: state.base};
  const run = mode => {
    const folder = fs.mkdtempSync(path.join(root, 'check-'));
    const log = fs.openSync(path.join(folder, 'output.log'), 'w');
    repo.gateCommands = [command(mode)];
    try { return runGate(state, repo, folder, log, repo.gateCommands, {}, pin); }
    finally { fs.closeSync(log); }
  };
  for (const mode of ['early', 'resource', 'one']) {
    const result = run(mode);
    const receipt = read(result.receipt);
    assert.equal(result.passed, false);
    assert.equal(receipt.passed, false);
    assert.equal(receipt.execution_finished, true);
    assert.ok(!receipt.test_report.sha256 && !receipt.test_report.results);
    assert.equal(result.compilerFailure.code, 'BUILD_FAILED');
    assert.equal(Boolean(receipt.checks[0].resource), mode === 'resource');
    fs.appendFileSync(receipt.checks[0].log, 'changed');
    assert.throws(() => confirmedCompiler(result.receipt, receipt, state.base), /diagnostics/);
  }
  for (const mode of ['text', 'stale', 'missing', 'cancel', 'changed']) {
    const result = run(mode);
    assert.equal(result.infrastructure, 'GATE_INTERRUPTED', mode);
    assert.equal(result.compilerFailure, undefined);
    assert.equal(result.passed, false);
  }
});

test('a two-branch failure stays unassigned and cannot start another full gate', t => {
  const {root, state, repo, heads, command} = fixture(t);
  repo.compilerCheckCommand = command('fast');
  const result = candidate(state, repo, heads, root);
  assert.equal(result.pending, 'BUILD_FAILED');
  assert.deepEqual(result.failed, {});
  assert.equal(result.checked.compilerFailure.attribution, 'unresolved');
  assert.equal(state.fullCheckCount, 1);
  assert.ok(state.compilerChecks[0].samples.length >= 2);
  const again = candidate({checkout: state.checkout, base: state.base}, repo, heads, root);
  assert.equal(again.pending, 'BUILD_FAILED');
  assert.match(again.checked.skipped, /same candidate/);
});

test('an isolated branch must reproduce the diagnostic after a green base', t => {
  const {root, state, repo, heads, command} = fixture(t);
  repo.compilerCheckCommand = command('single');
  const result = candidate(state, repo, [heads[1]], root);
  assert.equal(result.failed['task:right'], 'BRANCH_GATE_FAIL');
  assert.equal(state.fullCheckCount, 1);
  assert.equal(state.compilerChecks[0].samples.length, 2);
  assert.equal(state.compilerChecks[0].samples[0].passed, true);
});
