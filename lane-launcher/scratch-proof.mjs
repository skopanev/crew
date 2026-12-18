// Verify one completed transfer against the private launch and the receiving service.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual as equal} from 'node:util';
import {alive} from './runtime.mjs';
import {claimTasks} from './joppa-common.mjs';
import {verifiedScratch} from './host-cleanup.mjs';
import {terminalRecord} from './retention-record.mjs';

export const need = (ok, message) => { if (!ok) throw new Error(message); };
export const stat = file => fs.lstatSync(file, {throwIfNoEntry: false});
const inside = (parent, file) => file === parent || file.startsWith(parent + path.sep);
const simple = name => typeof name === 'string' && /^[a-z0-9][a-z0-9._-]*$/i.test(name);
const owned = (file, directory = false, privateOnly = false) => {
  const s = fs.lstatSync(file);
  need((directory ? s.isDirectory() : s.isFile() && s.nlink === 1) && s.uid === process.getuid() &&
    !(s.mode & (privateOnly ? 0o077 : 0o022)) && fs.realpathSync(file) === file, 'Untrusted evidence: ' + path.basename(file));
};
function hashFile(file) {
  owned(file);
  const hash = createHash('sha256'), buffer = Buffer.allocUnsafe(256 * 1024);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    let count;
    while ((count = fs.readSync(fd, buffer, 0, buffer.length, null))) hash.update(buffer.subarray(0, count));
    return hash.digest('hex');
  } finally { fs.closeSync(fd); }
}

function verifyTransfer(run, record, read, policy) {
  const {receipt, tasks} = run.deferredOutcome;
  const expected = claimTasks(run).map(task => task.address).sort();
  need(expected.length && expected.every(Boolean) && new Set(expected).size === expected.length &&
    equal(tasks, expected) && equal(run.result.tasks.map(t => t.address).sort(), expected) &&
    run.result.tasks.every(t => t.status === 'handed_off'), 'Incomplete package');
  const artifacts = path.join(record.record_folder, 'artifacts');
  need(simple(run.config.deferredOutcome.artifact) &&
    run.deferredArtifact === path.join(artifacts, run.config.deferredOutcome.artifact), 'Transfer artifact mismatch');
  const offer = read(run.deferredArtifact);
  need(offer.nonce && inside(artifacts, offer.folder), 'Invalid transfer offer');
  const decision = read(path.join(offer.folder, 'decision.json'));
  const job = path.dirname(receipt), key = path.basename(job);
  need(/^[a-f0-9]{64}$/.test(key) && decision.key === key && decision.nonce === offer.nonce &&
    decision.state === 'accepted' && decision.receipt === receipt && read(receipt).status === 'confirmed',
    'Transfer acceptance is missing');
  const folder = path.join(path.dirname(path.dirname(job)), 'candidates', key);
  need(!inside(run.laneTmp, folder) && !inside(folder, run.laneTmp), 'Candidate overlaps scratch');
  const manifestFile = path.join(folder, 'manifest.json');
  need(stat(manifestFile), 'Candidate manifest unavailable');
  const manifest = read(manifestFile);
  need(manifest.key === key && equal(manifest, read(path.join(job, 'candidate.json'))) &&
    manifest.commit === run.deferredCheckout.head && manifest.claim.id === run.claim.id &&
    manifest.claim.runId === run.claim.runId && equal(manifest.tasks.map(t => t.address).sort(), expected) &&
    equal(manifest.claim, read(path.join(artifacts, 'claim.json'))), 'Candidate does not match this launch');
  const files = manifest.artifacts;
  need(simple(policy.receiptArtifact) && policy.receiptArtifact !== 'claim.json' &&
    Array.isArray(policy.optionalArtifacts) && policy.optionalArtifacts.every(simple), 'Invalid artifact policy');
  for (const name of ['claim.json', policy.receiptArtifact, ...policy.optionalArtifacts.filter(n => stat(path.join(artifacts, n)))])
    need(Object.hasOwn(files, name), 'Missing transfer proof: ' + name);
  for (const [name, hash] of Object.entries(files)) {
    need(simple(name) && /^[a-f0-9]{64}$/.test(hash) && hashFile(path.join(folder, name)) === hash,
      'Candidate artifact changed');
    const original = path.join(artifacts, name);
    if (stat(original)) need(hashFile(original) === hash, 'Source artifact changed');
  }
}

// A scratch decision preserves every attempt, including an empty or ambiguous patch marker.
function checkAttempts(folder) {
  for (const entry of fs.readdirSync(folder, {withFileTypes: true})) {
    need(entry.name.toLowerCase() !== 'recovery.patch', 'Recovery marker present');
    if (!entry.isDirectory()) continue;
    const child = path.join(folder, entry.name);
    need(fs.realpathSync(child) === child, 'Attempt path changed');
    checkAttempts(child);
  }
}

export function scratchProof(file, policy, hash) {
  const directory = path.dirname(file);
  need(path.isAbsolute(file) && path.basename(file) === 'launch.json', 'Select one absolute launch.json');
  owned(directory, true, true);
  owned(file, false, true);
  const read = target => {
    owned(target);
    const bytes = fs.readFileSync(target);
    hash.update(JSON.stringify([target, bytes.length])).update(bytes);
    return JSON.parse(bytes);
  };
  const run = read(file), result = run.result, host = run.hostStartup;
  need(run.config.laneRuntime === 'host' && run.config.retention === false &&
    path.dirname(directory) === path.join(fs.realpathSync(run.config.stateDir), 'runs') &&
    run.claim.runId === path.basename(directory), 'Expected a host launch with retention disabled');
  need(result?.status === 'handed_off' && result.handedOff === true && result.code === 0 &&
    !result.signal && !result.held && !result.handoffPending && !result.pendingDelivery && !result.blocked &&
    !result.error && !result.cleanupError && !result.publicationUncertain && !result.postLandWarning && !run.parentReleaseUnconfirmed &&
    !run.resume && !run.finalizeOnly && !run.retained && !run.interruptedRecovery && !run.outcomeRecovery &&
    !run.recovery && !run.deferredOriginalResult && run.releaseConfirmed === true &&
    run.deferredOutcome?.state === 'confirmed', 'Keep failed, pending or recoverable work');
  const pid = run.worker?.pid;
  need(Number.isSafeInteger(pid) && pid > 1 && pid <= 0x7fffffff && !alive(pid) &&
    Date.parse(run.worker.startedAt) <= Date.parse(result.finishedAt) && Date.parse(result.finishedAt) <= Date.now() &&
    !stat(path.join(directory, 'worker.lock')), 'Worker is active or completion is uncertain');
  const record = terminalRecord(directory, run.config, undefined, {beforeArchive: true});
  need(record?.status === 'HANDED_OFF' && record.ended_at === result.finishedAt &&
    path.dirname(record.record_folder) === run.runFolder && run.runFolder === path.join(host.control, 'runs') &&
    path.dirname(host.control) === directory, 'Terminal evidence is incomplete or protected');
  checkAttempts(directory);
  need(record.outcome?.outcome === 'succeeded' && record.outcome.exit_code === 0, 'Unconfirmed native outcome');
  const checkout = path.join(run.config.worktreeRoot, run.executionId), transfer = run.deferredCheckout;
  const proof = read(path.join(directory, 'deferred-cleanup.json'));
  need(transfer?.removed === true && transfer.path === checkout && path.dirname(checkout) === run.config.worktreeRoot &&
    equal(proof, {dev: transfer.dev, ino: transfer.ino, head: transfer.head}) &&
    ![checkout, transfer.discardedPath, run.discardCheckout?.path, run.discardCheckout?.discardedPath].filter(Boolean).some(stat),
    'Checkout is present or removal is uncertain');
  need(host.ownerFile === path.join(host.control, 'host-scratch.json'), 'Missing startup record');
  owned(host.ownerFile, false, true);
  const owner = read(host.ownerFile);
  need(owner.schema === 1 && owner.pid === pid && owner.executionId === run.executionId &&
    owner.checkout === checkout && owner.control === host.control && equal(owner.scratch, host.scratch) &&
    equal(owner.engine, run.engine) && owner.preparedAt === host.preparedAt &&
    fs.readdirSync(host.control).some(n => /^invocation-[a-f0-9-]{36}\.json$/.test(n)), 'Startup proof differs');
  const root = verifiedScratch(run);
  need(root && path.dirname(root) === fs.realpathSync(run.config.host.checkRoot ?? os.tmpdir()), 'Unexpected scratch root');
  owned(root, true, true);
  const {args, laneTmp, hostStartup, ...retained} = run;
  need(!JSON.stringify(retained).includes(root) && !inside(root, directory) && !inside(directory, root) &&
    !inside(root, host.control) && !inside(root, host.ownerFile), 'Retained inputs overlap scratch');
  const cleanup = host.scratchCleanup;
  need(cleanup?.at && !cleanup.reason && cleanup.skipped?.length === 0, 'Terminal cleanup was incomplete');
  verifyTransfer(run, record, target => {
    need(!inside(root, target), 'Transfer proof is inside scratch');
    const value = read(target);
    need(!JSON.stringify(value).includes(root), 'Transfer still references scratch');
    return value;
  }, policy);
  return {run, root};
}
