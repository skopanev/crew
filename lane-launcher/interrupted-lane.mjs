// Preserve a stopped pre-publication checkout and release only its original Task.
import fs from 'node:fs';
import path from 'node:path';
import {CONTRACT_FIELDS} from './joppa-detail.mjs';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';
import {readRun} from './runtime.mjs';
import {api, claimTasks, sameContract, batchRequest, mutateTasks} from './joppa-common.mjs';
import {heldBy} from './claim-guard.mjs';
import {saveNode, nodeAssignee} from './joppa-nodes.mjs';
import {checkoutPath, laneGit} from './retained-checkout.mjs';
import {preserveOvertimeWork} from './overtime-recovery.mjs';
import {exists} from './host-pressure.mjs';
import {inputFile} from './interrupted-work.mjs';
import {need, plain, json, hash, stopped, nativeEvidence, nativeLock, durable, argumentsFor} from './interrupted-proof.mjs';
import {lock} from '../planning-joppa/run-files.mjs';
import {indexLock, quarantineIndex} from './interrupted-index.mjs';

function sourceState(run, checkout) {
  const stat = fs.lstatSync(checkout), owner = run.discardCheckout;
  need(stat.isDirectory() && fs.realpathSync(checkout) === checkout && owner?.path === checkoutPath(run) && stat.ino === owner.ino,
    'checkout inode or canonical path differs from its original owner');
  const metadata = laneGit(checkout, {metadataOnly: true, allowInProgress: true});
  const branch = metadata('symbolic-ref', '-q', 'HEAD'), head = metadata('rev-parse', '--verify', 'HEAD^{commit}');
  // Metadata validation above rejects executable Git filters. These commands only read the source and index.
  const git = (...args) => execFileSync('git', ['--no-optional-locks', '--git-dir=' + path.join(checkout, '.git'),
    '--work-tree=' + checkout, '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...args],
  {encoding: 'utf8', timeout: 30_000, maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe']});
  need(branch === 'refs/heads/ticket-' + run.executionId, 'checkout branch differs');
  const base = plain(path.join(checkout, '.git/lane-base')).toString().trim();
  need(base === run.recoveryBase, 'checkout base differs from the original host record');
  const anchor = git('merge-base', '--octopus', base, head).trim();
  need(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(anchor), 'checkout has no common recorded source base');
  const files = git('ls-files', '--others', '--exclude-standard', '-z').split('\0').filter(Boolean).map(name => {
    const file = path.join(checkout, name), stat = fs.lstatSync(file);
    need(stat.isFile() || stat.isSymbolicLink(), 'untracked source is not a file');
    return [name, stat.mode, hash(stat.isSymbolicLink() ? fs.readlinkSync(file) : fs.readFileSync(file))];
  });
  return {dev: stat.dev, ino: stat.ino, branch, head, base, anchor, files, indexLock: indexLock(checkout),
    diff: hash(git('diff', '--no-ext-diff', '--no-textconv', '--binary', 'HEAD', '--')),
    index: hash(plain(path.join(checkout, '.git/index')))};
}
export async function inspectInterruptedLane(filename) {
  const file = fs.realpathSync(filename), bytes = plain(file), run = readRun(file), dir = path.dirname(file);
  // Check before inspection and again under the dispatcher lock, including an incomplete reservation.
  need(!Object.hasOwn(run, 'pressureContinuation') && !exists(path.join(dir, 'pressure-continuation')),
    'a continuation must keep its original claim and reservation');
  need(path.basename(file) === 'launch.json' && path.dirname(dir) === path.join(fs.realpathSync(run.config.stateDir), 'runs'),
    'select a launch inside its configured runs directory');
  need((!run.result || run.result.reasonCode === 'HOST_INTERRUPTED' && run.interruptedRecovery?.state === 'released') &&
    !run.claim.ticket?.readyBranch && !run.retained &&
    !['completionRequest', 'pendingDeliveryRequest', 'deferredOutcome', 'blockRequest', 'releaseRequest',
      'terminalReleaseRequest', 'recoveryConflictRequest', 'overtimeRequest'].some(key => run[key]),
  'terminal, retained or publication state needs its own recovery');
  const tasks = claimTasks(run);
  need(tasks.length === 1 && tasks[0].address === run.task, 'recover one original Task');
  const checkout = checkoutPath(run), archive = run.interruptedRecovery?.archive;
  const sourcePath = archive && fs.existsSync(archive) ? archive : checkout, source = sourceState(run, sourcePath);
  const folders = fs.readdirSync(run.runFolder, {withFileTypes: true}).filter(row => row.isDirectory() &&
    fs.existsSync(path.join(run.runFolder, row.name, 'journal.jsonl')));
  need(folders.length === 1, 'select one unambiguous native run');
  const native = nativeEvidence(path.join(run.runFolder, folders[0].name),
    ['git_landing', 'cleanup', 'notify_success', '__exit_ok__', '__exit_fail__']);
  const stop = stopped(run, [sourcePath, run.runFolder]);
  await api(run.config, run.joppaWorker, 'joppa_tree', {workspace: run.workspace});
  await api(run.config, run.joppaWorker, 'joppa_help', {workspace: run.workspace});
  const task = await api(run.config, run.joppaWorker, 'joppa_objects',
    {workspace: run.workspace, address: run.task, fields: CONTRACT_FIELDS});
  need(task.address === run.task && sameContract(task, tasks[0], run.claim) &&
    (heldBy(run, task) || run.interruptedRecovery?.request && !nodeAssignee(task) ||
      run.interruptedRecovery?.state === 'released'), 'current Task holder or contract differs');
  need(fs.readFileSync(file).equals(bytes), 'launch changed during inspection');
  const digest = hash(JSON.stringify({launch: hash(bytes), native, source, taskRevision: task.current_revision}));
  return {file, run, task, dir, checkout, sourcePath, native, source, stop, digest};
}
export async function recoverInterruptedLane(filename, apply = null, summary) {
  if (['HOST_PRESSURE', 'HOLD_UNCONFIRMED'].includes(readRun(filename).result?.reasonCode)) {
    need(summary, 'supply --note FILE with the change summary and review findings');
    const {recoverPressure} = await import('./pressure-recovery.mjs');
    return recoverPressure(path.resolve(filename), path.resolve(summary), apply);
  }
  need(!summary, '--note requires a verified stop');
  if (readRun(filename).result?.reasonCode === 'LANE_STARTUP_FAILED') {
    const {recoverStartup} = await import('./startup-recovery.mjs');
    return recoverStartup(path.resolve(filename), apply);
  }
  let state = await inspectInterruptedLane(filename);
  const preview = {run: path.basename(state.dir), task: state.task.address, next: state.native.next,
    sourceHead: state.source.head, digest: state.digest, action: 'preserve source and release the original claim; keep stage and counters'};
  if (!apply) return preview;
  need(apply === state.digest, 'preview digest changed');
  const unlockDispatch = await lock(path.join(state.run.config.stateDir, 'dispatcher.lock'), 'mutex');
  let unlockRecovery, unlockNative;
  try {
    unlockRecovery = await lock(state.dir, 'interrupted-recovery.lock');
    state = await inspectInterruptedLane(filename);
    need(apply === state.digest, 'execution changed before recovery');
    unlockNative = await nativeLock(state.native.folder);
    const {run, file, task, checkout, native, dir} = state;
    let source = state.source;
    const pointer = inputFile(run.config, task.address), prior = fs.existsSync(pointer) ? json(pointer) : null;
    need(!prior || prior.launch === file || prior.usedBy === run.claim.assignee, 'another source recovery is still pending');
    if (run.interruptedRecovery?.state === 'released' && prior?.state === 'released')
      return {...preview, confirmed: true, patch: prior.recovery.patch, archive: run.interruptedRecovery.archive};
    if (source.indexLock) {
      quarantineIndex(run, file, checkout);
      source = {...source, indexLock: null};
      need(JSON.stringify(sourceState(run, checkout)) === JSON.stringify(source), 'source changed during Git lock quarantine');
    }
    if (!run.interruptedRecovery) {
      const recovery = preserveOvertimeWork(run, file, native.artifacts, task);
      need(recovery, 'source backup is missing');
      const git = laneGit(checkout, {allowInProgress: true}), ref = 'refs/crew-recovery/lost-' + path.basename(dir);
      let existing; try { existing = git('rev-parse', '--verify', ref); } catch {}
      need(!existing || existing === source.head, 'source recovery ref differs');
      if (!existing) git('update-ref', ref, source.head, '0'.repeat(source.head.length));
      run.interruptedRecovery = {state: 'pending', recovery, ref, source, request: batchRequest(run,
        [saveNode(task, {assignee: null}, 'Release this stopped execution after a host restart. Preserve stage and counters.')])};
      durable(file, run);
    }
    const record = run.interruptedRecovery;
    durable(pointer, {state: 'pending', task: task.address, launch: file, recovery: record.recovery});
    need(JSON.stringify(sourceState(run, state.sourcePath)) === JSON.stringify(source), 'source changed before release');
    stopped(run, [state.sourcePath, run.runFolder]);
    if (record.state !== 'released' && nodeAssignee(task)) await mutateTasks(run, record.request);
    const current = await api(run.config, run.joppaWorker, 'joppa_objects',
      {workspace: run.workspace, address: run.task, fields: CONTRACT_FIELDS});
    need((record.state === 'released' || !nodeAssignee(current)) && sameContract(current, claimTasks(run)[0], run.claim),
      'release is not confirmed');
    // Archive the original directory. Do not delete it or rewrite its old device identity.
    const archive = path.join(path.dirname(checkout), '.interrupted-' + path.basename(dir));
    need(!record.archive || record.archive === archive, 'source archive path changed');
    record.archive = archive; record.phase = 'release_confirmed'; run.releaseConfirmed = true;
    durable(file, run);
    if (state.sourcePath === checkout) {
      need(!fs.existsSync(archive), 'source archive already exists; inspect recovery state');
      fs.renameSync(checkout, archive);
    }
    record.state = 'released';
    run.result = {status: 'failed', code: 2, reasonCode: 'HOST_INTERRUPTED', released: true,
      requeued: true, held: false, finishedAt: new Date().toISOString()};
    durable(file, run);
    durable(pointer, {state: 'released', task: task.address, launch: file, recovery: record.recovery});
    const oldLock = path.join(dir, 'worker.lock');
    if (fs.existsSync(oldLock)) fs.renameSync(oldLock, path.join(dir, 'interrupted-worker.lock'));
    return {...preview, confirmed: true, patch: record.recovery.patch, archive};
  } finally { unlockNative?.(); unlockRecovery?.(); unlockDispatch(); }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const argv = process.argv.slice(2);
    const summary = argv.at(-2) === '--note' ? argv.splice(-2)[1] : undefined;
    const args = argumentsFor(argv);
    console.log(JSON.stringify(await recoverInterruptedLane(args.file, args.apply, summary), null, 2));
  }
  catch (error) { console.error(error.message); process.exitCode = 2; }
}
