// Select configured work through the native Joppa filters.
import {urgentTag, selectionQuery, normalizeUrgent, selectionPages, selectionUnits} from './urgent.mjs';
import {api} from '../lane-launcher/joppa.mjs';
import {validateNodeFilter} from '../lane-launcher/task-filter.mjs';
import {batchSettings, batchField, batchReady, batchProjection, batchItems, batchQueue, batchFlag, batchUrgent} from './flow-batch.mjs';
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
  if (config.slot !== undefined && (typeof config.slot !== 'string' || !config.slot.trim()))
    throw new Error('slot must be a nonempty label');
  if (config.wait_for_dependencies !== undefined && typeof config.wait_for_dependencies !== 'boolean')
    throw new Error('wait_for_dependencies must be boolean');
  if (typeof config.workflow !== 'string' || !config.workflow.trim()) throw new Error('workflow must name a Medulla workflow.yaml file');
  if (config.ac_ids !== undefined || config.covers_reference !== undefined) {
    throw new Error('ac_ids and covers_reference are not supported');
  }
  if (config.inputs !== undefined) {
    const keys = new Set(['selection', 'order', 'exclude_tags', 'exclude_children', 'children', 'references', 'related', 'publication', 'wait_for_dependencies', 'slot', 'batch']);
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
  retryPolicy(config);
  return {selection: config.selection, exclude: exclude ?? null, order};
}

async function urgentParents(read, tag) {
  const parents = new Set();
  for await (const page of selectionPages(read, {
    kind: 'ac', parent: '*', data_any: {tags: [tag]}, fields: ['data.tags'], limit: 25,
  })) for (const row of page.items) parents.add(row.address);
  return parents;
}

async function busyUrgentRepositories(read, tag, parents) {
  const query = {kind: 'task', parent: '*', data: {stage: 'to_implement'}};
  const tiers = [{data_any: {tags: [tag]}}, ...[...parents].map(parent => ({parent, depth: 1}))];
  const busy = new Set();
  if (tiers.length <= 10) {
    const {total, groups} = await read('joppa_objects', {...query, tiers, group_by: ['repository', 'assignee']});
    if (!Array.isArray(groups) || !Number.isSafeInteger(total) || total < 0 ||
        groups.some(row => !(row.assignee === null || typeof row.assignee === 'string') ||
          !(row.repository === null || typeof row.repository === 'string') ||
          !Number.isSafeInteger(row.count) || row.count < 1) ||
        groups.reduce((sum, row) => sum + row.count, 0) !== total)
      throw new Error('Joppa returned incomplete urgent Task counts');
    for (const row of groups) if (row.assignee) busy.add(row.repository);
  } else {
    // Joppa limits a query to ten tiers. Do not ignore an urgent parent beyond that limit.
    for await (const page of selectionPages(read, {...query, limit: 100,
      fields: ['parent', 'assignee', 'data.repository', 'data.tags']}))
      for (const row of page.items) if (row.assignee && batchUrgent(row, tag, parents))
        busy.add(batchField(row, 'data.repository'));
  }
  return busy;
}

// Native pages last for one pass. Rejected rows cannot hide later ready work.
export async function nextConfiguredItem(config, tokenFile, signal, skip = () => false, stats = {},
  {freeSlots = config.concurrency ?? 1, read: suppliedRead} = {}) {
  config = normalizeUrgent(config);
  const flow = flowSettings(config);
  if (flow.inputs) {
    let count = 0, filtered = 0, exhausted = true;
    const queue = [], candidates = [];
    for (const [input, profile] of flow.inputs.entries()) {
      if (candidates.length >= freeSlots) { exhausted = false; break; }
      const result = await nextConfiguredItem({...config, ...profile, inputs: undefined}, tokenFile, signal,
        async (...args) => candidates.some(row => row.address === args[0].address) || await skip(...args), stats,
        {freeSlots: profile.slot ? 1 : freeSlots-candidates.length, read: suppliedRead});
      count += result.count; filtered += result.filtered; queue.push(...result.queue);
      exhausted &&= result.exhausted;
      candidates.push(...result.candidates.map(row => ({...row, input, ...(profile.slot ? {slot: profile.slot} : {})})));
      if (candidates.length && !config.batch?.by && !profile.slot) break;
    }
    return {count, filtered, next:candidates[0] ?? null, candidates, queue, exhausted};
  }

  const service = {joppa: {url: config.url, mcpCommand: config.mcp_command}};
  const read = suppliedRead ?? ((tool, args) => api(service, {tokenFile}, tool, {workspace: config.workspace, ...args}, {signal}));
  const batch = config.batch;
  const fields = [...new Set(['title', 'kind', 'parent', 'revision', 'data.tags', 'data.stage',
    ...flow.order.map(item => item.field),
    ...[batch?.by, batch?.unit_field].filter(Boolean).map(batchProjection)])];
  if (freeSlots <= 0) return {count:0,filtered:0,next:null,candidates:[],queue:[],exhausted:false};
  const query = selectionQuery(config, flow.selection,
    {fields, excludeTags: config.exclude_tags, limit: Math.min(100, freeSlots),
      candidate: Boolean(config.wait_for_dependencies), order: flow.order.map(({field, direction}) => `${field} ${direction}`)});
  const pages = selectionPages(read, query);
  const membership = {...flow.selection, parent:'*',assignee:'',fields,
    ...(config.exclude_tags?.length ? {data_none:{tags:config.exclude_tags}} : {})};
  delete membership.depth;
  const atomic = Boolean(batch?.unit_field);
  const windows = async function* () {
    if (atomic) yield* selectionUnits(read,pages,membership,batch.unit_field);
    else for await (const page of pages) yield page.items;
  };
  const rows = [], seen = new Set(), eligible = [];
  let filtered = 0, exhausted = false;
  const result = next => ({count:rows.length,filtered,next,
    candidates:batch ? (next ? [next] : []) : eligible.slice(0,freeSlots),
    queue:batchQueue(batch,rows,config.exclude_tags,config.slot),exhausted});
  const priorityTag = urgentTag(config);
  const waitUrgent = batch?.wait_for_urgent && priorityTag;
  const ready = async full => {
    const parents = waitUrgent && eligible.length ? await urgentParents(read, priorityTag) : undefined;
    const ordered = parents ? [...eligible.filter(row => batchUrgent(row, priorityTag, parents)),
      ...eligible.filter(row => !batchUrgent(row, priorityTag, parents))] : eligible;
    let busy;
    for (const row of ordered) {
      const repository = batch.by && batchField(row, batch.by);
      const group = batch.by ? ordered.filter(item=>batchField(item,batch.by)===repository) : ordered;
      const items = batchItems(batch,[row,...group.filter(item=>item!==row)],priorityTag,parents);
      const size = batch.unit_field ? new Set(items.map(item=>batchField(item,batch.unit_field))).size : items.length;
      const urgent = items.some(item => batchUrgent(item, priorityTag, parents));
      if ((full && size < batch.size && !urgent) || !batchReady(batch,items,priorityTag,parents)) continue;
      if (urgent && waitUrgent && !batchFlag(batch)) {
        busy ??= await busyUrgentRepositories(read, priorityTag, parents);
        if (busy.has(repository)) continue;
      }
      return items[0];
    }
    return null;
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
      if (admitted) eligible.push(...fresh); else filtered+=fresh.length;
    } else for (const row of fresh) {
      if (await skip(row,config,read)) {filtered++;continue;}
      eligible.push(row);
      if (!batch && eligible.length>=freeSlots) return result(eligible[0]);
    }
    if (batch && !waitUrgent) {const next=await ready(true);if(next)return result(next);}
  }
  exhausted=true;
  return result(batch ? await ready(false) : eligible[0] ?? null);
}
