// A pressure stop after startup keeps the claim and source.
import fs from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual as equal} from 'node:util';
import {directory, exists, json, marker, need, once, policy, policyFor, pressureEnabled, stopped} from './host-pressure.mjs';
import {pressureEvidence} from './pressure-invocation.mjs';
import {hostWriterGone} from './host-cleanup.mjs';
import {saveRecovery} from './failed-checkout.mjs';
import {executionId} from './joppa-common.mjs';
import {overtimeContexts} from './overtime-policy.mjs';
import {releaseTaskClaims} from './claim-guard.mjs';

// A marker can appear after dispatch accepts the claim. Check before any checkout or native process.
export async function checkStartupPressure(run, persist) {
  if (run.config.laneRuntime !== 'host' || run.launchPgid || run.hostStartup || !pressureEnabled(run)) return;
  let source;
  try {
    source = marker(policyFor(run).lock);
    if (!source) return;
    run.startupPressure = {source};
    await releaseTaskClaims(run, persist, 'HOST_PRESSURE before checkout. Release only this claim.');
  } catch (error) {
    run.startupPressure = {source, error: error.message};
    persist();
    throw error;
  }
  throw new Error('HOST_PRESSURE before checkout. The Task is available for retry.');
}

function evidenceFolder(run) {
  const root = directory(run.runFolder);
  need(root === path.join(run.hostStartup.control, 'runs'), 'wrong run root');
  const folders = fs.readdirSync(root).filter(name => fs.lstatSync(path.join(root, name)).isDirectory());
  need(folders.length === 1, 'ambiguous native run');
  return directory(path.join(root, folders[0]));
}
function preserve(run, artifacts) {
  const checkout = directory(path.join(run.config.worktreeRoot, run.executionId));
  const owner = run.discardCheckout, current = fs.lstatSync(checkout);
  need(owner?.path === checkout && owner.dev === current.dev && owner.ino === current.ino &&
    !owner.removed && directory(path.join(checkout, '.git')), 'unconfirmed checkout owner');
  return saveRecovery(run, checkout, artifacts, {details: true});
}
function checkAttempt(binding, row) {
  const match = /^([0-9]{3,})(?:\.i([1-9][0-9]*))?\.([pf])([1-9][0-9]*)$/.exec(binding.attempt);
  need(match && Number(match[1]) === binding.step && (match[2] || null) ===
    (binding.seat ? String(binding.seat.index) : null), 'attempt step or input changed');
  // The journal counts both phases together. A fallback without exact phase totals is ambiguous.
  need(row.fallback === false && match[3] === 'p' && Number.isSafeInteger(row.attempts) &&
    Number(match[4]) <= row.attempts, 'attempt outside recorded primary phase');
}
function receipt(run, folder, stops, snapshot) {
  const root = run.hostStartup.control, key = stops[0].source.episode;
  const journal = fs.readFileSync(path.join(folder, 'journal.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  for (const {source, binding} of stops) {
    const row = journal.filter(entry => entry.step === binding.step);
    need(source.episode === key && binding.folder === folder && row.length === 1 &&
      row[0].node === binding.node, 'different native step or episode');
    if (binding.seat) {
      const file = path.join(folder, 'steps', String(binding.step).padStart(3, '0') + '-' + binding.node, 'manifest.jsonl');
      const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
      const seat = rows.filter(r => r.index === binding.seat.index);
      need(row[0].inputs_total === binding.seat.count && seat.length === 1 && seat[0].key === binding.seat.key,
        'pool seat or input count changed');
      checkAttempt(binding, seat[0]);
    } else {
      need(row[0].inputs_total === undefined, 'pool binding is missing');
      checkAttempt(binding, row[0]);
    }
  }
  need(journal.some(row => row.signal === 'HOLD') && !journal.some(row =>
    ['git_landing', 'notify_success', 'tester_handoff'].includes(row.node)), 'no clean hold route');
  need(hostWriterGone(run) && equal(pressureEvidence(root), stops), 'stop evidence changed');
  const state = directory(fs.realpathSync(run.config.stateDir));
  const holds = path.join(state, 'pressure-holds');
  if (!exists(holds)) fs.mkdirSync(holds, {mode: 0o700, recursive: true});
  const task = path.join(directory(holds), executionId(run.task));
  if (!exists(task)) fs.mkdirSync(task, {mode: 0o700, recursive: true});
  const file = path.join(directory(task), key + '.json');
  const record = {schema: 1, claim: policyFor(run), episode: key, stops, snapshot,
    contexts: overtimeContexts(run.claim.contexts), repository: run.repository.id};
  need(equal(marker(record.claim.lock), stops[0].source), 'episode ended or changed before recording');
  once(file, record);
  return file;
}
export function pressureOutcome(run, result, announce) {
  const recovery = run.claim?.ticket?.overtimeRecovery;
  if (recovery?.pressure && !run.releaseRequest && !run.releaseConfirmed) {
    // A restore conflict is not permission to start fresh or to discard this checkout.
    try {
      const file = path.join(directory(recovery.hostDirectory), 'restored.json');
      need(equal(json(file), {...recovery.adoption, head: recovery.pressure.target, merged: recovery.pressure.tree}),
        'restore did not confirm the approved tree');
    } catch (error) {
      run.pressureImportError = error.message;
      Object.assign(result, {status: 'held', reasonCode: 'PRESSURE_IMPORT_HELD',
        held: true, released: false, blocked: false, completed: false});
      announce('[lane] HOLD ' + run.task + ' · inspect the pressure import and keep the original patch');
      return true;
    }
  }
  if (run.hostStartup?.holdProtocol !== 1 || !run.launchPgid) return false;
  const root = run.hostStartup.control;
  let info;
  try {
    need(equal(policy(root), policyFor(run)), 'claim or control changed');
    need(!result.cleanupError && hostWriterGone(run), 'native writers unconfirmed');
    const folder = evidenceFolder(run);
    const artifacts = path.join(folder, 'artifacts');
    const origin = path.join(artifacts, 'origin.json');
    let stops, uncertain;
    try {
      stops = pressureEvidence(root);
      const log = path.join(folder, 'journal.jsonl');
      const routed = exists(log) && fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean)
        .some(line => JSON.parse(line).signal === 'HOLD');
      if (!routed && !stopped(root) && !stops.length && !(exists(origin) && json(origin).signal === 'HOLD')) return false;
    } catch (error) {
      // The writer check succeeded. Preserve the source even if the episode cannot be proven.
      uncertain = error;
    }
    need(run.executionId === executionId(run.task) && directory(artifacts), 'unexpected task or artifacts');
    const snapshot = preserve(run, artifacts);
    info = {snapshot};
    if (uncertain) throw uncertain;
    need(result.code !== 0 && !result.signal && !run.releaseConfirmed && !run.completionRequest &&
      stops.length && !['landing.txt', 'tester-offer.json'].some(file => exists(path.join(artifacts, file))),
    'unconfirmed stop or possible publication');
    info.receipt = receipt(run, folder, stops, snapshot);
  } catch (error) {
    info = {...info, error: error.message};
  }
  run.pressureHold = info;
  Object.assign(result, {status: 'held', reasonCode: info.receipt ? 'HOST_PRESSURE' : 'HOLD_UNCONFIRMED',
    held: true, released: false, blocked: false, completed: false});
  announce('[lane] HOLD ' + run.task + ' ' + (info.receipt || info.error));
  return true;
}
