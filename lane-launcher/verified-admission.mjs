// A failed acquire has no build invocation. Bind the last completed check to its guard.
import fs from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual as same} from 'node:util';
import {bytes, directory, json, need, sha} from './host-pressure.mjs';
import {finishedInvocations} from './pressure-invocation.mjs';
import {checkAttempt} from './pressure-outcome.mjs';

export const admissionHold = run => run.result.reasonCode === 'HOLD_UNCONFIRMED' &&
  !Object.hasOwn(run.pressureHold, 'receipt') &&
  run.pressureHold.error === 'HOST_HOLD: unconfirmed stop or possible publication';

function admissionGate(run, {native, artifacts}, step) {
  const root = directory(path.join(artifacts, 'gates'));
  const incomplete = [];
  for (const name of fs.readdirSync(root).sort()) {
    need(/^[a-f0-9]{32}$/.test(name), 'unexpected gate file');
    const folder = directory(path.join(root, name));
    const raw = bytes(path.join(folder, 'receipt.json')), gate = JSON.parse(raw);
    if (gate.execution_finished === true && gate.workflow_step < step.step) continue;
    incomplete.push({gate, folder, receipt: sha(raw)});
  }
  need(incomplete.length === 1, 'expected a single incomplete gate');
  const {gate, folder, receipt} = incomplete[0], {checks, commands, cwd} = gate;
  const count = checks.length;
  need(gate.schema === 1 && gate.workflow_step === step.step && gate.task === run.executionId &&
    gate.run === native && gate.repository === run.repository.path && cwd === run.discardCheckout.path &&
    gate.tree === run.pressureHold.snapshot.tree && gate.unchanged === true && gate.passed === false &&
    gate.execution_finished === false && !gate.interrupted && !gate.start_error && !gate.recheck_of &&
    count > 0 && commands.length === count + 1 && same(commands, json(path.join(artifacts, 'fast-gate-plan.json'))) &&
    typeof commands[count] === 'string' && /\/dolber-build\.mjs["']?$/.test(commands[count]),
  'unexpected candidate or gate plan');
  need(fs.readdirSync(folder).length === count + 1 && checks.every((check, i) =>
    check.cwd === cwd && same(check.command, commands[i]) && check.exit_code === 0 &&
    check.stdout_matches === true && check.timed_out === false && check.log === path.join(folder, (i + 1) + '.log') &&
    sha(bytes(check.log)) === check.sha256), 'check failed, log changed or extra gate output');
  const logs = directory(path.join(native, 'steps', String(step.step).padStart(3, '0') + '-prepare_review'));
  need(step.log_dir === path.relative(native, logs) && same(fs.readdirSync(logs), ['attempt-1-shell.txt']),
    'ambiguous gate attempt');
  const raw = bytes(path.join(logs, 'attempt-1-shell.txt')), lines = raw.toString().trimEnd().split('\n');
  const refusal = /^\[err\] gate refused: Host admission refused: acquire failed \((75|SIGKILL|HOST_HOLD)\)$/.exec(lines.at(-2));
  need(refusal && lines.filter(line => line.includes('gate refused:')).length === 1 &&
    lines.at(-3) === '[err] gate ' + count + ': rc=0 stdout_matches=True log=' + checks.at(-1).log &&
    lines.at(-1) === '[out] <signal:HOLD>' + step.message + '</signal:HOLD>' &&
    step.message.startsWith('Host pressure hold at prepare_review (HOLD).') &&
    same(gate.admission_hold, refusal[1] === 'HOST_HOLD' ? {schema: 1, index: count, state: 'not-started'} : undefined),
  'missing pre-spawn admission refusal');
  return {checks, receipt, log: sha(raw), head: gate.base, candidate: gate.candidate_sha};
}

function admissionGuards(run, native, nativeId, rows, checks) {
  const root = run.hostStartup.control, step = rows.at(-2), files = fs.readdirSync(root);
  const calls = finishedInvocations(root).sort((a, b) => a.row.binding.started - b.row.binding.started);
  need(files.filter(name => name.includes('-guard-')).length === calls.length &&
    !files.some(name => name.startsWith('build-')), 'unbound guard or build preparation');
  const current = [];
  for (const {row, guard} of calls) {
    const a = row.binding, entry = rows[a.step - 1], time = Date.parse(guard.observed_at);
    need(a.folder === native && a.run === nativeId && entry?.node === a.node && a.step <= step.step &&
      !row.pressure && row.signal === null && Number.isSafeInteger(row.code) &&
      guard.schema === 1 && guard.mode === 'prefix' && guard.root?.uid === process.getuid() &&
      guard.fail_closed === false && guard.reason === 'ROOT_EXITED_CLEAN' && guard.outcome === 'clean_exit' &&
      Number.isSafeInteger(a.started) && time >= a.started && time <= Date.parse(run.result.finishedAt),
    'uncertain invocation or stop');
    if (!a.seat) checkAttempt(a, entry);
    else need(entry.node === 'expert_review' && entry.inputs_total === a.seat.count, 'unexpected pool seat');
    if (a.step !== step.step) continue;
    need(a.name === 'crew-host-exec' && a.seat === null && row.code === 0, 'unexpected check invocation');
    current.push({row, time});
  }
  // An ordinary commit has a preflight call. An unchanged repair starts with the first check.
  const offset = run.repairDelivery ? 0 : 1;
  need(current.length === checks.length + offset && checks.every((check, i) => {
    const {row, time} = current[i + offset];
    return check.started_at * 1000 <= row.binding.started && time <= check.finished_at * 1000 &&
      (!current[i + offset - 1] || current[i + offset - 1].time <= check.started_at * 1000);
  }), 'gate invocation count or times differ');
  const {row} = current.at(-1);
  return {invocation: row.binding.uuid, guard: row.sha256, guards: sha(JSON.stringify(calls.map(c => c.row)))};
}

export function verifiedAdmission(run, dir, proof, rows, nativeId, exchange) {
  const {native, artifacts, journal, outcome} = proof, step = rows.at(-2), last = rows.at(-1);
  directory(path.join(run.hostStartup.control, 'hold'));
  const allowed = ['prepare', 'create_worktree', 'implement_code', 'prepare_review', 'expert_review',
    'expert_review_synthesis', 'reject_gate', 'notify_failure'];
  if (run.repairDelivery) allowed.push('delivery_repair');
  need(admissionHold(run) && /^[a-zA-Z0-9_-]+$/.test(nativeId) &&
    rows.every((r, i) => r.step === i + 1 && allowed.includes(r.node) &&
      r.next === (rows[i + 1]?.node ?? '__exit_fail__') && (r === step || r.signal !== 'HOLD')) &&
    rows[0].node === 'prepare' && rows[1].node === 'create_worktree' && rows.at(-3).node === 'implement_code' &&
    step.node === 'prepare_review' && step.signal === 'HOLD' && last.node === 'notify_failure' &&
    last.signal === '__default__' && [step, last].every(r => r.attempts === 1 && r.rc === 0 &&
      r.fallback === false && r.timed_out === false && r.inputs_total === undefined) &&
    json(path.join(artifacts, 'origin.json')).node === step.node &&
    same(exchange.tasks, [{address: run.task, revision: run.claim.tasks[0].revision}]),
  'expected a terminal review admission hold');
  const {checks, ...gate} = admissionGate(run, proof, step);
  const guards = admissionGuards(run, native, nativeId, rows, checks);
  return {schema: 1, task: run.task, run: run.claim.runId, executionId: run.executionId,
    reasonCode: run.result.reasonCode, ...guards, gate, journal, outcome, exchange: proof.exchange,
    patch: run.pressureHold.snapshot.sha256, launch: sha(bytes(path.join(dir, 'launch.json')))};
}
