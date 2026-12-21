// The coordinator calls this under the offer lock, before preparation.
// A hold never authorizes a refusal, a release, a cleanup or a new candidate.
import fs from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual as same} from 'node:util';
import {bytes, directory, exists, sha} from './host-pressure.mjs';
import {checkLaunch, need} from './refusal-evidence.mjs';
import {inspectStoppedCheckout} from './checkout-recovery.mjs';
import {digest, tokenId} from './tester-receipt.mjs';

function missing(run, decision) {
  const tmp = run.laneTmp, scratch = run.hostStartup.scratch;
  need(path.isAbsolute(tmp) && scratch.path === tmp && path.resolve(tmp) === tmp &&
    /^crew-host-run-[a-zA-Z0-9]+$/.test(path.basename(tmp)) &&
    [scratch.dev, scratch.ino].every(n => Number.isSafeInteger(n) && n > 0),
  'Invalid host scratch identity');
  directory(path.dirname(tmp));
  const current = fs.lstatSync(tmp, {throwIfNoEntry: false});
  if (current) {
    need(current.isDirectory() && current.uid === process.getuid() && (current.mode & 0o777) === 0o700 &&
      current.dev === scratch.dev && current.ino === scratch.ino, 'Host scratch identity changed');
    return false;
  }
  // Match the exact failed realpath operation. A missing ancestor or another file is not proof.
  try { fs.realpathSync(tmp); }
  catch (error) {
    need(error.code === 'ENOENT' && error.syscall === 'lstat' && error.path === tmp &&
      decision.reason === error.message, 'The failed lookup does not identify this scratch directory');
    return true;
  }
  throw new Error('Host scratch changed during inspection');
}

function checkSource(run, dir, request, record) {
  const {checkout, git, proof} = inspectStoppedCheckout(run, dir);
  const {ownerFile, control, scratch} = run.hostStartup;
  need(ownerFile === path.join(control, 'host-scratch.json'), 'Unexpected scratch record');
  const owner = record(ownerFile);
  need(owner.schema === 1 && owner.pid === run.worker.pid && owner.executionId === run.executionId &&
    owner.checkout === checkout && owner.control === control && owner.ownerFile === ownerFile &&
    same(owner.engine, run.engine) && same(owner.scratch, scratch), 'Different scratch owner');
  const {commit, tree, base} = request;
  const cleanup = record(path.join(dir, 'deferred-cleanup.json'));
  need(same(cleanup, {dev: proof.dev, ino: proof.ino, head: commit}) && base === run.recoveryBase &&
    commit !== base && git('symbolic-ref', '-q', 'HEAD') === 'refs/heads/ticket-' + run.executionId &&
    git('rev-parse', '--verify', 'HEAD^{commit}') === commit &&
    git('rev-parse', '--verify', 'HEAD^{tree}') === tree &&
    !git('status', '--porcelain', '--untracked-files=all'), 'Different checkout or candidate');
  git('merge-base', '--is-ancestor', base, commit);
}

// Null keeps the ordinary path, including any durable admission. On error preserve the hold for inspection.
export function inspectMissingScratch({stateFile, stateDir, artifact}) {
  const sums = {};
  const read = file => {
    const raw = bytes(file);
    sums[file] = sha(raw);
    return raw;
  };
  const record = file => JSON.parse(read(file));
  const run = record(stateFile);
  if (run.config?.laneRuntime !== 'host' || !run.result?.handoffPending ||
      run.deferredOutcome?.state !== 'pending' || !run.result.finishedAt) return null;
  const dir = directory(path.dirname(stateFile)), runId = path.basename(dir);
  need(tokenId(runId) && stateFile === path.join(directory(stateDir), 'runs', runId, 'launch.json') &&
    stateDir === run.config.stateDir && run.deferredArtifact === artifact &&
    path.basename(artifact) === run.config.deferredOutcome.artifact, 'Different launch or offer');
  const artifacts = directory(path.dirname(artifact)), native = path.dirname(artifacts);
  need(path.basename(artifacts) === 'artifacts' && (native === run.runFolder || path.dirname(native) === run.runFolder),
    'Unexpected offer location');
  const {schema, nonce, folder} = record(artifact);
  need(schema === 1 && tokenId(nonce) && directory(folder) === path.join(artifacts, 'tester-offers', nonce),
    'Different offer identity');
  const pending = path.join(folder, 'prepared.json'), decisionFile = path.join(folder, 'decision.json');
  if (exists(pending) || !exists(decisionFile)) return null;
  const decision = record(decisionFile);
  if (decision.state !== 'processing' || Object.hasOwn(decision, 'key')) return null;
  need(decision.nonce === nonce, 'Different processing decision');
  if (!missing(run, decision)) return null;
  need(same(decision, {nonce, state: 'processing', reason: decision.reason}) &&
    !run.refusal && !run.releaseRequest && !run.repairDelivery && !run.claim.ticket.integrationRepair &&
    !['landing.txt', 'verification.txt'].some(name => exists(path.join(artifacts, name))) &&
    same(fs.readdirSync(path.dirname(folder)), [nonce]), 'Ambiguous transfer');
  checkLaunch(run, dir);
  const claim = record(path.join(artifacts, 'claim.json'));
  need(Object.keys(run.claim).every(key => same(claim[key], run.claim[key])) &&
    same(run.claimRequest.operations[0].command.data, {assignee: run.claim.assignee}), 'Different native claim');
  const request = record(path.join(folder, 'request.json'));
  const {commit, tree, base} = request;
  need(request.schema === 1 && request.nonce === nonce && request.repository === run.repository.id &&
    request.gate?.verify_only === false && request.artifacts === artifacts && request.run_dir === native &&
    request.branch === undefined && same(request.paths, {engine: run.engine.root, crew: run.workflow.root}) &&
    same(read(path.join(artifacts, 'reviewed-tree.txt')).toString().trim().split(/\r?\n/), [tree, commit]),
  'Different reviewed offer');
  checkSource(run, dir, request, record);
  need(Object.entries(sums).every(([file, sum]) => sha(bytes(file)) === sum) &&
    !exists(pending) && missing(run, decision), 'Offer changed during inspection');
  return {state: 'held', reasonCode: 'HOST_SCRATCH_MISSING', runId, task: run.task,
    revision: run.claim.tasks[0].revision, assignee: run.claim.assignee, nonce, commit, tree, base, proof: digest(sums)};
}
