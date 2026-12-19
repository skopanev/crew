import {api} from './joppa-common.mjs';
import {alive} from './runtime.mjs';
import {repairCandidate, checkRepairAttempt} from './repair-delivery.mjs';
import {taskQuery} from './task-filter.mjs';
import {selectionPages} from '../planning-joppa/urgent.mjs';
import {taskRepositoryChoice} from './task-contract.mjs';
import {batchField} from '../planning-joppa/flow-batch.mjs';
import {nodeAssignee} from './joppa-nodes.mjs';
import {parentStateIssue} from './parent-state.mjs';
const require = (condition, message) => { if (!condition) throw new Error(message); };
const text = value => typeof value === 'string' && value.trim();

// The server order of the Task list. validateJoppa calls this at load.
export function selectionOrder(config) {
  const joppa = config.joppa ?? {};
  const {order} = joppa;
  if (order !== undefined) require((typeof order === 'string' || Array.isArray(order)) && [order].flat().length > 0 &&
    [order].flat().every(item => typeof item === 'string' && /^[A-Za-z_][A-Za-z0-9_.-]{0,127} (asc|desc)$/.test(item.trim())),
  'joppa.order must name server fields with asc or desc');
  // The selector asks Joppa for unblocked work.
  require(!Object.hasOwn(joppa, 'blocked'), 'joppa.blocked is not supported: selection always requests blocked:false');
  return {order: order === undefined ? undefined : [order].flat()};
}

export function runHoldsTasks(run, currentTasks) {
  // Native holders own work. A live worker only protects its physical checkout.
  return alive(run.worker?.pid) || Boolean(Array.isArray(currentTasks) && currentTasks.some(node =>
    node.document?.present !== false && nodeAssignee(node)));
}

export async function nextTask(config, {freeSlots = config.limit ?? 1, accept = async () => true, exclusions, taskTotal} = {}) {
  const worker = config.joppa.workers[0];
  const read = (tool, args) => api(config, worker, tool, {workspace: config.workspace, ...args});
  const selectionIssues = [], candidates = [];
  let available = 0;
  const result = () => ({candidate: candidates[0] ?? null, candidates, worker, available,
    dependencyIssues: [], selectionIssues});
  if (freeSlots <= 0) return result();
  const query = taskQuery(config, {limit: 1, exclusions});
  // Reuse only this pass's exact Task count. A gate can narrow the query after the panel refresh.
  if (config.return_filters && Number.isSafeInteger(taskTotal) && taskTotal >= 0 &&
      !Object.values(exclusions ?? {}).some(values => values.length)) available = taskTotal;
  else if (config.return_filters) {
    const {fields, order, limit, ...scope} = query;
    available = (await read('joppa_objects', {...scope, count: true})).total ?? 0;
  }
  const pages = selectionPages(read, query, {selectionIssues, paginate: true, config});
  for await (const page of pages) {
    available = page.total ?? available;
    for (const row of page.items) {
      require(text(row.address) && Number.isSafeInteger(row.revision) && row.revision > 0,
        'Task selection needs a full address and revision');
      const parentIssue = parentStateIssue(row);
      if (parentIssue) { selectionIssues.push({task: row.address, revision: row.revision, ...parentIssue}); continue; }
      const data = {...(batchField(row, 'data') ?? {})};
      for (const [key, value] of Object.entries(row)) {
        if (key.startsWith('data.') && (value !== null || Object.hasOwn(data, key.slice(5)))) data[key.slice(5)] = value;
      }
      if (config.repairDelivery && repairCandidate(config, {data})) {
        try { checkRepairAttempt(config, {data}); }
        catch (error) {
          selectionIssues.push({task: row.address, revision: row.revision, code: error.code, message: error.message});
          continue;
        }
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
