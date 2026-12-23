// The original held outcome and receipt remain the evidence for the next worker.
import fs from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual as same} from 'node:util';
import {acquireFileLock, ownsFileLock} from '../planning-joppa/file-lock.mjs';
import {lock} from '../planning-joppa/run-files.mjs';
import {bytes, directory, exists, marker, need, once, sha} from './host-pressure.mjs';
import {durable} from './interrupted-proof.mjs';
import {mutateTasks} from './joppa-common.mjs';
import {closeJoppaClients} from './joppa-api.mjs';
import {pressureClaim, pressureRequest, recoveryNote, confirmRelease} from './pressure-claim.mjs';
import {pressureProof} from './pressure-proof.mjs';
import {pressureSource, pressureTarget} from './pressure-source.mjs';

import {inputFile} from './interrupted-work.mjs';
import {preserveSnapshot} from './overtime-recovery.mjs';

function reserveAdmission(run, file, task, plan, digest) {
  const {source, proof} = plan;
  if (!proof.stop?.gate || run.repairDelivery) return null;
  const admission = {digest, target: source.target, tree: source.tree, proposed: source.proposed,
    revision: task.current_revision + 1, receipt: proof.receipt};
  const recovery = preserveSnapshot(run, file, run.pressureHold.snapshot, task, admission);
  need(recovery.sha256 === proof.stop.patch && recovery.bytes > 0, 'saved patch changed');
  const pointer = inputFile(run.config, run.task);
  fs.mkdirSync(path.dirname(pointer), {recursive: true, mode: 0o700});
  const record = {task: run.task, launch: file, state: 'pending', recovery};
  once(pointer, record);
  return {pointer, record};
}

async function inspect(file, summary) {
  const dir = directory(path.dirname(file)), raw = bytes(file), run = JSON.parse(raw);
  need(path.basename(file) === 'launch.json' && path.dirname(dir) === path.join(directory(run.config.stateDir), 'runs') &&
    !((fs.statSync(dir).mode | fs.statSync(file).mode) & 0o077), 'select a private launch');
  const mutex = path.join(directory(path.join(run.config.stateDir, 'dispatcher.lock')), 'mutex');
  const proof = pressureProof(run, dir);
  const note = recoveryNote(run, proof.receipt, bytes(summary).toString('utf8'));
  const target = await pressureTarget(run);
  const source = pressureSource(run, dir, proof.artifacts, target, proof.stop?.gate);
  const claim = await pressureClaim(run);
  need(bytes(file).equals(raw), 'launch changed');
  const action = run.repairDelivery ? 'retain the original Tester repair without a patch import' :
    proof.stop?.gate ? 'reserve one source restore for the next claim' : 'keep the source in the archive';
  const plan = {schema: 1, action: 'archive checkout, record recovery note, release one claim and ' + action,
    launch: sha(raw), task: run.task, holder: run.claim.assignee, revision: claim.revision,
    acceptance: claim.acceptance, contract: claim.contract, proof, source, note};
  return {dir, run, mutex, plan, claim, digest: sha(JSON.stringify(plan))};
}

function archiveSource(source, digest) {
  const {checkout, archive, dev, ino} = source;
  const root = path.dirname(archive);
  fs.mkdirSync(archive, {mode: 0o700});
  const destination = path.join(archive, path.basename(checkout));
  once(path.join(archive, 'plan.json'), {source, digest, destination});
  const current = fs.lstatSync(directory(checkout));
  need(current.dev === dev && current.ino === ino && !exists(destination), 'checkout identity changed');
  fs.renameSync(checkout, destination);
  const saved = fs.lstatSync(directory(destination));
  need(!exists(checkout) && saved.dev === dev && saved.ino === ino, 'archive changed');
  for (const folder of [archive, root]) {
    const fd = fs.openSync(folder, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  }
  return destination;
}

export async function recoverPressure(file, summary, apply) {
  let dispatch, recovery, native;
  try {
    const {dir, mutex, plan, digest} = await inspect(file, summary);
    const nativeFile = path.join(plan.proof.native, '.lock');
    if (!apply) {
      const probe = await acquireFileLock(nativeFile, {create: false});
      probe();
      return {plan, digest};
    }
    need(apply === digest, 'preview differs');
    dispatch = await acquireFileLock(mutex, {create: false});
    recovery = await lock(dir, 'interrupted-recovery.lock');
    native = await acquireFileLock(nativeFile, {create: false});
    const fresh = await inspect(file, summary);
    const {run, claim} = fresh;
    const locked = () => ownsFileLock(dispatch, mutex) && ownsFileLock(native, nativeFile) &&
      ownsFileLock(recovery, path.join(dir, 'interrupted-recovery.lock'));
    need(fresh.digest === digest && fresh.mutex === mutex && locked(), 'execution or lock changed');
    const {source, proof, note} = plan;
    need(await pressureTarget(run) === source.target && same(pressureProof(run, dir), proof) &&
      same(pressureSource(run, dir, proof.artifacts, source.target, proof.stop?.gate), source) &&
      !marker(run.config.sharedLockDir) && sha(bytes(file)) === plan.launch && locked(), 'evidence changed before release');
    const request = pressureRequest(run, claim, note);
    const prepared = path.join(dir, 'pressure-release.json');
    once(prepared, {digest, plan, request});
    if (proof.stop) {
      const file = path.join(dir, 'verified-stop.json');
      once(file, proof.stop);
      need(sha(bytes(file)) === proof.receipt, 'stop receipt differs');
    }
    const transfer = reserveAdmission(run, file, claim.task, plan, digest);
    const destination = archiveSource(source, digest);
    need(await pressureTarget(run) === source.target, 'publication state changed after archive');
    need(locked() && !marker(run.config.sharedLockDir) && sha(bytes(file)) === plan.launch, 'inspect archived checkout');
    let failure;
    try { await mutateTasks(run, request); }
    catch (error) { failure = error; }
    let revision;
    try { revision = await confirmRelease(run, claim, note); }
    catch (error) { throw Error('Inspect ' + prepared + ' before retry: ' + (failure ?? error).message); }
    const receipt = {digest, request: request.request_id, destination, revision, note: note.id,
      ...(transfer ? {recovery: transfer.record.recovery} : {}),
      readbackOnly: Boolean(failure), confirmedAt: new Date().toISOString()};
    once(path.join(dir, 'pressure-released.json'), receipt);
    need(locked() && sha(bytes(file)) === plan.launch, 'release confirmed but launch changed');
    durable(file, {...run, pressureRecovery: receipt, releaseConfirmed: true});
    if (transfer) {
      need(locked() && same(JSON.parse(bytes(transfer.pointer)), transfer.record), 'source reservation changed');
      durable(transfer.pointer, {...transfer.record, state: 'released'});
    }
    return {task: run.task, receipt};
  } finally { native?.(); recovery?.(); dispatch?.(); closeJoppaClients(); }
}
