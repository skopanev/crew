// Offline synthetic tests for 2nd-red guilty branch isolation (zero 3rd full), sibling probe infra, and flow-selection safety.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {evaluateCandidate} from '../lander/candidate-checks.mjs';
import {branchUnits, candidatePolicy, priorBuildRefusal} from '../lander/candidate-policy.mjs';
import {sampleCommand} from '../lander/branch-check.mjs';
import {parse} from '../lane/bin/test-report.mjs';
import {load} from '../planning-joppa/flow-selection.mjs';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'second-red-')));
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
Object.assign(env, {GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1'});
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Example', '-c', 'core.hooksPath=/dev/null',
  '-c', 'user.email=example@users.noreply.github.com', ...args], {cwd, env, encoding: 'utf8'}).trim();
const sha256 = data => createHash('sha256').update(data).digest('hex');

const repoDir = path.join(root, 'repo');
fs.mkdirSync(repoDir, {recursive: true});
git(repoDir, 'init', '-q', '-b', 'main');
fs.writeFileSync(path.join(repoDir, 'a.test.ts'), '// [test_id:t1]\n');
fs.writeFileSync(path.join(repoDir, 'b.test.ts'), '// [test_id:t2]\n');
git(repoDir, 'add', '.');
git(repoDir, 'commit', '-qm', 'base');
const base = git(repoDir, 'rev-parse', 'HEAD');

function makeBranch(name, file, content) {
  git(repoDir, 'checkout', '-q', '-B', name, base);
  fs.writeFileSync(path.join(repoDir, file), content);
  git(repoDir, 'add', file);
  git(repoDir, 'commit', '-qm', name);
  return {address: `task:${name}`, branch: name, head: git(repoDir, 'rev-parse', 'HEAD')};
}

const headA = makeBranch('a', 'a.test.ts', '// [test_id:t1] bad-a\n');
const headAPar = makeBranch('a-par', 'a-impl.ts', 'bad-a\n');
const headB = makeBranch('b', 'b.test.ts', '// [test_id:t2] bad-b\n');
const headBOk = makeBranch('b-ok', 'b.test.ts', '// [test_id:t2] infra-b\n');
const headC = makeBranch('c', 'c.txt', 'ok-c\n');
git(repoDir, 'checkout', '-q', 'main');

function writeReport(dir, commit, tree, commands, rows, passed) {
  const gateDir = path.join(dir, 'artifacts', 'gates', 'g1'), repDir = path.join(gateDir, 'test-report');
  fs.mkdirSync(repDir, {recursive: true});
  const xml = '<testsuites>' + rows.map(r => `<testsuite name="${r.file}"><testcase file="${r.file}" classname="${r.file}" name="${r.test.replaceAll('>', '&gt;')}">${
    r.outcome === 'fail' ? '<failure message="failed">boom</failure>' : ''}</testcase></testsuite>`).join('') + '</testsuites>\n';
  const xmlPath = path.join(repDir, 'results.xml'), logPath = path.join(gateDir, '1.log'), receiptPath = path.join(gateDir, 'receipt.json');
  fs.writeFileSync(xmlPath, xml);
  fs.writeFileSync(logPath, 'ok\n');
  const parsed = parse(fs.readFileSync(xmlPath), '{name}');
  const receipt = {schema: 1, base: commit, tree, commands, execution_finished: true, interrupted: false, passed, unchanged: true,
    checks: [{command: commands[0], exit_code: passed ? 0 : 1, timed_out: false, stdout_matches: true,
      log: logPath, sha256: sha256(fs.readFileSync(logPath))}],
    test_report: {format: 'junit', path: 'results.xml', identity: '{name}', sha256: sha256(fs.readFileSync(xmlPath)), results: parsed}};
  fs.writeFileSync(receiptPath, JSON.stringify(receipt));
  return receiptPath;
}

function writeCompilerFailure(dir, baseRef, commit, tree, diag) {
  const gateDir = path.join(dir, 'artifacts', 'gates', 'g1'), compileDir = path.join(gateDir, 'compile-1');
  fs.mkdirSync(compileDir, {recursive: true});
  const logPath = path.join(gateDir, '1.log'), failFile = path.join(compileDir, 'failure.json');
  fs.writeFileSync(logPath, diag + '\n');
  const proofDoc = {schema: 1, base: baseRef, candidate: commit, tree, step: 'typecheck', exitCode: 1, diagnostics: [diag]};
  fs.writeFileSync(failFile, JSON.stringify(proofDoc));
  const proof = {file: failFile, sha256: sha256(fs.readFileSync(failFile)), step: 'typecheck', exitCode: 1,
    candidate: commit, tree, base: baseRef, diagnostics: [diag]};
  const receiptPath = path.join(gateDir, 'receipt.json');
  fs.writeFileSync(receiptPath, JSON.stringify({execution_finished: true, interrupted: false, base: commit, tree, unchanged: true,
    passed: false, commands: ['typecheck'], compiler_failure: proof,
    checks: [{command: 'typecheck', exit_code: 1, timed_out: false, stdout_matches: true, started_at: 1,
      log: logPath, sha256: sha256(fs.readFileSync(logPath))}]}));
  return {passed: false, commit, tree, attempt: dir, receipt: receiptPath,
    compilerFailure: {code: 'BUILD_FAILED', proof, diagnostics: [{log: logPath, message: diag}]}};
}

const testReport = {format: 'junit', path: 'results.xml', identity: '{name}'};
const t1 = 'suite > [test_id:t1] first', t2 = 'suite > [test_id:t2] second';
const hasText = (cwd, file, token) => fs.existsSync(path.join(cwd, file)) && fs.readFileSync(path.join(cwd, file), 'utf8').includes(token);
const chmodDirs = [];

function runScenario(label, {mode, failMode = 'isolated', parallel = false, retainSibling = false, compiler = false, cacheFile = null}) {
  const runRoot = fs.mkdtempSync(path.join(root, `run-${label}-`));
  const work = path.join(runRoot, 'checkout');
  git(root, 'clone', '--quiet', '--no-hardlinks', repoDir, work);
  git(work, 'checkout', '-q', '--detach', base);
  const state = {checkout: work, base, target: 'main', repository: 'sample', fullCheckHistory: [], branchChecks: []};
  let fullCount = 0;
  const repo = {id: 'sample', path: repoDir, targetBranch: 'main', gateCommands: ['full-gate'], testReport,
    failureSampleCommand: ['sample-gate'], ...(compiler === true ? {compilerCheckCommand: 'typecheck'} : {}), ...(cacheFile ? {redCandidateCache: cacheFile} : {})};
  const merge = (st, items, _rp, reset = true) => {
    if (reset) { git(st.checkout, 'checkout', '-q', '--detach', st.base); st.mergeOrder = []; }
    for (const item of items) git(st.checkout, 'merge', '--no-ff', '--no-edit', '-q', item.head);
    st.mergeOrder = [...(st.mergeOrder ?? []), ...items];
    return {};
  };
  const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
  const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value));
  const check = (st, rp) => {
    fullCount++;
    const attempt = fs.mkdtempSync(path.join(runRoot, 'full-'));
    const commit = git(st.checkout, 'rev-parse', 'HEAD'), tree = git(st.checkout, 'rev-parse', 'HEAD^{tree}');
    const badA = hasText(st.checkout, 'a.test.ts', 'bad-a') || hasText(st.checkout, 'a-impl.ts', 'bad-a');
    const badB = hasText(st.checkout, 'b.test.ts', 'bad-b');
    if (compiler === true && (badA || badB)) return writeCompilerFailure(attempt, st.base, commit, tree, badA ? 'a.ts(1,1): error TS1001' : 'b.ts(1,1): error TS1002');
    if (compiler === 'untyped' && !badA && badB) {
      const gateDir = path.join(attempt, 'artifacts', 'gates', 'g1'), logPath = path.join(gateDir, '1.log'), receiptPath = path.join(gateDir, 'receipt.json');
      fs.mkdirSync(gateDir, {recursive: true}); fs.writeFileSync(logPath, 'b.ts(1,1): error TS1002\n');
      fs.writeFileSync(receiptPath, JSON.stringify({execution_finished: true, interrupted: false, base: commit, tree, unchanged: true, passed: false,
        commands: rp.gateCommands, checks: [{command: rp.gateCommands[0], exit_code: 1, timed_out: false, stdout_matches: true, log: logPath, sha256: sha256(fs.readFileSync(logPath))}]}));
      return {passed: false, commit, tree, attempt, receipt: receiptPath, compilerFailure: {code: 'BUILD_FAILED', diagnostics: [{log: logPath, message: 'b.ts(1,1): error TS1002'}]}};
    }
    const fail1 = mode === 'recheck-then-b' ? fullCount === 1 : badA;
    const fail2 = mode === 'recheck-then-b' ? fullCount === 2 && badB : !badA && badB;
    const rows = [{file: 'a.test.ts', test: t1, outcome: fail1 ? 'fail' : 'pass'}, {file: 'b.test.ts', test: t2, outcome: fail2 ? 'fail' : 'pass'}];
    const passed = rows.every(r => r.outcome === 'pass');
    return {passed, commit, tree, attempt, receipt: writeReport(attempt, commit, tree, rp.gateCommands, rows, passed)};
  };
  const runGate = (st, rp, attempt, _log, commands) => {
    const commit = git(st.checkout, 'rev-parse', 'HEAD'), tree = git(st.checkout, 'rev-parse', 'HEAD^{tree}');
    const badA = hasText(st.checkout, 'a.test.ts', 'bad-a') || hasText(st.checkout, 'a-impl.ts', 'bad-a');
    const badB = hasText(st.checkout, 'b.test.ts', 'bad-b');
    if (commands[0] === 'typecheck') {
      if (!badA && !badB) {
        const gateDir = path.join(attempt, 'artifacts', 'gates', 'g1');
        fs.mkdirSync(gateDir, {recursive: true});
        const receiptPath = path.join(gateDir, 'receipt.json');
        fs.writeFileSync(receiptPath, JSON.stringify({execution_finished: true, interrupted: false, base: commit, tree, unchanged: true,
          passed: true, checks: [{command: 'typecheck', exit_code: 0, timed_out: false, stdout_matches: true}]}));
        return {passed: true, commit, receipt: receiptPath};
      }
      return writeCompilerFailure(attempt, st.base, commit, tree, badA ? 'a.ts(1,1): error TS1001' : 'b.ts(1,1): error TS1002');
    }
    const wantsA = commands[0].includes('a.test.ts'), wantsB = commands[0].includes('b.test.ts');
    const files = [...(wantsA ? ['a.test.ts'] : []), ...(wantsB ? ['b.test.ts'] : [])];
    const rows = [];
    if (wantsA) rows.push({file: 'a.test.ts', test: t1, outcome: mode === 'recheck-then-b' ? 'pass' : badA ? 'fail' : 'pass'});
    if (wantsB) {
      let failB = badB;
      if (fullCount === 2 && failMode === 'not-reproduced') failB = false;
      if (fullCount === 2 && failMode === 'batch-only') failB = Boolean(badB && hasText(st.checkout, 'c.txt', 'ok-c'));
      rows.push({file: 'b.test.ts', test: t2, outcome: failB ? 'fail' : 'pass'});
    }
    const passed = rows.every(r => r.outcome === 'pass');
    return {passed, commit, receipt: writeReport(attempt, commit, tree, [sampleCommand(rp, files)], rows, passed)};
  };
  fs.mkdirSync(path.join(runRoot, 'checks'), {recursive: true});
  if (parallel) {
    const sampleBin = path.join(runRoot, 'sample.mjs');
    const infraAction = retainSibling
      ? `const rf = path.join(path.dirname(reportDir), 'receipt.json'); fs.rmSync(rf, {force: true}); fs.mkdirSync(rf); process.exit(125);`
      : `process.exit(125);`;
    fs.writeFileSync(sampleBin, `import fs from 'node:fs'; import path from 'node:path';
const file = process.argv[2], reportDir = process.env.CREW_TEST_REPORT_DIR;
const hasA = fs.existsSync('a-impl.ts') && fs.readFileSync('a-impl.ts', 'utf8').includes('bad-a');
const hasInfra = fs.readFileSync('b.test.ts', 'utf8').includes('infra-b');
if (!hasA && hasInfra) { ${infraAction} }
if (hasA) await new Promise(r => setTimeout(r, 300));
const outcome = hasA ? 'fail' : 'pass';
const xml = '<testsuites><testsuite name="' + file + '"><testcase file="' + file + '" classname="' + file + '" name="${t1.replaceAll('>', '&gt;')}">' +
  (outcome === 'fail' ? '<failure message="failed">boom</failure>' : '') + '</testcase></testsuite></testsuites>\\n';
fs.writeFileSync(path.join(reportDir, 'results.xml'), xml);
process.exit(outcome === 'fail' ? 1 : 0);
`);
    repo.failureSampleCommand = [process.execPath, sampleBin];
    repo.branchCheckCapacityCommand = [process.execPath, '-e', 'console.log(JSON.stringify({free: 3}))'];
    repo.branchCheckTimeoutSeconds = 60;
    repo.branchCheckPollSeconds = 1;
    if (retainSibling) chmodDirs.push(runRoot);
  }
  const heads = mode === 'parallel-clean-bc' ? [headAPar, headBOk, headC] : [headA, headB, headC];
  const evalFn = selected => evaluateCandidate(state, repo, selected, runRoot, {
    git, merge, read, write, check, branchUnits, prepare: () => ({passed: true}), runGate, tolerates: () => false,
  });
  const result = cacheFile ? candidatePolicy(state, repo, heads, evalFn) : evalFn(heads);
  return {result, fullCount, repo};
}

try {
  // 1-4: 2nd red isolates 2nd branch (0 3rd full), not-reproduced, batch-only, 2nd red compiler failure.
  const s1 = runScenario('two-guilty', {});
  assert.equal(s1.fullCount, 2); assert.equal(s1.result.pending, 'TASK_REJECTED'); assert.deepEqual(s1.result.failed, {'task:a': 'BRANCH_GATE_FAIL', 'task:b': 'BRANCH_GATE_FAIL'});
  const s2 = runScenario('not-repro', {failMode: 'not-reproduced'});
  assert.equal(s2.fullCount, 2); assert.equal(s2.result.pending, 'CANDIDATE_NOT_GREEN'); assert.deepEqual(s2.result.failed, {'task:a': 'BRANCH_GATE_FAIL'});
  const s3 = runScenario('batch-only', {failMode: 'batch-only'});
  assert.equal(s3.fullCount, 2); assert.equal(s3.result.pending, 'BATCH_INTERACTION'); assert.deepEqual(s3.result.failed, {'task:a': 'BRANCH_GATE_FAIL'});
  const s4 = runScenario('compiler-two', {compiler: true});
  assert.equal(s4.fullCount, 2); assert.equal(s4.result.pending, 'TASK_REJECTED'); assert.deepEqual(s4.result.failed, {'task:a': 'BRANCH_GATE_FAIL', 'task:b': 'BRANCH_GATE_FAIL'});

  // 5-6: Parallel sibling probe infra (without and with retainCheckout, sandbox-safe without ps).
  const s5 = runScenario('sibling-infra', {mode: 'parallel-clean-bc', parallel: true});
  assert.equal(s5.fullCount, 2); assert.deepEqual(s5.result.failed, {'task:a-par': 'BRANCH_GATE_FAIL'}); assert.deepEqual(s5.result.accepted.map(x => x.address), ['task:b-ok', 'task:c']);
  const s6 = runScenario('sibling-retain', {mode: 'parallel-clean-bc', parallel: true, retainSibling: true});
  assert.equal(s6.fullCount, 1); assert.equal(s6.result.pending, 'GATE_INTERRUPTED'); assert.deepEqual(s6.result.failed, {'task:a-par': 'BRANCH_GATE_FAIL'});

  // 7: Real load() in flow-selection.mjs with batch:{size:1} and NO unit_field / claim must not crash.
  const obj = {address: 'task:a', kind: 'task', current_revision: 1, revision: 1, document: {present: true, data: {stage: 'open'}}};
  const loaded = await load({
    call: async (tool, args) => tool === 'joppa_tree' ? {schema: {types: {task: {fields: {stage: {values: ['open']}}}}}}
      : tool === 'joppa_objects' ? (args?.address ? obj : {items: [obj], has_more: false}) : {},
  }, {workspace: 'sample', selection: {kind: 'task', data: {stage: 'open'}}, batch: {size: 1}}, 'task:a', null, [obj], {mergeChecks: null});
  assert.equal(loaded.items.length, 1);
  assert.equal(loaded.items[0].address, 'task:a');

  // 8: After A is proven red and 2nd full on B+C ends not-reproduced, redCandidateCache records B+C (without A) so continuation B+C does not repeat.
  const cacheFile = path.join(root, 'rem-cache.json');
  const s8 = runScenario('rem-cache', {failMode: 'not-reproduced', cacheFile});
  assert.equal(s8.fullCount, 2);
  assert.deepEqual(s8.result.failed, {'task:a': 'BRANCH_GATE_FAIL'});
  assert.equal(await priorBuildRefusal(s8.repo, undefined, async () => base)?.([headB.head, headC.head]), 'CANDIDATE_NOT_GREEN');
  let recheckCalls = 0;
  const remRepeat = candidatePolicy({base}, s8.repo, [headB, headC], () => { recheckCalls++; return {accepted: [], failed: {}}; });
  assert.equal(recheckCalls, 0);
  assert.equal(remRepeat.pending, 'CANDIDATE_NOT_GREEN');

  // 9: Direct confirmation full after green combined sample diagnoses 2nd red failure (isolates B, 0 3rd full).
  const s9 = runScenario('recheck-then-b', {mode: 'recheck-then-b'});
  assert.equal(s9.fullCount, 2);
  assert.equal(s9.result.pending, 'TASK_REJECTED');
  assert.deepEqual(s9.result.failed, {'task:b': 'BRANCH_GATE_FAIL'});

  // 10: Untyped log-regex compilerFailure on 2nd full stops with BUILD_FAILED without 3rd full or blaming B/C.
  const s10 = runScenario('compiler-untyped-2nd', {compiler: 'untyped'});
  assert.equal(s10.fullCount, 2);
  assert.equal(s10.result.pending, 'BUILD_FAILED');
  assert.deepEqual(s10.result.failed, {'task:a': 'BRANCH_GATE_FAIL'});

  console.log('PASS second-red-isolation (all 10 scenarios)');
} finally {
  const unlock = dir => {
    try { fs.chmodSync(dir, 0o700); } catch {}
    for (const entry of fs.readdirSync(dir, {withFileTypes: true})) if (entry.isDirectory()) unlock(path.join(dir, entry.name));
  };
  for (const d of chmodDirs) unlock(d);
  fs.rmSync(root, {recursive: true, force: true});
}
