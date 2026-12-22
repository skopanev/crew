import {guardParents, landerStops, changedStop} from './ac-stop.mjs';
import path from 'node:path';
import fs from 'node:fs';
import {finishRemaining} from '../lander/batch-continuation.mjs';
import {isDeepStrictEqual} from 'node:util';
import {read, require, write} from './common.mjs';
import {objectRead} from './context-reads.mjs';
import * as claims from './planning-claims.mjs';
import * as context from './flow-context.mjs';
import {mutate, savedRevision} from './publication.mjs';
import {members} from './flow-batch-api.mjs';
import {authorize} from './structure-permissions.mjs';
import {Joppa} from './mcp.mjs';

export {savedRevision};
export {fail} from './flow-failure.mjs';
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const within = (value, names) => Object.keys(value).every(key => names.includes(key));

export async function structurePermissions(config, assignment, rows, api = null) {
  const fields = ['revision', 'parent', 'present', 'data.assignee', 'data.tags'];
  if (!api) {
    const client = new Joppa(config.url, config.token_file, config.mcp_command);
    return authorize({config, assignment, rows}, address => objectRead(client, config.workspace, address, {fields}));
  }
  const owned = new Set(members(assignment).map(item => item.address));
  const pending = rows.filter(row => typeof row?.command?.parent === 'string' && !owned.has(row.command.parent)).map(row => row.command.parent);
  if (pending.length) {
    pending.push(...[config.selection.parent].flat().filter(name => typeof name === 'string' && name !== '*' && !name.includes(':')));
    const parent = assignment.selected.document.parent;
    if (parent && config.urgent_tag && assignment.selected.document.data.tags?.includes(config.urgent_tag)) pending.push(parent);
  }
  const fresh = new Map();
  while (pending.length) {
    const address = pending.pop();
    if (fresh.has(address)) continue;
    require(fresh.size < 256, 'The structural parent path exceeds 256 objects');
    const node = await objectRead(api, config.workspace, address, {fields});
    fresh.set(address, node); fresh.set(node.address, node);
    if (node.document.parent && !fresh.has(node.document.parent)) pending.push(node.document.parent);
  }
  return authorize({config, assignment, rows}, address => {
    require(fresh.has(address), 'The host did not capture the structural parent: ' + address);
    return fresh.get(address);
  });
}

export async function operations(config, assignment, claim, value, api = null) {
  const policy = config.publication;
  require(object(value) && within(value, ['operations', 'outcome']), 'invalid flow publication envelope');
  const rows = value.operations;
  require(Array.isArray(rows) && rows.length <= 100, 'flow output exceeds the native operation limit');
  const permissions = policy.structure ? await structurePermissions(config, assignment, rows, api) : {};
  const selected = assignment.selected, items = Object.fromEntries(members(assignment).map(item => [item.address, item]));
  const relatedContext = assignment.context ?? {}, parent = relatedContext.parent?.address;
  const related = Object.fromEntries([...(parent ? [relatedContext.parent] : []), ...(relatedContext.incoming ?? [])].map(item => [item.address, item]));
  require(!Object.values(related).some(item => item.document.data.assignee), 'related node is held');
  const editable = {...Object.fromEntries([...Object.values(items), ...assignment.children].map(item => [item.address, item])), ...related};
  const owned = claims.claimedRevisions(claim);
  require(isDeepStrictEqual(new Set(Object.keys(owned)), new Set(Object.keys(items))), 'claim does not match the configured batch');
  const revisions = {...Object.fromEntries(Object.entries(editable).map(([key, item]) => [key, item.current_revision])), ...owned};
  const result = [], parentUpdates = [], rootCreates = [], refs = new Set(), modified = new Set(), updates = {}, archived = new Set();
  const releaseRefs = Object.fromEntries(Object.keys(items).map((address, index) => [address, 'flow_release' + (index ? '_' + index : '')]));
  for (const [index, row] of structuredClone(rows).entries()) {
    require(object(row) && within(row, ['ref', 'command']), 'invalid native operation envelope');
    const command = row.command, ref = row.ref;
    require(object(command) && policy.allowed_operations?.includes(command.op), 'operation is outside config.publication.allowed_operations');
    require(ref == null || typeof ref === 'string' && ref.length > 0 && !refs.has(ref) && !ref.startsWith('flow_release'),
      'duplicate or reserved publication ref');
    if (ref) refs.add(ref);
    const op = command.op;
    let rootCreate = false, address;
    if (op === 'save_object' && command.revision === 0) {
      require(policy.create_kinds?.includes(command.kind) && !Object.hasOwn(command, 'id'),
        'creation kind or explicit id is outside the publication policy');
      rootCreate = Object.hasOwn(command, 'parent') && command.parent === null && assignment.schema.types[command.kind]?.root === true;
      require(rootCreate || permissions.creates?.includes(index) || typeof command.parent === 'string' && Object.hasOwn(items, command.parent),
        'new objects need a claimed parent or an explicitly permitted schema root');
    } else if (!(op === 'note' && permissions.notes?.includes(index))) {
      address = (op === 'note' ? command.target : command.ac || command.target) || command.kind + ':' + command.id;
      const permission = policy.related_updates ?? {};
      if (Object.hasOwn(related, address) && !(op === 'note' && address === parent && modified.has(address) && permission.parent?.includes('stage'))) {
        require(op === 'save_object' && within(command, ['op', 'kind', 'id', 'revision', 'data', 'relations', 'reason']), 'related update must be a scoped save');
        if (address === parent) context.validateParentUpdate(config, assignment, related[address], command);
        else {
          require(permission.incoming === 'remove_selected_edge' && !Object.keys(command.data ?? {}).length && rows.some(row =>
            row.command.op === 'archive_object' && claims.addressOf(row.command) === selected.address),
          'consumer edge removal requires the selected archive');
          const key = config.related.incoming.relation, group = structuredClone(related[address].relations[key]);
          group.edges = group.edges.filter(edge => edge.to !== selected.address);
          require(isDeepStrictEqual(command.relations, {[key]: group}), 'consumer update must preserve relation metadata and other edges');
        }
      }
      require(Object.hasOwn(editable, address) && policy.update_kinds?.includes(editable[address].kind),
        'update is outside the configured claimed objects and direct children');
      if (op !== 'note') {
        require(!modified.has(address) || op === 'archive_object' && Object.hasOwn(owned, address) &&
          Object.hasOwn(updates, address) && !archived.has(address), 'one guarded save followed by one archive is permitted for a claimed object');
        require(command.revision === revisions[address], 'operation has a stale revision: ' + address);
        modified.add(address);
        if (op === 'archive_object') archived.add(address);
      } else require(modified.has(address) || Object.hasOwn(owned, address) || rows.some(row => row.command.op === 'archive_object' &&
        row.command.target === address && row.command.revision === revisions[address]), 'note needs a guarded update or archive in the same batch');
    }
    require(!['workspace', 'request_id', 'clean'].some(key => Object.hasOwn(command, key)), 'flow command overrides a host field');
    require(!Object.hasOwn(command, 'parent') || command.revision === 0 &&
      (rootCreate || permissions.creates?.includes(index) || Object.hasOwn(items, command.parent)) || permissions.moves?.includes(index),
    'flow cannot move existing objects');
    require(!Object.hasOwn(command.data ?? {}, 'assignee'), 'flow cannot change an execution claim');
    if (op === 'save_object' && command.revision !== 0 && address === parent) { parentUpdates.push(row); continue; }
    if (op !== 'note' && command.revision !== 0 && Object.hasOwn(owned, address)) {
      require(ref == null, 'a claimed-object change uses the host release ref');
      if (op === 'save_object') { updates[address] = command; continue; }
      command.revision = {$ref: releaseRefs[address] + '/saved_revision'};
    }
    const early = policy.structure ? permissions.early.includes(index) : rootCreate;
    (early ? rootCreates : result).push(row);
  }
  const releases = Object.entries(items).map(([address, item]) => {
    const command = updates[address] ?? claims.saveCommand({...item, current_revision: owned[address]}, null,
      'Publish the configured workflow result and release its claim.');
    command.data = {...command.data, assignee: null};
    return {ref: releaseRefs[address], command};
  });
  require(parentUpdates.length + rootCreates.length + releases.length + result.length <= 100, 'publication and claim releases exceed one native batch');
  return [...parentUpdates, ...rootCreates, ...releases, ...result];
}

export async function publish(api, config, target) {
  return publishBatch(api, config, target, null);
}

async function publishBatch(api, config, target, rejected) {
  const assignment = context.readAssignment(target, config), claim = read(path.join(target, 'claim.json'));
  const guards = new Map(), items = members(assignment);
  let excluded = false;
  if (await context.verify(api, config, assignment, claim, () => {
    excluded = true;
    write(path.join(target, 'parent-hold.json'), {run: claims.runId(target), tasks: items.map(item => item.address)});
  }, guards)) {
    context.writeAssignment(target, config, assignment); context.writeSnapshot(target, config, assignment);
  }
  let output = context.landerExchange(config) ? context.readLanderExchange(target, config).output : read(path.join(target, config.publication.file));
  require(object(output), 'Lander exchange has no publication output');
  if (excluded) {
    const {confirmedLanding} = await import('../lander/confirmed-landing.mjs');
    output = confirmedLanding(config, target, members(assignment), assignment.schema, output);
  }
  const outcome = output.outcome ?? {status: 'published'};
  require(object(outcome) && within(outcome, ['status', 'reason', 'reason_code']) && ['published', 'blocked'].includes(outcome.status) &&
    Object.values(outcome).every(value => typeof value === 'string'), 'invalid flow outcome');
  let batch = await operations(config, assignment, claim, output, api);
  if (excluded) {
    // Drop implicit releases for siblings absent from the confirmed landing.
    const landed = new Set(output.operations.map(row => claims.addressOf(row.command)));
    batch = batch.filter(row => landed.has(claims.addressOf(row.command)));
  } else {
    const releases = batch.filter(row => row.ref?.startsWith('flow_release'));
    batch.push(...await landerStops(api, config, items, releases, claims.runId(target)));
    guardParents(batch, guards);
  }
  require(batch.length <= 100, 'AC guards and Task releases need one native batch');
  const receipt = path.join(target, 'publication.json');
  let result;
  try {
    result = await mutate(api, receipt, 'joppa_batch', {workspace: config.workspace, operations: batch}, {rejected});
  } catch (error) {
    if (rejected || excluded || !await changedStop(api, config, batch, error)) throw error;
    return publishBatch(api, config, target, read(receipt));
  }
  require((result.results ?? []).length === batch.length, 'publication response is incomplete; inspect its receipt');
  const indices = batch.flatMap((row, index) => row.ref?.startsWith('flow_release') ? [index] : []);
  const revisions = Object.fromEntries(indices.map(index =>
    [claims.addressOf(batch[index].command), savedRevision(result, batch[index].command, index)]));
  const held = items.some(item => !Object.hasOwn(revisions, item.address));
  const stateFile = path.join(target, 'lander.json');
  if (!excluded && config.repositories && config.vars?.WORKTREE_ROOT && fs.existsSync(stateFile)) {
    const state = read(stateFile);
    if (state.continuation) {
      const confirmed = output.operations.filter(({command}) => {
        const address = claims.addressOf(command);
        return state.failed?.[address] && Object.hasOwn(revisions, address);
      });
      finishRemaining(config, state, new Set(), confirmed);
    }
  }
  write(path.join(target, 'result.json'), {...outcome, selected_revision: revisions[assignment.selected.address],
    item_revisions: revisions, claim_released: !held, acceptance_verified: false,
    ...(held ? {status: 'blocked', needs_recovery: true} : {})});
}
