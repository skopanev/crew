import {read as readJson, save} from '../lane-launcher/runtime.mjs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {passingTests} from './acceptance.mjs';
import {doneTaskStage, nodeAssignee, nodePages, saveNode} from '../lane-launcher/joppa-nodes.mjs';
import {api, batchRequest, mutateTasks} from '../lane-launcher/joppa-common.mjs';
import {closeJoppaClients, readDetails} from '../lane-launcher/joppa-api.mjs';

const need = (ok, message) => { if (!ok) throw new Error(message); };
const data = node => node?.document?.data ?? {};
const present = node => node.historical === false && node.document?.present === true;
const tone = node => node.status?.tone ?? node.status;
const text = value => typeof value === 'string' && Boolean(value.trim());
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
  const sourceFields = Object.entries(config._completionTypes[ac.kind]?.references ?? {})
    .filter(([, reference]) => config._completionTypes[reference.target]?.source === true);
  if (sourceFields.some(([field, reference]) => reference.multiple
    ? !Array.isArray(data(ac)[field]) || data(ac)[field].length === 0 : !data(ac)[field])) {
    return {ac, ready: false, reason: 'The AC has no linked Source'};
  }
}

// Each phase reads a fresh list and then verifies each child against that list.
// Only containment has one parent per child. A relation uses a single AC.
async function inspect(config, policy, addresses, read, many) {
  const criteria = addresses.length === 1 ? [await read('joppa_objects', {address: addresses[0]})] : await many(addresses);
  const values = new Map(criteria.map(ac => [ac.address, ac]));
  need(values.size === addresses.length && addresses.every(address => values.has(address)), 'AC response is incomplete');
  const skipped = new Map(criteria.map(ac => [ac.address, unavailable(config, policy, ac)]));
  const active = addresses.filter(address => !skipped.get(address));
  const rows = [];
  if (active.length) {
    const query = policy.relation === 'parent' ? {parent: active.length === 1 ? active[0] : active, depth: 1}
      : {relations_of: active[0], direction: 'incoming', relation: policy.relation};
    for await (const page of nodePages(read, {...query, kind: [...policy.task_kinds, ...policy.test_kinds],
      status: ['red', 'yellow', 'orange', 'blue', 'green'], fields: ['revision', 'parent']})) rows.push(...page.items);
  }
  const owner = row => policy.relation === 'parent' ? row.parent : active[0];
  need(rows.every(row => active.includes(owner(row))), 'Unexpected AC child parent');
  const childrenRead = rows.length ? await many(rows.map(row => row.address)) : [];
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
  config = {...config, _completionTypes: schema.types};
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
  const apply = async (outcome, observedAt, after) => {
    const {address} = outcome;
    let revision = outcome.revision;
    const reopen = async ac => {
      need(ac.current_revision === revision && data(ac).stage === policy.done_stage,
        'AC changed after completion; preserve the current owner update');
      const rollback = batchRequest({workspace: config.workspace}, [saveNode(ac,
        {stage: outcome.previous_stage}, 'AC completion inputs changed. Restore the previous stage.')]);
      outcome.rollback = rollback; persist(outcomes);
      await write(rollback);
      outcome.status = 'reopened';
      outcome.needs_recovery = false;
    };
    try {
      if (outcome.rollback) {
        await write(outcome.rollback);
        Object.assign(outcome, {status: 'reopened', needs_recovery: false}); return;
      }
      const observed = await observedAt(address);
      if (after) {
        if (observed.ac.current_revision !== revision || data(observed.ac).stage !== policy.done_stage) {
          Object.assign(outcome, {status: 'owner_changed', needs_recovery: false,
            reason: 'AC changed after completion; preserve the current owner update'}); return;
        }
        if (observed.ready) { Object.assign(outcome, {status: 'done', needs_recovery: false}); return; }
        await reopen(observed.ac);
        outcome.reason = observed.reason;
        return;
      }
      if (outcome.request && !['to_implement', policy.done_stage].includes(data(observed.ac).stage)) {
        Object.assign(outcome, {status: 'owner_changed', needs_recovery: false, reason: 'AC is not in implementation'}); return;
      }
      if (outcome.request && data(observed.ac).stage === policy.done_stage && observed.ready) {
        Object.assign(outcome, {status: 'already_done', needs_recovery: false, revision: observed.ac.current_revision,
          reason: observed.reason}); return;
      }
      const before = outcome.request ? null : observed;
      if (before && revisions.has(address) && (!Number.isSafeInteger(revisions.get(address)) ||
          before.ac.current_revision !== revisions.get(address))) {
        Object.assign(outcome, {status:'waiting', reason:'AC changed after the completion scan'}); return;
      }
      if (before && (!before.ready || data(before.ac).stage !== 'to_implement')) {
        Object.assign(outcome, {status: before.ready ? 'already_done' : 'waiting', reason: before.reason}); return;
      }
      const reason = 'Every current Task is done and every current Test has a recorded passing result.';
      const guards = before?.children.map(node => ({op: 'save_object', kind: node.kind,
        id: node.address.slice(node.address.indexOf(':') + 1), revision: node.current_revision, reason}));
      if (!outcome.request) outcome.request = batchRequest({workspace: config.workspace},
        [...guards, saveNode(before.ac, {stage: policy.done_stage}, reason)]);
      Object.assign(outcome, {previous_stage: outcome.previous_stage ?? data(before?.ac).stage,
        status: 'unresolved', needs_recovery: true}); persist(outcomes);
      const reply = await write(outcome.request);
      outcome.revision = revision = reply.results.at(-1).object.revision;
      return true;
    } catch (error) {
      outcome.reason = error.message;
      if (revision && outcome.status !== 'reopened' && !outcome.rollback) {
        try { await reopen(await read('joppa_objects', {address})); }
        catch (rollbackError) { outcome.reason += '; ' + rollbackError.message; }
      }
    }
    finally { persist(outcomes); }
  };
  // Replay durable requests alone. Independent parents share reads but keep separate writes and receipts.
  const queue = [...groups].map(address => {
    const prior = priorOutcomes.get(address);
    return prior?.request && ['unresolved', 'deferred'].includes(prior.status) ? structuredClone(prior) : {address, status: 'deferred'};
  });
  while (queue.length) {
    let wave = [queue.shift()];
    if (policy.relation === 'parent' && !wave[0].request)
      while (wave.length < 5 && queue.length && !queue[0].request) wave.push(queue.shift());
    outcomes.push(...wave);
    for (const after of [false, true]) {
      const addresses = wave.filter(item => !item.rollback).map(item => item.address);
      let observedAt;
      try { if (addresses.length) observedAt = await inspect(config, policy, addresses, read, many); }
      catch (error) {
        observedAt = addresses.length === 1 ? () => { throw error; }
          : async address => (await inspect(config, policy, [address], read, many))(address);
      }
      const settled = await Promise.allSettled(wave.map(item => apply(item, observedAt, after)));
      const failed = settled.find(item => item.status === 'rejected');
      if (failed) throw failed.reason;
      wave = wave.filter((_, i) => settled[i].value);
      if (!wave.length) break;
    }
  }
  return outcomes;
}

async function main() {
  let code = process.env.MEDULLA_LAST_SIGNAL;
  need(['READY', 'BLOCKED'].includes(code), 'AC completion requires the original publication signal');
  let attempt, persist = () => {};
  try {
  const root = path.join(process.env.MEDULLA_RUN_DIR, 'artifacts');
  const load = name => readJson(path.join(root, name + '.json'));
  const config = readJson(process.env.PLANNING_JOPPA_CONFIG);
  const result = load('result'), state = load('lander'), input = load('input');
  const service = {joppa: {url: config.url, mcpCommand: config.mcp_command}}, worker = {tokenFile: config.token_file};
  const read = (tool, args) => api(service, worker, tool, {workspace: config.workspace, ...args});
  const many = async addresses => {
    const rows = [];
    for (let offset = 0; offset < addresses.length; offset += 25) {
      const part = addresses.slice(offset, offset + 25);
      const batch = await readDetails(config.url, config.token_file, {workspace: config.workspace}, part,
        {mcpCommand: config.mcp_command, fields: ['revision', 'parent', 'data', 'present', 'status', 'relations', 'result']});
      for (const address of part) rows.push(batch.get(address) ?? await read('joppa_objects', {address}));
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
      write: request => mutateTasks({config: service, joppaWorker: worker}, request), persist});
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
  } finally { console.log(`<signal:${code}>Preserve the confirmed Task publication result.</signal:${code}>`); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 2; }).finally(closeJoppaClients);
}
