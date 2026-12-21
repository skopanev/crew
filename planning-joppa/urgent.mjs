import {parentTags} from './ac-stop.mjs';
import {returnPages} from './return-order.mjs';
import {batchField} from './flow-batch.mjs';
import {NODE_TONES, nodePages} from '../lane-launcher/joppa-nodes.mjs';
import {parentOrderedPages} from './parent-order.mjs';
// The server tiers put the configured tag before the normal selection scope.
export function urgentTag(config) {
  if (config.urgent_in_scope !== undefined && typeof config.urgent_in_scope !== 'boolean')
    throw new Error('urgent_in_scope must be a boolean');
  const tag = config.urgent_tag;
  if (tag === undefined) return undefined;
  if (typeof tag !== 'string' || !tag || tag.trim() !== tag || /[\x00-\x1f\x7f]/.test(tag))
    throw new Error('urgent_tag must be a nonempty single-line tag without surrounding spaces');
  return tag;
}

// Opt in per dispatcher. An urgent tag then changes order only within the configured roots.
export function urgentScope(config, selection = config.selection) {
  if (!config.urgent_in_scope) return {parent: '*'};
  const {parent, depth} = selection, roots = [parent].flat();
  if (!roots.length || roots.some(root => typeof root !== 'string' || !root.trim() || root.trim() !== root || root === '*'))
    throw new Error('urgent_in_scope requires explicit selection parents');
  return {parent, ...(depth === undefined ? {} : {depth})};
}

// Compatible stage inputs share one query with ordered stage tiers.
export function normalizeUrgent(config) {
  if (urgentTag(config) === undefined || !config.inputs?.length ||
      config.inputs.some(input => Object.keys(input).join() !== 'selection')) return config;
  const selections = config.inputs.map(input => input.selection);
  const withoutStage = selection => ({...selection, data: {...selection.data, stage: undefined}});
  if (selections.some(selection => !selection.data?.stage ||
      JSON.stringify(withoutStage(selection)) !== JSON.stringify(withoutStage(selections[0])))) return config;
  const {inputs, ...base} = config;
  const {stage, ...data} = selections[0].data;
  return {...base, urgent_stages: [...new Set(selections.map(selection => selection.data.stage))], selection: {...selections[0], data, data_any: {...selections[0].data_any,
    stage: [...new Set(selections.flatMap(selection => [selection.data.stage].flat()))]}}};
}

export function selectionQuery(config, selection, {fields, excludeTags = [], order, dataNone = {}, limit = 1, candidate = false}) {
  if ([selection.kind].flat().every(kind => kind === 'task')) {
    const rules = [selection.no_parent ?? []].flat();
    const missing = parentTags(config).filter(tag => !rules.some(rule =>
      Object.keys(rule).length === 1 && Object.keys(rule.data_any ?? {}).length === 1 && rule.data_any?.tags?.includes(tag)));
    if (missing.length) selection = {...selection, no_parent: [...rules, {data_any: {tags: missing}}]};
  }
  const tag = urgentTag(config), {parent, depth, ...filter} = selection;
  const scope = urgentScope(config, selection);
  if (Array.isArray(parent) && (!parent.length || parent.some(value => typeof value !== 'string' ||
      !value || value.trim() !== value || value === '*')))
    throw new Error('selection.parent must contain nonempty addresses without wildcard parents');
  // Joppa 0a9d540: parent takes a list natively and keeps one global order across the roots. One scope, one tier.
  const scopes = [parent !== undefined || depth !== undefined ? {parent: parent ?? '*', ...(depth === undefined ? {} : {depth})} : {}];
  const stages = (config.urgent_stages || [undefined]).map(stage => stage ? {data: {stage}} : {});
  const statusOrder = config.order?.find(item => item.field === 'status' && item.values);
  const ranked = statusOrder?.values.map(status => ({status})) ?? [];
  const other = statusOrder ? {status: NODE_TONES.filter(status => !statusOrder.values.includes(status))} : {};
  const statuses = statusOrder ? statusOrder.direction === 'desc' ? [other, ...ranked.reverse(), {}] : [...ranked, {}] : [{}];
  const profiles = stages.flatMap(stage => statuses.map(status => ({...stage, ...status})));
  const excluded = {...selection.data_none, ...dataNone};
  if (excludeTags.length) excluded.tags = [...new Set([...(excluded.tags ?? []), ...excludeTags])];
  if (tag === undefined) return {...selection, parent: parent ?? '*', assignee: '', fields, limit,
    ...(Object.keys(excluded).length ? {data_none: excluded} : {}),
    ...(candidate ? {blocked: false} : {}), order: order?.length ? order : ['age asc']};
  return {...filter, ...scope, assignee: '', fields, limit,
    ...(Object.keys(excluded).length ? {data_none: excluded} : {}),
    ...(candidate ? {blocked: false} : {}),
    tiers: profiles.map(profile => ({...(config.urgent_in_scope ? scope : {}), data_any: {tags: [tag]}, ...profile}))
      .concat(scopes.flatMap(scope => profiles.map(profile => ({...scope, ...profile})))), order: order?.length ? order : ['age asc']};
}

// Claim saves check these current fields again. The write still pins the full object revision.
export function urgentMatches(config, node) {
  const tag = urgentTag(config), filter = config.joppa?.filter;
  if (config.urgent_in_scope || tag === undefined || !node.document?.data?.tags?.includes(tag)) return false;
  const data = node.document.data;
  const contains = (actual, expected) => Array.isArray(expected) ? Array.isArray(actual) ?
    expected.every(value => actual.some(item => contains(item, value))) : false :
    expected && typeof expected === 'object' ? actual && typeof actual === 'object' &&
      Object.entries(expected).every(([key, value]) => contains(actual[key], value)) : actual === expected;
  const field = name => name.split('.').reduce((value, key) => value?.[key], data);
  return contains(data, filter?.data || {}) && Object.entries(filter?.data_any || {}).every(([name, values]) =>
    values.some(value => contains([field(name)].flat(), [value]))) && !data.assignee &&
    (filter?.owner === undefined || filter.owner === data.owner) &&
    (filter?.status === undefined || [filter.status].flat().includes(node.status?.tone ?? node.status));
}

// The planner requests another page only while it needs more eligible rows.
export async function* selectionPages(read, query, {selectionIssues = [], paginate = false, snapshot = false, expandSnapshot = true, partial = false, signal, config, repository, readBatch} = {}) {
  const requested = query.limit ?? 1;
  if (!Number.isSafeInteger(requested) || requested < 1 || requested > 100)
    throw new Error('Selection limit must be an integer from 1 to 100');
  const limit = paginate && (!config?.batch || config.return_filters) ? 1 : requested;
  const {cursor, ...first} = query;
  if ([query.order ?? []].flat().some(value => value.startsWith('parent.dependents '))) {
    if (config?.return_filters) throw new Error('return_filters requires a native order');
    yield* parentOrderedPages(read, first, {limit, paginate, selectionIssues});
    return;
  }
  const fields = [...new Set([...(query.fields ?? []), ...[query.order ?? []].flat().map(value => value.split(' ')[0])])];
  if (config?.return_filters && !fields.includes('revision')) fields.push('revision');
  const readPage = async (tool, args) => {
    const page = await read(tool, args);
    if (!Array.isArray(page?.items) || page.items.length > args.limit)
      throw new Error('Selection returned an invalid page');
    return page;
  };
  const checkedRead = (tool, args) => {
    if (paginate && limit === 1) args = {...args, limit: 1};
    else if (snapshot && paginate && expandSnapshot) args = {...args, limit: 100};
    return readPage(tool, args);
  };
  if (!paginate) { yield await checkedRead('joppa_objects', {...first, fields, limit}); return; }
  // Recover the ordered AC list before the first dependency or admission check.
  if (snapshot && expandSnapshot && config?.return_filters && !config.batch && repository === undefined &&
      config.wait_for_dependencies && config.require_done_ac_dependencies === true && first.kind === 'ac') {
    yield* returnPages(readPage, {...first, fields}, config, repository, signal, read, readBatch);
    return;
  }
  const pages = config?.return_filters ? returnPages(readPage, {...first, fields}, config, repository, signal) :
    nodePages(checkedRead, {...first, fields}, {initialLimit: limit, maxRestarts: 0});
  if (!snapshot) { yield* pages; return; }
  // A retry reads the native order before slow admission checks can invalidate its cursor.
  const collected = [];
  try { for await (const page of pages) collected.push(page); }
  catch (error) {
    // Keep only this attempt's ordered prefix. Its last cursor marks the queue as incomplete.
    if (!partial || !collected.length || !String(error.message).includes('object list changed, start again without cursor')) throw error;
    selectionIssues.push({code: 'SELECTION_PARTIAL', message:
      `Selection kept ${collected.reduce((count, page) => count + page.items.length, 0)} ordered rows after the cursor changed`});
  }
  signal?.throwIfAborted();
  yield* collected;
}

// Complete one unit before admission. Tag tiers never divide its members.
export async function* selectionUnits(read, pages, membership, unitField) {
  const seen = new Set();
  for await (const page of pages) for (const candidate of page.items) {
    const unit = batchField(candidate, unitField);
    if (typeof unit !== 'string' || !unit) throw new Error('batch item lacks its unit field');
    if (seen.has(unit)) continue;
    seen.add(unit);
    const query = unitField.startsWith('data.') ? {...membership,
      data_any: {...membership.data_any, [unitField.slice(5)]: [unit]}} : {...membership};
    if (query.fields) query.fields = query.fields.filter(field => field !== 'parent.dependents');
    // A unit read checks membership. It never searches another candidate page.
    const full = await read('joppa_objects', {...query, limit: 50});
    if (!Array.isArray(full?.items) || full.items.length > 50 || full.next_cursor)
      throw new Error('Complete batch unit exceeds one bounded membership read');
    const members = full.items.filter(row => batchField(row, unitField) === unit);
    const anchor = members.find(row => row.address === candidate.address && row.revision === candidate.revision);
    if (anchor) yield [anchor, ...members.filter(row => row !== anchor)];
  }
}
