// Preserve an unpopulated repair clone only when wrapper preparation failed before native startup.
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {isDeepStrictEqual as same} from 'node:util';
import {acquireFileLock, ownsFileLock} from '../planning-joppa/file-lock.mjs';
import {lock} from '../planning-joppa/run-files.mjs';
import {laneAssignee} from './claim-files.mjs';
import {inspectStartupClone} from './checkout-recovery.mjs';
import {bytes, directory, exists, json, once, sha} from './host-pressure.mjs';
import {checkContainers} from './interrupted-proof.mjs';
import {api} from './joppa-common.mjs';
import {closeJoppaClients} from './joppa-api.mjs';
import {repositoryGit} from './publication-guard.mjs';
import {alive, runDirectories} from './runtime.mjs';

const need = (ok, text) => { if (!ok) throw Error('STARTUP_RECOVERY: ' + text); };

function beforeSpawn(run, dir, checkout) {
  const {claim, config, result, hostStartup: startup} = run;
  const control = directory(startup.control), native = directory(path.join(control, 'runs'));
  need(!Object.hasOwn(run, 'launchPgid') && !startup.buildDescriptor && !startup.buildCheckout &&
    !alive(run.worker.pid) && !fs.readdirSync(native).length &&
    !fs.readdirSync(control).some(name => /^(invocation-|receipt-|build-|crew-host-exec|\.writing-|\.pending-)/.test(name)) &&
    !exists(path.join(control, 'bin/crew-host-exec')) &&
    same(fs.readdirSync(directory(run.runFolder)), ['launch-claim.json']), 'possible native activity');
  const {scratchCleanup, ...prepared} = startup;
  need(startup.ownerFile === path.join(control, 'host-scratch.json') &&
    same(json(startup.ownerFile), {schema: 1, executionId: run.executionId, engine: run.engine, checkout,
      pid: run.worker.pid, ...prepared}) && claim.assignee === laneAssignee(path.basename(dir)) &&
    same(json(path.join(run.runFolder, 'launch-claim.json')), {...claim, joppa_url: config.joppa.url,
      excluded_tags: config.joppa.excludeTags ?? []}), 'different startup owner');
  const scratch = fs.statSync(directory(run.laneTmp));
  need(startup.scratch.path === run.laneTmp && scratch.dev === startup.scratch.dev &&
    scratch.ino === startup.scratch.ino, 'scratch changed');
  const bin = directory(path.join(control, 'bin'));
  const failed = Object.keys(config.host.agents).find(name => !exists(path.join(bin, name)));
  need(['claude', 'codex', 'opencode', 'agy'].includes(failed) && config.host.brokers?.[failed] &&
    result.reasonCode === 'LANE_STARTUP_FAILED' && bytes(path.join(dir, 'output.log')).includes('HOST_BROKER:'),
  'missing broker startup failure');
  const descriptor = json(path.join(control, failed + '.json'));
  need(descriptor.name === failed && descriptor.binary === null && descriptor.allowedBinary,
    'missing partial broker wrapper');
  const containers = checkContainers([checkout, dir, run.laneTmp]);
  const open = spawnSync('lsof', ['-nP', '-Fpn', '+D', checkout], {encoding: 'utf8', timeout: 30000});
  need(!open.error && open.status === 1 && !open.stdout && !open.stderr, 'open checkout or incomplete file inspection');
  return {failed, containers};
}

function exclusive(run, dir, proof) {
  const peers = [];
  for (const folder of runDirectories(run.config.stateDir)) {
    if (folder === dir) continue;
    const file = path.join(folder, 'launch.json');
    if (!exists(file)) continue;
    const other = json(file);
    if (other.executionId !== run.executionId && other.discardCheckout?.path !== proof.checkout) continue;
    const result = other.result, transfer = other.deferredOutcome;
    const handed = result?.status === 'handed_off' && result.code === 0 && result.handedOff === true &&
      result.handoffPending === false && transfer?.state === 'confirmed' && transfer.receipt &&
      transfer.tasks?.includes(run.task) && other.deferredCheckout?.removed === true;
    const released = result?.status === 'failed' && result.released === true && !transfer && !result.handoffPending;
    need(other.releaseConfirmed === true && (handed || released) && !result.held &&
      !other.result.publicationUncertain && !alive(other.worker?.pid) && !exists(path.join(folder, 'worker.lock')) &&
      ![other.discardCheckout, other.hostCheckout].some(row => row?.dev === proof.dev && row.ino === proof.ino),
    'another owner or unresolved attempt');
    peers.push(path.basename(folder));
  }
  return peers.sort();
}

async function currentRepair(run) {
  const {branch, head, target} = run.repairDelivery;
  need(same(run.repairDelivery, run.claim.ticket.integrationRepair) && target === run.repository.targetBranch &&
    branch.startsWith('ticket-' + run.executionId + '-') && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(head),
  'repair identity differs');
  const ref = 'refs/heads/' + branch;
  const git = args => repositoryGit(run.config, run.repository, ['--no-optional-locks', '-c', 'core.hooksPath=/dev/null', ...args]);
  await git(['check-ref-format', ref]);
  need(await git(['ls-remote', '--heads', 'origin', ref]) === head + '\t' + ref, 'remote repair branch changed');
  const tree = await git(['rev-parse', '--verify', head + '^{tree}']);
  const task = await api(run.config, run.joppaWorker, 'joppa_objects', {workspace: run.workspace, address: run.task,
    fields: ['revision', 'present', 'data.assignee', 'data.stage', 'data.delivery', 'data.commit', 'data.infra_failures']});
  const data = task.document.data;
  need(task.address === run.task && task.document.present && !task.historical && !data.assignee &&
    task.current_revision >= run.result.tasks[0].revision && data.stage === run.config.joppa.filter.data.stage &&
    data.delivery?.branch === branch && data.delivery.head === head && data.commit === head &&
    Number.isSafeInteger(data.infra_failures) && data.infra_failures > 0, 'current repair or holder changed');
  return {branch, head, tree, revision: task.current_revision, failures: data.infra_failures};
}

async function inspect(file) {
  const dir = directory(path.dirname(file)), raw = bytes(file), run = JSON.parse(raw), result = run.result;
  need(path.basename(file) === 'launch.json' && !((fs.statSync(dir).mode | fs.statSync(file).mode) & 0o077) &&
    run.releaseConfirmed === true && result.code === 2 && result.repairPending === true && !result.held &&
    !result.signal && !result.cleanupError && !result.handoffPending && !result.publicationUncertain &&
    Number.isFinite(Date.parse(result.finishedAt)) && !run.pendingDeliveryRequest && !run.completionRequest &&
    !run.deferredCheckout && !run.retained && !run.resume && !run.finalizeOnly && !run.interruptedRecovery &&
    !run.outcomeRecovery && !run.pressureHold && !run.pressureContinuation &&
    !exists(path.join(dir, 'pressure-continuation')) && !exists(path.join(dir, 'deferred-cleanup.json')),
  'select one private released startup failure');
  const {checkout, git, proof, fingerprint} = inspectStartupClone(run, dir);
  const root = directory(run.config.worktreeRoot);
  const mutex = path.join(directory(path.join(run.config.stateDir, 'dispatcher.lock')), 'mutex');
  const archive = path.join(root, '.preserved-' + path.basename(dir));
  need(!exists(archive), 'archive already exists');
  const peers = exclusive(run, dir, proof);
  const delivery = await currentRepair(run);
  const {failed, containers} = beforeSpawn(run, dir, checkout);
  const checked = inspectStartupClone(run, dir);
  need(checked.fingerprint === fingerprint && raw.equals(bytes(file)), 'source or launch changed');
  const plan = {schema: 1, action: 'preserve unstarted clone only', task: run.task, run: path.basename(dir),
    execution: run.executionId, launch: sha(raw), proof: run.hostCheckout.sha256, fingerprint, peers, failed,
    checkout, dev: proof.dev, ino: proof.ino, head: proof.head, tree: git('rev-parse', 'HEAD^{tree}'), delivery, archive};
  return {dir, mutex, plan, containers, digest: sha(JSON.stringify(plan))};
}

export async function recoverStartup(file, apply) {
  let dispatch, recovery;
  try {
    const {dir, mutex, plan, digest} = await inspect(file);
    if (!apply) return {plan, digest};
    need(digest === apply, 'preview changed');
    dispatch = await acquireFileLock(mutex, {create: false});
    recovery = await lock(dir, 'interrupted-recovery.lock');
    const fresh = await inspect(file);
    need(fresh.digest === digest && fresh.mutex === mutex && ownsFileLock(dispatch, mutex) &&
      ownsFileLock(recovery, path.join(dir, 'interrupted-recovery.lock')), 'execution or lock changed');
    const {checkout, archive, execution} = plan;
    fs.mkdirSync(archive, {mode: 0o700});
    const destination = path.join(archive, execution);
    once(path.join(archive, 'plan.json'), {plan, digest});
    const original = fs.lstatSync(checkout);
    need(original.dev === plan.dev && original.ino === plan.ino && !exists(destination), 'checkout or destination changed');
    fs.renameSync(checkout, destination);
    const saved = fs.lstatSync(directory(destination));
    need(saved.dev === plan.dev && saved.ino === plan.ino && !exists(checkout), 'archive identity changed');
    for (const folder of [archive, path.dirname(archive)]) {
      const fd = fs.openSync(folder, 'r');
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    }
    const receipt = {digest, destination, containersChecked: fresh.containers, preservedAt: new Date().toISOString()};
    once(path.join(archive, 'preserved.json'), receipt);
    return {plan, receipt};
  } finally { recovery?.(); dispatch?.(); closeJoppaClients(); }
}
