// Bind the body to its private control directory before calling the supervisor.
import fs from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual as equal} from 'node:util';
import {attempt, bytes, decision, json, marker, need, publishInvocation, policy, sha, stop} from './host-pressure.mjs';

const names = root => fs.readdirSync(root).filter(n => n.startsWith('invocation-') && n.endsWith('.json')).sort();
const receiptName = (root, a) => path.join(root, a.name + '-guard-' + a.uuid + '.json');
export function workflowDecision(root, env) {
  try {
    if (decision(root, env) !== 'CONTINUE') return 'HOLD';
    const current = env.MEDULLA_INPUT_INDEX ? {seat: {key: env.MEDULLA_INPUT_KEY}, run: env.MEDULLA_RUN_ID} : null;
    return pressureEvidence(root, current).length ? stop(root) : 'CONTINUE';
  } catch { return stop(root); }
}
export function beginAttempt(root, name, id, env) {
  try {
    if (decision(root, env) !== 'CONTINUE') return null;
    const binding = attempt(root, env, name, id);
    need(!pressureEvidence(root, binding).length, 'previous attempt stopped');
    publishInvocation(path.join(root, 'attempt-' + id + '.json'), binding);
    return binding;
  } catch { stop(root); return null; }
}
export function observeGuard(root, binding, result) {
  try {
    const raw = bytes(receiptName(root, binding)), guard = JSON.parse(raw);
    need(guard.stop_confirmed === true && guard.survivors_unknown !== true &&
      equal(guard.survivors, []) && guard.fail_closed !== true, 'uncertain guard');
    if (!String(guard.reason).startsWith('HOST_PRESSURE:')) return null;
    stop(root);
    const source = marker(binding.lock);
    // The guard must sample the marker when it decides to stop, before waiting for the tree.
    need(source && guard.invocation_uuid === binding.uuid && equal(guard.pressure_marker, source) &&
      guard.reason === 'HOST_PRESSURE:' + source.name && result.code === 10 && !result.signal,
      'unbound pressure stop');
    return {source, seen: Date.now(), digest: sha(raw)};
  } catch { stop(root); return {uncertain: true}; }
}
function* checkedInvocations(root, current) {
  const identity = policy(root);
  for (const name of names(root)) {
    const row = json(path.join(root, name)), a = row.binding;
    need(row.schema === 1 && (!current || a.run === current.run) &&
      /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(a.uuid) &&
      name === 'invocation-' + a.uuid + '.json' && /^[a-z0-9-]+$/.test(a.name) &&
      equal(a, json(path.join(root, 'attempt-' + a.uuid + '.json'))) &&
      Object.entries(identity).every(([key, value]) => value === a[key]) &&
      row.receipt === receiptName(root, a), 'invocation differs');
    if (row.state === 'running' && current) {
      // Only a concurrent pool seat or another command in the same shell can be in flight.
      need((!current.step || a.step === current.step) &&
        (a.seat && current.seat?.key && a.seat.key !== current.seat.key ||
          a.attempt === current.attempt && a.name === 'crew-host-exec' && current.name === a.name),
      'prior invocation unfinished');
      continue;
    }
    need(row.state === 'finished' && row.verified === true, 'prior verification failed');
    const data = bytes(row.receipt);
    need(sha(data) === row.sha256, 'receipt changed');
    const guard = JSON.parse(data);
    need(guard.stop_confirmed === true && guard.survivors_unknown !== true && equal(guard.survivors, []) &&
      guard.fail_closed !== true, 'writers unconfirmed');
    yield {row, guard};
  }
  need(current || fs.readdirSync(root).filter(n => /^attempt-.*\.json$/.test(n)).length === names(root).length,
    'some attempts lack a receipt');
}
export const finishedInvocations = root => [...checkedInvocations(root, null)];

export function pressureEvidence(root, current = null) {
  const found = [];
  for (const {row, guard} of checkedInvocations(root, current)) {
    const a = row.binding;
    if (!row.pressure && !String(guard.reason).startsWith('HOST_PRESSURE:')) continue;
    const source = row.pressure?.source, time = Date.parse(guard.observed_at);
    need(row.pressure?.digest === row.sha256 && source && guard.invocation_uuid === a.uuid &&
      equal(guard.pressure_marker, source) &&
      ['host-pressure', 'host-pressure.fd'].includes(source.name) &&
      source.source === path.join(a.lock, source.name) &&
      source.episode === sha(JSON.stringify([source.source, source.id, source.hash])) &&
      guard.schema === 1 && guard.mode === 'prefix' && guard.root?.uid === process.getuid() &&
      guard.fail_closed === false && row.code === 10 && row.signal === null &&
      guard.outcome === 'limit_stopped' && guard.reason === 'HOST_PRESSURE:' + source.name &&
      time >= a.started && time <= row.pressure.seen && source.id.slice(2, 5).every(n =>
        BigInt(n) / 1000000n <= BigInt(time)), 'receipt has no matching pressure episode');
    found.push({binding: a, sha256: row.sha256, source});
  }
  return found;
}
