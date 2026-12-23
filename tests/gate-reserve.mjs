// Offline synthetic tests for gateReserveSeconds and runner-stopped deadline_exceeded vs GATE_INTERRUPTED.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {execute} from '../lane/bin/gate-process.mjs';
import {gateBudget, gateReserve, runGate} from '../lander/gate-runner.mjs';
import {checkClock, checkEnd, credit} from '../lander/check-clock.mjs';
import {candidatePolicy} from '../lander/candidate-policy.mjs';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gate-reserve-')));
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
Object.assign(env, {GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1'});
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Example', '-c', 'core.hooksPath=/dev/null',
  '-c', 'user.email=example@users.noreply.github.com', ...args], {cwd, env, encoding: 'utf8'}).trim();
const sha = n => '0'.repeat(24) + String(n).padStart(16, '0');
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));

try {
  // 1-3: Default reserve, configured gateReserveSeconds, and synthetic 180/240 wait credit cases.
  const baseRepo = {gateCommands: ['step1', 'step2'], gateTimeouts: [5400, 900], prepushTimeoutSeconds: 600};
  assert.equal(gateBudget(baseRepo), 6300_000);
  assert.equal(gateReserve(baseRepo), 6960_000);
  const tunedRepo = {...baseRepo, gateReserveSeconds: 5760};
  assert.equal(gateBudget(tunedRepo), 6300_000);
  assert.equal(gateReserve(tunedRepo), 5760_000);
  assert.equal(gateReserve({...baseRepo, gateReserveSeconds: 9999}), 6960_000);
  const started = 1_700_000_000_000;
  for (const [elapsed, wait] of [[10800 - 5727, 114], [10800 - 5162, 1642]]) {
    const state = checkClock({checkExecutionSeconds: 10800, checkWaitSeconds: 3600}, started, 14400);
    credit(state.clock, [[started + 10_000, started + 10_000 + wait * 1000]]);
    const remaining = checkEnd(state) - (started + elapsed * 1000);
    assert.equal(remaining < gateReserve(baseRepo), true);
    assert.equal(remaining >= gateReserve(tunedRepo), true);
  }

  const checkout = path.join(root, 'repo');
  fs.mkdirSync(checkout, {recursive: true});
  git(checkout, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(checkout, 'f.txt'), 'ok\n');
  git(checkout, 'add', 'f.txt');
  git(checkout, 'commit', '-qm', 'base');
  const base = git(checkout, 'rev-parse', 'HEAD');
  const testReport = {format: 'junit', path: 'results.xml', identity: '{name}'};

  function execGate(cmd, {endMs, capMs, gateTimeout = 30, commandTimeout = 30, cache = null, resource = true}) {
    const attempt = fs.mkdtempSync(path.join(root, 'attempt-'));
    const log = fs.openSync(path.join(attempt, 'output.log'), 'a');
    const now = Date.now();
    const state = {checkout, base, target: 'main',
      clock: {started: now - 10_000, end: now + endMs, cap: now + capMs, waits: [], credit: 0}};
    const repo = {id: 'sample', path: checkout, targetBranch: 'main', gateCommands: [cmd],
      gateTimeouts: [commandTimeout], gateTimeoutSeconds: gateTimeout, testReport,
      ...(resource ? {gateResourceIndex: 0} : {retryFailedFileFirst: true}),
      ...(cache ? {redCandidateCache: cache} : {})};
    try { return {result: runGate(state, repo, attempt, log, repo.gateCommands), repo}; }
    finally { fs.closeSync(log); }
  }

  // Case (a): GATE_DEADLINE_MS expires before spawn -> gates.mjs exits 124 with receipt.deadline_exceeded -> GATE_BUDGET_LOW, no refusal.
  const cacheA = path.join(root, 'red-a.json');
  const a = execGate('echo never', {endMs: 10, capMs: 10, cache: cacheA});
  assert.equal(a.result.passed, false);
  assert.equal(a.result.infrastructure, 'GATE_BUDGET_LOW');
  const aReceipt = read(a.result.receipt);
  assert.equal(aReceipt.deadline_exceeded, true);
  assert.equal(aReceipt.checks.length, 0);
  const polA = candidatePolicy({base}, a.repo, [{address: 'task:a', branch: 'b-a', head: sha(1)}],
    () => ({accepted: [], failed: {}, deferred: [], pending: a.result.infrastructure, checked: a.result}));
  assert.equal(polA.pending, 'GATE_BUDGET_LOW');
  assert.deepEqual(polA.failed, {});
  assert.equal(fs.existsSync(cacheA), false);

  // Case (b): Runner timer stops controlled gate on GATE_DEADLINE_MS -> gates.mjs exits 1 without XML, check.deadline_exceeded -> GATE_BUDGET_LOW, no refusal.
  const cacheB = path.join(root, 'red-b.json');
  const b = execGate('sleep 5', {endMs: 1200, capMs: 1200, cache: cacheB});
  assert.equal(b.result.passed, false);
  assert.equal(b.result.infrastructure, 'GATE_BUDGET_LOW');
  const bReceipt = read(b.result.receipt);
  assert.equal(bReceipt.checks[0].deadline_exceeded, true);
  assert.equal(bReceipt.execution_finished, false);
  assert.equal(bReceipt.test_report?.results, undefined);
  const polB = candidatePolicy({base}, b.repo, [{address: 'task:a', branch: 'b-a', head: sha(1)}],
    () => ({accepted: [], failed: {}, deferred: [], pending: b.result.infrastructure, checked: b.result}));
  assert.equal(polB.pending, 'GATE_BUDGET_LOW');
  assert.deepEqual(polB.failed, {});
  assert.equal(fs.existsSync(cacheB), false);

  // Early command self-exit 500ms before deadline (runner did not stop it): exit 1 without XML -> GATE_INTERRUPTED (cached), exit 124 -> GATE_TIMEOUT (cached).
  const earlyScript = path.join(root, 'early-stop.mjs');
  fs.writeFileSync(earlyScript, `const code = Number(process.argv[2]), dl = Number(process.env.GATE_COMMAND_DEADLINE_MS);
await new Promise(r => setTimeout(r, Math.max(0, dl - Date.now() - 500))); process.exit(code);\n`);
  for (const [code, expected] of [[1, 'GATE_INTERRUPTED'], [124, 'GATE_TIMEOUT']]) {
    const cacheE = path.join(root, `red-early-${code}.json`);
    const early = execGate(`${process.execPath} ${earlyScript} ${code}`, {endMs: 1200, capMs: 1200, cache: cacheE, resource: false});
    assert.equal(early.result.passed, false);
    assert.equal(early.result.infrastructure, expected);
    assert.equal(Boolean(read(early.result.receipt).checks[0].deadline_exceeded), false);
    candidatePolicy({base}, early.repo, [{address: 'task:a', branch: 'b-a', head: sha(2)}],
      () => ({accepted: [], failed: {}, deferred: [], pending: early.result.infrastructure, checked: early.result}));
    assert.equal(fs.existsSync(cacheE), true);
  }

  // Post-exit clock jump past cap without timer firing: late exit cannot PASS (rc=124, timed_out=true) and does NOT set deadline_exceeded retroactively.
  const realNow = Date.now, prevDeadline = process.env.GATE_DEADLINE_MS;
  for (const cmd of ['exit 1', 'exit 0']) {
    let calls = 0;
    const t0 = 1_700_000_000_000;
    process.env.GATE_DEADLINE_MS = String(t0 + 2000);
    Date.now = () => ++calls <= 2 ? t0 : t0 + 2001;
    try {
      const res = await execute(['sh', '-c', cmd], path.join(root, `jump-${cmd.replace(' ', '-')}.log`), 30);
      assert.equal(res.exit_code, 124);
      assert.equal(res.timed_out, true);
      assert.equal(res.deadline_exceeded, undefined);
    } finally { Date.now = realNow; }
  }
  if (prevDeadline === undefined) delete process.env.GATE_DEADLINE_MS; else process.env.GATE_DEADLINE_MS = prevDeadline;

  // Per-command gateTimeouts (NOT GATE_DEADLINE_MS) stays GATE_TIMEOUT.
  const cmdTimeout = execGate('sleep 5', {endMs: 15_000, capMs: 20_000, gateTimeout: 30, commandTimeout: 1, resource: false});
  assert.equal(cmdTimeout.result.passed, false);
  assert.equal(cmdTimeout.result.infrastructure, 'GATE_TIMEOUT');
  assert.equal(Boolean(read(cmdTimeout.result.receipt).checks[0].deadline_exceeded), false);

  // Case (c): Genuine GATE_INTERRUPTED (125 and exit 1 without XML) BEFORE checkEnd stays GATE_INTERRUPTED.
  assert.equal(execGate('exit 125', {endMs: 15_000, capMs: 20_000, resource: false}).result.infrastructure, 'GATE_INTERRUPTED');
  assert.equal(execGate('exit 1', {endMs: 15_000, capMs: 20_000, resource: false}).result.infrastructure, 'GATE_INTERRUPTED');

  // Case (d): Genuine GATE_INTERRUPTED (125, signal, and exit 1 without XML) AFTER checkEnd stays GATE_INTERRUPTED.
  assert.equal(execGate('sleep 0.6; exit 125', {endMs: 250, capMs: 20_000, resource: false}).result.infrastructure, 'GATE_INTERRUPTED');
  assert.equal(execGate('sleep 0.6; kill -TERM $$', {endMs: 250, capMs: 20_000, resource: false}).result.infrastructure, 'GATE_INTERRUPTED');
  assert.equal(execGate('sleep 0.6; exit 1', {endMs: 250, capMs: 20_000, resource: false}).result.infrastructure, 'GATE_INTERRUPTED');

  // Case (e): Red valid XML BEFORE checkEnd and GATE_DEADLINE_MS remains normal red verdict (no infrastructure) for guilty-branch diagnosis.
  const redScript = path.join(root, 'red-xml.mjs');
  fs.writeFileSync(redScript, `import fs from 'node:fs'; import path from 'node:path';
if (process.env.CREW_GATE_RESOURCE_FILE) fs.writeFileSync(process.env.CREW_GATE_RESOURCE_FILE, JSON.stringify({acquired_at_ms: Date.now()}));
fs.writeFileSync(path.join(process.env.CREW_TEST_REPORT_DIR, 'results.xml'),
  '<testsuites><testsuite name="a.test.ts"><testcase file="a.test.ts" classname="a.test.ts" name="case-1"><failure message="bad">boom</failure></testcase></testsuite></testsuites>\\n');
process.exit(1);\n`);
  const e = execGate(`${process.execPath} ${redScript}`, {endMs: 15_000, capMs: 20_000, resource: true});
  assert.equal(e.result.passed, false);
  assert.equal(e.result.infrastructure, undefined);
  const eReceipt = read(e.result.receipt);
  assert.equal(eReceipt.execution_finished, true);
  assert.equal(eReceipt.test_report.results.some(row => row.outcome === 'fail'), true);

  console.log('PASS gate-reserve (reserve, 180/240 credit, runner deadline 124 & exit-1 no-XML, early self-exit cached, post-exit jump no deadline_exceeded, cmd timeout, genuine 125/sig/no-XML before & after checkEnd, red XML)');
} finally {
  fs.rmSync(root, {recursive: true, force: true});
}
