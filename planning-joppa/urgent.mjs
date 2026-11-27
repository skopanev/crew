import {batchField} from './flow-batch.mjs';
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
  const scope = parent !== undefined || depth !== undefined ? {parent: parent ?? '*', ...(depth === undefined ? {} : {depth})} : {};
  const stages = (config.urgent_stages || [undefined]).map(stage => stage ? {data: {stage}} : {});
  const statusOrder = config.order?.find(item => item.field === 'status' && item.values);
  const statuses = statusOrder ? [...(statusOrder.direction === 'desc' ? [...statusOrder.values].reverse() : statusOrder.values).map(status => ({status})), {}] : [{}];
  const profiles = stages.flatMap(stage => statuses.map(status => ({...stage, ...status})));
  const excluded = {...dataNone, ...(excludeTags.length ? {tags: excludeTags} : {})};
  return {...filter, parent: '*', assignee: '', fields, limit,
    ...(Object.keys(excluded).length ? {data_none: excluded} : {}),
    ...(candidate ? {blocked: false} : {}),
    tiers: profiles.map(profile => ({data_any: {tags: [tag]}, ...profile}))
      .concat(profiles.map(profile => ({...scope, ...profile}))), order: order?.length ? order : ['age asc']};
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

// Each selection pass reads at most three windows unless it must complete batch units.
export async function* selectionPages(read, query, {maxPages = 3, unitField, unitCount} = {}) {
  const seen = new Set();
  let cursor;
  const units = new Set();
  for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
    const page = await read('joppa_objects', {...query, ...(cursor ? {cursor} : {})});
    if (!Array.isArray(page?.items)) throw new Error('Configured selection returned no items');
    yield page;
    if (unitField) for (const row of page.items) {
      const unit = batchField(row, unitField);
      if (typeof unit !== 'string' || !unit) throw new Error('batch item lacks its unit field');
      if (units.size < unitCount) units.add(unit);
    }
    cursor = page.next_cursor;
    if (cursor && unitField?.startsWith('data.') && units.size >= unitCount) {
      const complete = {...query, limit: 25, data_any: {...query.data_any, [unitField.replace(/^data\./, '')]: [...units]}};
      yield* selectionPages(read, complete, {maxPages: Infinity});
      return;
    }
    if (!cursor) return;
    if (seen.has(cursor)) throw new Error('Configured selection pagination did not advance');
    seen.add(cursor);
  }
}
