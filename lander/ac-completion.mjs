import {read as readJson, save} from '../lane-launcher/runtime.mjs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {staleOutcomeAddress} from '../lane-launcher/joppa-errors.mjs';
import {passingTests} from './acceptance.mjs';
import {doneTaskStage, nodeAssignee, nodePages, saveNode} from '../lane-launcher/joppa-nodes.mjs';
import {api, batchRequest, mutateTasks} from '../lane-launcher/joppa-common.mjs';
import {closeJoppaClients, readDetails} from '../lane-launcher/joppa-api.mjs';

const need = (ok, message) => { if (!ok) throw new Error(message); };
const data = node => node?.document?.data ?? {};
const present = node => node.historical === false && node.document?.present === true;
const tone = node => node.status?.tone ?? node.status;
const text = value => typeof value === 'string' && Boolean(value.trim());
const commonFields = ['revision', 'present', 'status', 'data.stage', 'data.assignee'];
const parents = (node, relation) => relation === 'parent' ? [node.document?.parent].filter(Boolean)
  : (node.relations?.[relation]?.edges ?? []).map(edge => edge.to);

export function completionPolicy(config, schema) {
  const policy = config.ac_completion;
  if (policy == null) return null;
  need(config.publication?.allowed_operations?.includes('save_object') &&
    config.publication?.update_kinds?.includes(policy.kind), 'AC completion requires its configured publication permission');
  need(text(policy.kind) && schema.types?.[policy.kind]?.role === 'ac' && text(policy.relation) &&
    (policy.relation === 'parent' || schema.relations?.[policy.relation]), 'Configure the AC kind and its Task relation');
  for (const [field, role] of [['task_kinds', 'task'], ['test_kinds', 'test']]) {
    need(Array.isArray(policy[field]) && policy[field].length && policy[field].every(kind => schema.types?.[kind]?.role === role),
      `Configure ac_completion.${field} from the native schema`);
    need(Object.entries(schema.types).filter(([, type]) => type.role === role &&
      (policy.relation !== 'parent' || type.parents?.includes(policy.kind)))
      .every(([kind]) => policy[field].includes(kind)), `ac_completion.${field} omits a native child type`);
  }
  const stage = schema.types[policy.kind].fields?.stage;
  need(text(policy.done_stage) && (stage?.from ?? 'own') === 'own' && stage?.values?.includes(policy.done_stage),
    'Configure an editable AC completion stage');
  need(text(config.DONE_TASK_STAGE), 'AC completion requires explicit DONE_TASK_STAGE');
  for (const kind of policy.task_kinds) doneTaskStage(config, schema, {kind});
  return policy;
}

function unavailable(config, policy, ac) {
  if (!present(ac) || ac.kind !== policy.kind || nodeAssignee(ac)) return {ac, ready: false, reason: 'AC unavailable or assigned'};
  if (!['to_implement', policy.done_stage].includes(data(ac).stage)) return {ac, ready: false, reason: 'AC is not in implementation'};
  if (config._sourceFields.some(([field, reference]) => reference.multiple
    ? !Array.isArray(data(ac)[field]) || data(ac)[field].length === 0 : !data(ac)[field])) {
    return {ac, ready: false, reason: 'The AC has no linked Source'};
  }
}

// Each phase reads a fresh list and then verifies each child against that list.
// Only containment has one parent per child. A relation uses a single AC.
async function inspect(config, policy, addresses, read, many) {
  const criteria = await many(addresses, config._criterionFields);
  const values = new Map(criteria.map(ac => [ac.address, ac]));
  need(values.size === addresses.length && addresses.every(address => values.has(address)), 'AC response is incomplete');
  const skipped = new Map(criteria.map(ac => [ac.address, unavailable(config, policy, ac)]));
  const active = addresses.filter(address => !skipped.get(address));
  const rows = [];
  if (active.length) {
    const query = policy.relation === 'parent' ? {parent: active.length === 1 ? active[0] : active, depth: 1}
      : {relations_of: active[0], direction: 'incoming', relation: policy.relation};
    for await (const page of nodePages(read, {...query, kind: [...policy.task_kinds, ...policy.test_kinds],
      fields: ['revision', 'parent']})) rows.push(...page.items);
  }
  const owner = row => policy.relation === 'parent' ? row.parent : active[0];
  need(rows.every(row => active.includes(owner(row))), 'Unexpected AC child parent');
  // Lists do not expose Test results. Verify each revision and membership on the detail read.
  const fields = [...commonFields, policy.relation === 'parent' ? 'parent' : 'relations', 'result.status', 'result.commit'];
  const childrenRead = rows.length ? await many(rows.map(row => row.address), fields) : [];
  need(childrenRead.length === rows.length, 'AC child response is incomplete');
  const details = new Map(childrenRead.map(node => [node.address, node]));
  return address => {
    const ac = values.get(address);
    if (skipped.get(address)) return skipped.get(address);
    const listed = rows.filter(row => owner(row) === address).map(row => {
      const node = details.get(row.address);
      need(node && Number.isSafeInteger(row.revision) && row.revision === node.current_revision &&
        parents(node, policy.relation).includes(address), 'AC children changed while reading');
      return node;
    });
    const children = listed.filter(present);
    const tasks = children.filter(node => policy.task_kinds.includes(node.kind));
    const taskDone = node => policy.task_kinds.includes(node.kind) && !nodeAssignee(node) &&
      data(node).stage === doneTaskStage(config, {types: config._completionTypes}, node);
    const ready = tone(ac) === 'green' && tasks.every(taskDone) &&
      passingTests({schema: {types: config._completionTypes}}, children);
    return {ac, children, ready, reason: ready ? 'Current Tasks and Tests satisfy completion' : 'A Task or Test is not complete'};
  };
}

export async function completeACs(config, input, state, result, {read, many, write, persist = () => {}, unassigned = []}) {
  const recovery = state.ac_completion?.some(attempt => attempt.outcomes?.some(outcome => outcome.request &&
    ['unresolved', 'deferred'].includes(outcome.status)));
  if (!config.ac_completion || !unassigned.length && !recovery && (!/^[a-f0-9]{40}$/.test(state.landed || '') ||
      !/^[a-f0-9]{40}$/.test(state.checked?.commit || '') ||
      result.claim_released !== true || result.needs_recovery)) return [];
  const schema = (await read('joppa_tree', {})).schema, policy = completionPolicy(config, schema);
  const sources = Object.entries(schema.types[policy.kind].references ?? {})
    .filter(([, reference]) => schema.types[reference.target]?.source === true);
  config = {...config, _completionTypes: schema.types, _sourceFields: sources,
    _criterionFields: [...commonFields, ...sources.map(([field]) => 'data.' + field)]};
  const accepted = new Set((state.accepted ?? []).map(item => item.address));
  const items = (input.items ?? [input.selected]).filter(item => item && accepted.has(item.address));
  const groups = new Set(items.flatMap(item => parents(item, policy.relation))
    .filter(address => address.startsWith(policy.kind + ':')));
  const priorOutcomes = new Map((state.ac_completion ?? []).flatMap(attempt => attempt.outcomes ?? [])
    .filter(item => item.address).map(item => [item.address, item]));
  for (const [address, previous] of priorOutcomes) if (previous.request &&
    ['unresolved', 'deferred'].includes(previous.status)) groups.add(address);
  const revisions = new Map(unassigned.map(ac => [ac.address, ac.revision])), outcomes = [];
  for (const address of revisions.keys()) groups.add(address);
  const retryable = item => item?.request && ['unresolved', 'deferred'].includes(item.status);
  const pending = new Map(), fresh = [], confirmed = [];
  for (const address of groups) {
    const prior = priorOutcomes.get(address);
    const item = retryable(prior) ? structuredClone(prior) : {address, status: 'deferred'};
    outcomes.push(item);
    if (!item.request) fresh.push(item);
    else if (!item.rollback && Number.isSafeInteger(item.revision)) confirmed.push(item);
    else {
      const id = (item.rollback ?? item.request).request_id;
      if (!pending.has(id)) pending.set(id, []);
      pending.get(id).push(item);
    }
  }

  // An owner can change a criterion while the result is in flight. Never undo that edit.
  const ownerChanged = item => Object.assign(item, {status: 'owner_changed', needs_recovery: false,
    reason: 'AC changed after the completion scan. Preserve the current owner update.'});
  const reopen = async (item, ac) => {
    if (ac.current_revision !== item.revision || data(ac).stage !== policy.done_stage) return ownerChanged(item);
    item.rollback = batchRequest(config, [saveNode(ac, {stage: item.previous_stage},
      'AC completion inputs changed. Restore the previous stage.')]);
    persist(outcomes);
    await write(item.rollback);
    Object.assign(item, {status: 'reopened', needs_recovery: false});
  };
  const observe = async items => {
    const one = async address => (await inspect(config, policy, [address], read, many))(address);
    try { return await inspect(config, policy, items.map(item => item.address), read, many); }
    catch (error) {
      if (items.length === 1) return () => { throw error; };
      return one;
    }
  };
  const verify = async items => {
    if (!items.length) return;
    const observed = await observe(items);
    for (const item of items) {
      try {
        const {ac, ready, reason} = await observed(item.address);
        if (ac.current_revision !== item.revision || data(ac).stage !== policy.done_stage) ownerChanged(item);
        else if (ready) Object.assign(item, {status: 'done', needs_recovery: false, reason});
        else { item.reason = reason; await reopen(item, ac); }
      } catch (error) {
        item.reason = error.message;
        if (!item.rollback) {
          try { await reopen(item, await read('joppa_objects', {address: item.address, fields: config._criterionFields})); }
          catch (rollbackError) { item.reason += '; ' + rollbackError.message; }
        }
      }
    }
    persist(outcomes);
  };

  // Each member keeps the exact request for recovery and the journal. Old requests have one AC.
  const indexOf = (request, address) => request.operations.findIndex(({command}) =>
    command.op === 'save_object' && command.data?.stage === policy.done_stage &&
    command.kind + ':' + command.id === address);
  const send = async (items, request) => {
    const indexes = items.map(item => indexOf(request, item.address));
    need(indexes.every(index => index >= 0), 'Missing completion operation');
    for (const item of items) Object.assign(item, {request, status: 'unresolved', needs_recovery: true});
    persist(outcomes);
    let reply;
    try {
      reply = await write(request);
      need(reply.results?.length === request.operations.length && indexes.every((index, i) => {
        const saved = reply.results[index].object;
        return saved?.address === items[i].address && Number.isSafeInteger(saved.revision) &&
          saved.revision > request.operations[index].command.revision;
      }), 'AC completion receipt is incomplete');
    } catch (error) {
      const stale = staleOutcomeAddress(error);
      const conflict = stale && request.operations.findIndex(({command}) => command.kind + ':' + command.id === stale);
      if (stale && conflict >= 0) {
        // This refusal proves the entire batch was rejected. Refresh every guard before a new request.
        const affected = indexes.findIndex((end, i) => conflict <= end && (!i || conflict > indexes[i - 1]));
        if (affected >= 0 && items.length === request.operations.filter(row => row.command.data?.stage === policy.done_stage).length) {
          for (const [i, item] of items.entries()) {
            item.rejected_request = request;
            item.reason = error.message;
            item.expected_revision = request.operations[indexes[i]].command.revision;
            delete item.request;
            item.needs_recovery = false;
            item.status = 'deferred';
          }
          const bad = items[affected];
          if (bad.conflict_retry) bad.status = 'waiting';
          else bad.conflict_retry = true;
          persist(outcomes);
          return items.filter(item => item.status === 'deferred');
        }
      }
      for (const item of items) item.reason = error.message;
      persist(outcomes);
      return [];
    }
    items.forEach((item, i) => { item.revision = reply.results[indexes[i]].object.revision; });
    persist(outcomes);
    await verify(items);
    return [];
  };

  // Reconcile saved writes before proposing new ones. Never split an uncertain request.
  for (const items of pending.values()) {
    const first = items[0];
    if (first.rollback) {
      try {
        await write(first.rollback);
        Object.assign(first, {status: 'reopened', needs_recovery: false});
      } catch (error) { first.reason = error.message; }
      persist(outcomes);
    } else fresh.push(...await send(items, first.request));
  }
  const size = policy.relation === 'parent' ? 25 : 1;
  while (confirmed.length) await verify(confirmed.splice(0, size));
  const reason = 'Every current Task is done and every current Test has a recorded passing result.';
  while (fresh.length) {
    const wave = fresh.splice(0, size), observed = await observe(wave);
    const batches = [];
    for (const item of wave) {
      try {
        const before = await observed(item.address);
        if (item.expected_revision !== undefined && before.ac.current_revision !== item.expected_revision) {
          ownerChanged(item); continue;
        }
        if (revisions.has(item.address) && (!Number.isSafeInteger(revisions.get(item.address)) ||
            before.ac.current_revision !== revisions.get(item.address))) {
          Object.assign(item, {status: 'waiting', reason: 'AC changed after the completion scan'}); continue;
        }
        if (!before.ready || data(before.ac).stage !== 'to_implement') {
          Object.assign(item, {status: before.ready ? 'already_done' : 'waiting', reason: before.reason}); continue;
        }
        const commands = before.children.map(node => ({op: 'save_object', kind: node.kind,
          id: node.address.slice(node.address.indexOf(':') + 1), revision: node.current_revision, reason}));
        commands.push(saveNode(before.ac, {stage: policy.done_stage}, reason));
        need(commands.length <= 100, 'One AC exceeds the 100-operation limit with its guards');
        if (!batches.length || batches.at(-1).commands.length + commands.length > 100)
          batches.push({items: [], commands: []});
        item.previous_stage = data(before.ac).stage;
        batches.at(-1).items.push(item);
        batches.at(-1).commands.push(...commands);
      } catch (error) { item.reason = error.message; }
    }
    for (const {items, commands} of batches) fresh.push(...await send(items, batchRequest(config, commands)));
    persist(outcomes);
  }
  return outcomes;
}

async function main() {
  let code = process.env.MEDULLA_LAST_SIGNAL;
  need(['READY', 'BLOCKED'].includes(code), 'AC completion requires the original publication signal');
  let attempt, persist = () => {};
  // Measure wall time per operation type. Concurrent requests share the same interval.
  const timings = {};
  const measure = async (name, action) => {
    const stat = timings[name] ??= {calls: 0, ms: 0, active: 0};
    stat.calls++;
    if (!stat.active++) stat.start = performance.now();
    try { return await action(); }
    finally {
      if (!--stat.active) {
        stat.ms += Math.round(performance.now() - stat.start);
        delete stat.start;
      }
    }
  };
  try {
  const root = path.join(process.env.MEDULLA_RUN_DIR, 'artifacts');
  const load = name => readJson(path.join(root, name + '.json'));
  const config = readJson(process.env.PLANNING_JOPPA_CONFIG);
  const result = load('result'), state = load('lander'), input = load('input');
  const service = {joppa: {url: config.url, mcpCommand: config.mcp_command}}, worker = {tokenFile: config.token_file};
  const read = (tool, args) => measure('read', () => api(service, worker, tool, {workspace: config.workspace, ...args}));
  const many = async (addresses, fields) => {
    const rows = [];
    for (let offset = 0; offset < addresses.length; offset += 25) {
      const part = addresses.slice(offset, offset + 25);
      const batch = part.length === 1 ? new Map() : await measure('read', () =>
        readDetails(config.url, config.token_file, {workspace: config.workspace}, part, {mcpCommand: config.mcp_command, fields}));
      for (const address of part) rows.push(batch.get(address) ?? await read('joppa_objects', {address, fields}));
    }
    return rows;
  };
  persist = outcomes => {
    if (!attempt) {
      attempt = {started_at: new Date().toISOString()};
      (state.ac_completion ??= []).push(attempt);
    }
    attempt.outcomes = outcomes;
    save(path.join(root, 'lander.json'), state);
  };
    const outcomes = await completeACs(config, input, state, result, {read, many,
      write: request => measure('write', () => mutateTasks({config: service, joppaWorker: worker}, request)), persist});
    for (const outcome of outcomes) console.log('AC completion: ' + outcome.address + ' ' + outcome.status + (outcome.reason ? ': ' + outcome.reason : ''));
    if (code === 'BLOCKED' && result.status === 'blocked' && result.reason_code === 'TASK_REJECTED' &&
      result.claim_released === true && !result.needs_recovery && state.pending === 'TASK_REJECTED' &&
      Array.isArray(state.accepted) && state.accepted.length === 0 && !state.landed) code = 'TASK_REJECTED';
    const items = input.items || (input.selected ? [input.selected] : []);
    const accepted = new Set(state.accepted?.map(item => item.address));
    const deferred = new Set((state.deferred || []).filter(item => item.reason === 'MIGRATION_BATCH_LIMIT').map(item => item.address));
    if (code === 'BLOCKED' && result.status === 'blocked' && result.reason_code === 'PARTIAL_LANDING' &&
      result.claim_released === true && !result.needs_recovery && !state.pending &&
      /^[a-f0-9]{40}([a-f0-9]{24})?$/.test(state.landed || '') && accepted.size > 0 && accepted.size < items.length &&
      [...accepted].every(address => items.some(item => item.address === address)) &&
      items.every(item => accepted.has(item.address) || state.failed?.[item.address] || deferred.has(item.address))) code = 'PARTIAL_LANDING';
  } catch (error) {
    console.error('AC completion deferred: ' + error.message);
    try { persist([...(attempt?.outcomes ?? []), {status: 'deferred', reason: error.message}]); }
    catch (persistError) { console.error('AC completion state unavailable: ' + persistError.message); }
  } finally {
    if (timings.read) console.log('AC completion timing ' + JSON.stringify(timings));
    console.log(`<signal:${code}>Preserve the confirmed Task publication result.</signal:${code}>`);
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 2; }).finally(closeJoppaClients);
}
