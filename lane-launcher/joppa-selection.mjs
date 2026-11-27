import path from 'node:path';
import {api, claimTasks, runTasks, hasRecoveryCheckpoint, batchRequest, mutateTasks} from './joppa-common.mjs';
import {readDetails} from './joppa-api.mjs';
import {alive, readRun, runDirectories} from './runtime.mjs';
import {dependencyCheck} from './dependencies.mjs';
import {taskRepositoryChoice} from './task-contract.mjs';
import {taskInput} from './joppa-input.mjs';
import {coveredBy} from './test-bindings.mjs';
import {publicationReader, repositoryGit} from './publication-guard.mjs';
import {requirementBranch, requirementPlan, assertRequirementHead} from './requirement-delivery.mjs';
import {finalizationCandidate} from './requirement-finalizer.mjs';
import {urgentTag, selectionQuery, selectionPages} from '../planning-joppa/urgent.mjs';
import {filteredTasks, taskCandidate} from './task-filter.mjs';
import {nodeAssignee, nodeStageDone, nodePendingDelivery, taskPages, coversFields, validateFailedTaskStage, excludedNodeTag, saveNode} from './joppa-nodes.mjs';
import {reservationReleased} from './reservation-release.mjs';
import {repairCandidate, repairEvidence, repairParentReady} from './repair-delivery.mjs';
const require = (condition, message) => { if (!condition) throw new Error(message); };
const text = value => typeof value === 'string' && value.trim();

// The server order of the Task list. validateJoppa calls this at load.
export function selectionOrder(config) {
  const joppa = config.joppa ?? {};
  const {order} = joppa;
  if (order !== undefined) require((typeof order === 'string' || Array.isArray(order)) && [order].flat().length > 0 &&
    [order].flat().every(item => typeof item === 'string' && /^[A-Za-z_][A-Za-z0-9_.-]{0,127} (asc|desc)$/.test(item.trim())),
  'joppa.order must name server fields with asc or desc');
  // The dependency check of each candidate already skips a Task that is not ready. A server filter would also hide
  // the Tasks whose archived blocker sends them back to planning.
  require(!Object.hasOwn(joppa, 'blocked'), 'joppa.blocked is not supported: each candidate has its own dependency check');
  return {order: order === undefined ? undefined : [order].flat()};
}

export function runHoldsTasks(run, currentTasks) {
  // Current archived Tasks cannot keep their former AC reserved. Omitted evidence stays conservative.
  if (Array.isArray(currentTasks) && currentTasks.every(node => node.document?.present === false)) return false;
  // A lane that delivered its branch holds nothing more when Joppa confirms the pending delivery: the Lander owns the delivery.
  if (run.pendingDeliveryConfirmed === true && run.result?.pendingDelivery === true && run.result.code === 0 && !run.result.held &&
      !run.result.blocked && Boolean(run.result.finishedAt) && !alive(run.worker?.pid)) return false;
  if (run.result?.completed || run.result?.blockConfirmed) return false;
  if (run.finalizeOnly) return !run.result && (!run.worker || alive(run.worker.pid));
  if (run.releaseConfirmed === true) return false;
  if (!run.result || run.result.held || run.claimRequest && !run.claim && !run.claimRejected ||
      run.pendingDeliveryRequest && !run.pendingDeliveryConfirmed) return true;
  if (run.claim && !run.result.completed && !run.result.blockConfirmed) return true;
  return Boolean(run.completionRequest && !run.result.completed || run.blockRequest && !run.result.blockConfirmed ||
    run.releaseRequest && !run.releaseConfirmed || run.recoveryNoteRequest && !run.releaseConfirmed ||
    hasRecoveryCheckpoint(run.recovery) && !run.releaseConfirmed ||
    run.result.blocked && !run.result.blockConfirmed || /JOPPA_OUTCOME_UNCONFIRMED/.test(run.result.error || ''));
}

// One selection pass of one worker shares object and schema reads. Other tools and later passes read again.
export function passReader(config, worker) {
  const reads = new Map();
  const detailKey = address => JSON.stringify(['joppa_objects', {workspace: config.workspace, address}]);
  const read = (tool, args) => {
    const effective = {workspace: config.workspace, ...args};
    if (tool !== 'joppa_objects' && tool !== 'joppa_tree') return api(config, worker, tool, effective);
    const key = JSON.stringify([tool, effective]);
    if (!reads.has(key)) reads.set(key, api(config, worker, tool, effective));
    return reads.get(key);
  };
  // Seed detail reads in calls of up to 25 addresses. An address without an exact result stays a single read.
  read.prefetch = async addresses => {
    const wanted = [...new Set(addresses.filter(text))].filter(address => !reads.has(detailKey(address)));
    const found = new Map();
    for (let index = 0; index < wanted.length; index += 25) {
      const part = await readDetails(config.joppa.url, worker.tokenFile, {workspace: config.workspace},
        wanted.slice(index, index + 25), {mcpCommand: config.joppa.mcpCommand});
      for (const [address, value] of part) {
        reads.set(detailKey(address), Promise.resolve(value));
        found.set(address, value);
      }
    }
    return [...found.values()];
  };
  return read;
}

export async function occupancyReader(config, read) {
  const check = (condition, message) => {
    if (!condition) throw Object.assign(new Error(message), {code: 'CANDIDATE_INVALID'});
  };
  const schema = await read('joppa_tree', {});
  const object = async (address, {allowArchived = false} = {}) => {
    const current = await read('joppa_objects', {address});
    check(current?.address === address && (allowArchived || current.document?.present === true) && current.historical === false,
      'Task ownership context is absent or historical');
    return current;
  };
  const group = async (address, allowArchived = false) => {
    const current = await object(address, {allowArchived: true});
    if (!allowArchived && current.document.present !== true) return null;
    if (!allowArchived && excludedNodeTag(current, config.joppa.excludeTags)) return null;
    let choice;
    try { choice = taskRepositoryChoice(config, current.document.data); }
    catch (error) { check(false, error.message); }
    if (!choice) return null;
    const repository = choice.id, seen = new Set();
    let parent = current.document.parent;
    while (parent) {
      check(!seen.has(parent), 'Task parent context contains a cycle');
      seen.add(parent);
      const context = await object(parent, {allowArchived: true});
      if (context.document.present !== true) return null;
      if (repairCandidate(config, current) && schema.schema.types[context.kind]?.role === 'ac' && !repairParentReady(config, context)) return null;
      if (excludedNodeTag(context, config.joppa.excludeTags)) return null;
      if (schema.schema.types[context.kind]?.role === 'requirement') return {requirement: context.address, repository};
      parent = context.document.parent;
    }
    return null;
  };
  return {object, group};
}

export async function heldTasks(config, read, visit, inventory, filters = {}) {
  for await (const page of taskPages(read, filters, coversFields(config))) {
    for (const task of page.items) {
      inventory?.push(task);
      if (!nodeAssignee(task)) continue;
      await visit(task);
    }
  }
  if (inventory && config.delivery === 'requirement') {
    for await (const page of taskPages(read, {status: 'purple'}, coversFields(config))) inventory.push(...page.items);
  }
}

export async function nextTask(config, {freeSlots = config.limit ?? 1} = {}) {
  const runs = runDirectories(config.stateDir).flatMap(dir => {
    try { return [readRun(path.join(dir, 'launch.json'))]; }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  });
  const reservations = runs.filter(runHoldsTasks);
  const finalizing = new Set(reservations.filter(run => run.finalizeOnly).map(run =>
    `${run.requirement}\n${run.repositoryId || run.repository?.id || run.claim?.ticket?.repository}`));
  const dependencyIssues = new Map(), selectionIssues = new Map();
  const {order} = selectionOrder(config);
  // A server order sorts the Task list: the first Task that passes the checks is taken, and no other Task is read.
  // Repairs keep the first place from the list fields. Requirement delivery needs every Task of its unit, so it keeps the client order.
  const priority = urgentTag(config) !== undefined;
  const sorted = priority || Boolean(order) && config.delivery !== 'requirement';
  const list = sorted ? {order} : {};
  let available = 0, held = 0;
  for (const worker of config.joppa.workers) {
    const read = passReader(config, worker);
    const types = (await read('joppa_tree', {}))?.schema?.types;
    validateFailedTaskStage(config, types);
    const criterionKinds = Object.keys(types).filter(kind => types[kind].role === 'ac');
    const pending = [];
    for (const run of reservations) {
      if (run.workspace !== config.workspace || run.config?.joppa?.url !== config.joppa.url ||
          !await reservationReleased(run, read)) pending.push(run);
    }
    const reserved = new Set(pending.flatMap(run =>
      run.finalizeOnly ? [{address: run.task}] : run.claim ? claimTasks(run) : runTasks(run)).map(task => task.address));
    const dependencies = dependencyCheck(read, {beforeClaim: true});
    // A Task whose blocker is archived without a delivered commit goes back to planning.
    const replan = async (task, dependency) => {
      if (dependency.ready || dependency.code !== 'DEPENDENCY_REPLAN') return false;
      const current = await object(task.address);
      if (current.current_revision !== task.revision || nodeAssignee(current)) return true;
      const run = {config, workspace: config.workspace, joppaWorker: worker};
      const reason = `DEPENDENCY_REPLAN: ${dependency.blocker} is archived without a delivered commit`;
      if (config.launchLanes === false) {
        selectionIssues.set(task.address, {task: task.address, revision: task.revision, code: dependency.code, message: reason});
        return true;
      }
      await mutateTasks(run, batchRequest(run, [
        saveNode(current, {stage: config.FAILED_TASK_STAGE}, reason),
        {op: 'note', target: task.address, id: `dependency-replan-${current.current_revision}`, text: reason},
      ])).catch(error => {
        if (error.rejected && /revision.*changed|revision.*conflict/i.test(error.message)) error.code = 'CANDIDATE_INVALID';
        throw error;
      });
      return true;
    };
    const publications = publicationReader(config, read);
    const eligible = [], {object, group} = await occupancyReader(config, read);
    const assigned = [];
    let workerInventory = [];
    const inventories = async function* () {
      if (!priority) {
        const inventory = [];
        await heldTasks(config, read, async task => { assigned.push(task); }, inventory, list);
        yield inventory;
        return;
      }
      if (config.repairDelivery) {
        const policy = config.repairDelivery, filter = config.joppa.filter;
        const repairQuery = selectionQuery(config, {...filter, kind: Object.keys(types).filter(kind => types[kind].role === 'task'),
          data: {...filter.data, ...policy.redData, tags: [...new Set([...(filter.data?.tags || []), policy.redTag])], delivery: {state: 'pending'}}}, {
          fields: ['title', 'revision', 'parent', 'present', 'data.assignee', 'data.commit', 'data.priority', 'data.stage', 'data.delivery', ...coversFields(config)],
          excludeTags: (config.joppa.excludeTags || []).filter(tag => tag !== policy.redTag), order, limit: Math.max(1, freeSlots), candidate: true});
        for await (const page of selectionPages(read, repairQuery)) yield page.items;
      }
      let cursor;
      const seen = new Set();
      for (let pageIndex = 0; pageIndex < 3; pageIndex++) {
        const page = await taskCandidate(config, read, {limit: Math.max(1, freeSlots), cursor, page: true});
        yield page.items;
        cursor = page.next_cursor;
        if (!cursor) break;
        require(!seen.has(cursor), 'Task selection pagination did not advance');
        seen.add(cursor);
      }
    };
    let coversOf;
    for await (const inventory of inventories()) {
      workerInventory = inventory;
      const matches = priority ? new Map(inventory.map(row => [row.address, row.revision])) : await filteredTasks(config, read);
      const priorities = config.joppa.priorities;
      if (priorities !== undefined) require(Array.isArray(priorities) && priorities.length && priorities.every(text),
        'joppa.priorities must contain priority values');
      const open = task => task.present === true && !reserved.has(task.address) &&
        !nodeStageDone(task) && (!nodePendingDelivery(task) || repairCandidate(config, task)) &&
        !nodeAssignee(task) && !(priorities && !priorities.includes(task['data.priority'])) &&
        (!matches || matches.get(task.address) === task.revision);
      // Batch the Task details, then their immediate parents and local dependencies. Deeper reads stay single.
      const openTasks = inventory.filter(open);
      const listed = sorted ? [...openTasks.filter(task => repairCandidate(config, task)), ...openTasks.filter(task => !repairCandidate(config, task))] : inventory;
      const tasks = await read.prefetch((sorted ? assigned : [...assigned, ...openTasks]).map(task => task.address));
      if (!sorted) await read.prefetch(tasks.flatMap(value => [value.document.parent, ...(value.document.links || [])
        .filter(link => link.relation === 'depends_on' && link.blocking === true && link.workspace === undefined)
        .map(link => link.target)]));
      let workerHeld = 0;
      for (const task of assigned) {
        const current = await object(task.address, {allowArchived: true});
        if (!current.document.present) continue;
        // An ambiguous declaration that names one of these repositories still occupies it.
        try { if (taskRepositoryChoice(config, current.document.data)) workerHeld++; } catch { workerHeld++; }
      }
      held = Math.max(held, workerHeld);
      for (const task of listed) {
        if (!open(task)) continue;
          try {
            if (matches?.has(task.address)) {
              const data = (await object(task.address)).document.data;
              try { taskRepositoryChoice(config, data, {required: true}); }
              catch (error) { error.code ||= 'CANDIDATE_INVALID'; throw error; }
            }
            const context = await group(task.address);
            if (!context) continue;
            const dependency = await dependencies(task.address);
            if (await replan(task, dependency)) continue;
            if (!dependency.ready) {
              if (dependency.code) dependencyIssues.set(`${task.address}\n${dependency.consumer}\n${dependency.blocker}`,
                {task: task.address, ...dependency});
              continue;
            }
            const current = await object(task.address);
            if (repairCandidate(config, current)) repairEvidence(config, current);
            if (!text(task.address) || !Number.isSafeInteger(task.revision) ||
                current.current_revision !== task.revision) continue;
            // A shared Task may name its configured covered criteria in data.acceptance_checks.
            coversOf ||= coveredBy(config, (await read('joppa_tree', {})).schema.types);
            try { taskInput(config, current, undefined, coversOf(current)); }
            catch (error) { error.code = 'CANDIDATE_INVALID'; throw error; }
            await publications({config, tasks: [{address: task.address}], requirement: context.requirement,
              repository: config.repositories.find(repo => repo.id === context.repository),
              requirementDelivery: {branch: requirementBranch(context.requirement, context.repository)}});
            eligible.push({...task, ...context});
            if (sorted) break;
          } catch (error) {
            if (error.code === 'DEPENDENCY_NOT_LANDED') continue;
            if (['DEPENDENCY_INVALID', 'CANDIDATE_INVALID', 'REPOSITORY_MISSING'].includes(error.code)) {
              selectionIssues.set(task.address, {task: task.address, revision: task.revision,
                code: error.code, message: error.message});
              continue;
            }
            throw error;
          }
      }
      if (eligible.length) break;
    }
    const priorities = config.joppa.priorities;
    const priorityOrder = priorities || (await read('joppa_tree', {})).schema.priorities || [];
    const rank = task => {
      const index = priorityOrder.indexOf(task['data.priority']);
      return index < 0 ? Number.MAX_SAFE_INTEGER : index;
    };
    eligible.sort((a, b) => Number(repairCandidate(config, b)) - Number(repairCandidate(config, a)) || rank(a) - rank(b) || a.address.localeCompare(b.address));
    available = Math.max(available, eligible.length);
    if (!priority && config.delivery === 'requirement') {
      const candidate = await finalizationCandidate({config, worker,
        read: (tool, args) => api(config, worker, tool, {workspace: config.workspace, ...args}),
        object, group, rows: workerInventory, occupied: finalizing, runs});
      if (candidate) return {candidate, worker, criterionKinds, available: available + 1, held,
        dependencyIssues: [...dependencyIssues.values()], selectionIssues: [...selectionIssues.values()]};
    }
    while (eligible.length) {
      const first = eligible[0];
      const task = eligible.filter(item => item.requirement === first.requirement && item.repository === first.repository)
        .sort((a, b) => Number(repairCandidate(config, b)) - Number(repairCandidate(config, a)) || rank(a) - rank(b) || taskOrder(a) - taskOrder(b) || a.address.localeCompare(b.address))[0];
      const tasks = [{address: task.address, revision: task.revision, title: task.title}];
      if (config.delivery === 'requirement') {
        let paused = true;
        try {
          const plan = await requirementPlan({config, requirement: task.requirement, repository: task.repository, tasks},
            (tool, args) => api(config, worker, tool, {workspace: config.workspace, ...args}));
          paused = plan.planningHeld;
          if (!paused) assertRequirementHead(plan, (await repositoryGit(config, config.repositories.find(repo => repo.id === task.repository),
            ['ls-remote', 'origin', `refs/heads/${plan.branch}`])).split(/\s/)[0] || '');
        } catch (error) {
          if (!['CANDIDATE_INVALID', 'REQUIREMENT_HEAD_UNCONFIRMED'].includes(error.code)) throw error;
          paused = true;
          console.error(`${task.address}: ${error.message}; skipping this Requirement unit`);
        }
        if (paused) {
          for (let index = eligible.length - 1; index >= 0; index--) {
            if (eligible[index].requirement === task.requirement && eligible[index].repository === task.repository) eligible.splice(index, 1);
          }
          available = eligible.length;
          continue;
        }
      }
      return {candidate: {id: task.address, title: task.title, revision: task.revision,
        tasks, requirement: task.requirement, repository: task.repository}, worker, criterionKinds, available, held,
        dependencyIssues: [...dependencyIssues.values()], selectionIssues: [...selectionIssues.values()]};
    }
  }
  return {candidate: null, available, held, dependencyIssues: [...dependencyIssues.values()], selectionIssues: [...selectionIssues.values()]};
}

const taskOrder = task => Number(/^\[(\d+)\]\s/.exec(task.title || '')?.[1] || Number.MAX_SAFE_INTEGER);
