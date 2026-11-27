// The configured tag adds workspace-wide inputs before the unchanged local inputs.
export function urgentTag(config) {
  const tag = config.urgent_tag;
  if (tag === undefined) return undefined;
  if (typeof tag !== 'string' || !tag || tag.trim() !== tag || /[\x00-\x1f\x7f]/.test(tag))
    throw new Error('urgent_tag must be a nonempty single-line tag without surrounding spaces');
  return tag;
}

export function urgentSelection(selection, tag) {
  const {depth, ...query} = selection;
  return {...query, parent: '*', assignee: '', data: {...query.data,
    tags: [...new Set([...(query.data?.tags || []), tag])]}};
}

export function normalizeUrgent(config) {
  const tag = urgentTag(config);
  if (tag === undefined || config.urgent === true || config.input !== undefined || config.inputs?.some(input => input.urgent === true)) return config;
  const normal = config.inputs || [{selection: config.selection}];
  if (!config.workflow || !normal.every(input => input.selection)) return config;
  const urgent = normal.map(input => {
    const batch = input.batch ?? config.batch;
    return {...input, urgent: true, selection: urgentSelection(input.selection, tag),
      ...(batch ? {batch: {...batch, min_size: 1}} : {})};
  });
  return {...config, inputs: [...urgent, ...normal]};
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
