import fs from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {read, require, text} from './common.mjs';
import {settings as batchSettings} from './flow-batch-api.mjs';
import {normalizeSlots} from './slots.mjs';

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const within = (value, names) => Object.keys(value).every(key => names.includes(key));
const boolean = value => typeof value === 'boolean';
const get = (value, key, fallback) => Object.hasOwn(value, key) ? value[key] : fallback;

export function configuration(filename, raw = null, inputIndex = null) {
  let config = raw === null ? read(filename) : JSON.parse(raw.toString());
  if ('slots' in config || 'urgent_tag' in config) config = JSON.parse(JSON.stringify(normalizeSlots(config)));
  if ('inputs' in config) {
    const profiles = config.inputs;
    const keys = ['selection', 'order', 'exclude_tags', 'exclude_children', 'children', 'references', 'related',
      'publication', 'wait_for_dependencies', 'slot', 'batch', 'symbol'];
    require(Array.isArray(profiles) && profiles.length > 0 && profiles.every(profile => object(profile) &&
      object(profile.selection) && within(profile, keys) && (!('slot' in profile) || typeof profile.slot === 'string' && profile.slot.trim())),
    'inputs needs ordered native selection profiles');
    const {inputs, ...base} = config;
    const variants = profiles.map((profile, index) => configuration(filename, JSON.stringify({...base, ...profile, input: index})));
    if (inputIndex === null) return config;
    require(Number.isSafeInteger(inputIndex) && inputIndex >= 0 && inputIndex < variants.length, 'invalid input index');
    return variants[inputIndex];
  }
  for (const key of ['workspace', 'url', 'runs_folder', 'workflow']) text(config[key], 'config.' + key);
  require(!('symbol' in config) || typeof config.symbol === 'string' && Array.from(config.symbol).length <= 8 &&
    !/[\x00-\x1f\x7f]/.test(config.symbol), 'symbol must contain at most eight printable characters');
  require(path.isAbsolute(config.workflow) && fs.statSync(config.workflow, {throwIfNoEntry: false})?.isFile(),
    'config.workflow must name an existing absolute workflow path');
  require(path.isAbsolute(config.runs_folder), 'config.runs_folder must be absolute');
  require(object(config.selection) && config.selection.kind, 'config.selection needs a native kind filter');
  require(config.mcp_command, 'configure the Joppa OAuth mcp_command');
  require(object(get(config, 'vars', {})), 'config.vars must be an object');
  const deadline = config.workflow_timeout_seconds;
  require(deadline == null || Number.isSafeInteger(deadline) && deadline > 0, 'workflow_timeout_seconds must be a positive integer');
  require(boolean(get(config, 'wait_for_dependencies', false)), 'config.wait_for_dependencies must be boolean');
  require(Array.isArray(get(config, 'exclude_tags', [])) && (config.exclude_tags ?? []).every(tag => typeof tag === 'string' && tag.trim()),
    'exclude_tags must be a list of nonempty tags');
  for (const filter of config.exclude_children == null ? [] : [config.exclude_children].flat()) {
    require(object(filter), 'exclude_children needs native child filters');
    if ('except_pending_tag' in filter) {
      require(within(filter, ['kind', 'data', 'except_pending_tag']), 'A child exception supports kind and data filters');
      const tag = filter.except_pending_tag;
      require(typeof tag === 'string' && tag.length > 0 && tag.trim() === tag,
        'exclude_children.except_pending_tag needs a nonempty tag without surrounding spaces');
    }
  }
  for (const name of Object.keys(config.vars ?? {})) {
    require(/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && name !== 'AGY_PROFILE_HOME' &&
      !['PLANNING_', 'CREW_FLOW_', 'MEDULLA_'].some(prefix => name.startsWith(prefix)), 'reserved workflow variable: ' + name);
  }
  const publication = config.publication;
  require(object(publication), 'config.publication is required');
  const output = text(publication.file, 'publication.file');
  require(path.basename(output) === output && output.endsWith('.json'), 'publication.file must be a JSON basename');
  require(!['claim.json', 'input.json', 'publication.json', 'release.json', 'result.json', 'joppa-snapshot.json'].includes(output),
    'publication.file names a reserved run artifact');
  for (const key of ['allowed_operations', 'create_kinds', 'update_kinds']) require(Array.isArray(get(publication, key, [])) &&
    (publication[key] ?? []).every(value => typeof value === 'string' && value), 'publication.' + key + ' must be a string list');
  require((publication.allowed_operations ?? []).every(op => ['save_object', 'archive_object', 'note'].includes(op)),
    'publication contains an unsupported scoped operation');
  const structure = publication.structure;
  if (structure != null) {
    require(object(structure) && within(structure, ['create', 'move', 'note_created']), 'publication.structure has unsupported permissions');
    for (const [operation, permitted] of [['create', publication.create_kinds ?? []], ['move', publication.update_kinds ?? []]]) {
      const kinds = structure[operation] ?? {};
      require(object(kinds) && Object.entries(kinds).every(([kind, scopes]) => permitted.includes(kind) &&
        Array.isArray(scopes) && scopes.length > 0 && scopes.every(scope => ['context_parent', 'fresh_parent', 'created'].includes(scope))),
      'structural permissions need permitted kinds and parent scopes');
    }
    require(boolean(get(structure, 'note_created', false)) && (!structure.note_created || publication.allowed_operations?.includes('note')),
      'structural notes need note permission');
  }
  require(Array.isArray(get(config, 'references', [])) && (config.references ?? []).every(item => typeof item === 'string' && item),
    'references must be field names');
  batchSettings(config);
  const related = config.related;
  if (related != null) {
    require(object(related) && within(related, ['limit', 'parent', 'incoming']) && Number.isSafeInteger(related.limit) &&
      related.limit >= 1 && related.limit < 100 && object(related.parent) && related.parent.kind, 'related needs a parent kind and limit 1..99');
    require(!config.batch, 'related context does not support batches');
    require(within(related.parent, ['kind', 'exclude_tags', 'children', 'references']), 'unsupported related parent query');
    const incoming = related.incoming;
    require(incoming == null || object(incoming) && Object.keys(incoming).length === 2 && within(incoming, ['kind', 'relation']) &&
      incoming.kind && typeof incoming.relation === 'string' && incoming.relation, 'invalid incoming query');
  }
  const permission = get(publication, 'related_updates', {});
  require(object(permission) && within(permission, ['parent', 'incoming']) && (!('parent' in permission) ||
    [['stage'], ['stage', 'returns'], ['stage', 'returns', 'tags']].some(value => isDeepStrictEqual(value, permission.parent))) &&
    (!('incoming' in permission) || permission.incoming === 'remove_selected_edge') && (!Object.keys(permission).length || related != null),
  'invalid related write permissions');
  require(boolean(get(config, 'repeat', false)), 'config.repeat must be boolean');
  require(['always', 'on_revision', 'never'].includes(get(config, 'retry', 'on_revision')), 'config.retry must be always, on_revision or never');
  require(config.failure_notes === undefined || boolean(config.failure_notes), 'config.failure_notes must be boolean');
  const failure = config.failure_escalation;
  if (object(failure) && 'counter' in failure) require(Object.keys(failure).length === 3 && within(failure, ['after', 'tag', 'counter']) &&
    Number.isSafeInteger(failure.after) && failure.after > 0 && typeof failure.counter === 'string' &&
    /^[A-Za-z_][A-Za-z0-9_]*$/.test(failure.counter) && !['stage', 'tags', 'assignee'].includes(failure.counter) &&
    config.exclude_tags?.includes(failure.tag), 'failure_escalation needs a counter, a positive after and an excluded tag');
  return config;
}
