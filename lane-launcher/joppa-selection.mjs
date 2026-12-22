import {api, executionId} from './joppa-common.mjs';
import {alive} from './runtime.mjs';
import {repairCandidate, checkRepairAttempt} from './repair-delivery.mjs';
import {runDispatchGate} from './dispatch-gate.mjs';
import {excludeQuery, gateCandidate, nodeExclusions} from './dispatch-exclusions.mjs';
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

// A branch shared by unrelated Tasks must not hide an eligible neighbour.
function refusedDelivery(address, delivery) {
  const branch = delivery?.branch;
  if (text(branch) && branch.startsWith('ticket-' + executionId(address) + '-'))
    return {'delivery.branch': [branch]};
}

export async function nextTask(config, {freeSlots = config.limit ?? 1, accept = async () => true, exclusions, signal} = {}) {
  const worker = config.joppa.workers[0];
  const read = (tool, args) => api(config, worker, tool, {workspace: config.workspace, ...args});
  const selectionIssues = [], candidates = [];
  let available = 0;
  const result = () => ({candidate: candidates[0] ?? null, candidates, worker, available,
    dependencyIssues: [], selectionIssues});
  if (freeSlots <= 0) return result();
  let query = taskQuery(config, {limit: 1, exclusions});
  const excluded = nodeExclusions(exclusions);
  const pages = () => selectionPages(read, query, {selectionIssues, paginate: true, config});
  const refused = new Set();
  let iterator = pages(), restarts = 0, cursor = false;
  for (;;) {
    let next;
    signal?.throwIfAborted();
    try { next = await iterator.next(); }
    catch (error) {
      // A slow refusal can expire the next cursor. Keep both the exclusions and the refused addresses.
      if (!cursor || !refused.size || candidates.length || restarts >= 2 ||
          error?.name === 'JoppaTransportError' || error?.code === 'JOPPA_UNAVAILABLE' ||
          error?.tool !== 'joppa_objects' || !error.rejected ||
          !error.message.includes('object list changed, start again without cursor')) throw error;
      restarts++;
      cursor = false;
      iterator = pages();
      continue;
    }
    const {value: page, done} = next;
    if (done) break;
    cursor = Boolean(page.next_cursor);
    if (!refused.size) available = page.total ?? available;
    for (const row of page.items) {
      require(text(row.address) && Number.isSafeInteger(row.revision) && row.revision > 0,
        'Task selection needs a full address and revision');
      if (refused.has(row.address)) continue;
      if (excluded.matches(row.address, row.parent)) { refused.add(row.address); continue; }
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
      if (config.dispatchGateCandidates) {
        const identity = gateCandidate(row.address, row.parent);
        excluded.add(await runDispatchGate(config, {candidate: identity, signal}));
        signal?.throwIfAborted();
        if (excluded.matches(row.address, row.parent)) {
          refused.add(row.address);
          continue;
        }
      }
      const accepted = await accept(candidate, {worker, read});
      if (!accepted) {
        // A slow preflight can outlive the cursor. Restart only for a specific refused delivery.
        const skip = accepted === false && freeSlots === 1 && page.next_cursor && refusedDelivery(row.address, data.delivery);
        if (accepted === false) refused.add(row.address);
        if (skip && refused.size <= 8) {
          query = excludeQuery(query, skip);
          await iterator.return();
          cursor = false;
          iterator = pages();
        }
        continue;
      }
      candidates.push(candidate);
      if (candidates.length >= freeSlots) {
        await iterator.return();
        return result();
      }
    }
  }
  return result();
}
