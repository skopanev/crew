import {activeParents} from './ac-stop.mjs';
import {require} from './common.mjs';
import {objectRead} from './context-reads.mjs';
import {contains, pages, children, relatedContext} from './flow-reads.mjs';
import {admittedRows} from './flow-admission.mjs';
import * as batchApi from './flow-batch-api.mjs';
import * as claims from './planning-claims.mjs';
import {busyUrgentGroups, urgentParents as readUrgentParents} from './urgent-batch.mjs';
import {childQuery} from './child-query.mjs';
import {beforeClaim, conflictSelection} from './refused-batch.mjs';
import {collectContinuation, matchContinuation} from '../lander/batch-continuation.mjs';
import {selectionUnits as nativeUnits, selectionPages, selectionQuery, urgentScope} from './urgent.mjs';

export async function* selectionRows(api, config, fields) {
  const read = (tool, args) => api.call(tool, {...args, workspace: config.workspace});
  const query = childQuery(config, selectionQuery(config, config.selection, {fields,
    excludeTags: config.exclude_tags, candidate: Boolean(config.wait_for_dependencies),
    order: (config.order ?? []).map(item => item.field + ' ' + item.direction),
    limit: config.batch && !config.return_filters ? 50 : 1}));
  // Finish batch discovery before membership and admission checks can invalidate a cursor.
  const snapshot = Boolean(config.batch);
  for (let attempt = 0; ; attempt++) {
    let emitted = false;
    try {
      for await (const page of selectionPages(read, query, {paginate: true, snapshot, expandSnapshot: false, config})) {
        emitted = true;
        yield* page.items;
      }
      return;
    } catch (error) {
      // A fresh iterator discards the old order, cursor and revision map. Never replay a visible page.
      if (!snapshot || emitted || attempt >= 2 ||
          !String(error.message).includes('object list changed, start again without cursor')) throw error;
    }
  }
}

export async function* selectionUnits(api, config, fields, anchor) {
  const {parent, depth, ...selection} = config.selection;
  const membership = {...selection, ...urgentScope(config), assignee: '', fields,
    ...(config.exclude_tags?.length ? {data_none: {tags: config.exclude_tags}} : {})};
  async function* candidates() {
    yield {items: [{...anchor, revision: anchor.current_revision}]};
    for await (const row of selectionRows(api, config, fields)) yield {items: [row]};
  }
  yield* nativeUnits((tool, args) => api.call(tool, {...args, workspace: config.workspace}), candidates(), membership, config.batch.unit_field);
}

export function matchesData(data, selection) {
  if (!contains(data, selection.data ?? {})) return false;
  return Object.entries(selection.data_any ?? {}).every(([name, values]) => {
    const found = batchApi.field({data}, 'data.' + name) ?? null, actual = Array.isArray(found) ? found : [found];
    return values.some(value => contains(actual, [value]));
  });
}

export async function selectedMatches(api, config, selected, assignee = null) {
  const {selection} = config, data = selected.document.data;
  if (!matchesData(data, selection) || (data.assignee ?? null) !== assignee) return false;
  const kinds = Array.isArray(selection.kind) ? selection.kind : [selection.kind];
  if (!kinds.includes(selected.kind) || (selection.owner ?? data.owner) !== data.owner) return false;
  const status = selected.status?.tone ?? selected.status;
  if (selection.status !== undefined && ![selection.status].flat().includes(status)) return false;
  if (!await activeParents(api, config, [selected])) return false;
  if (config.urgent_in_scope) urgentScope(config);
  if (!config.urgent_in_scope && config.urgent_tag && data.tags?.includes(config.urgent_tag)) return true;
  if (!Object.hasOwn(selection, 'parent') && !Object.hasOwn(selection, 'depth')) return true;
  let parent = selected.document.parent, depth = 1;
  const seen = new Set([selected.address]);
  while (parent) {
    if (depth > (selection.depth ?? Infinity)) return false;
    if ([selection.parent].flat().includes(parent)) return true;
    require(!seen.has(parent), 'selected parent chain contains a cycle');
    seen.add(parent);
    parent = (await objectRead(api, config.workspace, parent,
      {fields: ['revision', 'present', 'parent', 'data.assignee']})).document.parent;
    depth++;
  }
  return (selection.parent ?? '*') === '*';
}

async function* unitCandidates(api, config, selected, fields, batch, urgentParents, scan) {
  const candidates = [], tag = config.urgent_tag, address = selected.address;
  let anchorUrgent = null, full = false;
  const group = batch.by ? batchApi.field(selected, batch.by) : null;
  for await (const members of selectionUnits(api, config, [...new Set(fields)], selected)) {
    const anchor = members.some(item => item.address === address), admitted = await admittedRows(config, members);
    let permitted = admitted.length === members.length;
    if (permitted && config.exclude_children != null) {
      for (const item of members) if ((await children(api, config, item, config.exclude_children, {excluding: true})).length) permitted = false;
    }
    if (batch.by && members.some(item => batchApi.field(item, batch.by) !== group)) continue;
    if (permitted) permitted = await conflictSelection(config, members, scan);
    if (anchor && !permitted) return null;
    if (!permitted) continue;
    const urgent = members.some(item => batchApi.isUrgent(item, tag, urgentParents));
    if (anchor) anchorUrgent = urgent;
    if (anchorUrgent === null || !batchApi.mixesUrgent(batch) && urgent !== anchorUrgent) continue;
    if (full) { yield members; continue; }
    candidates.push(...members);
    const packed = batchApi.select(batch, candidates, tag, urgentParents);
    if (new Set(packed.map(item => batchApi.field(item, batch.unit_field))).size >= batch.size) {
      full = true;
      yield candidates;
    }
  }
  if (!full) yield candidates;
}

export async function load(api, config, address) {
  const workspace = config.workspace, claim = await claims.selectionReceipt(api, config);
  const schema = (await api.call('joppa_tree', {workspace})).schema, selected = await objectRead(api, workspace, address);
  const skipped = reason => ({workspace, selected, skip_reason: reason});
  require(matchesData(selected.document.data, config.selection), 'selected object data differs from the configured filter');
  require(!(selected.document.data.tags ?? []).some(tag => config.exclude_tags?.includes(tag)), 'selected object has an excluded tag');
  if (config.exclude_children != null && (await children(api, config, selected, config.exclude_children, {excluding: true})).length) {
    return skipped('selected object has excluded children');
  }
  const batch = batchApi.settings(config), urgentTag = config.urgent_tag;
  let urgentParents = new Set();
  if (batchApi.mixesUrgent(batch) && urgentTag) {
    if (config.urgent_in_scope)
      urgentParents = await readUrgentParents((tool, args) => api.call(tool, {...args, workspace}), urgentTag, config);
    else for await (const row of pages(api, workspace, {parent: '*', data_any: {tags: [urgentTag]}, fields: ['data.tags']}))
      urgentParents.add(row.address);
  }
  const anchor = {...selected, revision: selected.current_revision, parent: selected.document.parent};
  if (!claim && !(await admittedRows(config, [anchor])).length) return skipped('configured admission rejected the selected object');
  const fields = ['revision', ...(config.exclude_tags || config.urgent_tag ? ['data.tags'] : []),
    ...['by', 'unit_field', 'age_field'].filter(key => batch?.[key]).map(key => batchApi.projection(batch[key])),
    ...(config.order ?? []).map(item => item.field)];
  if (config.admission_module) fields.push('title', 'kind', 'parent');
  else if (urgentParents.size) fields.push('parent');
  const scan = {prior:config.mergeSelection};
  let row, remaining, candidates = [];
  if (claim) {
    require(Object.hasOwn(claims.claimed(claim), address), 'Selected object is outside the dispatcher claim');
    const owner = claims.claimed(claim)[address][0];
    require(await selectedMatches(api, config, selected, owner), 'Claimed object no longer matches the configured filter');
    row = anchor;
    for (const [member, revision] of Object.entries(claims.claimedRevisions(claim))) {
      const node = member === address ? selected : await objectRead(api, workspace, member);
      require(node.current_revision === revision && await selectedMatches(api, config, node, owner), 'Claimed member changed after selection');
      candidates.push({...node, revision, parent: node.document.parent});
    }
    require(batch || candidates.length === 1, 'A single flow received a batch claim');
  } else if (Object.hasOwn(config, 'urgent_tag') ||
      batch?.unit_field === 'data.delivery.branch' && batch.by === 'data.repository' && Array.isArray(config.repositories)) {
    require(await selectedMatches(api, config, selected), 'selected object no longer matches the configured filter');
    row = anchor;
    if (batch?.unit_field) {
      remaining = unitCandidates(api, config, selected, fields, batch, urgentParents, scan);
      candidates = (await remaining.next()).value;
      if (!candidates) return skipped('configured admission rejected the anchor unit');
      require(candidates.some(item => item.address === address), 'selected unit no longer matches the configured filter');
      require(candidates.find(item => item.address === address).revision === selected.current_revision, 'selected unit changed during selection');
    } else if (batch) {
      for await (const item of selectionRows(api, config, [...new Set(fields)])) candidates.push(item);
      candidates = await admittedRows(config, candidates);
    }
    candidates = [row, ...candidates.filter(item => item.address !== address)];
  } else {
    for await (const item of selectionRows(api, config, batch || config.admission_module ? [...new Set(fields)] : ['revision'])) {
      if ((batchApi.field(item, 'data.tags') ?? []).some(tag => config.exclude_tags?.includes(tag))) continue;
      if (batch) candidates.push(item);
      else if (item.address === address) { row = item; break; }
    }
    if (batch) { candidates = await admittedRows(config, candidates); row = candidates.find(item => item.address === address); }
  }
  require(row && row.revision === selected.current_revision, 'selected object no longer matches the configured filter');
  const help = await api.call('joppa_help', {workspace, op: 'save_object'}), references = {};
  for (const field of config.references ?? []) {
    const spec = schema.types[selected.kind].references?.[field], raw = selected.document.data[field];
    require(spec?.target, 'unknown selected reference field: ' + field);
    const values = Array.isArray(raw) ? raw : raw ? [raw] : [];
    require(values.every(value => typeof value === 'string' && value), 'reference values must be object addresses');
    references[field] = [];
    for (const value of [...new Set(values.map(value => value.includes(':') ? value : spec.target + ':' + value))].sort()) {
      references[field].push(await objectRead(api, workspace, value));
    }
  }
  const assignment = {workspace, selected, schema, help, references,
    children: config.children ? await children(api, config, selected, config.children) : []};
  if (urgentParents.size) assignment.urgent_parents = [...urgentParents].sort();
  for (const name of ['input', 'slot']) if (Object.hasOwn(config, name)) assignment[name] = config[name];
  if (config.related) assignment.context = await relatedContext(api, config, selected, schema);
  if (!batch) return assignment;
  const group = batch.by ? batchApi.field(selected, batch.by) : null;
  require(!batch.by || group != null, 'selected item lacks batch.by field');
  candidates = [row, ...batchApi.ordered(candidates, config).filter(item => item.address !== address &&
    (!batch.by || batchApi.field(item, batch.by) === group))];
  const saved = await collectContinuation(config, group, candidates, remaining);
  const continuation = saved?.record;
  if (saved) {
    if (!saved.items.some(item => item.address === address) || claim && candidates.length !== saved.items.length)
      return skipped('CONTINUATION_CHANGED: expected all saved branch heads');
    candidates = saved.items;
  }
  const checked = new Set([address]);
  let packed;
  for (;;) {
    packed = continuation ? candidates : batchApi.select(batch, candidates, urgentTag, urgentParents);
    const excluded = new Set();
    if (config.exclude_children != null) for (const item of packed) {
      if (!checked.has(item.address) && (await children(api, config, item, config.exclude_children, {excluding: true})).length) excluded.add(item.address);
      checked.add(item.address);
    }
    if (!excluded.size) break;
    if (continuation) return skipped('CONTINUATION_CHANGED: excluded member');
    const units = new Set(batch.unit_field ? candidates.filter(item => excluded.has(item.address)).map(item => batchApi.field(item, batch.unit_field)) : []);
    if (batch.unit_field && units.has(batchApi.field(selected, batch.unit_field))) return skipped('selected unit has excluded children');
    candidates = candidates.filter(item => !excluded.has(item.address) && (!batch.unit_field || !units.has(batchApi.field(item, batch.unit_field))));
  }
  if (!claim) {
    const initial = packed;
    packed = await beforeClaim(config, packed, row, urgentParents, remaining, continuation);
    if (packed?.pending) return skipped(packed.pending + ': the same batch still needs a change' + (batch.unit_field ? ` (${[...new Set(initial.map(item => batchApi.field(item, batch.unit_field) || item.address))].join(', ')})` : ''));
    if (!packed) return skipped('PREPUSH_FAILED: the same batch already failed prepush');
  }
  const items = [];
  for (const candidate of packed) {
    const item = candidate.address === address ? selected : await objectRead(api, workspace, candidate.address);
    if (config.urgent_in_scope) require(await selectedMatches(api, config, item, claim ? claims.claimed(claim)[item.address][0] : null),
      'Batch member outside the configured selection');
    require(matchesData(item.document.data, config.selection), 'batch object data differs from the configured filter');
    require(item.current_revision === candidate.revision, 'batch item changed during selection');
    require(!batch.by || batchApi.field(item, batch.by) === group, 'batch grouping changed during selection');
    require(!batch.unit_field || batchApi.field(item, batch.unit_field) === batchApi.field(candidate, batch.unit_field), 'batch unit changed during selection');
    items.push(item);
  }
  require(continuation || batchApi.ready(batch, items, urgentTag, urgentParents), 'batch waits for its configured minimum, age or idle producer');
  if (continuation) {
    const current = matchContinuation(config, group, items);
    require(current?.items.length === items.length && JSON.stringify(current.record) === JSON.stringify(continuation),
      'Continuation changed before claim');
    assignment.continuation = continuation;
  }
  assignment.items = items;
  if (batch.wait_for_urgent) {
    const holder = claim ? Object.values(claims.claimed(claim))[0][0] : null;
    if ((await busyUrgentGroups((tool, args) => api.call(tool, {...args, workspace}), config, holder)).has(group)) {
      assignment.skip_reason = 'URGENT_IN_PROGRESS: the batch group still has urgent work';
    }
  }
  if (!claim && !continuation && scan.mergeChecks) {
    const reason = await conflictSelection(config, items, scan, undefined, true);
    if (reason) return skipped(reason);
  }
  return assignment;
}
