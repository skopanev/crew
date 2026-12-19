import {batchField} from './flow-batch.mjs';
import {nodePages} from '../lane-launcher/joppa-nodes.mjs';

// Read the complete configured scope before a client-computed order applies its limit.
export async function* parentOrderedPages(read, query, {limit, paginate, selectionIssues}) {
  const order = [query.order ?? []].flat();
  const at = order.findIndex(value => value.startsWith('parent.dependents '));
  const prefix = order.slice(0, at).map(value => value.split(' ')[0]);
  const fields = [...new Set([...(query.fields ?? []).filter(field => field !== 'parent.dependents'),
    'parent', ...order.filter((_, index) => index !== at).map(value => value.split(' ')[0])])];
  const native = {...query, fields, order: order.filter((_, index) => index !== at)};
  if (!native.order.length) native.order = ['age asc'];
  const tiers = [], seen = new Map();
  for (const tier of query.tiers ?? [null]) {
    const rows = [];
    for await (const page of nodePages(limit === 1 ? (tool, args) => read(tool, {...args, limit: 1}) : read, {...native, ...(tier ? {tiers: [tier]} : {})},
      {initialLimit: 100, maxRestarts: 0})) {
      for (const row of page.items) {
        if (seen.has(row.address)) {
          if (seen.get(row.address) !== row.revision) throw new Error('Selection changed between ordered tiers');
          continue;
        }
        seen.set(row.address, row.revision); rows.push(row);
      }
    }
    tiers.push(rows);
  }
  const parents = [...new Set(tiers.flat().map(row => batchField(row, 'parent')).filter(Boolean))];
  const ranks = new Map();
  for (let i = 0; i < parents.length; i += 25) {
    const ids = parents.slice(i, i + 25);
    const response = await read('joppa_objects', {address: ids.join(','),
      fields: ['dependents', 'present', 'revision', 'data.assignee']});
    const rows = ids.length === 1 ? [{...response, address: ids[0]}] : response.items;
    for (const id of ids) {
      const row = rows?.find(row => row.address === id && !row.archived &&
        row.present !== false && row.document?.present !== false);
      if (!Number.isSafeInteger(row?.dependents) || row.dependents < 0) {
        const issue = {parent: id, code: 'PARENT_DEPENDENTS_UNAVAILABLE',
          message: 'Read the direct parent dependent count before selecting work'};
        selectionIssues.push(issue);
        throw Object.assign(new Error(issue.message), {code: issue.code});
      }
      ranks.set(id, row.dependents);
    }
  }
  const direction = order[at].endsWith(' desc') ? -1 : 1;
  const items = tiers.flatMap(rows => {
    const groups = new Map();
    for (const row of rows) {
      const parent = batchField(row, 'parent');
      const ranked = {...row, 'parent.dependents': parent ? ranks.get(parent) : 0};
      const key = JSON.stringify(prefix.map(field => batchField(row, field) ?? null));
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(ranked);
    }
    // The native order supplies prefix groups and all remaining tie breakers.
    return [...groups.values()].flatMap(group => group.sort((a, b) =>
      direction * (a['parent.dependents'] - b['parent.dependents'])));
  });
  if (!items.length) { yield {items: [], total: 0}; return; }
  for (let i = 0; i < items.length; i += limit) {
    yield {items: items.slice(i, i + limit), total: items.length};
    if (!paginate) return;
  }
}
