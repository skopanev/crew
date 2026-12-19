// A return reason changes rank only. Each stream retains its complete eligibility clause.
import {batchField} from './flow-batch.mjs';
import {nodePages} from '../lane-launcher/joppa-nodes.mjs';
import {isDeepStrictEqual as equal} from 'node:util';

function narrow(tier, filter) {
  const result = {...tier};
  for (const [key, value] of Object.entries(filter)) {
    if (key === 'filled' || key === 'has_child') {
      const values = [...[tier[key] ?? []].flat()];
      for (const item of [value].flat()) if (!values.some(other => equal(item, other))) values.push(item);
      if (key === 'has_child' && values.length > 10) throw new Error('Too many child filters');
      result[key] = values;
    } else {
      result[key] = {...tier[key]};
      for (const [field, expected] of Object.entries(value)) {
        const previous = tier[key]?.[field];
        if (Array.isArray(previous) && Array.isArray(expected) && key === 'data') {
          result[key][field] = [...new Set([...previous, ...expected])];
        } else if (previous !== undefined && !equal(previous, expected)) {
          throw new Error('Conflicting return filter on ' + field);
        } else result[key][field] = expected;
      }
    }
  }
  return result;
}

function compare(a, b, order) {
  for (const [key, direction] of order) {
    if (key === 'age' || key === 'created') return 0;
    const x = batchField(a, key), y = batchField(b, key);
    if (x === y || x == null && y == null) continue;
    if (x == null) return 1;
    if (y == null) return -1;
    return (x < y ? -1 : 1) * (direction === 'desc' ? -1 : 1);
  }
  return a.address.localeCompare(b.address);
}

// The server orders by creation position. A field named age can be unrelated user data.
// Use one lazy, unranked list for ties. Only the original filtered heads can become candidates.
function nativeTie(read, query, signal) {
  const {tiers, ...scope} = query;
  const positionsPage = (tool, args) => read(tool, {...args, limit: 100});
  const pages = nodePages(positionsPage, {...scope, fields: ['revision']}, {maxRestarts: 0});
  const positions = new Map();
  return async items => {
    const wanted = new Map(items.map(item => [item.address, item]));
    if (wanted.size === 1) return items[0];
    for (;;) {
      signal?.throwIfAborted();
      let first, index = Infinity;
      for (const [address, item] of wanted) {
        const saved = positions.get(address);
        if (!saved) continue;
        if (saved.revision !== item.revision) throw new Error('object list changed, start again without cursor');
        if (saved.index < index) { first = item; index = saved.index; }
      }
      if (first) return first;
      const page = await pages.next();
      if (page.done) throw new Error('object list changed, start again without cursor');
      for (const row of page.value.items) positions.set(row.address, {index: positions.size, revision: row.revision});
    }
  };
}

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
  const order = [query.order ?? []].flat().map(item => item.trim().split(/\s+/));
  const resolveTie = nativeTie(read, query, signal);
  const seen = new Map();
  const candidatePage = (tool, args) => read(tool, {...args, limit: 1});
  async function* rows(tier) {
    for await (const page of nodePages(candidatePage, {...query, tiers: [tier]}, {maxRestarts: 0})) {
      for (const item of page.items) {
        if (repository === undefined || batchField(item, 'data.repository') === repository) yield item;
      }
    }
  }
  // Separate native tiers would put the reason before priority. Merge one ordered head per clause.
  for (const group of [urgent, ordinary.flatMap(tier => filters.map(filter => narrow(tier, filter))), ordinary]) {
    const streams = [...new Map(group.map(tier => [JSON.stringify(tier), tier])).values()].map(tier => rows(tier));
    const heads = await Promise.all(streams.map(stream => stream.next()));
    while (heads.some(head => !head.done)) {
      signal?.throwIfAborted();
      const candidates = heads.filter(head => !head.done).map(head => head.value);
      const best = candidates.sort((a, b) => compare(a, b, order))[0];
      const item = candidates.find(row => seen.has(row.address)) ??
        await resolveTie(candidates.filter(row => compare(row, best, order) === 0));
      if (heads.some(head => !head.done && head.value.address === item.address && head.value.revision !== item.revision) ||
          seen.has(item.address) && seen.get(item.address) !== item.revision)
        throw new Error('object list changed, start again without cursor');
      if (!seen.has(item.address)) {
        seen.set(item.address, item.revision);
        yield {items: [item]};
      }
      await Promise.all(heads.map(async (head, index) => {
        if (head.done || head.value.address !== item.address) return;
        heads[index] = await streams[index].next();
      }));
    }
  }
}
