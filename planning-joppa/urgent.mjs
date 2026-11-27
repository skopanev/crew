// The server tiers put the configured tag before the normal selection scope.
export function urgentTag(config) {
  const tag = config.urgent_tag;
  if (tag === undefined) return undefined;
  if (typeof tag !== 'string' || !tag || tag.trim() !== tag || /[\x00-\x1f\x7f]/.test(tag))
    throw new Error('urgent_tag must be a nonempty single-line tag without surrounding spaces');
  return tag;
}

// Compatible stage inputs share one native OR query. An unconfigured flow keeps its original profiles.
export function normalizeUrgent(config) {
  if (urgentTag(config) === undefined || !config.inputs?.length ||
      config.inputs.some(input => Object.keys(input).join() !== 'selection')) return config;
  const selections = config.inputs.map(input => input.selection);
  const withoutStage = selection => ({...selection, data: {...selection.data, stage: undefined}});
  if (selections.some(selection => !selection.data?.stage ||
      JSON.stringify(withoutStage(selection)) !== JSON.stringify(withoutStage(selections[0])))) return config;
  const {inputs, ...base} = config;
  const {stage, ...data} = selections[0].data;
  return {...base, selection: {...selections[0], data, data_any: {...selections[0].data_any,
    stage: [...new Set(selections.flatMap(selection => [selection.data.stage].flat()))]}}};
}

export function selectionQuery(config, selection, {fields, excludeTags = [], order, dataNone = {}, limit = 1}) {
  const tag = urgentTag(config), {parent, depth, ...filter} = selection;
  const scope = parent !== undefined || depth !== undefined ? {parent: parent ?? '*', ...(depth === undefined ? {} : {depth})} : {};
  const excluded = {...dataNone, ...(excludeTags.length ? {tags: excludeTags} : {})};
  return {...filter, parent: '*', assignee: '', fields, limit,
    ...(Object.keys(excluded).length ? {data_none: excluded} : {}),
    tiers: [{data_any: {tags: [tag]}}, scope], order: order?.length ? order : ['age asc']};
}

// Claim saves check these current fields again. The write still pins the full object revision.
export function urgentMatches(config, node) {
  const tag = urgentTag(config), filter = config.joppa?.filter;
  if (tag === undefined || !node.document?.data?.tags?.includes(tag)) return false;
  const data = node.document.data;
  const contains = (actual, expected) => Array.isArray(expected) ? Array.isArray(actual) ?
    expected.every(value => actual.some(item => contains(item, value))) : expected.some(value => contains(actual, value)) :
    expected && typeof expected === 'object' ? actual && typeof actual === 'object' &&
      Object.entries(expected).every(([key, value]) => contains(actual[key], value)) : actual === expected;
  return contains(data, filter?.data || {}) && !data.assignee &&
    (filter?.owner === undefined || filter.owner === data.owner) &&
    (filter?.status === undefined || [filter.status].flat().includes(node.status?.tone ?? node.status));
}
