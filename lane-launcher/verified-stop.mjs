// A missing marker cannot prove an episode. Verify the stopped first attempt independently.
import fs from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual as same} from 'node:util';
import {bytes, directory, exists, json, need, sha} from './host-pressure.mjs';
import {finishedInvocations} from './pressure-invocation.mjs';
import {checkAttempt} from './pressure-outcome.mjs';
import {supportsOvertimeRecovery} from './workflow-config.mjs';

// Each command must have its own guard. Only the last command can stop under pressure.
function stoppedGate(run, proof, step, calls) {
  const {native, artifacts} = proof;
  need(!run.repairDelivery && supportsOvertimeRecovery(run.config.workflow), 'missing restore protocol');
  const root = directory(path.join(artifacts, 'gates')), names = fs.readdirSync(root);
  need(names.length === 1 && /^[a-f0-9]{32}$/.test(names[0]), 'expected one fast gate');
  const folder = directory(path.join(root, names[0])), file = path.join(folder, 'receipt.json');
  const raw = bytes(file), gate = JSON.parse(raw), {checks, commands, cwd, base} = gate;
  const count = checks.length, snapshot = run.pressureHold.snapshot;
  need(gate.schema === 1 && gate.workflow_step === step.step && gate.task === run.executionId &&
    gate.run === native && gate.repository === run.repository.path && cwd === run.discardCheckout.path &&
    gate.tree === snapshot.tree && gate.unchanged === true && gate.passed === false &&
    gate.execution_finished === true && !gate.interrupted && !gate.start_error && !gate.recheck_of &&
    !gate.admission_hold && Array.isArray(commands) && Array.isArray(checks) && count > 0 && count <= commands.length &&
    same(commands, json(path.join(artifacts, 'fast-gate-plan.json'))) && calls.length === count &&
    fs.readdirSync(folder).length === count + 1, 'unexpected fast gate or check count');
  const commit = bytes(path.join(artifacts, 'commit.txt'));
  const prefix = '[ticket-' + run.executionId + ' ';
  const short = commit.toString().slice(prefix.length).split(']')[0];
  need(commit.toString().startsWith(prefix + short + '] ') && /^[a-f0-9]{7,64}$/.test(short) &&
    /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(base) && base.startsWith(short) && base !== snapshot.base,
  'unexpected commit');
  for (const [i, check] of checks.entries()) {
    const {row, guard} = calls[i], last = i === count - 1;
    need(check.cwd === cwd && same(check.command, commands[i]) && check.exit_code === (last ? 10 : 0) &&
      check.timed_out === false && check.stdout_matches === true && check.termination_confirmed !== false &&
      check.log === path.join(folder, (i + 1) + '.log') && Number.isFinite(check.started_at) &&
      Number.isFinite(check.finished_at) && check.started_at * 1000 <= row.binding.started &&
      Date.parse(guard.observed_at) <= check.finished_at * 1000 && check.finished_at * 1000 <= Date.parse(run.result.finishedAt) &&
      (!i || checks[i - 1].finished_at <= check.started_at), 'unexpected gate check or time');
    const log = bytes(check.log);
    need(sha(log) === check.sha256 && (!last || log.toString().trimEnd().split('\n').at(-1) ===
      'dolber-tree-guard: limit_stopped ' + guard.reason), 'check log differs');
  }
  const logs = directory(path.join(native, 'steps', String(step.step).padStart(3, '0') + '-prepare_review'));
  need(step.log_dir === path.relative(native, logs) && same(fs.readdirSync(logs), ['attempt-1-shell.txt']),
    'ambiguous gate attempt');
  const log = bytes(path.join(logs, 'attempt-1-shell.txt')), lines = log.toString().trimEnd().split('\n');
  need(lines.filter(line => line.includes('gate refused:')).length === 1 &&
    lines.at(-4) === '[err] gate ' + count + ': rc=10 stdout_matches=True log=' + checks.at(-1).log &&
    lines.at(-3) === '[err] ' + file &&
    lines.at(-2) === '[err] gate refused: checks failed or changed the candidate; receipt: ' + file &&
    step.message.startsWith('Host pressure hold at prepare_review (HOLD).') &&
    lines.at(-1) === '[out] <signal:HOLD>' + step.message + '</signal:HOLD>', 'gate stop differs');
  return {head: base, candidate: gate.candidate_sha, receipt: sha(raw), log: sha(log), commit: sha(commit)};
}

export function verifiedStop(run, dir, proof, rows, nativeId, exchange) {
  const {native, artifacts, journal, outcome} = proof;
  const control = run.hostStartup.control, snapshot = run.pressureHold.snapshot;
  const review = snapshot.sha256 !== sha('');
  need(typeof nativeId === 'string' && /^[a-zA-Z0-9_-]+$/.test(nativeId) &&
    typeof snapshot.sha256 === 'string' && /^[a-f0-9]{64}$/.test(snapshot.sha256), 'invalid native run or patch digest');
  directory(path.join(control, 'hold'));
  const route = [
    ['prepare', 'READY', 0], ['create_worktree', 'READY', 0],
    ...(review ? [['implement_code', 'OK', 0], ['prepare_review', 'HOLD', 0]] : [['implement_code', 'HOLD', 10]]),
    ['notify_failure', '__default__', 0]
  ];
  need(rows.length === route.length && route.every(([node, signal, code], index) => {
    const row = rows[index];
    return row.step === index + 1 && row.node === node && row.signal === signal && row.rc === code &&
      row.next === (route[index + 1]?.[0] ?? '__exit_fail__') && row.inputs_total === undefined &&
      row.attempts === 1 && row.fallback === false && row.timed_out === false;
  }), 'expected one interrupted implementation or fast gate');
  const step = rows.at(-2), origin = json(path.join(artifacts, 'origin.json'));
  need(origin.node === step.node && (review ? exchange.implement_code?.signal === 'OK' :
    !exists(path.join(artifacts, 'commit.txt'))) &&
    same(exchange, {tasks: [{address: run.task, revision: run.claim.tasks[0].revision}],
      round: 1, rework: false, gate_repairs: 0, commit_repairs: 0, git_repairs: 0,
      ...(review ? {implement_code: exchange.implement_code} : {})}), 'unexpected work before stop');
  const calls = finishedInvocations(control).sort((a, b) =>
    a.row.binding.step - b.row.binding.step || a.row.binding.started - b.row.binding.started);
  const files = fs.readdirSync(control);
  need((review ? calls.length > 2 && !files.some(name => name.startsWith('build-')) : calls.length === 2) &&
    files.filter(name => name.includes('-guard-')).length === calls.length, 'unexpected guard count');
  let previous = 0;
  for (const [index, {row, guard}] of calls.entries()) {
    const a = row.binding, entry = index < 2 ? rows[index + 1] : step, time = Date.parse(guard.observed_at);
    const last = index === calls.length - 1;
    need(typeof a.uuid === 'string' && typeof a.attempt === 'string' && typeof guard.observed_at === 'string' &&
      a.folder === native && a.run === nativeId && a.seat === null && a.step === entry.step &&
      a.node === entry.node && a.name === (index === 1 ? 'codex' : 'crew-host-exec') &&
      row.code === (last ? 10 : 0) && row.signal === null, 'guard invocation differs');
    checkAttempt(a, entry);
    need(guard.schema === 1 && guard.mode === 'prefix' && guard.root?.uid === process.getuid() &&
      guard.fail_closed === false && [undefined, false].includes(guard.survivors_unknown) &&
      Number.isSafeInteger(a.started) && a.started >= previous && time >= a.started &&
      time <= Date.parse(run.result.finishedAt), 'unexpected guard identity or timing');
    previous = time;
    if (!last) need(!row.pressure && guard.reason === 'ROOT_EXITED_CLEAN' && guard.outcome === 'clean_exit',
      'earlier invocation did not finish cleanly');
    else need(same(row.pressure, {uncertain: true}) && guard.outcome === 'limit_stopped' &&
      ['HOST_PRESSURE:host-pressure', 'HOST_PRESSURE:host-pressure.fd'].includes(guard.reason) &&
      !Object.hasOwn(guard, 'invocation_uuid') && !Object.hasOwn(guard, 'pressure_marker'),
    'expected a confirmed stop without a marker');
  }
  const {row} = calls.at(-1);
  return {schema: 1, task: run.task, run: run.claim.runId, executionId: run.executionId,
    reasonCode: run.result.reasonCode, invocation: row.binding.uuid, guard: row.sha256,
    ...(review ? {gate: stoppedGate(run, proof, step, calls.slice(2)), guards: sha(JSON.stringify(calls.map(c => c.row)))} : {}),
    journal, outcome, exchange: proof.exchange, patch: snapshot.sha256,
    launch: sha(bytes(path.join(dir, 'launch.json')))};
}
