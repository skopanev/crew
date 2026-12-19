// Urgency orders a normal batch and holds its group while urgent work remains active.
import {validateNodeFilter} from '../lane-launcher/task-filter.mjs';
import {batchField} from './flow-batch.mjs';
import {nodePages} from '../lane-launcher/joppa-nodes.mjs';
import {urgentScope} from './urgent.mjs';

export function urgentBatchSettings(config) {
  const batch = config.batch;
  if (!batch?.wait_for_urgent) return;
  if (!config.urgent_tag || !batch.by || !batch.urgent_in_progress ||
      typeof batch.urgent_in_progress !== 'object' || Array.isArray(batch.urgent_in_progress) ||
      !Object.keys(batch.urgent_in_progress).length)
    throw new Error('batch.wait_for_urgent requires urgent_tag, batch.by and a native batch.urgent_in_progress filter');
  validateNodeFilter(batch.urgent_in_progress, 'batch.urgent_in_progress');
}
export async function urgentParents(read, tag, config = {}) {
  const parents = new Set();
  // A root is absent from its own descendants. Read the eligible children's parent addresses.
  const scoped = config.urgent_in_scope;
  const query = scoped ? {...urgentScope(config), kind: config.selection.kind,
    has_parent: {data_any: {tags: [tag]}}, fields: ['parent']} :
    {parent: '*', data_any: {tags: [tag]}, fields: ['data.tags']};
  for await (const page of nodePages(read, query, {maxRestarts: 0})) {
    for (const row of page.items) {
      const address = scoped ? row.parent : row.address;
      if (typeof address !== 'string' || !address) throw new Error('Missing urgent parent address');
      parents.add(address);
    }
  }
  return parents;
}
export function urgentWorkQueries(config, ignoreAssignee) {
  urgentBatchSettings(config);
  const {batch, urgent_tag: tag} = config;
  const base = {kind: config.selection.kind, ...urgentScope(config), group_by: [batch.by],
    ...(ignoreAssignee ? {not_data: {assignee: ignoreAssignee}} : {}),
    ...(config.exclude_tags?.length ? {data_none: {tags: config.exclude_tags}} : {}),
    tiers: [{data_all: {tags: [tag]}}, {has_parent: {data_any: {tags: [tag]}}}]};
  return [{...base, filled: ['assignee']}, {...base, ...batch.urgent_in_progress, ...(config.urgent_in_scope ? urgentScope(config) : {})}];
}
export function heldGroups(config, replies) {
  const busy = new Set(), field = config.batch.by;
  for (const {total, groups} of replies) {
    if (!Array.isArray(groups) || !Number.isSafeInteger(total) || total < 0 ||
        groups.some(row => !Number.isSafeInteger(row.count) || row.count < 1) ||
        groups.reduce((sum, row) => sum + row.count, 0) !== total)
      throw new Error('Joppa returned incomplete urgent work counts');
    for (const row of groups) {
      const group = batchField(row, field) ?? row[field.replace(/^data\./, '')];
      if (group === undefined || group === null || typeof group === 'object')
        throw new Error('Urgent work lacks its configured batch group');
      busy.add(group);
    }
  }
  return busy;
}
export async function busyUrgentGroups(read, config, ignoreAssignee) {
  const replies = await Promise.all(urgentWorkQueries(config, ignoreAssignee).map(query => read('joppa_objects', query)));
  return heldGroups(config, replies);
}
