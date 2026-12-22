// Joppa filters the first page. Crew selects the workspace and node kinds.
import {urgentTag, selectionQuery} from '../planning-joppa/urgent.mjs';
import {excludedNodeTag, coversFields} from './joppa-nodes.mjs';
import {selectedMatches} from '../planning-joppa/flow-selection.mjs';
import {excludeQuery} from './dispatch-exclusions.mjs';
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const keys = new Set(['data', 'data_any', 'parent', 'depth', 'status', 'owner', 'assignee', 'has_parent', 'no_parent', 'has_child', 'no_child', 'data_none', 'data_all', 'not_data', 'empty', 'filled', 'range', 'has_tests']);

export function validateNodeFilter(filter, label = 'joppa.filter') {
  if (filter === undefined) return;
  if (!object(filter) || Object.keys(filter).some(key => !keys.has(key)) ||
      ['data', 'data_any', 'data_none', 'data_all', 'not_data', 'range'].some(key =>
        Object.hasOwn(filter, key) && !object(filter[key]))) {
    throw new Error(`${label} must contain only native node filters; data filters must be objects`);
  }
  for (const key of ['has_parent', 'no_parent', 'has_child', 'no_child']) if (Object.hasOwn(filter, key) &&
      (![filter[key]].flat().length || [filter[key]].flat().length > 10 || ![filter[key]].flat().every(object)))
    throw new Error(`${label}.${key} needs one to ten native tree filters`);
  for (const key of ['empty', 'filled']) if (Object.hasOwn(filter, key) &&
      (!Array.isArray(filter[key]) || !filter[key].length || filter[key].some(value => typeof value !== 'string' || !value.trim())))
    throw new Error(`${label}.${key} needs nonempty field names`);
  if (Object.hasOwn(filter, 'has_tests') && typeof filter.has_tests !== 'boolean')
    throw new Error(`${label}.has_tests must be boolean`);
}

export function validateTaskFilter(config) {
  validateNodeFilter(config.joppa?.filter);
  excludedNodeTag({}, config.joppa?.excludeTags);
  acceptanceStages(config);
  const stage = config.joppa?.filter?.data?.stage;
  const values = Array.isArray(stage) ? stage : [stage];
  if (!values.length || values.some(value => typeof value !== 'string' || !value.trim()) ||
      values.includes(config.FAILED_TASK_STAGE)) {
    throw new Error('joppa.filter.data.stage must select working stages and exclude FAILED_TASK_STAGE');
  }
}

// Projects can use different stage names for Tasks and their acceptance parents.
export function acceptanceStages(config) {
  const stage = config.joppa?.parentStage;
  if (stage === undefined) return null;
  const values = Array.isArray(stage) ? stage : [stage];
  if (!values.length || values.some(value => typeof value !== 'string' || !value || value.trim() !== value)) {
    throw new Error('joppa.parentStage must name an acceptance stage or a nonempty list of stages');
  }
  return values;
}

// Selection and aggregate displays use the same native Task filter.
export function taskQuery(config, {limit = 1, exclusions} = {}) {
  const tags = config.joppa.excludeTags || [];
  const repositoryField = config.taskFields?.repository;
  const repositoryProjection = repositoryField?.startsWith('data:') ? ['data.' + repositoryField.slice(5).split('.')[0]] : ['data.body', 'data.contract'];
  const query = selectionQuery(config, {...config.joppa.filter, kind: 'task'}, {
    fields: ['title', 'revision', 'parent', 'present', 'data.assignee', 'data.commit', 'data.priority',
      'data.stage', 'data.delivery', ...(config.repairDelivery ?
        [config.repairDelivery.attemptField, ...Object.keys(config.repairDelivery.redData)].map(key => 'data.' + key) : []),
      'data.tags', 'kind', 'parent_changed', ...repositoryProjection, ...coversFields(config)],
    excludeTags: tags,
    order: config.joppa.order ?? ['dependents desc', 'data.priority asc', 'age asc'], limit, candidate: true});
  const stages = acceptanceStages(config);
  if (stages) query.has_parent = [...[query.has_parent ?? []].flat(), {data_any: {stage: stages}}];
  if (repositoryField?.startsWith('data:') && config.repositories?.length) {
    const name = repositoryField.slice(5), allowed = config.joppa.filter?.data_any?.[name];
    query.data_any = {...query.data_any, [name]: config.repositories.map(repo => repo.id)
      .filter(id => !allowed || allowed.includes(id))};
  }
  if (config.repairDelivery) {
    const policy = config.repairDelivery;
    const parent = config.joppa.filter?.parent;
    const urgent = (query.tiers || []).filter(tier => tier.data_any?.tags?.includes(urgentTag(config)));
    const ordinary = (query.tiers || [{}]).filter(tier => !urgent.includes(tier));
    const scope = {...(parent === undefined ? {} : {parent}),
      ...(config.joppa.filter?.depth === undefined ? {} : {depth: config.joppa.filter.depth})};
    const retained = {...scope, data: {...config.joppa.filter.data, delivery: {state: 'repair'}}, filled: ['delivery.branch']};
    const repair = {...scope, data: {...config.joppa.filter.data, ...policy.redData}, data_any: {tags: [policy.redTag]},
      data_none: {tags: (config.joppa.excludeTags || []).filter(tag => tag !== policy.redTag)}};
    // Count and select the same union. A missing counter means zero. Only a marked
    // branch is a repair, so an ordinary Task keeps its place even with an old counter.
    const belowLimit = tier => ({...tier, not_data: {[policy.attemptField]: {count: policy.maxAttempts}}});
    const nonRepair = tier => {
      const data_none = {...tier.data_none, 'delivery.state': ['repair']};
      return [{...tier, data_none, not_data: {...policy.redData, tags: [policy.redTag]}},
        {...tier, data_none, empty: ['delivery.branch']}];
    };
    query.tiers = [...urgent.flatMap(tier => [...nonRepair(tier), belowLimit(tier)]),
      belowLimit(retained), belowLimit({...repair, filled: ['delivery.branch']}),
      ...ordinary.flatMap(nonRepair)];
  }
  return excludeQuery(query, exclusions);
}

// One server call returns urgent work or the first normal item in the configured scope.
export async function taskCandidate(config, read, {limit = 1, cursor, page: fullPage = false} = {}) {
  const query = taskQuery(config, {limit});
  query.order = [query.order].flat().filter(value => !value.startsWith('parent.dependents '));
  const page = await read('joppa_objects', {...query, ...(cursor ? {cursor} : {})});
  if (!Array.isArray(page?.items)) throw new Error('Task selection returned no items');
  return fullPage ? page : page.items;
}

// The revision from the filtered list must match the revision used by the claim save.
export async function filteredTasks(config, read, wanted, current) {
  validateTaskFilter(config);
  const filter = config.joppa?.filter;
  if (!filter || !Object.keys(filter).length) return null;
  if (!Array.isArray(wanted) || !wanted.length || wanted.length > 50 || !Array.isArray(current))
    throw new Error('TASK_FILTER_INVALID: claim membership needs the selected current Tasks');
  const nodes = current.filter(node => wanted.includes(node.address));
  if (nodes.length !== wanted.length || new Set(nodes.map(node => node.address)).size !== wanted.length)
    throw new Error('TASK_FILTER_INVALID: claim membership lacks selected current Tasks');
  const scope = {workspace: config.workspace, selection: {...filter, kind: 'task'}, urgent_tag: config.urgent_tag, urgent_in_scope: config.urgent_in_scope};
  for (const node of nodes) if (!await selectedMatches({call: read}, scope, node)) return new Map();
  // Verify only the selected parents. Do not search the remaining work queue during a claim.
  const parents = [...new Set(nodes.map(node => node.document.parent))];
  if (parents.some(parent => typeof parent !== 'string' || !parent.includes(':')))
    throw new Error('TASK_FILTER_INVALID: selected Task lacks its parent');
  const query = taskQuery(config, {limit: 100});
  query.parent = parents;
  query.depth = 1;
  if (query.tiers) query.tiers = query.tiers.map(tier => ({...tier, parent: parents, depth: 1}));
  query.order = [query.order].flat().filter(value => !value.startsWith('parent.dependents '));
  const page = await read('joppa_objects', query);
  if (!Array.isArray(page?.items)) throw new Error('TASK_FILTER_INVALID: claim membership returned no items');
  const found = new Map();
  for (const row of page.items) if (wanted.includes(row.address)) {
    if (!Number.isSafeInteger(row.revision) || row.revision < 1 || found.has(row.address))
      throw new Error('TASK_FILTER_INVALID: claim membership has an invalid or duplicate revision');
    found.set(row.address, row.revision);
  }
  return found;
}
