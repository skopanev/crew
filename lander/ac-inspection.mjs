import {passingTests} from './acceptance.mjs';
import {doneTaskStage, nodeAssignee, nodePages} from '../lane-launcher/joppa-nodes.mjs';

export const need = (ok, message) => { if (!ok) throw new Error(message); };
export const data = node => node?.document?.data ?? {};
const present = node => node.historical === false && node.document?.present === true;
const tone = node => node.status?.tone ?? node.status;
const text = value => typeof value === 'string' && Boolean(value.trim());
export const commonFields = ['revision', 'present', 'status', 'data.stage', 'data.assignee'];
export const parents = (node, relation) => relation === 'parent' ? [node.document?.parent].filter(Boolean)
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
export async function inspect(config, policy, addresses, read, many) {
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
