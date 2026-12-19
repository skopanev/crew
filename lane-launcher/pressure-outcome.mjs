// A pressure hold keeps the current claim. A release always needs a separate decision.
import fs from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual as equal} from 'node:util';
import {directory, exists, json, need, once, policy, policyFor, stopped} from './host-pressure.mjs';
import {pressureEvidence} from './pressure-invocation.mjs';
import {hostWriterGone} from './host-cleanup.mjs';
import {saveRecovery} from './failed-checkout.mjs';
import {executionId} from './joppa-common.mjs';
import {overtimeContexts} from './overtime-policy.mjs';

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
      need(rows.filter(r => r.index === binding.seat.index && r.key === binding.seat.key).length === 1,
        'pool seat changed');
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
  once(file, {schema: 1, claim: policyFor(run), episode: key, stops, snapshot,
    contexts: overtimeContexts(run.claim.contexts), repository: run.repository.id});
  return file;
}
export function pressureOutcome(run, result, announce) {
  if (run.hostStartup?.holdProtocol !== 1 || !run.launchPgid) return false;
  const root = run.hostStartup.control;
  let info;
  try {
    need(equal(policy(root), policyFor(run)), 'claim or control changed');
    need(!result.cleanupError && hostWriterGone(run), 'native writers unconfirmed');
    const folder = evidenceFolder(run);
    const artifacts = path.join(folder, 'artifacts');
    const origin = path.join(artifacts, 'origin.json');
    const stops = pressureEvidence(root);
    const log = path.join(folder, 'journal.jsonl');
    const routed = exists(log) && fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean)
      .some(line => JSON.parse(line).signal === 'HOLD');
    if (!routed && !stopped(root) && !stops.length && !(exists(origin) && json(origin).signal === 'HOLD')) return false;
    need(run.executionId === executionId(run.task) && directory(artifacts), 'unexpected task or artifacts');
    const snapshot = preserve(run, artifacts);
    info = {snapshot};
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
