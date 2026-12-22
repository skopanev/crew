// A missing marker cannot prove an episode. Verify the stopped first attempt independently.
import fs from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual as same} from 'node:util';
import {bytes, directory, exists, json, need, sha} from './host-pressure.mjs';
import {finishedInvocations} from './pressure-invocation.mjs';
import {checkAttempt} from './pressure-outcome.mjs';

export function verifiedStop(run, dir, proof, rows, nativeId, exchange) {
  const {native, artifacts, journal, outcome} = proof;
  const control = run.hostStartup.control;
  need(typeof nativeId === 'string' && /^[a-zA-Z0-9_-]+$/.test(nativeId) &&
    run.pressureHold.snapshot.sha256 === sha(''), 'expected a native run with an empty patch');
  directory(path.join(control, 'hold'));
  const route = [
    ['prepare', 'READY', 0], ['create_worktree', 'READY', 0],
    ['implement_code', 'HOLD', 10], ['notify_failure', '__default__', 0]
  ];
  need(rows.length === route.length && route.every(([node, signal, code], index) => {
    const row = rows[index];
    return row.step === index + 1 && row.node === node && row.signal === signal && row.rc === code &&
      row.next === (route[index + 1]?.[0] ?? '__exit_fail__') && row.inputs_total === undefined &&
      row.attempts === 1 && row.fallback === false && row.timed_out === false;
  }), 'expected one interrupted implementation');
  const origin = path.join(artifacts, 'origin.json');
  need(json(origin).node === 'implement_code' && !exists(path.join(artifacts, 'commit.txt')) &&
    same(exchange, {tasks: [{address: run.task, revision: run.claim.tasks[0].revision}],
      round: 1, rework: false, gate_repairs: 0, commit_repairs: 0, git_repairs: 0}),
  'unexpected work before stop');
  const calls = finishedInvocations(control).sort((a, b) => a.row.binding.step - b.row.binding.step);
  need(calls.length === 2 && fs.readdirSync(control).filter(name => name.includes('-guard-')).length === 2,
    'unexpected guard count');
  let previous = 0;
  for (const [index, {row, guard}] of calls.entries()) {
    const a = row.binding, step = rows[index + 1], time = Date.parse(guard.observed_at);
    need(typeof a.uuid === 'string' && typeof a.attempt === 'string' && typeof guard.observed_at === 'string' &&
      a.folder === native && a.run === nativeId && a.seat === null && a.step === step.step &&
      a.node === step.node && a.name === (index ? 'codex' : 'crew-host-exec') &&
      row.code === step.rc && row.signal === null, 'guard invocation differs');
    checkAttempt(a, step);
    need(guard.schema === 1 && guard.mode === 'prefix' && guard.root?.uid === process.getuid() &&
      guard.fail_closed === false && [undefined, false].includes(guard.survivors_unknown) &&
      Number.isSafeInteger(a.started) && a.started >= previous && time >= a.started &&
      time <= Date.parse(run.result.finishedAt), 'unexpected guard identity or timing');
    previous = time;
    if (!index) need(!row.pressure && guard.reason === 'ROOT_EXITED_CLEAN' && guard.outcome === 'clean_exit',
      'checkout did not finish cleanly');
    else need(same(row.pressure, {uncertain: true}) && guard.outcome === 'limit_stopped' &&
      ['HOST_PRESSURE:host-pressure', 'HOST_PRESSURE:host-pressure.fd'].includes(guard.reason) &&
      !Object.hasOwn(guard, 'invocation_uuid') && !Object.hasOwn(guard, 'pressure_marker'),
    'expected a confirmed stop without a marker');
  }
  const {row} = calls[1];
  return {schema: 1, task: run.task, run: run.claim.runId, executionId: run.executionId,
    reasonCode: run.result.reasonCode, invocation: row.binding.uuid, guard: row.sha256,
    journal, outcome, exchange: proof.exchange, patch: run.pressureHold.snapshot.sha256,
    launch: sha(bytes(path.join(dir, 'launch.json')))};
}
