// An opt-in host adapter confirms a durable transfer without completing its Tasks.
import fs from 'node:fs';
import path from 'node:path';
import {requireCurrentRepair} from './repair-delivery.mjs';
import {pathToFileURL} from 'node:url';
import {save} from './runtime.mjs';
import {claimTasks} from './joppa-common.mjs';
import {writerGone, checkoutPath} from './retained-checkout.mjs';
import {cleanupTransferredCheckout} from './failed-checkout.mjs';
import {prepareNativeDeferredCleanup} from './native-deferred-cleanup.mjs';

export const DEFERRED_OUTCOME_PROTOCOL = 1;
const need = (ok, message) => { if (!ok) throw new Error(message); };
const inside = (root, target) => {
  const relative = path.relative(root, target);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
};

export async function deferredOutcome({run, stateFile, result, announce}) {
  need(!run.refusal, 'Only the coordinator can reconcile a saved refusal');
  try {
    requireCurrentRepair(run);
    const config = run.config.deferredOutcome;
    if (!config) return null;
    need(typeof config.module === 'string' && !path.isAbsolute(config.module) &&
      !config.module.split('/').some(part => ['', '.', '..'].includes(part)) &&
      /^[a-zA-Z0-9][a-zA-Z0-9_.-]*\.json$/.test(config.artifact ?? ''), 'Invalid deferredOutcome configuration');
    const candidates = run.deferredArtifact ? [run.deferredArtifact] :
      [path.join(run.runFolder, 'artifacts', config.artifact), ...fs.readdirSync(run.runFolder, {withFileTypes: true})
        .filter(row => row.isDirectory()).map(row => path.join(run.runFolder, row.name, 'artifacts', config.artifact))];
    const file = candidates.filter(file => fs.existsSync(file)).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
    if (!file) return null;
    run.deferredArtifact = file;
    save(stateFile, run);
    const root = fs.realpathSync(run.workflow.root), module = fs.realpathSync(path.join(root, config.module));
    need(inside(root, module) && fs.lstatSync(module).isFile() &&
      inside(fs.realpathSync(run.runFolder), fs.realpathSync(file)) && fs.lstatSync(file).isFile(),
    'Deferred outcome files leave their pinned source or run');
    need(!result.cleanupError && writerGone(run, checkoutPath(run)), 'A deferred outcome needs stopped lane writers');
    const cleanupPrepared = prepareNativeDeferredCleanup(run, stateFile, result, announce);
    const adapter = await import(pathToFileURL(module).href);
    need(typeof adapter.handoffOutcome === 'function', 'The host adapter needs handoffOutcome');
    const answer = await adapter.handoffOutcome({run, stateFile, result, artifact: file});
    if (answer?.state === 'none') return null;
    need(answer?.state === 'confirmed', answer?.reason || 'The transfer is still pending');
    const expected = claimTasks(run).map(row => row.address).sort();
    need(Array.isArray(answer.tasks) && JSON.stringify([...answer.tasks].sort()) === JSON.stringify(expected) &&
      typeof answer.receipt === 'string' && answer.receipt.trim().length > 0, 'The host transfer receipt does not cover this Task package');
    run.deferredOutcome = {state: 'confirmed', tasks: expected, receipt: answer.receipt};
    run.releaseConfirmed = true;
    save(stateFile, run);
    if (cleanupPrepared) cleanupTransferredCheckout(run, stateFile, announce);
    announce('[lane] HANDED_OFF · durable transfer confirmed; Tasks remain incomplete');
    return {...result, status: 'handed_off', code: 0, handedOff: true, handoffPending: false, completed: false, pendingDelivery: false,
      held: false, blocked: false, reasonCode: 'HANDED_OFF',
      tasks: expected.map(address => ({address, status: 'handed_off'}))};
  } catch (error) {
    return pendingTransfer({run, stateFile, result, announce}, error);
  }
}

function pendingTransfer({run, stateFile, result, announce}, error) {
  if (!result.handoffPending) run.deferredOriginalResult = structuredClone(result);
  run.deferredOutcome = {state: 'pending', error: error.message};
  save(stateFile, run);
  announce('[lane] HANDOFF_PENDING · ' + error.message);
  return {...result, status: 'failed', code: 2, handedOff: false, handoffPending: true, held: true,
    blocked: false, reasonCode: 'HANDOFF_PENDING', error: error.message};
}
