// Lane worker outcome steps after the lane process ends.
import fs from 'node:fs';
import path from 'node:path';
import {save, read} from './runtime.mjs';
import {finishTask, noteHeldTask} from './joppa.mjs';
import {INFRA_HOLD_TAG} from './failure-exit.mjs';
import {removeEmptyDiscardCheckout} from './failed-checkout.mjs';
import {stopRunContainers} from './container-cleanup.mjs';
import {branchOutcome} from './branch-outcome.mjs';
import {releaseTerminalClaims} from './terminal-claims.mjs';
import {checkoutPath, laneGit, writerGone} from './retained-checkout.mjs';
import {safeJoppaError} from './joppa-errors.mjs';
import {deferredOutcome} from './deferred-outcome.mjs';
import {OVERTIME_CONTEXT_CHANGED} from './overtime-policy.mjs';
import {removeHostProfiles} from './host-cleanup.mjs';

export function cleanupWorkerResources({run, result, child, secrets, folders, announce}) {
  if (child && run.config.laneRuntime !== 'host') {
    try { announce(`[lane] stopped run containers: ${stopRunContainers(run.runFolder).length}`); }
    catch (error) {
      result.cleanupError = error.message;
      announce(`[lane] CONTAINER_CLEANUP_FAILED: ${error.message}`);
    }
  }
  const checkout = checkoutPath(run);
  if (child && run.config.laneRuntime === 'host' && !writerGone(run, checkout)) {
    result.cleanupError = 'HOST_CLEANUP_UNCONFIRMED: native writers need inspection';
    announce('[lane] ' + result.cleanupError);
  }
  if (child && run.config.laneRuntime === 'host' && !result.cleanupError) {
    try { removeHostProfiles(run); }
    catch (error) {
      result.cleanupError = error.message;
      announce('[lane] HOST_PROFILE_CLEANUP_FAILED: ' + error.message);
    }
  }
  try {
    if (!run.pressureContinuation && fs.existsSync(path.join(checkout, '.git')) && fs.lstatSync(path.join(checkout, '.git')).isDirectory() && writerGone(run, checkout)) {
      // Preserve source and recovery evidence. Remove only ignored build output of this stopped lane.
      const removed = laneGit(checkout, {allowInProgress:true, allowAlternates:true})('clean', '-fdX', '--',
        ':(glob)**/node_modules', ':(glob)**/dist', ':(glob)**/*.tsbuildinfo');
      if (removed) announce(`[lane] removed ignored build output from ${checkout}`);
    }
  } catch (error) {
    result.cleanupError = [result.cleanupError, error.message].filter(Boolean).join('; ');
    announce(`[lane] BUILD_CLEANUP_FAILED: ${error.message}`);
  }
  try { secrets?.cleanup(); }
  catch (error) {
    result.cleanupError = [result.cleanupError, error.message].filter(Boolean).join('; ');
    announce(`[lane] SECRET_CLEANUP_FAILED: ${error.message}`);
  }
  for (const folder of folders) if (folder) {
    try { fs.rmSync(folder, {recursive: true, force: true}); }
    catch (error) {
      result.cleanupError = [result.cleanupError, error.message].filter(Boolean).join('; ');
      announce(`[lane] TEMP_CLEANUP_FAILED: ${error.message}`);
    }
  }
}

// A host hook refusal precedes a new claim, so it is not a claim transport failure.
export function startupFailure(run, error, signal, claimRefused) {
  const code = String(error.code || '');
  const reasonCode = signal ? 'STARTUP_INTERRUPTED' :
    ['PARENT_CHANGED', 'PARENT_STATE_UNAVAILABLE'].includes(code) || code === OVERTIME_CONTEXT_CHANGED ||
      code.startsWith('PRE_LAUNCH_') || !run.claimRequest && code.startsWith('DISPATCH_GATE_') ? code :
      run.claim ? 'LANE_STARTUP_FAILED' : claimRefused || error.rejected ? 'CLAIM_REFUSED' : 'CLAIM_UNCERTAIN';
  const message = reasonCode === 'CLAIM_UNCERTAIN' ?
    `${error.message}. Check ${run.ticket} in Joppa before a retry.` : error.message;
  return {status: 'failed', code: 2, reasonCode, error: message};
}

export function postLandWarning(dir) {
  return fs.readFileSync(path.join(dir, 'output.log'), 'utf8')
    .match(/^run\.sh: POST_LAND_FAILED: ([^\r\n]+)/m)?.[1];
}

// Announce the latest failure report and its failed checks. Returns its artifacts folder.
export function failureDetails(run, announce) {
  let artifacts = null;
  try {
    // Only inspect run artifacts, never recurse into retained worktrees.
    const root = run.runFolder;
    for (const name of fs.existsSync(root) ? fs.readdirSync(root) : []) {
      const folder = path.join(root, name), outcome = path.join(folder, 'outcome.json');
      if (!fs.existsSync(outcome) || read(outcome)?.error?.code !== 'E_DEADLINE') continue;
      if (run.resume && fs.statSync(outcome).mtimeMs < Date.parse(run.worker.startedAt)) continue;
      const target = path.join(folder, 'artifacts');
      fs.mkdirSync(target, {recursive: true, mode: 0o700});
      const node = read(outcome).error.node || 'workflow';
      const uncertain = ['git_landing', 'cleanup', 'notify_success'].includes(node);
      const message = 'Workflow time limit exceeded. Preserve the candidate and reports for manual landing.' +
        (uncertain ? ' Target publication is uncertain. Inspect target ancestry before any retry.' : '');
      const originFile = path.join(target, 'origin.json');
      const previous = fs.existsSync(originFile) ? read(originFile) : null;
      if (previous?.signal === 'OVER_TIME' && fs.existsSync(path.join(target, 'failure.txt'))) continue;
      save(originFile, {node, signal: 'OVER_TIME', message, ...(previous && previous.signal !== 'OVER_TIME' ? {previous} : {})});
      fs.appendFileSync(path.join(target, 'failure.txt'), '\nOVER_TIME: ' + message + '\n', {mode: 0o600});
    }
    artifacts = fs.existsSync(root) ? fs.readdirSync(root)
      .map(name => path.join(root, name, 'artifacts'))
      .filter(folder => fs.existsSync(path.join(folder, 'failure.txt')))
      .sort((a, b) => fs.statSync(path.join(b, 'failure.txt')).mtimeMs - fs.statSync(path.join(a, 'failure.txt')).mtimeMs)[0] : null;
    if (artifacts) {
      announce(`[lane] ${fs.readFileSync(path.join(artifacts, 'failure.txt'), 'utf8').trim()}`);
      const gates = path.join(artifacts, 'gates');
      const receipts = fs.existsSync(gates) ? fs.readdirSync(gates)
        .map(name => path.join(gates, name, 'receipt.json')).filter(file => fs.existsSync(file))
        .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs) : [];
      for (const check of (receipts[0] ? read(receipts[0]).checks : []) || []) {
        if (check.exit_code !== 0 || check.stdout_matches === false) {
          const command = typeof check.command === 'string' ? check.command : JSON.stringify(check.command);
          announce(`[lane] FAILED check: ${command} · exit ${check.exit_code} · stdout match ${check.stdout_matches ?? true} · log: ${check.log}`);
        }
      }
    }
  } catch (error) { announce(`[lane] Cannot read failure details: ${error.message}`); }
  return artifacts;
}

export async function recordTaskOutcome({run, stateFile, result, artifacts, announce}) {
  const transferred = await deferredOutcome({run, stateFile, result, announce});
  if (transferred) return {result: transferred, artifacts};
  removeEmptyDiscardCheckout(run, announce);
  if (artifacts) {
    const file = path.join(artifacts, 'origin.json');
    const origin = fs.existsSync(file) ? read(file) : {};
    if (origin.signal === 'PUBLICATION_UNCERTAIN' ||
        origin.signal === 'OVER_TIME' && ['git_landing', 'cleanup', 'notify_success'].includes(origin.node)) {
      result.publicationUncertain = true;
      if (origin.node !== 'git_landing') run.retained = null;
    }
  }
  try {
    if (run.config.laneRuntime === 'host' && result.code === 0 && run.launchPgid &&
        (result.cleanupError || !writerGone(run, checkoutPath(run))))
      throw new Error(result.cleanupError || 'Native writers need confirmed supervisor receipts');
    if (result.exitRecovery && (result.cleanupError || !writerGone(run, checkoutPath(run))))
      throw new Error(result.cleanupError || 'Lane writers are still active after exit recovery');
    artifacts ||= fs.existsSync(run.runFolder) ? fs.readdirSync(run.runFolder).sort().reverse()
      .map(name => path.join(run.runFolder, name, 'artifacts'))
      .find(folder => fs.existsSync(path.join(folder, 'landing.txt')) || fs.existsSync(path.join(folder, 'verification.txt'))) : null;
    await finishTask(run, stateFile, result, artifacts);
    if (run.outcomeRevisionRetry) announce(`[lane] OUTCOME_REVISION_RETRY: ${run.outcomeRevisionRetry.error}`);
    const tasks = (run.tasks || [{address: run.task}]).map(task => task.address).join(', ');
    if (result.completed) announce(`[lane] DONE ${tasks} · Joppa confirmed`);
    if (branchOutcome(run, result)) announce(`[lane] ${branchOutcome(run, result)} ${tasks} · checked branch handed to Lander; Joppa confirmed`);
    for (const gap of result.testBindings?.gaps || []) announce(`[lane] ${gap}`);
    if (result.released) {
      announce(result.checkpointed
        ? `[lane] RELEASED ${tasks} · checkpoint ${run.recovery.sha.slice(0, 12)} saved on ${run.recovery.ref}; Joppa confirmed`
        : result.infrastructureFailure ? `[lane] RELEASED ${tasks} · infrastructure failure; ${result.infrastructureHeld ? (run.config.infrastructureHoldTag ?? INFRA_HOLD_TAG) : 'retry available'}; defect counters unchanged; Joppa confirmed`
        : result.recoveryConflict ? `[lane] REQUEUED ${tasks} · recovery failed; fresh implementation without the patch; Joppa confirmed`
        : result.requeued ? `[lane] REQUEUED ${tasks} · time budget ${result.overtime.count}/${result.overtime.limit}; saved work will resume; Joppa confirmed`
        : result.repairPending ? `[lane] REPAIR_PENDING ${tasks} · original branch and failure evidence preserved; Joppa confirmed`
        : `[lane] RELEASED ${tasks} · startup failed; Joppa confirmed; no agent work`);
      if (run.recovery?.cleanupError) announce(`[lane] Cleanup failed: ${run.recovery.cleanupError}`);
    }
    if (result.blockConfirmed) announce(`[lane] BLOCKED ${tasks} · Joppa confirmed; claims released`);
    if (result.held) announce(`[lane] HELD ${tasks} · claims retained with failure evidence`);
  } catch (error) {
    if (result.code === 0 && (run.pendingDeliveryRequest || run.completionRequest || error.code === 'STALE_CLAIM_CONTEXT' ||
        error.message.includes('excluded from publication') || run.outcomeRevisionRetry)) {
      run.excludedPublication = {result: structuredClone(result), reason: error.message};
    }
    const outcomeError = safeJoppaError({at: new Date().toISOString(), tool: error.tool ?? null,
      message: error.message, rpcError: error.rpcError ?? null, toolError: error.toolError ?? null,
      requests: ['pendingDeliveryRequest', 'completionRequest', 'blockRequest'].flatMap(key => run[key] ? [{
        key, request_id: run[key].request_id, revisions: run[key].operations.map(({command}) => ({
          op: command.op, target: command.target ?? `${command.kind}:${command.id}`, revision: command.revision ?? null}))}] : [])});
    try { save(path.join(path.dirname(stateFile), 'outcome-error.json'), outcomeError); }
    catch (writeError) { announce(`[lane] Cannot save outcome diagnostics: ${writeError.message}`); }
    result = {...result, status: 'failed', code: 2, held: true, blocked: false,
      reasonCode: 'OUTCOME_UNCONFIRMED', outcomeError,
      error: `JOPPA_OUTCOME_UNCONFIRMED: ${error.message}`};
    announce(`[lane] ${result.error}`);
  }
  return {result, artifacts};
}

export async function releaseHeldClaim({run, stateFile, result, announce, child}) {
  // An ambiguous transfer can still commit. Do not race its durable request with a terminal release.
  if (result.handoffPending || run.acStopRequired || run.excludedPublication) return;
  if (result.held || result.reasonCode === 'CLAIM_UNCERTAIN') {
    if (!result.publicationUncertain && (run.claim || run.claimRequest) && !run.overtimeAttempt) {
      try {
        await releaseTerminalClaims(run, stateFile, result, result.error || 'Release this stopped lane claim.',
          {neverStarted: !child?.pid && !run.launchPgid});
        announce(`[lane] RELEASED ${run.task} · terminal claim release confirmed`);
      } catch (releaseError) {
        result.releaseError = releaseError.message;
        announce(`[lane] CLAIM_RELEASE_FAILED: ${releaseError.message}`);
      }
    }
    if (result.held && run.claim && !run.failureRequest) {
      try {
        await noteHeldTask(run, stateFile, result.error);
        announce(`[lane] ${run.task} · unconfirmed outcome note recorded`);
      } catch (noteError) {
        result.noteError = noteError.message;
        announce(`[lane] Cannot record outcome note: ${noteError.message}`);
      }
    }
  }
}
