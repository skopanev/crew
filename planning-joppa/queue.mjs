// Select configured work through the native Joppa filters.
import {groupInputs} from './input-query.mjs';
import {urgentTag, urgentScope, selectionQuery, normalizeUrgent, selectionPages, selectionUnits} from './urgent.mjs';
import {api} from '../lane-launcher/joppa.mjs';
import {urgentBatchSettings, urgentParents, busyUrgentGroups} from './urgent-batch.mjs';
import {validateNodeFilter} from '../lane-launcher/task-filter.mjs';
import {batchSettings, batchField, batchReady, batchProjection, batchItems, batchQueue, batchUrgent, batchMixesUrgent} from './flow-batch.mjs';
import {priorBuildRefusal} from '../lander/candidate-policy.mjs';
import {matchContinuation} from '../lander/batch-continuation.mjs';
import {batchHeads, smallerBatch, conflictSelection} from './refused-batch.mjs';
import {retryPolicy} from './retry.mjs';
import {nativeChildFilter} from './child-filter.mjs';
import {admissionSettings} from './configured-admission.mjs';
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const kindList = value => value === undefined || [value].flat().every(item => typeof item === 'string' && item.trim());

// config.covers_reference names the Task reference that lists covered criteria. Without it the feature is off.
export function coversReference(config, schema, taskKinds) {
  const field = config.covers_reference;
  if (field === undefined || field === null) return null;
  if (typeof field !== 'string' || !field.trim() ||
      ['acceptance', 'acceptance_checks', 'test_bindings', 'projects', 'assignee', 'commit'].includes(field)) {
    throw new Error('covers_reference must name one Task reference field other than a reserved data field');
  }
  let target;
  for (const kind of taskKinds) {
    const reference = schema[kind]?.references?.[field];
    if (!reference || reference.multiple !== true || schema[reference.target]?.role !== 'ac' ||
        (target && target !== reference.target)) {
      throw new Error(`Task reference ${field} must list several criteria of one criterion type`);
    }
    target = reference.target;
  }
  return {field, target};
}

// Full criterion addresses in one Task covers value. A bare ID reads as the target type address.
export function coveredCriteria(spec, value) {
  if (!spec || value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || !item.trim())) {
    throw new Error(`Task reference ${spec.field} must be a list of criterion addresses`);
  }
  return [...new Set(value.map(item => item.includes(':') ? item : `${spec.target}:${item}`))];
}

// A configured flow uses native Joppa filters. Only unassigned items can enter a new claim.
export function flowSettings(config) {
  if (config.symbol !== undefined && (typeof config.symbol !== 'string' || [...config.symbol].length > 8 ||
      /[\x00-\x1f\x7f]/.test(config.symbol))) throw new Error('symbol must contain at most eight visible characters');
  if (config.slot !== undefined && (typeof config.slot !== 'string' || !config.slot.trim()))
    throw new Error('slot must be a nonempty label');
  if (config.wait_for_dependencies !== undefined && typeof config.wait_for_dependencies !== 'boolean')
    throw new Error('wait_for_dependencies must be boolean');
  if (typeof config.workflow !== 'string' || !config.workflow.trim()) throw new Error('workflow must name a Medulla workflow.yaml file');
  if (config.ac_ids !== undefined || config.covers_reference !== undefined) {
    throw new Error('ac_ids and covers_reference are not supported');
  }
  if (config.inputs !== undefined) {
    const keys = new Set(['selection', 'order', 'exclude_tags', 'exclude_children', 'children', 'references', 'related', 'publication', 'wait_for_dependencies', 'slot', 'batch', 'symbol']);
    if (!Array.isArray(config.inputs) || !config.inputs.length || config.inputs.some(input => !object(input) ||
        !object(input.selection) || Object.keys(input).some(key => !keys.has(key)))) throw new Error('inputs needs ordered native selection profiles');
    for (const input of config.inputs) flowSettings({...config, ...input, inputs: undefined});
    return {inputs: config.inputs};
  }
  const {kind, ...selection} = object(config.selection) ? config.selection : {};
  admissionSettings(config);
  if (!object(config.selection) || kind === undefined || !kindList(kind) || ![kind].flat().length) {
    throw new Error('selection needs a native kind and optional native filters');
  }
  validateNodeFilter(selection, 'selection');
  if (config.exclude_tags !== undefined && (!Array.isArray(config.exclude_tags) ||
      config.exclude_tags.some(tag => typeof tag !== 'string' || !tag.trim()))) {
    throw new Error('exclude_tags must be a list of nonempty tags');
  }
  const exclude = config.exclude_children;
  for (const childFilter of exclude == null ? [] : [exclude].flat()) {
    nativeChildFilter(childFilter);
  }
  const order = config.order ?? [];
  if (!Array.isArray(order) || order.some(item => !object(item) ||
      Object.keys(item).some(key => !['direction', 'field', 'values'].includes(key)) ||
      typeof item.field !== 'string' || !/^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/.test(item.field) ||
      !['asc', 'desc'].includes(item.direction) || item.values !== undefined &&
      (!Array.isArray(item.values) || !item.values.length || new Set(item.values).size !== item.values.length ||
        item.values.some(value => typeof value !== 'string' || !value.trim())))) {
    throw new Error('order needs field, direction asc or desc, and optional distinct nonempty text values');
  }
  batchSettings(config.batch);
  urgentBatchSettings(config);
  retryPolicy(config);
  return {selection: config.selection, exclude: exclude ?? null, order};
}

// Stop when the available slots are full or the server has no more candidates.
export async function nextConfiguredItem(config, tokenFile, signal, skip = () => false, stats = {},
  {freeSlots = config.concurrency ?? 1, read: suppliedRead, prepare, discovery, readBatch, repository, snapshot = false, partial = false} = {}) {
  config = normalizeUrgent(config);
  const flow = flowSettings(config);
  if (flow.inputs) {
    const profiles = flow.inputs.map((input, index) => ({input: index, profile: {...config, ...input, inputs: undefined}}));
    const grouped = config.urgent_tag && groupInputs(config, profiles);
    if (grouped) {
      // Rank all compatible inputs before spending the first free slot.
      const admit = (row, _, read) => {
        const match = grouped.match(row);
        if (!match) return true;
        row.input = match.input;
        return skip(row, match.profile, read);
      };
      return nextConfiguredItem({...config, selection: grouped.selection, inputs: undefined}, tokenFile, signal, admit, stats,
        {freeSlots, read: suppliedRead, discovery, repository, snapshot, partial,
          prepare: query => prepare ? prepare(grouped.prepare(query)) : grouped.prepare(query)});
    }
    let count = 0, filtered = 0, exhausted = true, incomplete = false;
    const queue = [], candidates = [];
    for (const [input, profile] of flow.inputs.entries()) {
      if (candidates.length >= freeSlots) { exhausted = false; break; }
      const result = await nextConfiguredItem({...config, ...profile, inputs: undefined}, tokenFile, signal,
        async (...args) => candidates.some(row => row.address === args[0].address) || await skip(...args), stats,
        {freeSlots: profile.slot ? 1 : freeSlots-candidates.length, read: suppliedRead, snapshot, partial});
      count += result.count; filtered += result.filtered; queue.push(...result.queue);
      exhausted &&= result.exhausted;
      candidates.push(...result.candidates.map(row => ({...row, input, ...(profile.slot ? {slot: profile.slot} : {})})));
      if (result.partial) { incomplete = true; break; }
    }
    return {count, filtered, next:candidates[0] ?? null, candidates, queue, exhausted, partial: incomplete};
  }

  const service = {joppa: {url: config.url, mcpCommand: config.mcp_command}};
  const read = suppliedRead ?? ((tool, args) => api(service, {tokenFile}, tool, {workspace: config.workspace, ...args}, {signal}));
  const batch = config.batch;
  const fields = [...new Set(['title', 'kind', 'parent', 'revision', 'data.tags', 'data.stage',
    ...flow.order.map(item => item.field),
    ...[batch?.by, batch?.age_field, batch?.unit_field].filter(Boolean).map(batchProjection)])];
  if (freeSlots <= 0) return {count:0,filtered:0,next:null,candidates:[],queue:[],exhausted:false};
  const query = selectionQuery(config, flow.selection,
    {fields, excludeTags: config.exclude_tags, limit: batch && !config.return_filters ? 50 : 1,
      candidate: Boolean(config.wait_for_dependencies), order: flow.order.map(({field, direction}) => `${field} ${direction}`)});
  let hasMore = false;
  const initialIssues = stats.selectionIssues?.length ?? 0;
  const pages = selectionPages(async (tool, args) => {
    const page = await (discovery ?? read)(tool, args);
    hasMore = Boolean(page?.next_cursor);
    return page;
  }, prepare ? await prepare(query) : query, {config, repository, readBatch, paginate: true, snapshot, partial: partial && !batch, signal,
    selectionIssues: partial || flow.order.some(item => item.field === 'parent.dependents') ? (stats.selectionIssues ??= []) : undefined});
  const membership = {...flow.selection, ...urgentScope(config, flow.selection),assignee:'',fields,
    ...(config.exclude_tags?.length ? {data_none:{tags:config.exclude_tags}} : {})};
  if (!config.urgent_in_scope) delete membership.depth;
  const atomic = Boolean(batch?.unit_field);
  const windows = async function* () {
    if (atomic) yield* selectionUnits(read,pages,membership,batch.unit_field);
    else for await (const page of pages) yield page.items;
  };
  const rows = [], seen = new Set(), eligible = [];
  let filtered = 0, exhausted = false;
  const result = next => {
    if (next && stats.mergeChecks) next.mergeSelection = stats.mergeChecks.get(batchField(next, batch.by));
    return {count:rows.length,filtered,next,
      candidates:batch ? (next ? [next] : []) : eligible.slice(0,freeSlots),
      queue:batchQueue(batch,rows,config.exclude_tags,config.slot),exhausted,
      partial: (stats.selectionIssues ?? []).slice(initialIssues).some(issue => issue.code === 'SELECTION_PARTIAL')};
  };
  const priorityTag = urgentTag(config);
  const waitUrgent = batch?.wait_for_urgent && priorityTag, mixUrgent = batchMixesUrgent(batch) && priorityTag;
  const refusals = new Map();
  const ready = async full => {
    const parents = mixUrgent && eligible.length ? await urgentParents(read, priorityTag, config) : undefined;
    const ordered = parents ? [...eligible.filter(row => batchUrgent(row, priorityTag, parents)),
      ...eligible.filter(row => !batchUrgent(row, priorityTag, parents))] : eligible;
    let busy, fallback;
    for (const row of ordered) {
      const repository = batch.by && batchField(row, batch.by);
      const group = batch.by ? ordered.filter(item=>batchField(item,batch.by)===repository) : ordered;
      const saved = batch.by === 'data.repository' && batch.unit_field === 'data.delivery.branch'
        ? matchContinuation(config, repository, group) : null;
      const continuation = Boolean(saved);
      if (saved && !saved.items.length) {
        (stats.waiting ??= {}).CONTINUATION_CHANGED = saved.record.items.length;
        continue;
      }
      if (continuation && !saved.items.some(item => item.address === row.address)) continue;
      const items = continuation ? saved.items : batchItems(batch,[row,...group.filter(item=>item!==row)],priorityTag,parents);
      const size = batch.unit_field ? new Set(items.map(item=>batchField(item,batch.unit_field))).size : items.length;
      const urgent = items.some(item => batchUrgent(item, priorityTag, parents));
      if (waitUrgent) {
        busy ??= await busyUrgentGroups(read, config);
        if (busy.has(repository)) {
          stats.waiting ??= {};
          stats.waiting.URGENT_IN_PROGRESS = busy.size;
          continue;
        }
      }
      if (!continuation && ((full && size < batch.size && !(urgent && !mixUrgent)) || !batchReady(batch,items,priorityTag,parents))) continue;
      if (batch.by === 'data.repository' && batch.unit_field === 'data.delivery.branch' && Array.isArray(config.repositories)) {
        const repo = config.repositories.find(item => item.id === repository);
        if (!refusals.has(repository)) refusals.set(repository, priorBuildRefusal(repo, signal));
        const blocked = refusals.get(repository);
        const reason = blocked && await blocked(batchHeads(items));
        if (reason) {
          (stats.waiting ??= {})[reason] = items.length;
          if (!continuation && !full && !fallback && reason === 'PREPUSH_FAILED' && items.includes(row) &&
              await smallerBatch(config, items, row, parents, blocked)) fallback = row;
          continue;
        }
        // A mixed urgent batch can start with a different item. Keep the replacement anchor.
        if (repo?.prepushFailure && items.includes(row)) return row;
      }
      return items[0];
    }
    return fallback ?? null;
  };
  for await (const window of windows()) {
    const fresh=[];
    for (const item of window) {
      if (typeof item.address !== 'string' || !item.address.includes(':') || !Number.isSafeInteger(item.revision) || item.revision<1)
        throw new Error('Configured selection returned an item without a full address or revision');
      if (seen.has(item.address)) continue;
      seen.add(item.address);
      fresh.push({...item,title:item.title || item.address,attemptKey:JSON.stringify([item.address,item.revision])});
    }
    rows.push(...fresh);
    if (atomic) {
      let admitted=true;
      for (const row of fresh) if (await skip(row,config,read)) {admitted=false;break;}
      if (admitted && await conflictSelection(config, fresh, stats, signal)) eligible.push(...fresh);
      else filtered+=fresh.length;
    } else for (const row of fresh) {
      if (await skip(row,config,read)) {filtered++;continue;}
      eligible.push(row);
      if (!batch && eligible.length>=freeSlots) return result(eligible[0]);
    }
    if (batch && !waitUrgent) {const next=await ready(true);if(next)return result(next);}
  }
  exhausted=config.return_filters ? !stats.selectionIssues?.some(issue=>issue.code==='SELECTION_PARTIAL') : !hasMore;
  const next = batch ? await ready(false) : eligible[0] ?? null;
  if (batch && !next && eligible.length) {
    stats.waiting ??= {};
    const size = batch.unit_field ? new Set(eligible.map(row => batchField(row, batch.unit_field))).size : eligible.length;
    const minimum = batch.min_size ?? 1;
    const [previous, previousMinimum] = String(stats.waiting.BATCH_WAIT || '0/1').split('/').map(Number);
    if (size / minimum > previous / previousMinimum) stats.waiting.BATCH_WAIT = `${size}/${minimum}`;
  }
  return result(next);
}
