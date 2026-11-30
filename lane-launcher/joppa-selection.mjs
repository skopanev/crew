import {api} from './joppa-common.mjs';
import {alive} from './runtime.mjs';
import {taskCandidate} from './task-filter.mjs';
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
  // Native holders own work. A live worker only protects its physical checkout.
  return alive(run.worker?.pid) || Boolean(Array.isArray(currentTasks) && currentTasks.some(node =>
    node.document?.present !== false && nodeAssignee(node)));
}

export async function nextTask(config, {freeSlots = config.limit ?? 1, accept = async () => true} = {}) {
  const worker = config.joppa.workers[0];
  const read = (tool, args) => api(config, worker, tool, {workspace: config.workspace, ...args});
  const selectionIssues = [], candidates = [];
  let available = 0;
  const result = () => ({candidate: candidates[0] ?? null, candidates, worker, available,
    dependencyIssues: [], selectionIssues});
  if (freeSlots <= 0) return result();
  const pages = nodePages((_tool, args) => taskCandidate(config, read,
    {limit: args.limit, cursor: args.cursor, page: true}), {}, {initialLimit: Math.min(100, freeSlots)});
  for await (const page of pages) {
    available = page.total ?? available;
    for (const row of page.items) {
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
