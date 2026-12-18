import {HOLDER_FIELDS} from '../lane-launcher/joppa-detail.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {read, require, write} from './common.mjs';
import {objectRead} from './context-reads.mjs';
import {objects, children, relatedContext} from './flow-reads.mjs';
import {members} from './flow-batch-api.mjs';
import {owned, claimedRevisions} from './planning-claims.mjs';
import {schemaLosses as compareSchema} from './schema-change.mjs';

export {objectRead} from './context-reads.mjs';
export {objects, children, relatedContext, pages, objectPages, contains} from './flow-reads.mjs';
export {load, matchesData, selectedMatches, selectionRows, selectionUnits} from './flow-selection.mjs';
export const savesContextFiles = config => !(config.repositories && config.vars?.WORKTREE_ROOT && !config.context);

export function landerExchange(config) {
  if (!config.vars?.LANDER_FLOW_HOST) return false;
  require(!savesContextFiles(config) && config.publication.file === 'exchange.json', 'The Lander host needs exchange.json and no agent context');
  return true;
}

export function readLanderExchange(target, config) {
  const value = read(path.join(target, 'exchange.json')), assignment = value.assignment;
  require(value && value.kind === 'lander_batch' && value.version === 1, 'Invalid Lander exchange');
  require(assignment && assignment.workspace === config.workspace && assignment.selected, 'Invalid Lander assignment');
  require(Object.hasOwn(assignment, 'skip_reason') || assignment.schema &&
    (!Object.hasOwn(assignment, 'items') || Array.isArray(assignment.items) && assignment.items.length > 0), 'Invalid Lander batch');
  return value;
}

export const readAssignment = (target, config) => landerExchange(config)
  ? readLanderExchange(target, config).assignment : read(path.join(target, 'input.json'));

export function writeAssignment(target, config, assignment) {
  if (!landerExchange(config)) { write(path.join(target, 'input.json'), assignment); return; }
  const filename = path.join(target, 'exchange.json');
  const value = fs.existsSync(filename) ? readLanderExchange(target, config) : {kind: 'lander_batch', version: 1};
  write(filename, {...value, assignment});
}

export function writeSnapshot(target, config, assignment) {
  if (savesContextFiles(config)) write(path.join(target, 'joppa-snapshot.json'), {schema: assignment.schema, objects: objects(assignment)});
}

export function validateParentUpdate(config, assignment, parent, command) {
  const fields = config.publication.related_updates?.parent, update = command.data ?? {};
  require([['stage'], ['stage', 'returns'], ['stage', 'returns', 'tags']].some(value => isDeepStrictEqual(fields, value)) &&
    Object.hasOwn(update, 'stage') && Object.keys(update).every(key => fields.includes(key)) &&
    typeof update.stage === 'string' && update.stage.length > 0 && !Object.keys(command.relations ?? {}).length,
  'parent update exceeds the configured fields');
  if (Object.hasOwn(update, 'returns')) {
    const types = assignment.schema.types, field = types[parent.kind].fields?.returns ?? {}, previous = parent.document.data.returns ?? 0;
    require(types[assignment.selected.kind].role === 'task' && types[parent.kind].role === 'ac' && field.type === 'number' &&
      (field.from ?? 'own') === 'own' && Number.isSafeInteger(previous) && previous >= 0 &&
      Number.isSafeInteger(update.returns) && update.returns === previous + 1, 'parent returns permits one guarded increment only');
  }
  if (Object.hasOwn(update, 'tags')) {
    const vars = config.vars ?? {}, limit = String(vars.TASKER_RETURN_LIMIT ?? ''), tag = vars.STUCK_TAG;
    const tags = parent.document.data.tags ?? [], field = assignment.schema.types[parent.kind].fields?.tags ?? {};
    require(Object.hasOwn(update, 'returns') && /^\d+$/.test(limit) && Number(limit) > 0 && update.returns >= Number(limit) &&
      typeof tag === 'string' && tag.length > 0 && tag.trim() === tag && Array.isArray(tags) && tags.every(value => typeof value === 'string') &&
      field.type === 'list' && (field.from ?? 'own') === 'own' && isDeepStrictEqual(update.tags, tags.includes(tag) ? tags : [...tags, tag]),
    'parent tags permits the configured stuck addition at the return limit only');
  }
}

export function schemaLosses(config, assignment, schema) {
  const kindsOf = value => Array.isArray(value) ? value.flatMap(kindsOf) : typeof value?.kind === 'string' ? [value.kind] : [];
  const publication = config.publication ?? {}, related = config.related ?? {}, completion = config.ac_completion ?? {};
  const extraKinds = [...(publication.create_kinds ?? []), ...(publication.update_kinds ?? []),
    ...[related.parent?.kind ?? []].flat(), ...kindsOf(config.exclude_children), ...kindsOf(config.children),
    ...kindsOf(related.children), ...kindsOf(related.incoming), ...kindsOf(completion),
    ...(completion.task_kinds ?? []), ...(completion.test_kinds ?? [])];
  return compareSchema(assignment.schema, schema, Object.values(objects(assignment)), extraKinds);
}

export async function verify(api, config, assignment, claim) {
  const checked = new Map();
  await owned(api, config.workspace, claim, checked);
  const expected = claimedRevisions(claim);
  for (const [address, before] of Object.entries(objects(assignment))) {
    const revision = checked.get(address) ??
      (await objectRead(api, config.workspace, address, {fields: HOLDER_FIELDS})).current_revision;
    require(revision === (expected[address] ?? before.current_revision), 'flow input changed: ' + address);
  }
  const schema = (await api.call('joppa_tree', {workspace: config.workspace})).schema;
  const changed = !isDeepStrictEqual(schema, assignment.schema), lost = changed ? schemaLosses(config, assignment, schema) : [];
  require(!lost.length, 'workspace schema changed during the flow. Lost or tightened: ' + lost.join(', '));
  assignment.schema = schema;
  if (config.exclude_children != null) {
    for (const item of members(assignment)) require(!(await children(api, config, item, config.exclude_children, {excluding: true})).length,
      'excluded children appeared during the flow');
  }
  if (config.children) {
    const current = await children(api, config, assignment.selected, config.children, {identityOnly: true});
    const identities = rows => rows.map(item => [item.address, item.current_revision]);
    require(isDeepStrictEqual(identities(current), identities(assignment.children)), 'configured children changed during the flow');
  }
  if (config.related) {
    const current = await relatedContext(api, config, assignment.selected, schema, {identityOnly: true});
    require(isDeepStrictEqual(new Set(Object.keys(objects({...assignment, context: current}))), new Set(Object.keys(objects(assignment)))),
      'related membership changed');
    require(isDeepStrictEqual(new Set(current.incoming.map(item => item.address)),
      new Set(assignment.context.incoming.map(item => item.address))), 'incoming membership changed');
  }
  return changed;
}
