import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import {api, batchRequest, mutateTasks, runTasks, claimTasks, contractDigest, sameContract, sameContext, verifyRemoteDependencies} from './joppa-common.mjs';
import {nodeAssignee, nodeStageDone, nodePendingDelivery, saveNode, validateFailedTaskStage, doneTaskStage, excludedNodeTag} from './joppa-nodes.mjs';
import {packageInput, taskInput, testAcceptance} from './joppa-input.mjs';
import {packageBudget, estimatedNodes, coveredBy, FAILURE_OPERATIONS} from './test-bindings.mjs';
import {dependencyCheck} from './dependencies.mjs';
import {coversSpec, taskCovers, coveredProblem} from './joppa-covers.mjs';
import {criterionTests} from './test-nodes.mjs';
import {criterionSources} from './source-context.mjs';
import {filteredTasks, validateTaskFilter} from './task-filter.mjs';
import {sendClaim} from './claim-retry.mjs';
import {repairCandidate, validateRepairTask, attachDeliveryRepair} from './repair-delivery.mjs';
import {failureRequest} from './failure-exit.mjs';
const require = (condition, message) => { if (!condition) throw Object.assign(new Error(message), {claimValidation:true}); };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// A resumed Medulla run keeps its original claim file as evidence.
export function writeLaunchClaim(run, dir) {
  const file = path.join(fs.realpathSync(run.runFolder), run.resume ? `launch-claim-${path.basename(dir)}.json` : 'launch-claim.json');
  const claim = run.claim;
  fs.writeFileSync(file, JSON.stringify({...claim, joppa_url: run.config.joppa.url, excluded_tags: run.config.joppa.excludeTags ?? [],
    }) + '\n', {mode: 0o600});
  return file;
}

export function prepareClaimReader(run) {
  if (!run.config.joppa.readerTokenFile) return '';
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-joppa-reader-')));
  fs.copyFileSync(run.config.joppa.readerTokenFile, path.join(dir, 'token'));
  fs.chmodSync(path.join(dir, 'token'), 0o600);
  return dir;
}

export const laneAssignee = runId => {
  require(uuid.test(runId || ''), 'Task claim needs the launch UUID');
  return `crew-lane:${os.hostname()}:${runId}`;
};
const current = object => object?.historical === false && object.document?.present === true &&
  Number.isSafeInteger(object.current_revision) && object.current_revision > 0;
// The run holds a Task only through its own run-specific assignee.
export const heldBy = (run, object) => current(object) && typeof run.claim?.assignee === 'string' &&
  nodeAssignee(object) === run.claim.assignee;
export const released = object => current(object) && !nodeAssignee(object);
// Acceptance context is live when it is current and not held by a planner.
export const contextLive = object => current(object) && !nodeAssignee(object);
const kindOf = object => object.address.slice(0, object.address.indexOf(':'));
const read = (run, address) => api(run.config, run.joppaWorker, 'joppa_objects', {workspace: run.workspace, address, all_versions: true});

// Release saves remove only data.assignee at the read revision. Joppa must then show every Task unassigned.
export async function releaseTasks(run, persist, objects, reason, code) {
  if (objects.length) {
    run.releaseRequest = batchRequest(run, objects.map(object => saveNode(object, {assignee: undefined}, reason)));
    persist();
    try { await mutateTasks(run, run.releaseRequest); }
    catch (error) { throw new Error(`${code}: ${error.message}`); }
  }
  run.releaseResults = [];
  for (const claim of claimTasks(run)) {
    const object = await read(run, claim.address);
    require(object?.address === claim.address && released(object),
      `${code}: Joppa did not confirm every Task as current and unassigned`);
    run.releaseResults.push({address: claim.address, revision: object.current_revision, status: 'open'});
  }
  run.releaseConfirmed = true;
  persist();
}

export async function claimTask(run, persist, runId, options = {}) {
  if (run.dependencyFailureRequest) {
    if (!options.preflight) await mutateTasks(run, run.dependencyFailureRequest);
    throw Object.assign(new Error('DEPENDENCY_REPLAN: saved failure outcome'), {code: 'DEPENDENCY_REPLAN', rejected: true});
  }
  const tasks = runTasks(run);
  require(tasks.length > 0 && tasks.length * FAILURE_OPERATIONS <= 100,
    'Repository package exceeds the Joppa 100-operation atomic batch limit; no Tasks claimed');
  require(new Set(tasks.map(task => task.address)).size === tasks.length, 'Repository package contains duplicate Tasks');
  const assignee = laneAssignee(runId);
  let request = run.claimRequest, preparedRepository;
  try {
    validateTaskFilter(run.config);
    const types = (await api(run.config, run.joppaWorker, 'joppa_tree', {workspace: run.workspace}))?.schema?.types;
    validateFailedTaskStage(run.config, types);
    if (!request) {
      const selected = [];
      for (const task of tasks) {
        const object = await read(run, task.address);
        require(object?.address === task.address && current(object) &&
          (task.revision === undefined || object.current_revision === task.revision), 'Task changed after selection; no Tasks claimed');
        doneTaskStage(run.config, {types}, object);
        require(!excludedNodeTag(object, run.config.joppa.excludeTags), `QUESTION_TAG: ${task.address}; no Tasks claimed`);
        require(!nodeAssignee(object), `TASK_ASSIGNED: ${task.address} already has an assignee; no Tasks claimed`);
        require(!nodeStageDone(object), `TASK_COMPLETED: ${task.address} is done; no Tasks claimed`);
        require(!nodePendingDelivery(object) || repairCandidate(run.config, object), `TASK_PENDING_DELIVERY: ${task.address} awaits target integration; no Tasks claimed`);
        await validateRepairTask(run.config, object, (tool, args) => api(run.config, run.joppaWorker, tool, {workspace: run.workspace, ...args}));
        selected.push(object);
      }
      const check = dependencyCheck((tool, args) => api(run.config, run.joppaWorker, tool, {workspace: run.workspace, ...args}), {beforeClaim: true});
      for (const object of selected) {
        let parent = object.document.parent;
        const seen = new Set();
        while (parent) {
          require(!seen.has(parent), 'Task parent context contains a cycle');
          seen.add(parent);
          const context = await read(run, parent);
          if (context?.address !== parent || !contextLive(context) || excludedNodeTag(context, run.config.joppa.excludeTags)) {
            throw Object.assign(new Error(`Task parent context is unavailable or held: ${parent}`),
              {code: 'CONTEXT_NOT_READY', rejected: true});
          }
          parent = context.document.parent;
        }
        try {
          const input = taskInput(run.config, object, undefined, taskCovers(coversSpec(run.config, types, kindOf(object)), object));
          preparedRepository ||= input.repo;
        } catch (error) { error.rejected = true; throw error; }
      }
      for (const task of tasks) {
        const dependency = await check(task.address);
        if (dependency.code === 'DEPENDENCY_REPLAN') {
          if (options.preflight) return {repository: preparedRepository, replan: {task: task.address, blocker: dependency.blocker}};
          const object = selected.find(node => node.address === task.address);
          const reason = `DEPENDENCY_REPLAN: ${dependency.blocker} is archived without a delivered commit`;
          run.dependencyFailureRequest = await failureRequest(run, [object], reason,
            [{op: 'note', target: task.address, id: `dependency-replan-${object.current_revision}`, text: reason}]);
          persist();
          await mutateTasks(run, run.dependencyFailureRequest);
          throw Object.assign(new Error(reason), {code: dependency.code, rejected: true});
        }
        require(dependency.ready, `DEPENDENCY_NOT_READY: ${dependency.blocker}`);
      }
      // A covering Task also needs each covered criterion live, unheld and ready before any claim.
      for (const object of selected) {
        const covered = taskCovers(coversSpec(run.config, types, kindOf(object)), object);
        const requirement = covered.length ? (await read(run, object.document.parent))?.document?.parent : undefined;
        for (const address of covered) {
          const problem = coveredProblem(await read(run, address), address, await check(address), requirement);
          require(!problem, `COVERED_CONTEXT_NOT_READY: ${problem}; no Tasks claimed`);
        }
      }
      // Each acceptance row must name the parent or a covered criterion and a Task check. Bound both outcome
      // batches before the claim. The gate receipt proves the report; Crew does not guess it from command text.
      const coversOf = coveredBy(run.config, types);
      try {
        for (const object of selected) testAcceptance(object, coversOf(object));
        packageBudget(selected.length, estimatedNodes(selected, coversOf));
      } catch (error) { error.rejected = true; throw error; }
      const matches = options.preflight ? null : await filteredTasks(run.config, (tool, args) =>
        api(run.config, run.joppaWorker, tool, {workspace: run.workspace, ...args}), selected.map(object => object.address), selected);
      for (const object of selected) require(!matches || matches.get(object.address) === object.current_revision,
        `TASK_FILTER_MISMATCH: ${object.address} no longer matches joppa.filter at its claim revision; no Tasks claimed`);
      request = batchRequest(run, selected.map(object =>
        saveNode(object, {assignee}, 'Take this Task for a Crew lane run.')));
    }
    if (options.preflight) return {repository: preparedRepository};
  } catch (error) {
    if (!run.claimRequest && !run.claim && (error.claimValidation || ['DEPENDENCY_INVALID','CANDIDATE_INVALID'].includes(error.code))) error.rejected = true;
    throw error;
  }
  await sendClaim(run, persist, {...options, request});
  const objects = [];
  for (const task of tasks) {
    const object = await read(run, task.address);
    require(object.address === task.address, 'Joppa returned a different Task after claim');
    const saved = run.claimRequest.operations.find(({command}) => `${command.kind}:${command.id}` === task.address);
    require(heldBy({claim: {assignee}}, object) && object.current_revision === saved?.command.revision + 1,
      `Joppa did not confirm this run as Task assignee at the claimed revision: ${task.address}`);
    objects.push(object);
  }
  run.claim = {claimed: true, id: run.executionId, workspace: run.workspace, status: 'in_progress', source: 'joppa',
    address: run.task, actor: run.joppaWorker.actor, assignee, runId, tasks: objects.map(object => ({address: object.address,
      revision: object.current_revision, digest: contractDigest(object)}))};
  persist();
  const inputs = [], parents = new Map(), acceptanceTests = new Map(), sources = new Map();
  const schema = await api(run.config, run.joppaWorker, 'joppa_tree', {workspace: run.workspace});
  run.claim.contexts = [];
  const sourceContext = async (criterion, taskContexts) => {
    for (const {snapshot} of await criterionSources(run, schema.schema.types, criterion, sources)) {
      if (!taskContexts.some(item => item.address === snapshot.address)) taskContexts.push(snapshot);
      if (!run.claim.contexts.some(item => item.address === snapshot.address)) run.claim.contexts.push(snapshot);
    }
  };
  for (const [index, object] of objects.entries()) {
    let address = object.document.parent, requirement, parentContext, requirementContext;
    const seen = new Set(), taskContexts = [];
    while (address) {
      require(!seen.has(address), 'Task parent context contains a cycle');
      seen.add(address);
      if (!parents.has(address)) parents.set(address, await read(run, address));
      const parent = parents.get(address);
      require(!excludedNodeTag(parent, run.config.joppa.excludeTags), `QUESTION_TAG: ${address}; lane did not start`);
      require(parent.address === address && contextLive(parent),
        'Task parent context is absent, historical, waiting or held for planning');
      const context = {use: 'Acceptance reference. Execute only this Task contract.',
        address: parent.address, item_id: parent.item_id, revision: parent.current_revision, data: parent.document.data,
        ...(parent.remote_links?.length ? {remote_links: parent.remote_links} : {})};
      const snapshot = {address: parent.address, revision: parent.current_revision, digest: contractDigest(parent),
        criterion: schema.schema.types[parent.kind]?.role === 'ac'};
      taskContexts.push(snapshot);
      if (!run.claim.contexts.some(item => item.address === address)) run.claim.contexts.push(snapshot);
      if (snapshot.criterion) await sourceContext(parent, taskContexts);
      if (address === object.document.parent) {
        parentContext = context;
        run.claim.tasks[index].parent = snapshot;
      }
      if (schema.schema.types[parent.kind]?.role === 'requirement') {
        requirement = address;
        requirementContext = context;
        break;
      }
      address = parent.document.parent;
    }
    const covered = taskCovers(coversSpec(run.config, schema.schema.types, kindOf(object)), object);
    const coveredContexts = [], fresh = covered.length && dependencyCheck((tool, args) =>
      api(run.config, run.joppaWorker, tool, {workspace: run.workspace, ...args}));
    for (const address of covered) {
      // Read again after the claim. A change since the pre-claim check releases this run's Tasks.
      const criterion = await read(run, address);
      const problem = coveredProblem(criterion, address, await fresh(address), parents.get(object.document.parent)?.document?.parent);
      if (problem) {
        await releaseTaskClaims(run, persist, `Covered criterion is not ready: ${problem}. Lane did not start.`);
        throw new Error(`COVERED_CONTEXT_NOT_READY: ${problem}; this run released its own Tasks before startup`);
      }
      const snapshot = {address, revision: criterion.current_revision, digest: contractDigest(criterion), criterion: true};
      taskContexts.push(snapshot);
      if (!run.claim.contexts.some(item => item.address === address)) run.claim.contexts.push(snapshot);
      coveredContexts.push({use: 'Covered acceptance reference. Execute only this Task contract.',
        address, item_id: criterion.item_id, revision: criterion.current_revision, data: criterion.document.data});
      await sourceContext(criterion, taskContexts);
    }
    if (covered.length) run.claim.tasks[index].covers = covered;
    const input = taskInput(run.config, object, taskContexts, covered);
    if (coveredContexts.length) input.ticket.coveredContexts = coveredContexts;
    if (parentContext) input.ticket.parentContext = parentContext;
    // The coder sees how its criterion is tested. These are references, not bindings: Crew binds
    // only the rows of data.acceptance_checks. Tasks of one criterion share one read and one snapshot.
    const ac = object.document.parent;
    if (schema.schema.types[parents.get(ac)?.kind]?.role === 'ac') {
      if (!acceptanceTests.has(ac)) acceptanceTests.set(ac, await criterionTests((tool, args) =>
        api(run.config, run.joppaWorker, tool, {workspace: run.workspace, ...args}), schema.schema.types, ac));
      input.ticket.acceptanceTests = acceptanceTests.get(ac);
    }
    if (requirementContext) input.ticket.requirementContext = requirementContext;
    require(!inputs.length || inputs[0].repo.id === input.repo.id, 'Claimed Tasks belong to different repositories');
    require(requirement && (!run.requirement || run.requirement === requirement), 'Claimed Tasks belong to different requirements');
    run.requirement ||= requirement;
    run.claim.tasks[index].ticket = input.ticket;
    inputs.push(input);
  }
  run.claim.ticket = packageInput(run, inputs);
  run.repository = inputs[0].repo;
  // Keep the original receipt fields for readers of single-Task runs.
  if (objects.length === 1) Object.assign(run.claim, run.claim.tasks[0]);
  if (objects.length === 1) attachDeliveryRepair(run, objects[0]);
  if (sources.size) run.claim.ticket.sources = [...sources.values()].map(item => item.input);
  // The lane refuses more distinct (AC, test) node saves than the completion batch can hold.
  run.claim.ticket = {...run.claim.ticket, bindingNodeLimit: packageBudget(objects.length, 0)};
  persist();
  await guardTaskClaims(run, persist);
  return run.claim;
}

export async function guardTaskClaims(run, persist) {
  require(run.releaseConfirmed !== true, 'PACKAGE_CLAIMS_RELEASED: This run no longer holds its Tasks');
  require(!run.releaseRequest, 'PACKAGE_RELEASE_UNCONFIRMED: Inspect the saved release request before retrying');
  const claims = claimTasks(run);
  const dependencies = dependencyCheck((tool, args) =>
    api(run.config, run.joppaWorker, tool, {workspace: run.workspace, ...args}));
  for (const claim of claims) {
    const object = await read(run, claim.address);
    require(!excludedNodeTag(object, run.config.joppa.excludeTags), `QUESTION_TAG: ${claim.address}; lane did not start`);
    require(object?.address === claim.address && heldBy(run, object),
      'Task holder changed before lane startup; claims remain held for inspection');
    if (run.repairDelivery) await validateRepairTask(run.config, object, (tool, args) => api(run.config, run.joppaWorker, tool, {workspace: run.workspace, ...args}), run.repairDelivery);
    verifyRemoteDependencies(object);
    const dependency = await dependencies(claim.address);
    require(dependency.ready, `DEPENDENCY_NOT_READY: ${dependency.blocker}`);
    require(sameContract(object, claim, run.claim), 'Task contract changed before lane startup');
  }
  for (const context of run.claim.contexts || []) {
    const object = await read(run, context.address);
    require(!excludedNodeTag(object, run.config.joppa.excludeTags), `QUESTION_TAG: ${context.address}; lane did not start`);
    verifyRemoteDependencies(object);
    const dependency = await dependencies(context.address);
    require(object?.address === context.address && contextLive(object) &&
      dependency.ready &&
      sameContext(object, context, run.claim),
      `Acceptance context changed before lane startup: ${context.address}`);
  }
}

export async function releaseTaskClaims(run, persist, reason) {
  const objects = [];
  for (const claim of claimTasks(run)) {
    const object = await read(run, claim.address);
    require(object.address === claim.address && heldBy(run, object) && sameContract(object, claim, run.claim),
      'PACKAGE_RELEASE_UNCONFIRMED: Task holder or contract changed');
    objects.push(object);
  }
  await releaseTasks(run, persist, objects, reason, 'PACKAGE_RELEASE_UNCONFIRMED');
}
