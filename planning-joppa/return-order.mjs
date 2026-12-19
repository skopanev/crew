// A return reason changes rank only. Each rank retains its complete eligibility clauses.
import {batchField, batchMixesUrgent} from './flow-batch.mjs';
import {nodePages} from '../lane-launcher/joppa-nodes.mjs';

export async function* returnPages(read, query, config, repository, signal) {
  const filters = config.return_filters;
  if (!Array.isArray(filters) || !filters.length || filters.length > 10 ||
      filters.some(filter => !filter || !Object.keys(filter).length || Object.entries(filter).some(([key, value]) =>
        !['filled', 'range', 'data', 'has_child'].includes(key) || !value || typeof value !== 'object' ||
        !Object.keys(value).length || (key === 'filled' ? !Array.isArray(value) : key !== 'has_child' && Array.isArray(value)))))
    throw new Error('return_filters needs one to ten nonempty data, range, filled or has_child filters');
  if (query.tiers?.length > 10) throw new Error('Too many selection tiers');
  const tiers = query.tiers ?? [{}], tag = config.urgent_tag;
  const urgent = tiers.filter(tier => tag && tier.data_any?.tags?.includes(tag));
  const ordinary = tiers.filter(tier => !urgent.includes(tier));
  // A tier assigns one rank to all its alternatives. Only the server breaks ties.
  if (!tiers.length || tiers.some(tier => tier.any_of || tier.all_of || tier.tiers))
    throw new Error('Return ordering needs plain selection tiers');
  // Mixed batches inherit urgency from the direct parent. Rank these rows before paging.
  if (urgent.length && batchMixesUrgent(config.batch)) {
    for (const tier of ordinary) {
      const parent = {data_any: {tags: [tag]}};
      urgent.push({...tier, has_parent: tier.has_parent ? [...[tier.has_parent].flat(), parent] : parent});
    }
  }
  const rank = clauses => clauses.length === 1 ? clauses[0] : {any_of: clauses};
  const ordered = urgent.length ? [rank(urgent)] : [];
  if (ordinary.length) {
    const returned = ordinary.length === 1 ? {...ordinary[0], any_of: filters} :
      {all_of: [{any_of: filters}, rank(ordinary)]};
    ordered.push(returned, rank(ordinary));
  }
  const seen = new Map();
  const candidatePage = async (tool, args) => {
    signal?.throwIfAborted();
    const page = await read(tool, {...args, limit: 1});
    for (const row of page.items) {
      if (seen.has(row.address) && seen.get(row.address) !== row.revision)
        throw new Error('object list changed, start again without cursor');
      seen.set(row.address, row.revision);
    }
    return page;
  };
  for await (const page of nodePages(candidatePage, {...query, tiers: ordered}, {initialLimit: 1, maxRestarts: 0})) {
    signal?.throwIfAborted();
    yield repository === undefined ? page :
      {...page, items: page.items.filter(row => batchField(row, 'data.repository') === repository)};
  }
}
