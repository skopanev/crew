// Bind each declared check to its log and to the exact candidate Git tree.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {atomic, checkPath, digest, equal, file, git, identity, object, read, require, resolvePath, uuid, within} from './gate-files.mjs';
import {acceptanceCheck, existing, shellJoin} from './gate-existing.mjs';
import {admissionPlan, admitBuild} from './gate-admission.mjs';
import {compilerRecord} from './compiler-record.mjs';
import {execute} from './gate-process.mjs';
import * as resume from './gate-resume.mjs';
import * as red from './no-new-red.mjs';
import * as bindings from './test-bindings.mjs';
import * as report from './test-report.mjs';
import * as retry from './test-retry.mjs';

const env = process.env;
const strings = list => Array.isArray(list) && list.length && list.every(s => typeof s === 'string' && s.trim());

function plan() {
  const commands = JSON.parse(env.gate_commands ?? '[]');
  require(strings(commands), 'no valid gate commands declared by the launcher');
  if (env.VERIFY_ONLY === 'true') {
    const tests = read(path.join(env.MEDULLA_RUN_DIR, 'artifacts/ticket-checks.json'));
    require(Array.isArray(tests) && tests.length, 'verification requires checks in ticket-checks.json');
    const root = fs.realpathSync('.'), paths = new Set(), checks = [];
    for (const test of tests) {
      if (object(test)) {
        checks.push(acceptanceCheck(test));
        continue;
      }
      require(typeof test === 'string' && test.trim(), 'verification requires test paths or acceptance checks');
      const target = checkPath(root, test);
      require(!path.isAbsolute(test) && file(test) && within(root, target),
        'test must be an existing file inside this checkout: ' + test);
      paths.add('./' + path.relative(root, target));
    }
    if (paths.size) {
      const runner = JSON.parse(env.ticket_test_command ?? '[]');
      require(strings(runner), 'verification requires testCommand in dispatcher config');
      checks.unshift(shellJoin([...runner, ...paths]));
    }
    commands.push(...checks);
  }
  return commands.filter((command, i) => commands.findIndex(other => equal(command, other)) === i);
}

const unchanged = tree => git('write-tree') === tree && !git('diff', '--name-only') &&
  !git('ls-files', '--others', '--exclude-standard');

async function run(root, prior = null) {
  const current = path.join(root, 'current.json');
  fs.rmSync(current, {force: true});
  bindings.invalidate(root);
  const commands = plan(), timeout = env.gate_timeout_seconds ?? '900';
  require(/^[1-9][0-9]*$/.test(timeout), 'gate_timeout_seconds must be a positive integer');
  const marked = admissionPlan(commands);
  const limits = resume.timeouts(commands, Number(timeout)), who = identity();
  const tree = git('write-tree'), base = git('rev-parse', 'HEAD');
  require(unchanged(tree), 'candidate has unstaged or untracked changes');
  if (prior) require(prior.base === base && prior.tree === tree && equal(prior.commands, commands),
    'candidate or commands changed before full confirmation');
  const candidate = prior?.candidate_sha ?? git('-c', 'user.name=lane', '-c', 'user.email=lane@local',
    'commit-tree', tree, '-p', base, '-m', 'Lane gate candidate');
  const folder = path.join(root, uuid()), filename = path.join(folder, 'receipt.json');
  fs.mkdirSync(folder);
  const receipt = {schema: 1, ...who, tree, base, candidate_sha: candidate, commands,
    timeout_seconds: Number(timeout), command_timeouts: limits, execution_finished: false,
    toolchain: {...(process.versions.bun ? {bun: process.versions.bun} : {node: process.versions.node}),
      platform: [os.type(), os.release(), os.machine()].join('-'),
      git: git('--version'), bash: execFileSync('bash', ['--version'], {encoding: 'utf8'}).split('\n')[0]},
    checks: [], passed: false};
  // A run can contain more than one visit to the same gate.
  try {
    const journal = fs.readFileSync(path.join(who.run, 'journal.jsonl'), 'utf8').trim();
    const previous = journal ? JSON.parse(journal.split('\n').at(-1)).step : 0;
    if (Number.isSafeInteger(previous) && previous >= 0) receipt.workflow_step = previous + 1;
  } catch { /* No step binding for a standalone gate. */ }
  if (prior) receipt.recheck_of = prior.pointer;
  const source = prior ? null : resume.restore(receipt, folder), state = resume.reportState(folder, source);
  const fileFirst = env.GATE_RETRY_FILE_FIRST === '1';
  const persist = () => resume.persist(receipt, folder, state);
  const stable = () => unchanged(tree) && git('rev-parse', 'HEAD') === base;
  persist();
  let prepushReport;
  const controller = new AbortController();
  const interrupt = number => controller.abort(Object.assign(new Error('interrupted'), {number}));
  const term = () => interrupt(15), int = () => interrupt(2);
  process.on('SIGTERM', term);
  process.on('SIGINT', int);
  try {
    for (const [i, command] of commands.entries()) {
      if (i < receipt.checks.length) {
        console.error('gate ' + (i + 1) + ': reused confirmed command from ' + source);
        continue;
      }
      const log = path.join(folder, (i + 1) + '.log');
      if (i === commands.length - 1) prepushReport = receipt.test_report?.sha256;
      const structured = object(command) && command;
      const argv = structured ? command.argv : ['bash', '-euo', 'pipefail', '-c', command];
      const resourceFile = env.GATE_RESOURCE_INDEX === String(i) ?
        path.join(state.directory, 'resource-' + uuid() + '.json') : undefined;
      const build = marked.has(i) ? await admitBuild(receipt, i, marked.get(i), stable, controller.signal) : null;
      const compiler = !prior && !source && env.LANDER_GATE_METADATA && env.CREW_COMPILER_BASE ?
        {CREW_COMPILER_CANDIDATE: base, CREW_COMPILER_TREE: tree,
          CREW_COMPILER_FAILURE_FILE: path.join(folder, 'compile-' + (i + 1), 'failure.json')} : null;
      if (compiler) fs.mkdirSync(path.dirname(compiler.CREW_COMPILER_FAILURE_FILE), {mode: 0o700});
      const started = Date.now() / 1000;
      const result = await execute(argv, log, limits[i], {structured, signal: controller.signal, resourceFile, build, compiler})
        .catch(error => {
          const spawnError = error.syscall === 'spawn' || error.syscall?.startsWith('spawn ');
          error.gateStart = Boolean((error.gateStart || spawnError) &&
            (error.code !== 'ENOENT' || !argv[0].includes('/')));
          throw error;
        }).finally(build?.release);
      if (build?.held) result.exit_code = 10;
      receipt.checks.push({command, cwd: who.cwd, ...result, timeout_seconds: limits[i],
        started_at: started, finished_at: Date.now() / 1000, log, sha256: digest(log)});
      receipt.unchanged = stable();
      persist();
      if (build?.held) console.error('HOST_HOLD', build.id);
      if (build?.prepared) {
        process.exitCode = 125;
        console.error('Host build stopped before execution', build.id);
        return;
      }
      const refusal = compiler && !controller.signal.aborted && compilerRecord(folder, receipt, env.CREW_COMPILER_BASE);
      if (refusal) {
        const last = receipt.checks.at(-1);
        last.exit_code = last.exit_before_resource ?? last.exit_code;
        receipt.compiler_failure = refusal;
        receipt.execution_finished = true;
        persist();
        throw new Error('Compiler failed. See ' + filename);
      }
      if (resourceFile && [0, 1].includes(result.exit_code)) {
        red.load(filename, {...receipt, commands: commands.slice(0, i + 1)});
        require(receipt.test_report.results.some(row => row.outcome !== 'skip'), 'no executed tests in resource report');
      }
      console.error('gate ' + (i + 1) + ': rc=' + result.exit_code +
        ' stdout_matches=' + (result.stdout_matches ? 'True' : 'False') + ' log=' + log);
      if (result.exit_code !== 0 || !result.stdout_matches) break;
    }
    receipt.unchanged = stable();
    const last = receipt.checks.at(-1), rows = receipt.test_report?.results;
    const firstExit = last?.exit_before_resource ?? last?.exit_code;
    if (!prior && !source && receipt.checks.length === 1 && commands.length > 1 && !rows &&
        !receipt.test_report?.sha256 && receipt.unchanged && !controller.signal.aborted &&
        !last.timed_out && firstExit > 1 && String(firstExit) === env.GATE_PREPUSH_EXIT) {
      receipt.early_exit = firstExit;
      // Plain gates save this evidence with their normal completion record.
      if (env.GATE_DEADLINE_MS) persist();
    }
    if (env.GATE_DEADLINE_MS) {
      // Record a normal final command exit separately. The gate still refuses this candidate.
      if (prepushReport && prepushReport === receipt.test_report?.sha256 && receipt.unchanged &&
          !controller.signal.aborted && receipt.checks.length === commands.length &&
          last?.exit_code > 1 && String(last.exit_code) === env.GATE_PREPUSH_EXIT && !last.timed_out) {
        receipt.prepush_exit = last.exit_code;
        persist();
      }
      require(receipt.unchanged && [0, 1].includes(last?.exit_code) && rows?.some(row => row.outcome !== 'skip'),
        'gate did not finish with a complete report on the same candidate');
      if (prior) retry.checkCoverage(prior.test_report.results, rows);
      if (last.exit_code === 0) red.load(filename, receipt);
      if (fileFirst && !prior && last.exit_code === 1 && rows.some(row => row.outcome === 'fail') &&
          await retry.fileFirst(filename, receipt, controller.signal)) {
        receipt.execution_finished = true;
        persist();
        return {...receipt, pointer: {receipt: filename, sha256: digest(filename)}};
      }
    }
    const recovery = env.GATE_DEADLINE_MS ? null : await retry.run(filename, receipt, controller.signal);
    if (recovery) receipt.not_reproduced = recovery;
    const recovered = retry.verify(filename, receipt);
    receipt.passed = receipt.checks.length === commands.length && receipt.unchanged &&
      (recovered || (receipt.checks.every(c => c.exit_code === 0 && c.stdout_matches) && red.green(filename, receipt)));
    receipt.execution_finished = true;
    persist();
    console.log(filename);
    require(receipt.passed, 'checks failed or changed the candidate; receipt: ' + filename);
    bindings.bind(root, filename);
    atomic(current, {receipt: filename, sha256: digest(filename)});
  } catch (error) {
    if (!controller.signal.aborted) {
      if (receipt.admission_hold) {
        receipt.unchanged = stable();
        persist();
      }
      if (error.deadlineExceeded) { receipt.deadline_exceeded = true; persist(); }
      if (['ENOENT', 'EAGAIN', 'ENOMEM', 'EMFILE', 'ENFILE'].includes(error.code) && error.gateStart) {
        receipt.start_error = error.code === 'ENOENT' ? 'MISSING_TOOL' : 'STARTUP';
        persist();
      }
      throw error;
    }
    const reason = controller.signal.reason;
    receipt.termination_confirmed = reason.confirmed ?? true;
    receipt.interrupted = true;
    receipt.unchanged = stable();
    persist();
    process.exitCode = 128 + reason.number;
  } finally {
    process.off('SIGTERM', term);
    process.off('SIGINT', int);
  }
}

function verify(root) {
  const [pointer, proof] = red.pointer(root, report.config());
  const filename = resolvePath(pointer.receipt);
  require(within(resolvePath(root), filename) && digest(filename) === pointer.sha256,
    'gate receipt is outside this run or has changed');
  const receipt = read(filename), recovered = retry.verify(filename, receipt);
  require((proof || (receipt.passed && (recovered || red.green(filename, receipt)))) && equal(receipt.commands, plan()),
    'no passing receipt for the declared gate plan');
  require(Object.entries(identity()).every(([k, v]) => receipt[k] === v),
    'gate receipt belongs to another task, run, or repository scope');
  require(unchanged(receipt.tree), 'candidate changed after gate execution');
  require(git('rev-parse', 'HEAD') === receipt.base || (git('show', '-s', '--format=%P', 'HEAD') === receipt.base &&
    git('rev-parse', 'HEAD^{tree}') === receipt.tree), 'candidate history changed after gate execution');
  require(git('rev-parse', receipt.candidate_sha + '^{tree}') === receipt.tree,
    'candidate SHA does not identify the checked tree');
  require(receipt.checks.length === receipt.commands.length, 'missing gate results');
  for (const [i, command] of receipt.commands.entries()) {
    const row = receipt.checks[i], log = resolvePath(row.log);
    const allowFailure = (proof || recovered) && i === receipt.checks.length - 1;
    require(equal(row.command, command) && (row.exit_code === 0 || (allowFailure && row.exit_code === 1)) &&
      (!object(command) || row.stdout_matches === true) && within(path.dirname(filename), log) && digest(log) === row.sha256,
    'gate result or log does not match the receipt');
  }
  console.log(filename);
}

if (import.meta.main ?? (process.argv[1] && resolvePath(process.argv[1]) === fileURLToPath(import.meta.url))) {
  try {
    const actions = {run, verify, bindings: bindings.bind, existing}, mode = process.argv[2];
    require(process.argv.length === 3 && Object.hasOwn(actions, mode), 'usage: gates run|verify|bindings|existing');
    require(env.MEDULLA_RUN_DIR != null, "'MEDULLA_RUN_DIR'");
    const root = path.join(resolvePath(env.MEDULLA_RUN_DIR), 'artifacts/gates');
    fs.mkdirSync(root, {recursive: true});
    const prior = await actions[mode](root);
    if (mode === 'run' && prior) await run(root, prior);
  } catch (error) {
    console.error('gate refused: ' + error.message);
    process.exitCode = [124, 125].includes(error.code) ? error.code : 1;
  }
}
