import {sameContract, sameContext, api} from './joppa-common.mjs';
import {nodeAssignee, excludedNodeTag} from './joppa-nodes.mjs';
import {dependencyCheck, remoteDependencyBlocker} from './dependencies.mjs';
const require = (condition, message) => {
  if (!condition) throw Object.assign(new Error(message), {code: 'STALE_CLAIM_CONTEXT'});
};
const text = value => typeof value === 'string' && Boolean(value.trim());
const live = object => !nodeAssignee(object);

// This shared check reads live state. It changes no node or claim.
export async function requireCurrentClaim(claim, read) {
  const assignee = text(claim.assignee) ? claim.assignee : '';
  require(Boolean(assignee), 'Captured Task claim is missing its run assignee');
  const tasks = Array.isArray(claim.tasks) && claim.tasks.length
    ? claim.tasks
    : (text(claim.address) && text(claim.digest)
        ? [{address: claim.address, revision: claim.revision, digest: claim.digest, parent: claim.parent}]
        : []);
  require(tasks.length > 0, 'Captured Task claim is missing tasks');
  const dependencies = dependencyCheck(read);
  for (const task of tasks) {
    require(task && text(task.address) && text(task.digest), 'Captured Task claim entry is invalid');
    const current = await read('joppa_objects', {address: task.address});
    require(!excludedNodeTag(current, claim.excluded_tags), `QUESTION_TAG: ${task.address}; publication refused`);
    require(!remoteDependencyBlocker(current), `Claimed Task has an unmet remote dependency: ${task.address}`);
    require(current && current.address === task.address && current.historical === false &&
      current.document?.present === true,
      `Claimed Task is absent or historical: ${task.address}`);
    require(nodeAssignee(current) === assignee, `Task holder changed: ${task.address}`);
    const dependency = await dependencies(task.address);
    require(dependency.ready, `Task dependency changed: ${dependency.blocker}`);
    require(sameContract(current, task, claim), `Task contract changed after claim: ${task.address}`);
    if (task.parent) {
      require(text(task.parent.address) && text(task.parent.digest), `Captured Task parent context is invalid: ${task.address}`);
      const parent = await read('joppa_objects', {address: task.parent.address});
      require(!excludedNodeTag(parent, claim.excluded_tags), `QUESTION_TAG: ${task.parent.address}; publication refused`);
      require(!remoteDependencyBlocker(parent), `Task parent has an unmet remote dependency: ${task.parent.address}`);
      require(parent && parent.address === task.parent.address && parent.historical === false &&
        parent.document?.present === true &&
        Number.isSafeInteger(parent.current_revision) && parent.current_revision > 0 &&
        live(parent),
        `Task parent context needs review or has active planning: ${task.parent.address}`);
      require(sameContract(parent, task.parent, claim), `Task parent context changed after claim: ${task.parent.address}`);
    }
  }
  require(Array.isArray(claim.contexts) && claim.contexts.length > 0, 'Captured Task claim is missing contexts');
  for (const context of claim.contexts) {
    require(context && text(context.address) && text(context.digest), 'Captured claim context entry is invalid');
    const parent = await read('joppa_objects', {address: context.address});
    require(!excludedNodeTag(parent, claim.excluded_tags), `QUESTION_TAG: ${context.address}; publication refused`);
    require(!remoteDependencyBlocker(parent), `Acceptance context has an unmet remote dependency: ${context.address}`);
    require(parent && parent.address === context.address && parent.historical === false &&
      parent.document?.present === true &&
      live(parent),
      `Acceptance context is invalid, needs review, or has active planning: ${context.address}`);
    require(sameContext(parent, context, claim), `Acceptance context changed after claim: ${context.address}`);
    const dependency = await dependencies(context.address);
    require(dependency.ready, `Acceptance dependency changed: ${dependency.blocker}`);
  }
}

export async function requireHostCurrent(run, read) {
  if (run.config.laneRuntime !== 'host') return;
  if (run.hostSnapshot) (await import('./host-snapshot.mjs')).verifyHostSnapshot(run);
  const claim = {...run.claim, excluded_tags: run.config.joppa.excludeTags ?? []};
  const reader = read ?? ((tool, args) => api(run.config, run.joppaWorker, tool, {workspace: run.workspace, ...args}));
  const cache = new Map();
  const cached = (tool, args) => {
    const key = JSON.stringify([tool, args]);
    if (!cache.has(key)) cache.set(key, reader(tool, args));
    return cache.get(key);
  };
  await requireCurrentClaim(claim, cached);
}
