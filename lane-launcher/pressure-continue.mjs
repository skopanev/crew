// Operator-only continuation. No claim mutation or second dispatch on ambiguous startup.
import fs from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual as equal} from 'node:util';
import {lock} from '../planning-joppa/run-files.mjs';
import {activeCount, save} from './runtime.mjs';
import {bytes, directory, exists, json, marker, need, once, sha} from './host-pressure.mjs';
import {runDispatchGate} from './dispatch-gate.mjs';
import {manualFiles} from './descriptor-stop.mjs';
import {inspectPressure} from './pressure-inspect.mjs';
import {checkoutPath} from './retained-checkout.mjs';
import {verifyHostCheckout} from './host-checkout.mjs';

function restoreInput(state) {
  const {run, area, plan: {pins, proof}, digest} = state;
  const adoption = {digest, run: pins.run, assignee: run.claim.assignee, revision: pins.revision};
  const patch = path.join(area, 'recovery.patch');
  // The restore applies the saved patch to its own base, then merges it with the current target.
  const manifest = {task: pins.task, patch, base: pins.base ?? pins.target, sha256: pins.sha256, bytes: proof.size,
    pressure: {digest, target: pins.target, tree: pins.tree, empty: !proof.size}};
  return {...manifest, sourcePatch: patch, hostDirectory: area, adoption};
}

function reserve(state, launch, file, pinFile, exclusions) {
  const {run: previous, original, area, plan, digest} = state;
  const dir = path.dirname(launch), checkout = checkoutPath(previous), archive = path.join(area, 'checkout');
  need(fs.statSync(dir).dev === previous.discardCheckout.dev && !exists(path.join(dir, 'continued-checkout.json')),
    'checkout needs a same-device archive and an unused proof path');
  // A crash from this point leaves a permanent reservation. Preserve every partial file for inspection.
  fs.mkdirSync(area, {mode: 0o700});
  const write = (name, data) => fs.writeFileSync(path.join(area, name), data, {mode: 0o600, flag: 'wx', flush: true});
  write('original.json', original);
  const manual = plan.proof.manual, input = manual ? null : restoreInput(state);
  const patch = bytes(previous.pressureHold.snapshot.patch);
  need(sha(patch) === plan.pins.sha256, 'patch changed before reservation');
  write('recovery.patch', patch);
  if (manual) {
    const raw = bytes(manualFiles(previous, manual.reserved).file);
    need(sha(raw) === manual.manifest, 'reserved correction changed');
    write('reservation.json', raw);
  } else {
    const {sourcePatch, hostDirectory, adoption, ...manifest} = input;
    once(path.join(area, 'recovery.json'), manifest);
    once(path.join(area, 'adopted.json'), adoption);
  }
  once(path.join(area, 'plan.json'), {plan, digest});
  const run = {};
  for (const key of ['ticket', 'workspace', 'config', 'task', 'taskRevision', 'tasks', 'repositoryId', 'executionId',
    'deliveryBranch', 'joppaWorker', 'workflow', 'claim', 'requirement', 'repository'])
    run[key] = structuredClone(previous[key]);
  run.engine = plan.engine;
  run.config.engine = plan.engine.root;
  if (input) {
    run.claim.ticket.overtimeRecovery = input;
    run.claim.tasks[0].ticket = run.claim.ticket;
  }
  run.runFolder = path.join(dir, 'continued-lane');
  fs.mkdirSync(run.runFolder, {mode: 0o700});
  run.createdAt = new Date().toISOString();
  run.worker = {pid: process.pid, startedAt: run.createdAt};
  run.pressureContinuation = {launch, file, pinFile, digest, area, archive, exclusions};
  const st = fs.lstatSync(directory(checkout));
  need(st.ino === previous.discardCheckout.ino && st.dev === previous.discardCheckout.dev &&
    !exists(archive) && !marker(run.config.sharedLockDir) && bytes(launch).equals(original), 'source changed before archive');
  fs.renameSync(checkout, archive);
  const moved = fs.lstatSync(directory(archive));
  need(st.dev === moved.dev && st.ino === moved.ino && bytes(launch).equals(original), 'archive identity changed');
  save(launch, run);
  return run;
}

// The worker owns worker.lock. Keep the dispatcher mutex until its PID occupies a visible slot.
export async function admitContinuation(launch, file, pinFile, option, approval, ...rest) {
  need(option === '--continue' && /^[a-f0-9]{64}$/.test(approval) && !rest.length &&
    process.argv[2] === launch && path.isAbsolute(file) && path.isAbsolute(pinFile), 'use absolute paths and a preview digest');
  const first = await inspectPressure(launch, file, pinFile);
  need(first.digest === approval, 'review the current preview digest');
  const config = first.run.config;
  const unlock = await lock(path.join(config.stateDir, 'dispatcher.lock'), 'mutex');
  try {
    const exclusions = await runDispatchGate(config, {dir: path.dirname(launch)}) ?? {};
    const state = await inspectPressure(launch, file, pinFile, {exclusions});
    need(state.digest === approval && activeCount(config, []) < config.limit, 'preview changed or no free lane');
    return reserve(state, launch, file, pinFile, exclusions);
  } finally { unlock(); }
}

export async function beforeContinuation(run, native) {
  const {launch, file, pinFile, digest, area, exclusions} = run.pressureContinuation;
  const state = await inspectPressure(launch, file, pinFile, {archived: true, exclusions});
  const manual = state.plan.proof.manual;
  if (manual) {
    need(equal(run.claim, state.run.claim) && sha(bytes(path.join(area, 'reservation.json'))) === manual.manifest &&
      !exists(path.join(area, 'handoff')) && !exists(path.join(area, 'starting.json')) &&
      sha(bytes(path.join(area, 'recovery.patch'))) === state.plan.pins.sha256 &&
      equal(json(path.join(area, 'plan.json')), {plan: state.plan, digest}), 'manual continuation changed');
  } else {
    const input = restoreInput(state);
    need(equal(run.claim.ticket.overtimeRecovery, input) && sha(bytes(input.patch)) === input.sha256 &&
      equal(json(path.join(area, 'adopted.json')), input.adoption), 'restore input changed');
  }
  need(state.digest === digest && state.area === area && run.recoveryBase === state.plan.pins.target &&
    run.deliveryBranch === state.run.deliveryBranch &&
    !exists(path.join(area, 'attempt.json')) && !exists(path.join(area, 'restored.json')) &&
    equal(json(launch), JSON.parse(JSON.stringify(run))) && native.env.HOST_CHECKOUT_PREPARED === run.hostCheckout.file,
  'continuation state changed before launch');
  verifyHostCheckout(run.hostCheckout.file, checkoutPath(run), run.executionId);
  need(!marker(run.config.sharedLockDir), 'pressure returned before launch');
  if (manual) once(path.join(run.hostStartup.control, 'manual-continuation.json'), {digest});
  once(path.join(area, 'starting.json'), {digest, pid: process.pid});
}

export function holdContinuation(run, result) {
  if (!run.pressureContinuation || result.status === 'exited' && result.code === 0 && !result.signal &&
    !result.cleanupError && !result.publicationUncertain && !result.postLandWarning) return false;
  Object.assign(result, {status: 'held', reasonCode: 'PRESSURE_CONTINUATION_HELD',
    held: true, released: false, blocked: false, completed: false});
  return true;
}
