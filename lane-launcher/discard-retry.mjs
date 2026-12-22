// The coordinator may retry one confirmed release. A preview never writes a receipt.
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {bytes, directory, exists, once, sha} from './host-pressure.mjs';
import {ownsFileLock} from '../planning-joppa/file-lock.mjs';
import {inspectStoppedCheckout} from './checkout-recovery.mjs';
import {discardFailedCheckout} from './failed-checkout.mjs';
import {checkFailedOutcome} from './terminal-scratch.mjs';

const need = (condition, message) => { if (!condition) throw new Error(message); };

function checkRetry(run, dir, lock) {
  const {result, discardCheckout: record} = run;
  need(run.releaseConfirmed === true && result?.status === 'failed' && result.released === true &&
    result.held === false && !result.blocked && !result.completed && !result.handedOff && result.code !== 73 &&
    !run.pressureHold && !run.startupPressure && !run.parentReleaseUnconfirmed && !run.initialTimeout &&
    !run.blockRequest && !run.blockConfirmed && !run.deferredCheckout,
    'Missing confirmed terminal release or active hold');
  checkFailedOutcome(run);
  const declined = run.deferredOutcome?.state === 'declined' && result.handoffPending === false &&
    (result.reasonCode === 'STALE_CONTRACT' || result.reasonCode === 'HANDOFF_DECLINED' && run.refusal?.state === 'confirmed');
  need(declined || !run.deferredOutcome && record?.error === 'A lane process or container can still write the checkout',
    'No eligible refusal or writer failure');
  need(Number.isSafeInteger(run.launchPgid) && run.launchPgid > 1, 'Missing launch process group');
  need(!result.infrastructureHeld, 'Infrastructure hold');
  const {checkout, git, proof} = inspectStoppedCheckout(run, dir, lock);
  need(bytes(path.join(checkout, '.git/lane-base')).toString().trim() === proof.head, 'Missing original lane base');
  const head = git('rev-parse', '--verify', 'HEAD^{commit}');
  const receipt = path.join(dir, 'deferred-cleanup.json');
  if (declined) {
    const saved = JSON.parse(bytes(receipt));
    need(saved.dev === record.dev && saved.ino === record.ino && saved.head === head,
      'Declined checkout receipt changed');
  } else need(!exists(receipt), 'Unexpected transfer receipt');
  git('merge-base', '--is-ancestor', proof.head, head);
  need(!git('status', '--porcelain', '--ignored', '--untracked-files=all', '--ignore-submodules=none') &&
    !git('ls-files', '-v', '-z').split('\0').some(line => line && !line.startsWith('H ')),
    'Unsaved, ignored or hidden files');
  need(!git('for-each-ref', '--format=%(refname)', 'refs/stash') &&
    !git('rev-list', '--max-count=1', '--branches', '--not', head, proof.head), 'Separate local history');
  return {head, tree:git('rev-parse', '--verify', 'HEAD^{tree}')};
}

export function retryDiscardCheckout(stateFile, {apply = false, digest, announce = () => {}, serviceRoot, serviceLock, stateDir} = {}) {
  let lock, worker;
  const report = (eligible, removed, reason, extra = {}) => ({eligible, removed, reason, ...extra});
  try {
    const dir = directory(path.dirname(stateFile));
    need(path.basename(stateFile) === 'launch.json' && !(fs.statSync(dir).mode & 0o077), 'Private launch required');
    const snapshot = bytes(stateFile), run = JSON.parse(snapshot);
    const attempt = path.join(dir, 'discard-retry.json');
    need(!exists(attempt), 'Retry already recorded');
    const check = () => {
      need(bytes(stateFile).equals(snapshot), 'Launch changed');
      return checkRetry(run, dir, lock);
    };
    const plan = check(), key = sha(Buffer.from(JSON.stringify([sha(snapshot), plan])));
    if (apply !== true) return report(true, false, 'Ready for recovery verification', {digest:key});
    const owner = () => need(digest === key && run.config.stateDir === directory(stateDir) &&
      ownsFileLock(serviceLock, path.join(directory(serviceRoot), 'service.lock')), 'Missing preview digest or service lock');
    owner();
    worker = path.join(dir, 'worker.lock');
    fs.mkdirSync(worker, {mode:0o700});
    lock = fs.lstatSync(worker);
    const verify = () => {
      owner();
      const current = check();
      need(current.head === plan.head && current.tree === plan.tree, 'Checkout changed since preview');
    };
    verify();
    const id = randomUUID();
    once(attempt, {schema:1, id, digest:key});
    const artifacts = path.join(run.runFolder, 'artifacts');
    discardFailedCheckout(run, stateFile, announce, artifacts, snapshot => {
      verify();
      need(snapshot.tree === plan.tree, 'Recovery tree differs');
    });
    const removed = run.discardCheckout.removed === true;
    return report(true, removed, removed ? 'Removed' : run.discardCheckout.error || 'Checkout retained');
  } catch (error) {
    return report(false, false, error.message);
  } finally {
    if (lock) {
      const current = fs.lstatSync(worker, {throwIfNoEntry:false});
      if (current?.dev === lock.dev && current.ino === lock.ino) fs.rmdirSync(worker);
    }
  }
}
