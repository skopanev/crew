// Joppa evaluates the filter. Crew keeps the workspace, node kinds and pagination under its control.
import {urgentTag, urgentSelection, urgentMatches} from '../planning-joppa/urgent.mjs';
import {taskPages, roleKinds, excludedNodeTag, coversFields} from './joppa-nodes.mjs';
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const keys = new Set(['data', 'parent', 'depth', 'status', 'owner', 'assignee']);

export function validateNodeFilter(filter, label = 'joppa.filter') {
  if (filter === undefined) return;
  if (!object(filter) || Object.keys(filter).some(key => !keys.has(key)) ||
      Object.hasOwn(filter, 'data') && !object(filter.data)) {
    throw new Error(`${label} must contain only native data, parent, depth, status, owner or assignee filters; data must be an object`);
  }
}

export function validateTaskFilter(config) {
  validateNodeFilter(config.joppa?.filter);
  excludedNodeTag({}, config.joppa?.excludeTags);
  const stage = config.joppa?.filter?.data?.stage;
  const values = Array.isArray(stage) ? stage : [stage];
  if (!values.length || values.some(value => typeof value !== 'string' || !value.trim()) ||
      values.includes(config.FAILED_TASK_STAGE)) {
    throw new Error('joppa.filter.data.stage must select working stages and exclude FAILED_TASK_STAGE');
  }
}

// Selection and claim use the same bounded urgent query.
export async function urgentTask(config, read) {
  const tag = urgentTag(config);
  if (tag === undefined) return null;
  const query = urgentSelection(config.joppa.filter, tag);
  const stuck = config.repairDelivery?.exhaustedTag;
  const page = await read('joppa_objects', {...query, kind: await roleKinds(read, 'task'), limit: 1,
    fields: ['title', 'revision', 'parent', 'present', 'data.assignee', 'data.commit', 'data.priority',
      'data.stage', 'data.delivery', 'data.tags', 'kind', ...coversFields(config)],
    ...(stuck ? {not_data: {tags: [stuck]}} : {}),
    order: config.joppa.order ?? ['dependents desc', 'data.priority asc', 'age asc']});
  if (!Array.isArray(page?.items)) throw new Error('Urgent Task query returned no items');
  return page.items.slice(0, 1);
}

// The revision from the filtered list must match the revision used by the claim save.
export async function filteredTasks(config, read, wanted, current) {
  validateTaskFilter(config);
  const filter = config.joppa?.filter;
  if (!filter || !Object.keys(filter).length) return null;
  const urgent = current && urgentTag(config) !== undefined ? current.filter(node => urgentMatches(config, node))
    .map(node => ({address: node.address, revision: node.current_revision})) : await urgentTask(config, read);
  const found = new Map((urgent || []).map(row => [row.address, row.revision]));
  if (wanted?.every(address => found.has(address))) return found;
  for await (const page of taskPages(read, {...filter, fields: ['revision']})) {
    for (const row of page.items) {
      if (!Number.isSafeInteger(row.revision) || row.revision < 1 || found.has(row.address)) {
        throw new Error('TASK_FILTER_INVALID: filtered Task list has an invalid or duplicate revision');
      }
      found.set(row.address, row.revision);
    }
    if (wanted?.every(address => found.has(address))) break;
  }
  return found;
}
