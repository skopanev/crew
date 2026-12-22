// Derive AC stops from guarded Task releases. Never accept arbitrary parent commands from a workflow.
import {isDeepStrictEqual as equal} from 'node:util';
import {require} from './common.mjs';
import {saveNode} from '../lane-launcher/joppa-nodes.mjs';
import {objectRead} from './context-reads.mjs';
import {repairPatch} from '../lander/branch-return.mjs';
import {repairBudget} from '../lander/repair-budget.mjs';
import {addAcStops, repairStop, stopFields} from '../lane-launcher/ac-stop.mjs';

export function parentTags(config) {
  const filters = [config.selection?.no_parent ?? []].flat();
  const tags = filters.filter(row => Object.keys(row).length === 1 && row.data_any?.tags &&
    Object.keys(row.data_any).length === 1).flatMap(row => row.data_any.tags);
  return [...new Set([...tags, config.vars?.STUCK_TAG, config.failure_escalation?.tag, config.infrastructureHoldTag,
    config.repairDelivery?.exhaustedTag].filter(Boolean))];
}

export async function activeParents(api, config, items, guards, held = {}) {
  const tags = parentTags(config);
  if (!tags.length) return true;
  const parents = new Set(items.filter(item => item.kind === 'task').map(item => item.document.parent));
  for (const address of parents) {
    require(address, 'Task without an owning AC');
    const parent = await objectRead(api, config.workspace, address, {fields: ['revision', 'present', 'data.tags', 'data.assignee']});
    const values = parent.document.data.tags ?? [];
    require(parent.address === address && Array.isArray(values), 'Missing parent tags');
    const owner = parent.document.data.assignee;
    if (owner && owner !== held[address]?.document.data.assignee) return false;
    if (values.some(tag => tags.includes(tag))) return false;
    guards?.set(address, parent);
  }
  return true;
}

export function guardParents(batch, guards) {
  for (const [address, parent] of guards) {
    const saved = batch.find(({command: c}) => c.op === 'save_object' && c.kind + ':' + c.id === address);
    if (saved) {
      require(saved.command.revision === parent.current_revision, 'AC revision changed during publication');
      continue;
    }
    require(parent.kind === 'ac', 'The selected Task has no owning AC');
    batch.push({command: saveNode(parent, {tags: parent.document.data.tags ?? null},
      'Check the owning AC revision with this publication.')});
  }
}

export async function landerStops(api, config, items, releases, run) {
  const budget = repairBudget(config);
  if (!budget) return [];
  const failed = config.vars?.FAILED_DATA;
  require(config.retain_failed_delivery && failed && (!failed.tags || Array.isArray(failed.tags) &&
    failed.tags.length && !failed.tags.includes(budget.exhausted_tag)) && !Object.hasOwn(failed, budget.field) &&
    parentTags(config).includes(budget.exhausted_tag), 'Missing guarded repair policy');
  const stops = [];
  for (const [index, item] of items.entries()) {
    const data = item.document.data, command = releases[index].command, update = command.data;
    const count = data[budget.field]?.count;
    require(!update.tags?.includes(budget.exhausted_tag) || data.tags?.includes(budget.exhausted_tag),
      'A Task cannot receive the AC stop tag');
    if (failed.tags ? !update.tags?.some(tag => failed.tags.includes(tag)) :
      update.stage !== failed.stage && !['delivery', 'tags', 'hold', budget.field].some(key => Object.hasOwn(update, key))) continue;
    require(item.kind === 'task' && command.kind + ':' + command.id === item.address &&
      equal(update, {...repairPatch(data, failed), assignee: null}), 'Unexpected repair release');
    if (count == null) continue;
    require(Number.isSafeInteger(count) && count >= 0, 'Invalid repair counter');
    if (count >= budget.max_attempts)
      stops.push(repairStop(item, {maxAttempts: budget.max_attempts, exhaustedTag: budget.exhausted_tag}, count, command.reason));
  }
  if (!stops.length) return [];
  require(config.publication.update_kinds.includes('ac') &&
    ['note', 'save_object'].every(op => config.publication.allowed_operations.includes(op)),
  'The publication policy does not allow an AC stop');
  const commands = await addAcStops([], stops, run, async address => {
    const parent = await objectRead(api, config.workspace, address, {fields: stopFields});
    require(!parent.document.data.tags?.includes(budget.exhausted_tag), 'AC stopped before publication');
    return parent;
  });
  return commands.map(command => ({command}));
}

// Never build a second request after an uncertain reply.
export async function changedStop(api, config, rows, error) {
  if (!error.rejected) return false;
  for (const {command} of rows) {
    if (command.op !== 'save_object' || command.kind !== 'ac' || !Object.hasOwn(command.data, 'tags')) continue;
    const address = 'ac:' + command.id;
    if (!rows.some(row => row.command.target === address && row.command.id?.startsWith('ac-stop-')) &&
        command.reason !== 'Check the owning AC revision with this publication.') continue;
    const parent = await objectRead(api, config.workspace, address, {fields: stopFields});
    if (parent.current_revision !== command.revision) return true;
  }
  return false;
}
