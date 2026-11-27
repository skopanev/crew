// Joppa evaluates the filter. Crew keeps the workspace, node kinds and pagination under its control.
import {urgentTag, selectionQuery, urgentMatches} from '../planning-joppa/urgent.mjs';
import {taskPages, roleKinds, excludedNodeTag, coversFields} from './joppa-nodes.mjs';
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const keys = new Set(['data', 'data_any', 'parent', 'depth', 'status', 'owner', 'assignee']);

export function validateNodeFilter(filter, label = 'joppa.filter') {
  if (filter === undefined) return;
  if (!object(filter) || Object.keys(filter).some(key => !keys.has(key)) ||
      Object.hasOwn(filter, 'data') && !object(filter.data) ||
      Object.hasOwn(filter, 'data_any') && !object(filter.data_any)) {
    throw new Error(`${label} must contain only native data, data_any, parent, depth, status, owner or assignee filters; data filters must be objects`);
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

// One server call returns urgent work or the first normal item in the configured scope.
export async function taskCandidate(config, read, {limit = 1, cursor, page: fullPage = false} = {}) {
  if (urgentTag(config) === undefined) return null;
  const tags = [...new Set([...(config.joppa.excludeTags || []), ...(config.repairDelivery ? [config.repairDelivery.redTag] : [])])];
  const query = selectionQuery(config, {...config.joppa.filter, kind: await roleKinds(read, 'task')}, {
    fields: ['title', 'revision', 'parent', 'present', 'data.assignee', 'data.commit', 'data.priority',
      'data.stage', 'data.delivery', 'data.tags', 'kind', ...coversFields(config)],
    excludeTags: tags, dataNone: {'delivery.state': ['pending']},
    order: config.joppa.order ?? ['dependents desc', 'data.priority asc', 'age asc'], limit, candidate: true});
  const page = await read('joppa_objects', {...query, ...(cursor ? {cursor} : {})});
  if (!Array.isArray(page?.items)) throw new Error('Task selection returned no items');
  return fullPage ? page : page.items;
}

// The revision from the filtered list must match the revision used by the claim save.
export async function filteredTasks(config, read, wanted, current) {
  validateTaskFilter(config);
  const filter = config.joppa?.filter;
  if (!filter || !Object.keys(filter).length) return null;
  const urgent = current && urgentTag(config) !== undefined ? current.filter(node => urgentMatches(config, node))
    .map(node => ({address: node.address, revision: node.current_revision})) : await taskCandidate(config, read);
  const found = new Map((urgent || []).map(row => [row.address, row.revision]));
  if (wanted?.every(address => found.has(address))) return found;
  const listed = new Set();
  for await (const page of taskPages(read, {...filter, fields: ['revision']})) {
    for (const row of page.items) {
      if (!Number.isSafeInteger(row.revision) || row.revision < 1 || listed.has(row.address) || found.has(row.address) && found.get(row.address) !== row.revision) {
        throw new Error('TASK_FILTER_INVALID: filtered Task list has an invalid or duplicate revision');
      }
      listed.add(row.address);
      found.set(row.address, row.revision);
    }
    if (wanted?.every(address => found.has(address))) break;
  }
  return found;
}
