import {isDeepStrictEqual as equal} from 'node:util';
import {currentContext} from './acceptance-identity.mjs';
import {api, batchRequest, mutateTasks, claimTasks, sameContract} from './joppa-common.mjs';
import {excludedNodeTag, nodeAssignee, saveNode} from './joppa-nodes.mjs';
import {claimReads, remoteDependencyBlocker, repairReader} from './dependencies.mjs';
import {validateRepairTask} from './repair-delivery.mjs';
import {sourceGapTags} from './source-gap.mjs';
import {HOLDER_FIELDS, CONTRACT_FIELDS} from './joppa-detail.mjs';
import {parentStateIssue, requireCurrentParent} from './parent-state.mjs';

const require = (condition, message) => { if (!condition) throw Object.assign(new Error(message), {claimValidation:true}); };
const read = (run, address, fields) => api(run.config, run.joppaWorker, 'joppa_objects', {workspace: run.workspace, address, fields});

async function guardParent(run, persist, object) {
  const issue = parentStateIssue(object);
  if (!issue) return;
  try { await releaseTaskClaims(run, persist, `${issue.code}: ${issue.message}; lane did not start`); }
  catch (error) {
    run.parentReleaseUnconfirmed = {code: issue.code, error: error.message};
    persist();
    throw Object.assign(new Error(`${issue.code}: ${issue.message}; release requires inspection: ${error.message}`),
      {code: issue.code, claimValidation: true});
  }
  requireCurrentParent(object);
}

export const current = object => object?.historical === false && object.document?.present === true &&
  Number.isSafeInteger(object.current_revision) && object.current_revision > 0;
// The run holds a Task only through its own run-specific assignee.
export const heldBy = (run, object) => current(object) && typeof run.claim?.assignee === 'string' &&
  nodeAssignee(object) === run.claim.assignee;
export const released = object => current(object) && !nodeAssignee(object);
// Acceptance context is live when it is current and not held by a planner.
export const contextLive = object => current(object) && !nodeAssignee(object);
// Release saves remove only data.assignee at the read revision. Joppa must then show every Task unassigned.
export async function releaseTasks(run, persist, objects, reason, code, {parent, retry} = {}) {
  let receipt;
  if (objects.length) {
    const commands = objects.map(object => saveNode(object, {assignee: undefined}, reason));
    // An empty parent save checks its revision without changing its data.
    if (parent) commands.unshift(saveNode(parent, {}, 'Check the parent revision before releasing the claim.'));
    if (retry) {
      require(parent && retry.request_id && equal(retry, {workspace: run.workspace, request_id: retry.request_id,
        operations: commands.map(command => ({command}))}), 'The release request changed before retry');
      run.releaseRequest = retry;
    } else run.releaseRequest = batchRequest(run, commands);
    persist();
    try { receipt = await mutateTasks(run, run.releaseRequest); }
    catch (error) { throw new Error(`${code}: ${error.message}`); }
  }
  run.releaseResults = [];
  for (const claim of claimTasks(run)) {
    const object = await read(run, claim.address, HOLDER_FIELDS);
    require(object?.address === claim.address && released(object),
      `${code}: Joppa did not confirm every Task as current and unassigned`);
    run.releaseResults.push({address: claim.address, revision: object.current_revision, status: 'open'});
  }
  run.releaseConfirmed = true;
  persist();
  return receipt;
}

export async function checkClaimTag(run, persist, node, address) {
  const tag = excludedNodeTag(node, run.config.joppa.excludeTags);
  if (!tag) return;
  const reason = 'QUESTION_TAG: ' + address + '; lane did not start';
  if (node.kind === 'ac' || Object.values(sourceGapTags(run.config) ?? {}).includes(tag))
    await releaseTaskClaims(run, persist, reason);
  throw Object.assign(new Error(reason), {claimValidation: true});
}

async function readyDependency(run, persist, object, dependencies) {
  const remote = remoteDependencyBlocker(object);
  const local = remote ? null : await dependencies(object.address);
  if (!remote && local.ready) return;
  const reason = 'DEPENDENCY_NOT_READY: ' + (remote || local.blocker);
  // A wait before startup must not increment the infrastructure or repair counter.
  await releaseTaskClaims(run, persist, reason);
  require(false, reason);
}

export async function guardTaskClaims(run, persist) {
  require(run.releaseConfirmed !== true, 'PACKAGE_CLAIMS_RELEASED: This run no longer holds its Tasks');
  require(!run.releaseRequest, 'PACKAGE_RELEASE_UNCONFIRMED: Inspect the saved release request before retrying');
  const claims = claimTasks(run);
  const reader = (tool, args) => api(run.config, run.joppaWorker, tool, {workspace: run.workspace, ...args});
  const {object: currentNode, dependencies} = claimReads(reader,
    [...claims, ...claims.map(item => item.parent).filter(Boolean), ...(run.claim.contexts ?? [])], ['parent_changed'], run.config);
  for (const claim of claims) {
    const object = await currentNode(claim.address);
    await checkClaimTag(run, persist, object, claim.address);
    require(object?.address === claim.address && heldBy(run, object),
      'Task holder changed before lane startup; claims remain held for inspection');
    await guardParent(run, persist, object);
    if (claim.parent) {
      const parent = await currentNode(claim.parent.address);
      require(parent.address === object.document.parent && contextLive(parent), 'Task parent is unavailable before startup');
      await checkClaimTag(run, persist, parent, claim.parent.address);
    }
    if (run.repairDelivery) await validateRepairTask(run.config, object, repairReader(reader, currentNode),
      run.repairDelivery);
    await readyDependency(run, persist, object, dependencies);
    require(sameContract(object, claim, run.claim), 'Task contract changed before lane startup');
  }
  for (const context of run.claim.contexts || []) {
    const object = await currentNode(context.address);
    await checkClaimTag(run, persist, object, context.address);
    require(object?.address === context.address && contextLive(object), `Acceptance context is unavailable: ${context.address}`);
    await guardParent(run, persist, object);
    await readyDependency(run, persist, object, dependencies);
    require(object?.address === context.address && contextLive(object) &&
      await currentContext(object, context, run.claim, reader),
      `Acceptance context changed before lane startup: ${context.address}`);
  }
}

export async function releaseTaskClaims(run, persist, reason) {
  require(!run.pressureContinuation, 'Pressure continuation cannot release an existing claim');
  const objects = [];
  for (const claim of claimTasks(run)) {
    const object = await read(run, claim.address, CONTRACT_FIELDS);
    require(object.address === claim.address && heldBy(run, object) && sameContract(object, claim, run.claim),
      'PACKAGE_RELEASE_UNCONFIRMED: Task holder or contract changed');
    objects.push(object);
  }
  await releaseTasks(run, persist, objects, reason, 'PACKAGE_RELEASE_UNCONFIRMED');
}
