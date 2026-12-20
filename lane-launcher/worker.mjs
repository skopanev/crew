#!/usr/bin/env node
import {admitContinuation, beforeContinuation, holdContinuation} from './pressure-continue.mjs';
import {scheduleRetention} from './run-retention.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
import {waitLaneExit} from './lane-exit.mjs';
import {createInterface} from 'node:readline';
import {save, read, herdr, laneArgs} from './runtime.mjs';
import {laneRunFolder} from './scope.mjs';
import {api, claimTask, guardTaskClaims, releaseTaskClaims} from './joppa.mjs';
import {writeLaunchClaim, prepareClaimReader} from './joppa-claims.mjs';
import {publicationReader, repositoryGit} from './publication-guard.mjs';
import {formatLaneLine} from './lane-log.mjs';
import {notifyCompletion} from '../notify.mjs';
import {branchOutcome} from './branch-outcome.mjs';
import {checkStartupPressure, pressureOutcome} from './pressure-outcome.mjs';
import {failureDetails, recordTaskOutcome, releaseHeldClaim, startupFailure, postLandWarning, cleanupWorkerResources} from './worker-outcome.mjs';
import {publishLandedResults} from './test-results-publish.mjs';
import {prepareContext} from './context-config.mjs';
import {prepareHooks} from './hooks-config.mjs';
import {workflowFile, workflowDigest, defaultWorkflow} from './workflow-config.mjs';
import {prepareReuse} from './retained-checkout.mjs';
import {clearPreviousCheckout} from './prelaunch-checkout.mjs';
import {prepareDiscardCheckout, discardFailedCheckout, removeEmptyDiscardCheckout} from './failed-checkout.mjs';
import {laneOptionsEnv} from './lane-options.mjs';
import {runPreLaunch} from './pre-launch.mjs';
import {prepareRunSecrets} from './run-secrets.mjs';
import {attachOvertimeMount} from './overtime-recovery.mjs';
import {requireLaneRuntimeReady} from './host-runtime.mjs';
import {prepareNativeLane} from './native-lane.mjs';
import {nativeSecretFiles} from './native-secret-files.mjs';
import {cleanupTerminalScratch} from './terminal-scratch.mjs';

const stateFile = path.resolve(process.argv[2]);
const dir = path.dirname(stateFile);
const lock = path.join(dir, 'worker.lock');
try { fs.mkdirSync(lock); }
catch (error) {
  if (error.code !== 'EEXIST') throw error;
  console.error('Joppa worker lock exists. Inspect the current run before retrying.');
  process.exit(2);
}
process.once('exit', () => fs.rmdirSync(lock));
let run = read(stateFile);
requireLaneRuntimeReady(run.config);
const host = run.config.laneRuntime === 'host';
if (host && (run.resume || run.finalizeOnly)) throw new Error('HOST_RUNTIME: native resume is unsupported; no Task was claimed');
if (process.argv[5] === '--continue') run = await admitContinuation(stateFile, ...process.argv.slice(3));
else if (run.worker || run.claimRequest || run.result || run.pressureContinuation) {
  console.error('Joppa run already started. Inspect its claim and publication before retrying.');
  process.exit(2);
}
const log = fs.openSync(path.join(dir, 'output.log'), 'a', 0o600);
const headless = run.config.lanes === 'headless';
const color = process.env.NO_COLOR === undefined && process.env.FORCE_COLOR !== '0' &&
  (process.stdout.isTTY || process.env.FORCE_COLOR === '1');
function announce(message) {
  fs.writeSync(log, message + '\n');
  process.stdout.write(formatLaneLine(message, color) + '\n');
}
run.worker = {pid: process.pid, startedAt: new Date().toISOString()};
save(stateFile, run);
const script = fileURLToPath(new URL('../lane/run.sh', import.meta.url));
let child, signal;
const claimAbort = new AbortController();
const stop = value => {
  signal = value;
  claimAbort.abort(new Error(`Startup interrupted by ${value}`));
  if (child?.pid) {
    try { process.kill(-child.pid, value); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
};
process.on('SIGTERM', () => stop('SIGTERM'));
process.on('SIGINT', () => stop('SIGINT'));
process.on('SIGHUP', () => stop('SIGTERM'));
let result, artifacts = null, claimRefused = false;
let readerDir, contextDir, hooksDir, hooksFile, secrets, trustedSecrets;
try {
  announce(`[lane] START ${run.ticket || '(ticket)'} · ${run.pane ? `pane ${run.pane}` : 'headless'}`);
  announce(`[lane] logs: ${path.join(dir, 'output.log')}`);
  if (signal) throw new Error(`Startup interrupted by ${signal}`);
  if (!run.claim && Date.now() >= run.workerStartDeadline)
    throw new Error('Worker start deadline expired. No Task was claimed.');
  const laneWorkflow = workflowFile(run.config.workflow);
  secrets = prepareRunSecrets(run, dir, host ? {imageUid: () => process.getuid()} : undefined);
  await runPreLaunch(run, secrets?.dir || dir, {signal: claimAbort.signal, announce, logDir: dir});
  const secretArgs = secrets?.mountArgs() || [];
  if (host) trustedSecrets = nativeSecretFiles(run.config, secrets, secretArgs);
    announce(`[lane] CLAIM ${run.ticket}`);
    const adoptedJoppaClaim = Boolean(run.claim);
    const claimed = run.claim || await claimTask(run, () => save(stateFile, run), path.basename(dir), {signal: claimAbort.signal, announce});
    if (claimed?.claimed !== true || claimed.status !== 'in_progress' ||
        String(claimed.id).toLowerCase() !== String(run.executionId || run.ticket).toLowerCase()) {
      delete run.claim;
      claimRefused = true;
      throw new Error(`Joppa did not confirm claim for ${run.ticket}`);
    }
    run.claim = {...claimed, workspace: run.workspace};
    save(stateFile, run);
    if (adoptedJoppaClaim) await guardTaskClaims(run, () => save(stateFile, run));
    announce(`[lane] CLAIMED ${run.ticket} · in_progress`);
  const readJoppa = (tool, args) => api(run.config, run.joppaWorker, tool, {workspace: run.workspace, ...args});
  try {
    {
      const dependencies = await publicationReader(run.config, readJoppa)(run);
      if (!host && dependencies.needsReader && !run.config.joppa.mcpCommand && !run.config.joppa.readerTokenFile) {
        throw new Error('Remote dependency rechecks need joppa.mcpCommand or joppa.readerTokenFile before lane startup');
      }
    }
  } catch (error) {
    if (error.code === 'DEPENDENCY_NOT_LANDED') {
      await releaseTaskClaims(run, () => save(stateFile, run), error.message + '; lane did not start.');
    }
    throw error;
  }
  if (!host) attachOvertimeMount(run);
  run.args = host ? [] : [...laneArgs({...run.config, gateCommands: run.repository.gateCommands, testCommand: run.repository.testCommand,
    reviewCommands: run.repository.reviewCommands ?? run.config.reviewCommands,
    coderTimeoutSeconds: run.repository.coderTimeoutSeconds ?? run.config.coderTimeoutSeconds,
    gateTimeoutSeconds: run.repository.gateTimeoutSeconds ?? run.config.gateTimeoutSeconds}, run.executionId), ...secretArgs];
  save(stateFile, run);
  if (signal) throw new Error(`Startup interrupted by ${signal}`);
  run.runFolder = laneRunFolder(run.runFolder, run.config.id);
  run.workflow ||= {file: laneWorkflow || defaultWorkflow, digest: workflowDigest(laneWorkflow || undefined)};
  save(stateFile, run);
  fs.mkdirSync(run.runFolder, {recursive: true});
  await checkStartupPressure(run, () => save(stateFile, run));
  const reuseHead = run.pressureContinuation || run.claim.ticket.readyBranch ? '' : await prepareReuse(run, dir, announce, () => save(stateFile, run));
  if (run.config.discardFailedWorktree === true) {
    run.recoveryBase = await repositoryGit(run.config, run.repository,
      ['rev-parse', '--verify', `refs/remotes/origin/${run.repository.targetBranch}^{commit}`]);
    save(stateFile, run);
  }
  if (!run.pressureContinuation) await clearPreviousCheckout(run, dir, () => save(stateFile, run), announce);
  await guardTaskClaims(run, () => save(stateFile, run));
  const ownedCheckout = prepareDiscardCheckout(run, () => save(stateFile, run));
  if (run.pressureContinuation && !ownedCheckout) throw new Error('Continuation checkout already exists');
  const claimFile = writeLaunchClaim(run, dir);
  readerDir = host ? '' : prepareClaimReader(run);
  {
    if (!host) contextDir = prepareContext(run.config.context, {ticket: run.ticket, project: run.workspace,
      worktree: `/workspace/${run.executionId}`}).dir;
    const hooks = prepareHooks(run.config.hooks, {container: !host});
    hooksDir = hooks.dir;
    hooksFile = hooks.settingsFile;
  }
  const started = Date.now();
  const native = host ? await prepareNativeLane(run, dir, {claimFile, reuseHead, ownedCheckout, hooksFile,
    signal: claimAbort.signal, trustedSecrets}) : null;
  if (native) { run.args = native.args; save(stateFile, run); }
  if (run.pressureContinuation) await beforeContinuation(run, native);
  child = spawn(native?.command ?? 'bash', native?.args ?? [script, ...run.args], {cwd: native?.cwd ?? path.dirname(path.dirname(script)),
    env: native?.env ?? {...process.env, ...laneOptionsEnv(run.config), LANE_RUNS_FOLDER: run.runFolder,
      LANE_DEFERRED_ARTIFACT: run.config.deferredOutcome?.artifact || '',
      LANE_DEFERRED_CLEANUP: path.join(dir, 'deferred-cleanup.json'),
      LANE_SOURCE: 'joppa', LANE_REPOSITORY_JSON: JSON.stringify(run.repository),
      LANE_PRIVATE_DIRS_JSON: JSON.stringify(run.repository.privateDirs ?? []),
      LANE_CBM_REQUIRED: String(run.config.cbmRequired ?? true), LANE_CBM_MODE: run.config.cbmMode ?? 'refresh', LANE_CBM_INIT_TIMEOUT_S: String(run.config.cbmInitializeTimeoutSeconds ?? 90),
      LANE_REPOSITORIES_JSON: JSON.stringify(run.config.repositories), LANE_WORKTREE_ROOT: run.config.worktreeRoot,
      LANE_DELIVERY: run.config.delivery, LANE_DELIVERY_BRANCH: run.deliveryBranch || '',
      LANE_REQUIREMENT_READER_DIR: readerDir || '',
      ...(run.config.joppa.mcpCommand ? {LANE_JOPPA_MCP_COMMAND_JSON: JSON.stringify(run.config.joppa.mcpCommand)} : {}),
      LANE_MEMORY_DIR: contextDir || '',
      LANE_HOOKS_DIR: hooksDir || '',
      LANE_WORKFLOW_FILE: laneWorkflow,
      LANE_OVERTIME_RECOVERY: run.claim.ticket?.overtimeRecovery ? '1' : '0',
      LANE_RESUME_RUN: run.resume?.run || '', LANE_RESUME_NODE: run.resume?.node || '',
      LANE_CLAIM_FILE: claimFile, LANE_REUSE_HEAD: reuseHead, LANE_OWNED_CHECKOUT: ownedCheckout}, detached: true,
    stdio: ['ignore', 'pipe', 'pipe']});
  run.launchPgid = child.pid;
  save(stateFile, run);
  for (const [stream, target] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
    // Keep original bytes on disk; presentation colors apply only to the tab.
    stream.on('data', data => fs.writeSync(log, data));
    if (headless) continue;
    if (color || stream === child.stderr) {
      createInterface({input: stream, crlfDelay: Infinity}).on('line', line => {
        if (color) target.write(formatLaneLine(line, true) + '\n');
      });
    }
    if (!color) stream.on('data', data => target.write(data));
  }
  const outcome = await waitLaneExit(child, run, started, announce);
  outcome.signal ||= signal;
  result = {...outcome, status: outcome.code === 0 ? 'exited' : 'failed'};
  result.postLandWarning = postLandWarning(dir);
  if (result.status === 'failed') result.error = `Lane exited ${result.code ?? result.signal}; full output: ${path.join(dir, 'output.log')}`;
} catch (error) {
  result = startupFailure(run, error, signal, claimRefused);
  process.exitCode = 2;
} finally {
  cleanupWorkerResources({run, result, child, secrets, folders: [readerDir, contextDir, hooksDir], announce});
  announce(`[lane] ${result.status === 'exited' ? 'EXIT' : 'FAILED'} · code ${result.code ?? '?'}${result.signal ? ` · ${result.signal}` : ''}${result.error ? ` · ${result.error}` : ''}`);
  if (result.status !== 'exited') {
    artifacts = failureDetails(run, announce);
  }
  const pressureHeld = pressureOutcome(run, result, announce) || holdContinuation(run, result);
  if (pressureHeld) {
    save(stateFile, run);
  } else if (run.startupPressure) {
    const released = run.releaseConfirmed === true;
    Object.assign(result, {reasonCode: run.startupPressure.import ? 'PRESSURE_IMPORT_HELD' : released ? 'HOST_PRESSURE' : 'HOLD_UNCONFIRMED', released,
      held: !released, requeued: released, blocked: false, tasks: run.releaseResults});
  } else if (run.releaseRequest) {
    result.released = run.releaseConfirmed === true;
    result.held = !result.released;
    result.blocked = false;
    if (result.released) result.tasks = run.releaseResults;
    announce(`[lane] ${result.released ? 'RELEASED' : 'HELD'} ${run.task} · startup failed; lane did not start`);
  } else if (run.parentReleaseUnconfirmed && !child?.pid) {
    result.held = true; result.blocked = false;
    announce(`[lane] HELD ${run.task} · parent refusal release requires inspection; counters unchanged`);
  } else {
    ({result, artifacts} = await recordTaskOutcome({run, stateFile, result, artifacts, announce}));
  }
  if (!run.pressureContinuation && !pressureHeld && !run.startupPressure && !run.parentReleaseUnconfirmed) await releaseHeldClaim({run, stateFile, result, announce, child});
  // Record completion first: closing this pane can terminate this process immediately.
  run.result = {...result, finishedAt: new Date().toISOString()};
  process.exitCode = result.code || (result.status === 'exited' || branchOutcome(run, result) ? 0 : 2);
  save(stateFile, run);
  if (!pressureHeld && !(run.pressureContinuation && result.held)) {
    removeEmptyDiscardCheckout(run, announce);
    if (run.discardCheckout?.removed) save(stateFile, run);
    if (!result.handoffPending) discardFailedCheckout(run, stateFile, announce, artifacts);
  }
  if (result.completed) {
    await publishLandedResults({run, stateFile, result, artifacts, announce});
    run.result.testResults = result.testResults;
    try { save(stateFile, run); } catch (error) { announce(`[lane] TEST_RESULTS summary not saved: ${error.message}`); }
  }
  if (!pressureHeld) cleanupTerminalScratch(run, stateFile, announce);
  try {
    if (await notifyCompletion(run, result, artifacts)) {
      announce('[lane] Notification sent to channel');
    }
  } catch (error) {
    save(path.join(dir, 'notification-error.json'), {error: error.message});
    announce(`[lane] Notification failed: ${error.message}`);
  }
  scheduleRetention(run.config);
  fs.closeSync(log);
  if (run.pane && run.config.closeTabOnExit === true) {
    try { herdr(run.config, ['pane', 'close', run.pane]); }
    catch (error) { console.error(`Lane ended; cannot close ${run.pane}: ${error.message}`); }
  } else {
    console.log(`[lane] Finished.${run.pane ? ' Tab kept open;' : ''} logs: ${path.join(dir, 'output.log')}`);
  }
}
