import {batchField} from './flow-batch.mjs';
import {nodePages, NODE_TONES} from '../lane-launcher/joppa-nodes.mjs';
// The server tiers put the configured tag before the normal selection scope.
export function urgentTag(config) {
  const tag = config.urgent_tag;
  if (tag === undefined) return undefined;
  if (typeof tag !== 'string' || !tag || tag.trim() !== tag || /[\x00-\x1f\x7f]/.test(tag))
    throw new Error('urgent_tag must be a nonempty single-line tag without surrounding spaces');
  return tag;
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
  const tag = urgentTag(config), {parent, depth, ...filter} = selection;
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
  const excluded = {...dataNone, ...(excludeTags.length ? {tags: excludeTags} : {})};
  if (tag === undefined) return {...selection, parent: parent ?? '*', assignee: '', fields, limit,
    ...(Object.keys(excluded).length ? {data_none: excluded} : {}),
    ...(candidate ? {blocked: false} : {}), order: order?.length ? order : ['age asc']};
  return {...filter, parent: '*', assignee: '', fields, limit,
    ...(Object.keys(excluded).length ? {data_none: excluded} : {}),
    ...(candidate ? {blocked: false} : {}),
    tiers: profiles.map(profile => ({data_any: {tags: [tag]}, ...profile}))
      .concat(scopes.flatMap(scope => profiles.map(profile => ({...scope, ...profile})))), order: order?.length ? order : ['age asc']};
}

// Claim saves check these current fields again. The write still pins the full object revision.
export function urgentMatches(config, node) {
  const tag = urgentTag(config), filter = config.joppa?.filter;
  if (tag === undefined || !node.document?.data?.tags?.includes(tag)) return false;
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

// Start with the free-slot window. Rejected windows continue through the native cursor.
export async function* selectionPages(read, query, {readParents = read, selectionIssues = []} = {}) {
  const order = [query.order ?? []].flat(), at = order.findIndex(value => value.startsWith('parent.dependents '));
  const options = {initialLimit: query.limit ?? 1, maxRestarts: 30};
  if (at < 0) { yield* nodePages(read, query, options); return; }
  // Read every tier before admission. A native page boundary must not hide a parent blocker.
  const fields = [...new Set([...(query.fields ?? []).filter(field => field !== 'parent.dependents'),
    'parent', ...order.slice(0, at).map(value => value.split(' ')[0])])];
  const native = {...query, fields, order: order.filter((_, index) => index !== at)};
  const tiers = [], seen = new Set();
  for (const tier of query.tiers ?? [null]) {
    const rows = [];
    for await (const page of nodePages((tool, args) => read(tool, {...args, limit: 100}),
      {...native, ...(tier ? {tiers: [tier]} : {})}, {...options, initialLimit: 100}))
      for (const row of page.items) if (!seen.has(row.address)) { seen.add(row.address); rows.push(row); }
    tiers.push(rows);
  }
  const parents = [...new Set(tiers.flat().map(row => batchField(row, 'parent')).filter(Boolean))], ranks = new Map();
  const counts = async ids => {
    try {
      // Both MCP clients need revision and data to process a single object.
      const fields = ids.length === 1 ? ['dependents', 'present', 'revision', 'data'] : ['dependents', 'present'];
      const response = await readParents('joppa_objects', {address: ids.join(','), fields});
      return ids.length === 1 ? [{...response, address: ids[0]}] : response.items ?? [];
    } catch (error) {
      if (!error.rejected || !/archived object|object not found|unknown object/i.test(error.message)) throw error;
      return ids.length === 1 ? [] : (await Promise.all(ids.map(id => counts([id])))).flat();
    }
  };
  for (let i = 0; i < parents.length; i += 25) {
    const ids = parents.slice(i, i + 25), rows = await counts(ids);
    for (const id of ids) {
      const row = rows.find(row => row.address === id && !row.archived && row.present !== false && row.document?.present !== false);
      if (Number.isSafeInteger(row?.dependents) && row.dependents >= 0) ranks.set(id, row.dependents);
      else {
        ranks.set(id, 0);
        for (const child of tiers.flat().filter(row => batchField(row, 'parent') === id)) {
          const issue = {task: child.address, revision: child.revision, parent: id, code: 'PARENT_DEPENDENTS_UNAVAILABLE',
            message: 'Parent dependent count is unavailable. Use rank 0.'};
          selectionIssues.push(issue);
          console.error('SELECTION_ISSUE ' + JSON.stringify(issue));
        }
      }
    }
  }
  const prefix = order.slice(0, at).map(value => value.split(' ')[0]);
  const direction = order[at].endsWith(' desc') ? -1 : 1;
  const items = tiers.flatMap(rows => {
    const groups = new Map();
    for (const row of rows) {
      row['parent.dependents'] = ranks.get(batchField(row, 'parent')) ?? 0;
      const key = JSON.stringify(prefix.map(field => batchField(row, field) ?? null));
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
    }
    // Native order supplies all tie breakers. A stable sort preserves them.
    return [...groups.values()].flatMap(group => group.sort((a, b) =>
      direction * (a['parent.dependents'] - b['parent.dependents'])));
  });
  for (let i = 0; i < items.length; i += options.initialLimit)
    yield {items: items.slice(i, i + options.initialLimit), total: items.length};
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
    const members = [];
    for await (const full of nodePages(read, query))
      members.push(...full.items.filter(row => batchField(row, unitField) === unit));
    const anchor = members.find(row => row.address === candidate.address && row.revision === candidate.revision);
    if (anchor) yield [anchor, ...members.filter(row => row !== anchor)];
  }
}
