import path from 'node:path';
import {api, claimTasks, runTasks, hasRecoveryCheckpoint} from './joppa-common.mjs';
import {alive, readRun, runDirectories} from './runtime.mjs';
import {taskCandidate} from './task-filter.mjs';
import {reservationReleased} from './reservation-release.mjs';
import {taskRepositoryChoice} from './task-contract.mjs';
import {batchField} from '../planning-joppa/flow-batch.mjs';
import {nodePages, nodeAssignee} from './joppa-nodes.mjs';
const require = (condition, message) => { if (!condition) throw new Error(message); };
const text = value => typeof value === 'string' && value.trim();

// The server order of the Task list. validateJoppa calls this at load.
export function selectionOrder(config) {
  const joppa = config.joppa ?? {};
  const {order} = joppa;
  if (order !== undefined) require((typeof order === 'string' || Array.isArray(order)) && [order].flat().length > 0 &&
    [order].flat().every(item => typeof item === 'string' && /^[A-Za-z_][A-Za-z0-9_.-]{0,127} (asc|desc)$/.test(item.trim())),
  'joppa.order must name server fields with asc or desc');
  // The selector always asks Joppa for unblocked work. Claim checks handle archived targets without a commit.
  require(!Object.hasOwn(joppa, 'blocked'), 'joppa.blocked is not supported: selection always requests blocked:false');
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

export async function nextTask(config, {freeSlots = config.limit ?? 1, accept = async () => true} = {}) {
  const runs = runDirectories(config.stateDir).flatMap(dir => {
    try { return [readRun(path.join(dir, 'launch.json'))]; }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  });
  const reservations = runs.filter(runHoldsTasks);
  const worker = config.joppa.workers[0];
  const read = (tool, args) => api(config, worker, tool, {workspace: config.workspace, ...args});
  const reserved = new Set(reservations.flatMap(run => run.claim ? claimTasks(run) : runTasks(run)).map(task => task.address));
  const selectionIssues = [], candidates = [];
  let available = 0;
  const result = () => ({candidate: candidates[0] ?? null, candidates, worker, available,
    held: reserved.size, dependencyIssues: [], selectionIssues});
  if (freeSlots <= 0) return result();
  const pages = nodePages((_tool, args) => taskCandidate(config, read,
    {limit: args.limit, cursor: args.cursor, page: true}), {}, {initialLimit: Math.min(100, freeSlots)});
  for await (const page of pages) {
    available = page.total ?? available;
    const current = new Map(page.items.map(row => [row.address, {address: row.address, historical: false,
      current_revision: row.revision, document: {present: row.present, parent: row.parent,
        data: {assignee: nodeAssignee(row)}}}]));
    for (const run of reservations) {
      if (!run.result?.held || !run.claim) continue;
      const tasks = claimTasks(run);
      if (!tasks.some(task => current.get(task.address)?.current_revision > task.revision)) continue;
      if (await reservationReleased(run, (_tool, args) => current.get(args.address))) {
        for (const task of tasks) reserved.delete(task.address);
      }
    }
    for (const row of page.items) {
      if (reserved.has(row.address)) continue;
      require(text(row.address) && Number.isSafeInteger(row.revision) && row.revision > 0,
        'Task selection needs a full address and revision');
      const data = {...(batchField(row, 'data') ?? {})};
      for (const [key, value] of Object.entries(row)) {
        if (key.startsWith('data.') && (value !== null || Object.hasOwn(data, key.slice(5)))) data[key.slice(5)] = value;
      }
      let repository;
      try { repository = taskRepositoryChoice(config, data, {required: true}); }
      catch (error) { selectionIssues.push({task: row.address, revision: row.revision, code: error.code || 'REPOSITORY_INVALID', message: error.message}); continue; }
      const candidate = {id: row.address, title: row.title, revision: row.revision, repository: repository.id,
        tasks: [{address: row.address, revision: row.revision, title: row.title}]};
      if (!await accept(candidate, {worker, read})) continue;
      candidates.push(candidate);
      if (candidates.length >= freeSlots) return result();
    }
  }
  return result();
}
