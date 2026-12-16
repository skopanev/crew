// Remove only configured rebuildable directories after a durable native handoff.
import fs from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {verifiedScratch, hostWriterGone} from './host-cleanup.mjs';
import {read, save} from './runtime.mjs';

const need = (ok, text) => { if (!ok) throw new Error(text); };
const stat = file => fs.lstatSync(file, {throwIfNoEntry: false});
const inside = (parent, file) => file === parent || file.startsWith(parent + path.sep);
export function scratchCleanupNames(value) {
  need(value === undefined || Array.isArray(value) && value.every(name => typeof name === 'string' &&
    /^[A-Za-z0-9._-]+$/.test(name) && name !== '.' && name !== '..') && new Set(value).size === value.length,
  'host.scratchCleanup must list unique top-level directory names');
  return value ?? [];
}

export function cleanupTerminalScratch(run, stateFile, announce) {
  if (run.config?.laneRuntime !== 'host' || !run.config.host?.scratchCleanup?.length || !run.hostStartup?.scratch) return;
  const record = {at: new Date().toISOString(), removed: [], missing: [], skipped: []};
  let canSave = false;
  try {
    const names = scratchCleanupNames(run.config.host.scratchCleanup), result = run.result;
    const directory = path.dirname(stateFile), control = stat(directory), state = stat(stateFile);
    need(control?.isDirectory() && control.uid === process.getuid() && (control.mode & 0o077) === 0 &&
      fs.realpathSync(directory) === directory && state?.isFile() && !state.isSymbolicLink() &&
      state.uid === process.getuid() && (state.mode & 0o077) === 0, 'run record is not private and canonical');
    const saved = read(stateFile);
    need(saved.executionId === run.executionId && isDeepStrictEqual(saved.result, JSON.parse(JSON.stringify(result))) &&
      isDeepStrictEqual(saved.deferredOutcome, run.deferredOutcome) &&
      isDeepStrictEqual(saved.hostStartup?.scratch, run.hostStartup?.scratch) &&
      isDeepStrictEqual(saved.config.host?.scratchCleanup, names), 'terminal handoff is not saved');
    canSave = true;
    const original = run.deferredOriginalResult ?? result;
    need(result?.finishedAt && result.handedOff === true && result.code === 0 && !result.held &&
      !result.handoffPending && !result.cleanupError && !result.publicationUncertain &&
      original.code === 0 && !original.signal && !original.postLandWarning &&
      !original.cleanupError && !original.publicationUncertain &&
      run.deferredOutcome?.state === 'confirmed' && run.releaseConfirmed === true && saved.releaseConfirmed === true &&
      !run.resume && !run.finalizeOnly && !run.retained && !run.interruptedRecovery &&
      run.outcomeRecovery?.state !== 'pending', 'handoff is incomplete or recovery still needs its inputs');
    const checkout = path.join(run.config.worktreeRoot, run.executionId);
    need(run.deferredCheckout?.removed === true && run.deferredCheckout.path === checkout &&
      saved.deferredCheckout?.removed === true && !stat(checkout) &&
      (!run.deferredCheckout.discardedPath || !stat(run.deferredCheckout.discardedPath)),
    'a transferred checkout or its dependencies remain');
    const root = verifiedScratch(run);
    if (!root) return;
    const protectedPaths = [directory, run.runFolder, run.hostStartup.control, run.hostSnapshot?.root,
      run.hostSnapshot?.manifest, run.workflow?.root, run.config.stateDir, run.config.sourceRoot,
      run.config.worktreeRoot, run.repository?.path, run.deferredArtifact, run.deferredOutcome.receipt]
      .filter(file => typeof file === 'string' && path.isAbsolute(file));
    for (const name of names) {
      const file = path.join(root, name);
      try {
        need(verifiedScratch(run) === root && hostWriterGone(run) && !stat(checkout), 'scratch ownership or writers changed');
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
