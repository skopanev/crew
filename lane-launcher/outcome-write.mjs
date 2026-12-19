// Retry a rejected revision once. Ambiguous writes keep their original request ID.
import {isDeepStrictEqual as equal} from 'node:util';
import {CONTRACT_FIELDS} from './joppa-detail.mjs';
import {branchSuccessStatus} from './branch-outcome.mjs';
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

// A lost response can leave the entire batch visible. Confirm its exact transition without writing again.
export async function confirmedOutcome(run, read, result, sha, target, runId, branch) {
  const request = branch ? run.pendingDeliveryRequest : run.completionRequest;
  need(request && !(run.pendingDeliveryRequest && run.completionRequest) &&
    request.workspace === run.workspace && request.request_id, 'Saved outcome identity changed');
  const claims = claimTasks(run), tasks = [];
  for (const [index, claim] of claims.entries()) {
    const {address} = claim, row = request.operations[index * (branch ? 1 : 2)], save = row.command;
    const {data, revision} = save;
    need(save.op === 'save_object' && save.kind + ':' + save.id === address &&
      Number.isSafeInteger(revision) && revision > 0 && data.commit === sha && data.assignee === null,
    'Invalid saved Task outcome');
    const current = await read('joppa_objects', {address, fields: CONTRACT_FIELDS});
    need(current.address === address, 'Saved outcome address changed');
    if (heldBy(run, current)) {
      need(!tasks.length, 'Partially applied Task outcome');
      // A saved request can predate its first send. Never send it without the required AC revisions.
      if (run.config.joppa?.excludeTags?.length) {
        for (const task of claims) {
          const parent = task.parent?.address;
          if (!parent?.startsWith('ac:')) continue;
          need(request.operations.some(({command}) => command.op === 'save_object' &&
            'ac:' + command.id === parent && command.kind === 'ac' && Number.isSafeInteger(command.revision)),
          'Saved outcome lacks an AC revision. Keep the claim for reconciliation.');
        }
      }
      return false;
    }
    const at = revision => read('joppa_objects', {address, revision, fields: CONTRACT_FIELDS});
    const before = await at(revision);
    need(before.address === address && before.document.revision === revision && before.document.present &&
      run.claim.assignee && before.document.data.assignee === run.claim.assignee &&
      sameContract(before, claim, run.claim), 'Saved Task owner or contract changed');
    const applied = branch ? current : await at(revision + 1);
    need(applied.document.parent === before.document.parent &&
      (!claim.parent || before.document.parent === claim.parent.address), 'Saved Task parent changed');
    need(applied.address === address && applied.document.present &&
      applied.document.revision === revision + 1 && Object.entries(data).every(([key, value]) =>
        value === null ? applied.document.data[key] == null : equal(applied.document.data[key], value)),
    'Cannot confirm the saved Task change');
    if (branch) {
      const delivery = data.delivery;
      need(current.historical === false && data.repository === run.repository.id && delivery?.state === 'pending' &&
        delivery.branch === target && delivery.head === sha && delivery.run === runId &&
        delivery.target === run.repository.targetBranch && Object.entries(run.config.pendingDeliveryData)
          .every(([key, value]) => equal(data[key], value)), 'Saved branch evidence changed');
    } else {
      const archive = request.operations[index * 2 + 1].command;
      need(current.archived && data.stage === (run.config.DONE_TASK_STAGE ?? 'done') && row.ref &&
        archive.op === 'archive_object' && archive.target === address &&
        equal(archive.revision, {$ref: row.ref + '/saved_revision'}), 'Missing the saved archive');
    }
    tasks.push({address, revision: applied.document.revision, status: branch ? 'pending' : 'done'});
  }
  need(tasks.length, 'Missing the saved Tasks');
  result.tasks = tasks;
  if (branch) {
    run.pendingDeliveryConfirmed = result.pendingDelivery = true;
    result.status = branchSuccessStatus(run.config);
  } else {
    result.completed = true;
    if (run.testBindings) result.testBindings = run.testBindings;
  }
  return true;
}
