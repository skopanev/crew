// Retry a rejected revision once. Ambiguous writes keep their original request ID.
import {randomUUID} from 'node:crypto';
import {mutateTasks, claimTasks, sameContract} from './joppa-common.mjs';
import {heldBy} from './joppa-claims.mjs';
import {staleOutcomeAddress} from './joppa-errors.mjs';
import {MAX_BATCH} from './test-bindings.mjs';
const need = (ok, message) => { if (!ok) throw new Error(message); };

export async function writeOutcome(run, key, persist, refresh, rebuild) {
  try { return await mutateTasks(run, run[key]); }
  catch (error) {
    const address = staleOutcomeAddress(error), request = run[key], claims = claimTasks(run);
    if (!address || !refresh || run.outcomeRevisionRetry ||
        !request.operations.some(({command}) => command.op === 'save_object' &&
          `${command.kind}:${command.id}` === address && Number.isSafeInteger(command.revision))) throw error;
    // Record the rejected input before any new reads. A later crash cannot reset this limit.
    run.outcomeRevisionRetry = {key, rejectedRequest: structuredClone(request), error: error.message,
      rpcError: error.rpcError ?? null, toolError: error.toolError ?? null};
    persist();
    const refreshed = await refresh();
    const objects = refreshed.objects ?? refreshed, resets = refreshed.resets ?? [];
    const byAddress = new Map(objects.map(node => [node.address, node]));
    need(objects.length === claims.length && claims.every(claim => {
      const node = byAddress.get(claim.address);
      return node && heldBy(run, node) && sameContract(node, claim, run.claim);
    }), 'Outcome retry refused: Task holder or contract changed');
    const next = structuredClone(request);
    next.request_id = randomUUID();
    // Keep Task references in order. Replace all parent saves with the newly checked revisions.
    next.operations = rebuild ? rebuild(objects) : next.operations.slice(0, claims.length * 2);
    for (const {command} of next.operations) {
      if (command.op === 'save_object') {
        const node = byAddress.get(`${command.kind}:${command.id}`);
        need(node && Number.isSafeInteger(command.revision) && node.current_revision >= command.revision,
          'Outcome retry refused: saved request does not match the current Tasks');
        command.revision = node.current_revision;
      } else need(command.op === 'archive_object' && typeof command.revision?.$ref === 'string',
        'Outcome retry refuses an unsupported mutation');
    }
    next.operations.push(...resets.map(command => ({command})));
    need(next.operations.length <= MAX_BATCH, 'Outcome retry exceeds the Joppa batch limit');
    run[key] = next;
    persist();
    console.error(`JOPPA_OUTCOME_REVISION_RETRY: ${address}; ${error.message}`);
    return await mutateTasks(run, next);
  }
}
