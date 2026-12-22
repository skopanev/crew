// Remove only configured rebuildable directories after a durable terminal outcome.
import fs from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {verifiedScratch, hostWriterGone} from './host-cleanup.mjs';
import {read, save} from './runtime.mjs';

const need = (ok, text) => { if (!ok) throw new Error(text); };
const stat = file => fs.lstatSync(file, {throwIfNoEntry: false});
const inside = (parent, file) => file === parent || file.startsWith(parent + path.sep);
export function scratchCleanupNames(value, key = 'scratchCleanup') {
  need(value === undefined || Array.isArray(value) && value.every(name => typeof name === 'string' &&
    /^[A-Za-z0-9._-]+$/.test(name) && name !== '.' && name !== '..') && new Set(value).size === value.length,
  `host.${key} must list unique top-level directory names`);
  return value ?? [];
}

export function failedScratchCleanupNames(host) {
  const normal = scratchCleanupNames(host.scratchCleanup);
  const failed = scratchCleanupNames(host.failedScratchCleanup, 'failedScratchCleanup');
  need(failed.every(name => normal.includes(name)), 'host.failedScratchCleanup must be a subset of host.scratchCleanup');
  return failed;
}

export function checkFailedOutcome(current) {
  const result = current.result, original = current.deferredOriginalResult ?? result;
  need(result?.status === 'failed' && Number.isSafeInteger(result.code) && result.code > 0 &&
    Number.isFinite(Date.parse(result.finishedAt)) && !result.signal && !result.held && !result.handoffPending &&
    !result.cleanupError && !result.publicationUncertain && !result.postLandWarning && !original.signal &&
    !original.cleanupError && !original.publicationUncertain && !original.postLandWarning &&
    !current.resume && !current.finalizeOnly && !current.retained && !current.interruptedRecovery &&
    !current.outcomeRecovery && !current.recovery?.cleanupError && current.deferredOutcome?.state !== 'pending',
  'failed outcome is incomplete or recovery still needs its inputs');
}

function failedOutcomeReady(run, saved, names, checkout) {
  need(isDeepStrictEqual(saved.config.host.scratchCleanup, run.config.host.scratchCleanup) &&
    isDeepStrictEqual(run.hostStartup.failedScratchCleanup, names) &&
    isDeepStrictEqual(saved.hostStartup?.failedScratchCleanup, names), 'failed cleanup was not enabled at startup');
  const file = run.hostStartup.ownerFile, owner = file && stat(file);
  need(file === path.join(run.hostStartup.control, 'host-scratch.json') && owner?.isFile() &&
    !owner.isSymbolicLink() && owner.uid === process.getuid() && (owner.mode & 0o077) === 0 &&
    fs.realpathSync(file) === file && saved.hostStartup?.ownerFile === file,
  'failed cleanup startup proof is not private and canonical');
  const proof = read(file);
  need(proof.schema === 1 && proof.executionId === run.executionId && proof.checkout === checkout &&
    proof.control === run.hostStartup.control && isDeepStrictEqual(proof.engine, run.engine) &&
    isDeepStrictEqual(saved.engine, run.engine) && isDeepStrictEqual(proof.scratch, run.hostStartup.scratch) &&
    isDeepStrictEqual(proof.failedScratchCleanup, names) && proof.preparedAt === run.hostStartup.preparedAt &&
    saved.hostStartup.preparedAt === run.hostStartup.preparedAt, 'failed cleanup startup proof differs');
  for (const current of [run, saved]) checkFailedOutcome(current);
  need(run.result.blockConfirmed === true && saved.result.blockConfirmed === true ||
    run.releaseConfirmed === true && saved.releaseConfirmed === true, 'failed outcome is not confirmed');
}

export function cleanupTerminalScratch(run, stateFile, announce) {
  if (run.config?.laneRuntime !== 'host' || !run.hostStartup?.scratch) return;
  const failed = run.result?.status === 'failed', key = failed ? 'failedScratchCleanup' : 'scratchCleanup';
  if (!run.config.host?.[key]?.length) return;
  const record = {at: new Date().toISOString(), removed: [], missing: [], skipped: []};
  let canSave = false;
  try {
    const names = failed ? failedScratchCleanupNames(run.config.host) : scratchCleanupNames(run.config.host.scratchCleanup);
    const result = run.result;
    const directory = path.dirname(stateFile), control = stat(directory), state = stat(stateFile);
    need(control?.isDirectory() && control.uid === process.getuid() && (control.mode & 0o077) === 0 &&
      fs.realpathSync(directory) === directory && state?.isFile() && !state.isSymbolicLink() &&
      state.uid === process.getuid() && (state.mode & 0o077) === 0, 'run record is not private and canonical');
    const saved = read(stateFile);
    need(saved.executionId === run.executionId && isDeepStrictEqual(saved.result, JSON.parse(JSON.stringify(result))) &&
      isDeepStrictEqual(saved.deferredOutcome, run.deferredOutcome) &&
      isDeepStrictEqual(saved.hostStartup?.scratch, run.hostStartup?.scratch) &&
      isDeepStrictEqual(saved.config.host?.[key], names), 'terminal outcome is not saved');
    canSave = true;
    const checkout = path.join(run.config.worktreeRoot, run.executionId);
    if (failed) failedOutcomeReady(run, saved, names, checkout);
    else {
      const original = run.deferredOriginalResult ?? result;
      need(result?.finishedAt && result.handedOff === true && result.code === 0 && !result.held &&
        !result.handoffPending && !result.cleanupError && !result.publicationUncertain &&
        original.code === 0 && !original.signal && !original.postLandWarning &&
        !original.cleanupError && !original.publicationUncertain &&
        run.deferredOutcome?.state === 'confirmed' && run.releaseConfirmed === true && saved.releaseConfirmed === true &&
        !run.resume && !run.finalizeOnly && !run.retained && !run.interruptedRecovery &&
        run.outcomeRecovery?.state !== 'pending', 'handoff is incomplete or recovery still needs its inputs');
      need(run.deferredCheckout?.removed === true && run.deferredCheckout.path === checkout &&
        saved.deferredCheckout?.removed === true && !stat(checkout) &&
        (!run.deferredCheckout.discardedPath || !stat(run.deferredCheckout.discardedPath)),
      'a transferred checkout or its dependencies remain');
    }
    const root = verifiedScratch(run);
    if (!root) return;
    const protectedPaths = [directory, run.runFolder, run.hostStartup.control, run.hostSnapshot?.root,
      run.hostSnapshot?.manifest, run.workflow?.root, run.config.stateDir, run.config.sourceRoot,
      run.config.worktreeRoot, run.repository?.path, run.deferredArtifact, run.deferredOutcome?.receipt,
      checkout, run.discardCheckout?.discardedPath, run.deferredCheckout?.discardedPath,
      run.recovery?.patch, run.outcomeRecovery?.backup?.patch, run.hostStartup.ownerFile]
      .filter(file => typeof file === 'string' && path.isAbsolute(file)).map(file => path.resolve(file));
    for (const name of names) {
      const file = path.join(root, name);
      try {
        need(verifiedScratch(run) === root && hostWriterGone(run) && (failed || !stat(checkout)), 'scratch ownership or writers changed');
        const current = stat(file);
        if (!current) { record.missing.push(name); continue; }
        need(current.isDirectory() && !current.isSymbolicLink() && current.uid === process.getuid() &&
          fs.realpathSync(file) === file, 'configured entry is not an owned plain directory');
        need(!protectedPaths.some(protectedPath => inside(file, protectedPath) || inside(protectedPath, file)),
          'configured entry overlaps retained evidence or inputs');
        fs.rmSync(file, {recursive: true});
        record.removed.push(name);
        announce('[lane] Removed reproducible scratch: ' + name);
      } catch (error) { record.skipped.push({name, reason: error.message}); }
    }
  } catch (error) { record.reason = error.message; }
  run.hostStartup.scratchCleanup = record;
  try { if (canSave) save(stateFile, run); }
  catch (error) { announce('[lane] SCRATCH_CLEANUP_RECORD_FAILED: ' + error.message); }
  if (record.reason || record.skipped.length) announce('[lane] SCRATCH_CLEANUP_KEPT: ' +
    (record.reason || record.skipped.map(row => row.name + ': ' + row.reason).join(', ')));
}
