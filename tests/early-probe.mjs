// Regressions for early probe persistence (v5): clean absent case in runFailedFiles (split/markerless, single &
// multi-file failureSampleCommand + notReproduced.command with file-2 fail/skip/noxml), combinedSample boundary,
// exit 137 after green XML, renamed failure, skip/missing/noxml/symlink, isolated legacy probe, probedBase, guardError.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {candidate, create, cleanup, git, merge, read, write} from '../lander/git.mjs';
import {resolveBatchFailure, probeInterrupted} from '../lander/batch-interaction.mjs';
import {checkBranch, sampleCommand} from '../lander/branch-check.mjs';
import {pendingCases, rememberDiagnosis} from '../lander/interrupted-gate.mjs';
import {prepare, runGate} from '../lander/gate-runner.mjs';
import {parse} from '../lane/bin/test-report.mjs';

const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'early-probe-'));
const env = {...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 't@example.com'};
const sh = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], {env, encoding: 'utf8'}).trim();
const xml = rows => '<?xml version="1.0"?><testsuites><testsuite>' + rows.map(({file, name, fail, skip}) =>
  `<testcase file="${file}" name="${name}">${fail ? '<failure message="boom"/>' : skip ? '<skipped/>' : ''}</testcase>`).join('') +
  '</testsuite></testsuites>\n';
const writeStub = (name, body) => {
  const file = path.join(tmp, name);
  fs.writeFileSync(file, '#!/usr/bin/env bash\nset -euo pipefail\n' + body + '\n', {mode: 0o755});
  return file;
};
const writeReceipt = (dir, {commit, tree, commands, passed, rows}) => {
  const reportDir = path.join(dir, 'test-report');
  fs.mkdirSync(reportDir, {recursive: true});
  const xmlText = xml(rows), logPath = path.join(dir, 'gate.log'), receipt = path.join(dir, 'receipt.json');
  fs.writeFileSync(path.join(reportDir, 'results.xml'), xmlText);
  fs.writeFileSync(logPath, 'ok\n');
  write(receipt, {
    base: commit, tree, commands, execution_finished: true, interrupted: false, passed, unchanged: true,
    checks: commands.map((command, i) => ({command, log: logPath, sha256: createHash('sha256').update('ok\n').digest('hex'),
      stdout_matches: true, exit_code: !passed && i === commands.length - 1 ? 1 : 0, timed_out: false})),
    test_report: {path: 'results.xml', format: 'junit', identity: '{name}',
      sha256: createHash('sha256').update(xmlText).digest('hex'), results: parse(Buffer.from(xmlText), '{name}')},
  });
  return receipt;
};
const stubFor = (name, aBody, bBody) => writeStub(name,
  `if [ "$1" = "a.test.js" ]; then ${aBody}\nelif [ "$1" = "b.test.js" ]; then ${bBody}\nfi\nexit 2`);
const emitXml = (rows, code = 0) => `cat > "$CREW_TEST_REPORT_DIR/results.xml" <<'EOF'\n${xml(rows)}\nEOF\nexit ${code}`;
const origCfg = process.env.PLANNING_JOPPA_CONFIG;

try {
  const remote = path.join(tmp, 'remote.git'), seed = path.join(tmp, 'seed'), wtRoot = path.join(tmp, 'wt');
  const guardDir = path.join(tmp, 'guard'), cfgPath = path.join(tmp, 'cfg.json');
  fs.mkdirSync(wtRoot, {recursive: true}); fs.mkdirSync(guardDir, {recursive: true, mode: 0o700});
  write(cfgPath, {history_folder: path.join(tmp, 'history')});
  process.env.PLANNING_JOPPA_CONFIG = cfgPath;
  sh(tmp, 'init', '--bare', remote); sh(tmp, 'clone', remote, seed); sh(seed, 'checkout', '-b', 'develop');
  fs.writeFileSync(path.join(seed, 'a.test.js'), 'test("[test_id:old1] base");\n');
  fs.writeFileSync(path.join(seed, 'b.test.js'), 'test("[test_id:old2] base2");\n');
  sh(seed, 'add', '.'); sh(seed, 'commit', '-m', 'base1'); sh(seed, 'push', '-u', 'origin', 'develop');
  const base1 = sh(seed, 'rev-parse', 'HEAD');

  sh(seed, 'checkout', '-b', 'br-a', base1);
  fs.writeFileSync(path.join(seed, 'a.test.js'), 'test("[test_id:old1] base");\ntest("[test_id:" + "new1] added");\ntest("plain added");\n');
  fs.writeFileSync(path.join(seed, 'b.test.js'), 'test("[test_id:old2] base2");\ntest("plain b");\n');
  fs.writeFileSync(path.join(seed, 'sym.test.js'), 'test("[test_id:sym1] sym");\n');
  sh(seed, 'add', '.'); sh(seed, 'commit', '-m', 'add-tests'); sh(seed, 'push', 'origin', 'br-a');
  const headA = sh(seed, 'rev-parse', 'HEAD');

  sh(seed, 'checkout', '-b', 'br-b', base1);
  fs.writeFileSync(path.join(seed, 'b.txt'), 'b-change\n');
  sh(seed, 'add', '.'); sh(seed, 'commit', '-m', 'edit-b'); sh(seed, 'push', 'origin', 'br-b');
  const headB = sh(seed, 'rev-parse', 'HEAD');

  sh(seed, 'checkout', '-b', 'br-c', headA);
  fs.writeFileSync(path.join(seed, 'impl.js'), 'test("[test_id:sym1] sym");\n');
  fs.rmSync(path.join(seed, 'sym.test.js')); fs.symlinkSync('impl.js', path.join(seed, 'sym.test.js'));
  sh(seed, 'add', '.'); sh(seed, 'commit', '-m', 'symlink-test'); sh(seed, 'push', 'origin', 'br-c');
  const headC = sh(seed, 'rev-parse', 'HEAD');

  sh(seed, 'checkout', 'develop');
  fs.writeFileSync(path.join(seed, 'base2.txt'), 'v2\n');
  sh(seed, 'add', '.'); sh(seed, 'commit', '-m', 'base2'); sh(seed, 'push', 'origin', 'develop');
  const base2 = sh(seed, 'rev-parse', 'HEAD');

  const oldTest = 'a.test.js > [test_id:old1] base', oldB = 'b.test.js > [test_id:old2] base2';
  const splitTest = 'a.test.js > [test_id:new1] added', plainTest = 'a.test.js > plain added', plainB = 'b.test.js > plain b';
  const symTest = 'sym.test.js > [test_id:sym1] sym';
  const fullGreen = writeStub('full-green.sh', emitXml([{file: 'a.test.js', name: oldTest}, {file: 'b.test.js', name: oldB}]));
  const samplePassOld = writeStub('sample-old.sh', emitXml([{file: 'a.test.js', name: oldTest}]));
  const sample137 = writeStub('sample-137.sh', emitXml([{file: 'a.test.js', name: oldTest}], 137));
  const sampleSkipSplit = writeStub('sample-skip.sh', emitXml([{file: 'a.test.js', name: oldTest}, {file: 'a.test.js', name: splitTest, skip: true}]));
  const sampleWrongFile = writeStub('sample-wrong.sh', emitXml([{file: 'other.test.js', name: oldTest}]));
  const sampleNoXml = writeStub('sample-noxml.sh', 'exit 0');
  const sampleRedOld = writeStub('sample-red-old.sh', emitXml([{file: 'a.test.js', name: oldTest, fail: true}], 1));
  const sampleRedSplit = writeStub('sample-red-split.sh', emitXml([{file: 'a.test.js', name: splitTest, fail: true}], 1));
  const sampleRedSym = writeStub('sample-red-sym.sh', emitXml([{file: 'sym.test.js', name: symTest, fail: true}], 1));
  const sampleBothFiles = writeStub('sample-both.sh', emitXml([{file: 'a.test.js', name: oldTest}, {file: 'b.test.js', name: oldB}]));
  const sampleByFile = stubFor('by-file.sh', emitXml([{file: 'a.test.js', name: oldTest}]), emitXml([{file: 'b.test.js', name: oldB}]));
  const sampleByFileFail = stubFor('by-file-fail.sh', emitXml([{file: 'a.test.js', name: oldTest}]), emitXml([{file: 'b.test.js', name: plainB, fail: true}], 1));
  const sampleByFileSkip = stubFor('by-file-skip.sh', emitXml([{file: 'a.test.js', name: oldTest}]), emitXml([{file: 'b.test.js', name: oldB}, {file: 'b.test.js', name: plainB, skip: true}]));
  const sampleByFileNoXml = stubFor('by-file-noxml.sh', emitXml([{file: 'a.test.js', name: oldTest}]), 'exit 0');

  const repo = {
    id: 'synth', path: seed, targetBranch: 'develop',
    gateCommands: [`bash ${fullGreen}`], gateTimeoutSeconds: 60, gateTimeouts: [60],
    testReport: {path: 'results.xml', format: 'junit', identity: '{name}'},
    failureSampleCommand: ['bash', samplePassOld], stopAfterReproduction: true,
    interruptedGateGuard: {version: '1', folder: guardDir},
  };
  const pinA = {address: 'task:a', branch: 'br-a', head: headA}, pinB = {address: 'task:b', branch: 'br-b', head: headB};
  const pinC = {address: 'task:c', branch: 'br-c', head: headC}, helpers = {git, prepare, runGate, read, write};
  const runs = [];
  const makeState = (label, base) => {
    const st = {...create(repo, wtRoot, label), repository: 'synth', base, failed: {}, fullCheckCount: 0};
    sh(st.checkout, 'fetch', '--quiet', 'origin', '+refs/heads/br-a:refs/remotes/origin/br-a',
      '+refs/heads/br-b:refs/remotes/origin/br-b', '+refs/heads/br-c:refs/remotes/origin/br-c');
    const root = path.join(tmp, label); fs.mkdirSync(root, {recursive: true});
    runs.push(st); return {st, root};
  };

  // 1. A+B fails on split-marker & markerless tests in a.test.js -> probe written for both A and B.
  const run1 = makeState('r1', base1);
  merge(run1.st, [pinA, pinB], repo);
  const [c1, t1] = sh(run1.st.checkout, 'rev-parse', 'HEAD', 'HEAD^{tree}').split('\n');
  const fullReceipt = writeReceipt(path.join(run1.root, 'full'), {
    commit: c1, tree: t1, commands: repo.gateCommands, passed: false,
    rows: [{file: 'a.test.js', name: oldTest}, {file: 'a.test.js', name: splitTest, fail: true}, {file: 'a.test.js', name: plainTest, fail: true}],
  });
  const sampleReceipt = writeReceipt(path.join(run1.root, 'sample'), {
    commit: c1, tree: t1, commands: [sampleCommand(repo, ['a.test.js'])], passed: false,
    rows: [{file: 'a.test.js', name: oldTest}, {file: 'a.test.js', name: splitTest, fail: true}, {file: 'a.test.js', name: plainTest, fail: true}],
  });
  const failures = new Map([['a.test.js', new Set([splitTest, plainTest])]]);
  const res1 = resolveBatchFailure(run1.st, repo, [pinA, pinB], {}, run1.root, failures, {
    git, merge, read, write, branchUnits: list => list.map(i => [i]), interaction: {full: {passed: false, commit: c1, tree: t1, receipt: fullReceipt}},
    sample: () => ({passed: false, commit: c1, tree: t1, receipt: sampleReceipt, failedTests: [splitTest, plainTest]}),
  });
  assert.equal(res1.pending, 'BATCH_INTERACTION'); assert.equal(run1.st.probedBase, base1);
  assert.equal(pendingCases(repo, [headA], base1).size, 1); assert.equal(pendingCases(repo, [headB], base1).size, 1);

  // 2. B alone (failureSampleCommand) proceeds to full; ordinary combinedSample WITHOUT allowAbsentProbe still refuses.
  const run2 = makeState('r2', base1);
  merge(run2.st, [pinB], repo);
  const [cB, tB] = sh(run2.st.checkout, 'rev-parse', 'HEAD', 'HEAD^{tree}').split('\n');
  assert.equal(probeInterrupted(run2.st, repo, [pinB], run2.root, cB, tB, helpers), undefined);
  const ordinary = checkBranch({...run2.st, combinedSample: true}, repo, run2.root, base1, ['task:b'], failures, helpers);
  assert.equal(ordinary.passed, false); assert.equal(ordinary.infrastructure, 'GATE_INTERRUPTED');

  // 3. Exit 137 after green XML -> GATE_INTERRUPTED; renamed failure -> GATE_INCOMPLETE; skip/wrong/noxml -> refused.
  const killed = probeInterrupted(run2.st, {...repo, failureSampleCommand: ['bash', sample137]}, [pinB], run2.root, cB, tB, helpers);
  assert.equal(killed?.passed, false); assert.equal(killed?.infrastructure, 'GATE_INTERRUPTED');
  const renamed = probeInterrupted(run2.st, {...repo, failureSampleCommand: ['bash', sampleRedOld]}, [pinB], run2.root, cB, tB, helpers);
  assert.equal(renamed?.passed, false); assert.equal(renamed?.infrastructure, 'GATE_INCOMPLETE');
  const skipped = probeInterrupted(run2.st, {...repo, failureSampleCommand: ['bash', sampleSkipSplit]}, [pinB], run2.root, cB, tB, helpers);
  assert.equal(skipped?.passed, false); assert.equal(skipped?.infrastructure, 'GATE_INTERRUPTED');
  const wrongFile = probeInterrupted(run2.st, {...repo, failureSampleCommand: ['bash', sampleWrongFile]}, [pinB], run2.root, cB, tB, helpers);
  assert.ok(wrongFile && wrongFile.passed === false && ['GATE_INCOMPLETE', 'GATE_INTERRUPTED'].includes(wrongFile.infrastructure));
  const noXml = probeInterrupted(run2.st, {...repo, failureSampleCommand: ['bash', sampleNoXml]}, [pinB], run2.root, cB, tB, helpers);
  assert.ok(noXml && noXml.passed === false && ['GATE_INCOMPLETE', 'GATE_INTERRUPTED'].includes(noXml.infrastructure));

  // 4. Multi-file via notReproduced.command (no failureSampleCommand): file 1 absent-pass, file 2 pass/fail/skip/noxml, plus 2-file failureSampleCommand.
  const twoGuard = path.join(tmp, 'guard-two'); fs.mkdirSync(twoGuard, {recursive: true, mode: 0o700});
  const {failureSampleCommand: _drop, ...baseNoSample} = repo;
  const twoRepo = {...baseNoSample, notReproduced: {command: ['bash', sampleByFile], attempts: 1}, interruptedGateGuard: {version: '1', folder: twoGuard}};
  rememberDiagnosis(run1.st, twoRepo, [headA, headB], new Map([['a.test.js', new Set([splitTest])], ['b.test.js', new Set([plainB])]]), git);
  const run2Pass = makeState('r2p', base1);
  const candPass = candidate(run2Pass.st, twoRepo, [pinB], run2Pass.root);
  assert.equal(run2Pass.st.fullCheckCount, 1); assert.equal(candPass.pending, undefined); assert.deepEqual(candPass.accepted.map(i => i.address), ['task:b']);
  const run2Fail = makeState('r2f', base1);
  const candFail = candidate(run2Fail.st, {...twoRepo, notReproduced: {command: ['bash', sampleByFileFail], attempts: 1}}, [pinA, pinB], run2Fail.root);
  assert.equal(run2Fail.st.fullCheckCount, 0); assert.equal(candFail.pending, 'BATCH_INTERACTION'); assert.deepEqual(candFail.failed, {});
  const run2Skip = makeState('r2s', base1);
  const candSkip = candidate(run2Skip.st, {...twoRepo, notReproduced: {command: ['bash', sampleByFileSkip], attempts: 1}}, [pinB], run2Skip.root);
  assert.equal(run2Skip.st.fullCheckCount, 0); assert.equal(candSkip.pending, 'GATE_INTERRUPTED');
  const run2NoXml = makeState('r2n', base1);
  const candNoXml = candidate(run2NoXml.st, {...twoRepo, notReproduced: {command: ['bash', sampleByFileNoXml], attempts: 1}}, [pinB], run2NoXml.root);
  assert.equal(run2NoXml.st.fullCheckCount, 0); assert.ok(['GATE_INTERRUPTED', 'GATE_INCOMPLETE'].includes(candNoXml.pending));
  const run2Comb = makeState('r2c', base1); merge(run2Comb.st, [pinB], twoRepo);
  const [c2c, t2c] = sh(run2Comb.st.checkout, 'rev-parse', 'HEAD', 'HEAD^{tree}').split('\n');
  assert.equal(probeInterrupted(run2Comb.st, {...twoRepo, failureSampleCommand: ['bash', sampleBothFiles]}, [pinB], run2Comb.root, c2c, t2c, helpers), undefined);
  assert.equal(probeInterrupted(run2Comb.st, {...twoRepo, failureSampleCommand: ['bash', samplePassOld]}, [pinB], run2Comb.root, c2c, t2c, helpers)?.infrastructure, 'GATE_INTERRUPTED');

  // 5. Split-marker failure -> BATCH_INTERACTION; symlink -> GATE_INCOMPLETE; isolated legacy .probe without run_id/heads stays active.
  const runC1 = makeState('rc1', base1); merge(runC1.st, [pinA, pinC], repo);
  const [cAC, tAC] = sh(runC1.st.checkout, 'rev-parse', 'HEAD', 'HEAD^{tree}').split('\n');
  assert.equal(probeInterrupted(runC1.st, {...repo, failureSampleCommand: ['bash', sampleRedSplit]}, [pinA, pinC], runC1.root, cAC, tAC, helpers)?.interactionRefusal, 'BATCH_INTERACTION');
  const symGuard = path.join(tmp, 'guard-sym'); fs.mkdirSync(symGuard, {recursive: true, mode: 0o700});
  const symRepo = {...repo, interruptedGateGuard: {version: '1', folder: symGuard}, failureSampleCommand: ['bash', sampleRedSym]};
  rememberDiagnosis(run1.st, symRepo, [headA], new Map([['sym.test.js', new Set([symTest])]]), git);
  const blockedSym = probeInterrupted(runC1.st, symRepo, [pinA, pinC], runC1.root, cAC, tAC, helpers);
  assert.equal(blockedSym?.passed, false); assert.equal(blockedSym?.infrastructure, 'GATE_INCOMPLETE');
  const legGuard = path.join(tmp, 'guard-leg'); fs.mkdirSync(legGuard, {recursive: true, mode: 0o700});
  const keyB = createHash('sha256').update(JSON.stringify(['synth', 'develop', '1', [headB]])).digest('hex');
  fs.writeFileSync(path.join(legGuard, keyB + '.json.probe'), JSON.stringify({base: base1, rows: [{file: 'a.test.js', test: oldTest, outcome: 'fail'}]}) + '\n');
  assert.equal(probeInterrupted(run2.st, {...repo, interruptedGateGuard: {version: '1', folder: legGuard}, failureSampleCommand: ['bash', sampleRedOld]},
    [pinB], run2.root, cB, tB, helpers)?.interactionRefusal, 'BATCH_INTERACTION');

  // 6. Base change in same run (fullCheckCount=1, probedBase=base1, base=base2) runs probe on base2.
  fs.writeFileSync(path.join(guardDir, keyB + '.json.probe'), JSON.stringify({base: base2, heads: [headB], run_id: 'prev-run', rows: [{file: 'a.test.js', test: oldTest, outcome: 'fail'}]}) + '\n');
  run1.st.fullCheckCount = 1;
  assert.equal(probeInterrupted(run1.st, {...repo, failureSampleCommand: ['bash', sampleRedOld]}, [pinB], run1.root, c1, t1, helpers), undefined);
  run1.st.base = base2; merge(run1.st, [pinB], repo);
  const [cB2, tB2] = sh(run1.st.checkout, 'rev-parse', 'HEAD', 'HEAD^{tree}').split('\n');
  assert.equal(probeInterrupted(run1.st, {...repo, failureSampleCommand: ['bash', sampleRedOld]}, [pinB], run1.root, cB2, tB2, helpers)?.interactionRefusal, 'BATCH_INTERACTION');

  // 7. Guard write failure logs GATE_GUARD_UNAVAILABLE before sample and sets guardError on full, diagnosis and checked.
  const run4 = makeState('r4', base1); merge(run4.st, [pinA, pinB], repo);
  const [c4, t4] = sh(run4.st.checkout, 'rev-parse', 'HEAD', 'HEAD^{tree}').split('\n');
  const fullReceipt4 = writeReceipt(path.join(run4.root, 'full'), {commit: c4, tree: t4, commands: repo.gateCommands, passed: false, rows: [{file: 'a.test.js', name: oldTest, fail: true}]});
  const logged = [], origErr = console.error; console.error = (...args) => logged.push(args.join(' '));
  let sampleSawLog = false;
  try {
    const full4 = {passed: false, commit: c4, tree: t4, receipt: fullReceipt4};
    const res4 = resolveBatchFailure(run4.st, {...repo, interruptedGateGuard: {version: '1', folder: path.join(tmp, 'missing')}},
      [pinA, pinB], {}, run4.root, new Map([['a.test.js', new Set([oldTest])]]), {
        git, merge, read, write, branchUnits: list => list.map(i => [i]), interaction: {full: full4},
        sample: () => { sampleSawLog = logged.some(line => line.includes('GATE_GUARD_UNAVAILABLE')); return {passed: false, infrastructure: 'GATE_INTERRUPTED'}; },
      });
    assert.equal(sampleSawLog, true); assert.equal(full4.guardError, 'GATE_GUARD_UNAVAILABLE');
    assert.equal(run4.st.batchInteraction.guardError, 'GATE_GUARD_UNAVAILABLE');
    assert.equal(res4.checked.guardError, 'GATE_GUARD_UNAVAILABLE'); assert.equal(res4.pending, 'GATE_INTERRUPTED');
  } finally { console.error = origErr; }

  for (const st of runs) cleanup(st, wtRoot);
  console.log('PASS early-probe v5 (all 13 scenarios)');
} finally {
  if (origCfg === undefined) delete process.env.PLANNING_JOPPA_CONFIG; else process.env.PLANNING_JOPPA_CONFIG = origCfg;
  fs.rmSync(tmp, {recursive: true, force: true});
}
