// Count the union of native queues, so overlapping inputs do not inflate the total.
const strip = value => {
  const query = {...value};
  for (const key of ['fields', 'limit', 'order', 'cursor', 'count', 'group_by', 'workspace']) delete query[key];
  return query;
};
const combine = (base, tier) => {
  const result = {...base, ...tier};
  for (const key of ['data', 'data_any', 'data_all', 'data_none', 'not_data'])
    if (base[key] && tier[key]) result[key] = {...base[key], ...tier[key]};
  for (const key of ['has_child', 'no_child', 'has_parent', 'no_parent'])
    if (base[key] && tier[key]) result[key] = [...[base[key]].flat(), ...[tier[key]].flat()];
  return result;
};

export function summaryBuckets(groups, urgentTags = []) {
  const counts = new Map();
  for (const group of groups) {
    if (!Number.isSafeInteger(group.count) || group.count < 0 || group.tags !== null && !Array.isArray(group.tags))
      throw new Error('Invalid queue summary group');
    const key = urgentTags.some(tag => group.tags?.includes(tag)) ? '🔥' : group.priority || 'none';
    counts.set(key, (counts.get(key) || 0) + group.count);
  }
  return [...counts].sort(([a], [b]) => a === b ? 0 : a === '🔥' ? -1 : b === '🔥' ? 1 :
    a === 'none' ? 1 : b === 'none' ? -1 : a.localeCompare(b, undefined, {numeric: true}))
    .filter(([, value]) => value > 0).map(([label, value]) => ({label, value}));
}

export function nativeUnion(queries, aggregate = {}) {
  let args;
  if (queries.length === 1) args = {...queries[0]};
  else {
    const tiers = queries.flatMap(query => {
      const {tiers, ...base} = strip(query);
      return (tiers || [{}]).map(tier => combine(base, tier));
    });
    const unique = [...new Map(tiers.map(tier => [JSON.stringify(tier), tier])).values()];
    if (unique.length > 10) throw new Error('Queue summary exceeds the native ten-tier limit');
    args = {workspace: queries[0].workspace, parent: '*', tiers: unique};
  }
  for (const key of ['fields', 'limit', 'order', 'cursor', 'count', 'group_by']) delete args[key];
  return {...args, ...aggregate};
}

export async function nativeSummary(queries, read, urgentTags = []) {
  const args = nativeUnion(queries, {group_by: ['tags', 'priority']});
  const result = await read(args);
  if (!Number.isSafeInteger(result.total) || result.total < 0 || !Array.isArray(result.groups) ||
      result.groups.reduce((sum, group) => sum + group.count, 0) !== result.total)
    throw new Error('Incomplete queue summary');
  return {total: result.total, buckets: summaryBuckets(result.groups, urgentTags)};
}
