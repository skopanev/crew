import {isDeepStrictEqual} from 'node:util';
import {require} from './common.mjs';
import {objectRead} from './context-reads.mjs';
import {members} from './flow-batch-api.mjs';

export function contains(actual, expected) {
  if (Array.isArray(expected)) return Array.isArray(actual) && expected.every(value => actual.some(item => contains(item, value)));
  if (expected !== null && typeof expected === 'object') return actual !== null && typeof actual === 'object' &&
    !Array.isArray(actual) && Object.entries(expected).every(([key, value]) => Object.hasOwn(actual, key) && contains(actual[key], value));
  return isDeepStrictEqual(actual, expected);
}

export async function* objectPages(api, workspace, query, initialLimit = 25) {
  let cursor, seen = new Set(), restarts = 0, limit = initialLimit;
  const emitted = new Set();
  for (;;) {
    const args = {...query, workspace, limit, ...(cursor ? {cursor} : {})};
    let page;
    try { page = await api.call('joppa_objects', args); }
    catch (error) {
      if (!cursor || !error.message.includes('object list changed, start again without cursor') || restarts >= 5) throw error;
      cursor = undefined; seen = new Set(); limit = 25; restarts++;
      continue;
    }
    require(Array.isArray(page.items), 'object query returned no items');
    const items = page.items.filter(row => !emitted.has(row.address));
    items.forEach(row => emitted.add(row.address));
    yield {...page, items};
    cursor = page.next_cursor;
    if (!cursor) return;
    require(!seen.has(cursor), 'object pagination did not advance');
    seen.add(cursor); limit = 25;
  }
}

export async function* pages(api, workspace, query) {
  for await (const page of objectPages(api, workspace, query)) yield* page.items;
}

export async function children(api, config, selected, filter, {excluding = false, identityOnly = excluding} = {}) {
  if (Array.isArray(filter)) {
    const found = new Map();
    for (const one of filter) {
      for (const item of await children(api, config, selected, one, {excluding, identityOnly})) found.set(item.address, item);
    }
    return [...found.values()].sort((a, b) => a.address < b.address ? -1 : Number(a.address > b.address));
  }
  const query = {status: ['red', 'yellow', 'orange', 'blue', 'green'], ...filter};
  const unless = excluding ? query.unless : undefined;
  if (excluding) delete query.unless;
  if (unless && (await children(api, config, selected, unless, {identityOnly: true})).length) return [];
  const exceptTag = excluding ? query.except_pending_tag : undefined;
  if (excluding) delete query.except_pending_tag;
  const result = [];
  const fields = identityOnly ? ['revision', 'parent', 'present', 'data.assignee',
    ...(exceptTag ? ['data.tags', 'data.delivery'] : [])] : undefined;
  for await (const row of pages(api, config.workspace, {...query, parent: selected.address, depth: 1,
    fields: ['parent', 'revision']})) {
    if (row.parent !== selected.address) continue;
    const item = await objectRead(api, config.workspace, row.address, {optional: true, fields});
    if (!item) continue;
    require(item.document.parent === selected.address, 'child moved during its read');
    require(item.current_revision === row.revision, 'child changed during selection');
    const data = item.document.data;
    if (exceptTag && !data.assignee && Array.isArray(data.tags) && data.tags.includes(exceptTag) && data.delivery?.state === 'pending') continue;
    result.push(item);
  }
  return result.sort((a, b) => a.address < b.address ? -1 : Number(a.address > b.address));
}

export async function relatedContext(api, config, selected, schema, {identityOnly = false} = {}) {
  const spec = config.related, cached = new Map();
  const fields = identityOnly ? [...new Set(['revision', 'parent', 'present', 'relations', 'data.assignee',
    'data.tags', ...(spec.parent.references ?? []).map(name => 'data.' + name)])] : undefined;
  const full = async address => {
    require(typeof address === 'string' && address.includes(':'), 'related object needs a full address');
    if (!cached.has(address)) {
      require(cached.size < spec.limit, 'related context exceeds its limit');
      cached.set(address, await objectRead(api, config.workspace, address, {fields}));
    }
    return cached.get(address);
  };
  const parent = await full(selected.document.parent), guard = spec.parent;
  const kinds = value => Array.isArray(value) ? value : [value];
  require(kinds(guard.kind).includes(parent.kind), 'related parent kind differs');
  require(!parent.document.data.assignee && !(parent.document.data.tags ?? []).some(tag => guard.exclude_tags?.includes(tag)),
    'related parent is held or excluded');
  const context = {parent, children: [], references: {}, incoming: []};
  if (guard.children) context.children = await children(api, config, parent, guard.children, {identityOnly});
  for (const name of guard.references ?? []) {
    const target = schema.types[parent.kind].references[name].target, value = parent.document.data[name];
    const values = Array.isArray(value) ? value : value ? [value] : [];
    require(values.every(item => typeof item === 'string' && item), 'invalid related reference');
    context.references[name] = [];
    for (const item of values) context.references[name].push(await full(item.includes(':') ? item : target + ':' + item));
  }
  if (spec.incoming) {
    for await (const row of pages(api, config.workspace, {relations_of: selected.address, direction: 'incoming',
      relation: spec.incoming.relation, status: ['red', 'yellow', 'orange', 'blue', 'green']})) {
      if (!kinds(spec.incoming.kind).includes(row.kind)) continue;
      const node = await full(row.address);
      if (node.document.present === false) continue;
      require(!node.document.data.assignee, 'related consumer is held');
      require(node.relations?.[spec.incoming.relation]?.edges?.some(edge => edge.to === selected.address), 'incoming relation changed');
      if (!context.incoming.some(item => item.address === node.address)) context.incoming.push(node);
    }
  }
  return context;
}

export function objects(assignment) {
  const context = assignment.context ?? {};
  return Object.fromEntries([...members(assignment), ...assignment.children, ...Object.values(assignment.references).flat(),
    ...(context.parent ? [context.parent] : []), ...(context.children ?? []), ...(context.incoming ?? []),
    ...Object.values(context.references ?? {}).flat()].map(item => [item.address, item]));
}
