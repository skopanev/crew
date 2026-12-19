// Build one revision-guarded stop per owning AC in the same batch as the technical Task results.
import {createHash} from 'node:crypto';
import {isDeepStrictEqual as equal} from 'node:util';
import {nodeAssignee, saveNode} from './joppa-nodes.mjs';
import {api, sameContract, mutateTasks, batchRequest} from './joppa-common.mjs';
import {CONTRACT_FIELDS} from './joppa-detail.mjs';

const need = (ok, message) => { if (!ok) throw new Error('AC_STOP: ' + message); };
const addressOf = command => command.kind + ':' + command.id;
export const stopFields = [...CONTRACT_FIELDS, 'comments'];

export function repairStop(task, policy, count) {
  if (!(count >= policy.maxAttempts)) return null;
  return {task, tag: policy.exhaustedTag, condition: 'Repair limit reached (' + count + '/' + policy.maxAttempts + ').',
    recovery: 'Verify the retained branch. Resume after an approved repair passes the failed checks.'};
}

export async function addAcStops(commands, stops, receipt, read) {
  const groups = new Map();
  for (const stop of stops.filter(Boolean)) {
    const parent = stop.task.document.parent;
    need(parent && stop.tag && receipt, 'missing parent, configured tag or run identity');
    if (!groups.has(parent)) groups.set(parent, []);
    groups.get(parent).push(stop);
  }
  for (const [address, entries] of groups) {
    const parent = await read(address, entries), data = parent.document.data;
    const tags = data.tags ?? [], tag = entries[0].tag;
    need(parent.address === address && parent.kind === 'ac' && !nodeAssignee(parent) &&
      Array.isArray(tags) && entries.every(entry => entry.tag === tag), 'invalid or assigned acceptance parent');
    const changes = commands.filter(command => command.op === 'save_object' && addressOf(command) === address);
    need(changes.length <= 1 && (!changes.length || changes[0].revision === parent.current_revision &&
      (!Object.hasOwn(changes[0].data, 'tags') ||
        equal(changes[0].data.tags, [...new Set([...tags, tag])]))), 'conflicting parent update');
    const next = tags.includes(tag) ? tags : [...tags, tag];
    const existing = changes[0];
    if (existing) existing.data.tags = next;
    // Even an unchanged tag guards the AC revision against a concurrent resume.
    else commands.push(saveNode(parent, {tags: next}, 'Pause child selection until the recorded stop is resolved.'));
    const reasons = entries.map(({task, condition}) => '[Task](' + task.address + ') ' + condition).sort();
    const prefix = 'ac-stop-' + createHash('sha256').update(JSON.stringify([address, tag, reasons])).digest('hex') + '-';
    const comments = parent.annotations?.comments ?? {};
    if (tags.includes(tag) && Object.keys(comments).some(id => id.startsWith(prefix))) continue;
    const recovery = [...new Set(entries.map(entry => entry.recovery))];
    commands.push({op: 'note', target: address, id: prefix + parent.current_revision,
      text: ['Selection paused by ' + tag + '.', ...reasons, 'Run ' + receipt + '.', ...recovery].join('\n')});
  }
  return commands;
}

export function laneStops(run, commands, stops) {
  if (stops.some(Boolean)) run.acStopRequired = true;
  return addAcStops(commands, stops, run.claim.runId, async (address, entries) => {
    const parent = await api(run.config, run.joppaWorker, 'joppa_objects',
      {workspace: run.workspace, address, fields: stopFields});
    run.acStopTags ??= {};
    run.acStopTags[address] = entries[0].tag;
    for (const {task} of entries) {
      const held = run.claim.tasks.find(row => row.address === task.address);
      need(held?.parent?.address === address && sameContract(parent, held.parent, run.claim),
        'the owning AC changed after the claim');
    }
    return parent;
  });
}

// Read the saved request during replay. Earlier receipts can still contain a Task hold.
export async function confirmStops(run, request) {
  const stopped = new Set();
  for (const {command} of request.operations) {
    if (command.op !== 'save_object' || command.kind !== 'ac' || !command.data.tags) continue;
    const address = addressOf(command);
    const parent = await api(run.config, run.joppaWorker, 'joppa_objects', {workspace: run.workspace,
      address, fields: ['revision', 'present', 'data.tags']});
    need(parent.address === address && parent.historical === false && parent.document?.present &&
      parent.current_revision >= command.revision && equal(parent.document.data.tags, command.data.tags),
    'parent stop was not confirmed');
    for (const task of run.claim.tasks) if (task.parent?.address === address) stopped.add(task.address);
  }
  return stopped;
}

// Only a definite rejection can start a new batch. A lost reply keeps its original request id.
export async function publishStops(run, key, persist) {
  const request = run[key];
  try { return await mutateTasks(run, request); }
  catch (error) {
    if (!error.rejected || !run.acStopRequired || run.rejectedStopRequest) throw error;
    const commands = structuredClone(request.operations.map(row => row.command));
    const read = address => api(run.config, run.joppaWorker, 'joppa_objects',
      {workspace: run.workspace, address, fields: stopFields});
    let changed = false;
    for (const command of commands) {
      if (command.op !== 'save_object') continue;
      const address = addressOf(command), node = await read(address);
      need(node.address === address && node.historical === false && node.document.present, 'missing release input');
      if (command.kind !== 'ac' || !command.data.tags) {
        need(node.current_revision === command.revision && (command.kind !== 'task' ||
          nodeAssignee(node) === run.claim.assignee), 'release input changed');
        continue;
      }
      if (node.current_revision === command.revision) continue;
      const held = run.claim.tasks.find(task => task.parent?.address === address);
      const tag = run.acStopTags?.[address], tags = node.document.data.tags ?? [];
      need(tag && !nodeAssignee(node) && sameContract(node, held?.parent, run.claim) &&
        Object.keys(command.data).length === 1 && Array.isArray(tags), 'conflicting parent change');
      command.revision = node.current_revision;
      command.data.tags = tags.includes(tag) ? tags : [...tags, tag];
      const note = commands.find(row => row.op === 'note' && row.target === address && row.id.startsWith('ac-stop-'));
      need(note, 'stop reason unavailable for retry');
      const prefix = note.id.slice(0, note.id.lastIndexOf('-') + 1);
      if (tags.includes(tag) && Object.keys(node.annotations?.comments ?? {}).some(id => id.startsWith(prefix)))
        commands.splice(commands.indexOf(note), 1);
      else note.id = prefix + node.current_revision;
      changed = true;
    }
    if (!changed) throw error;
    run.rejectedStopRequest = request;
    run[key] = batchRequest(run, commands);
    persist();
    return mutateTasks(run, run[key]);
  }
}
