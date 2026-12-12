import fs from 'node:fs';
import path from 'node:path';
import {withFileLock} from './file-lock.mjs';
import {read, require, text} from './common.mjs';
import {Rejected} from './mcp.mjs';
import {completeDetail} from '../lane-launcher/joppa-api.mjs';
import {source, snapshotSource, selectedCriteria, unchanged} from './context-snapshot.mjs';

export async function objectRead(api, workspace, address, {optional = false, fields} = {}) {
  const args = {workspace, address, ...(fields?.length ? {fields} : {})};
  let result;
  try {
    result = await api.call('joppa_objects', args);
    if (!result.archived) result = await completeDetail(args, result, next => api.call('joppa_objects', next));
  } catch (error) {
    if (!(error instanceof Rejected || error.rejected) || !error.message.includes(`archived object ${address}:`)) throw error;
    result = {archived: true};
  }
  if (result.archived || result.document?.present === false) {
    require(optional, `Joppa context changed: ${address}`);
    return null;
  }
  require(result.document?.present === true, `object is absent: ${address}`);
  require(result.historical === false, `current object required: ${address}`);
  return result;
}

export const remoteKey = (workspace, address) => '@' + workspace + '/' + address;

export async function remoteObject(api, remote, workspace, address) {
  remote.schemas ??= {};
  remote.objects ??= {};
  const key = remoteKey(workspace, address);
  remote.schemas[workspace] ??= (await api.call('joppa_tree', {workspace})).schema;
  if (!remote.objects[key]) {
    const value = await objectRead(api, workspace, address);
    require(value.address === address, 'remote read returned a different object');
    require((value.workspace_key ?? workspace) === workspace, 'remote read returned a different workspace');
    require(Object.hasOwn(remote.schemas[workspace].types, value.kind), 'remote object type is absent from its schema');
    remote.objects[key] = {...source(value), workspace};
  }
  return remote.objects[key];
}

export async function readRemoteLinks(api, remote, object) {
  for (const link of object.remote_links ?? []) {
    if (link.status?.access === true && link.status.present === true) await remoteObject(api, remote, link.workspace, link.target);
  }
}

export const remoteSnapshot = remote => ({schemas: remote.schemas, objects: Object.fromEntries(
  Object.entries(remote.objects).map(([key, value]) => [key,
    {...snapshotSource(value, remote.schemas[value.workspace].types, []), workspace: value.workspace}]))});

export async function verifyRemote(api, remote, expected) {
  const current = {};
  for (const value of Object.values(expected.objects)) await remoteObject(api, current, value.workspace, value.address);
  unchanged(expected, remoteSnapshot(current));
  remote.schemas = {...remote.schemas, ...current.schemas};
  remote.objects = {...remote.objects, ...current.objects};
}

export async function captureObject(target, workspace, object, api = null) {
  const filename = path.join(target, 'joppa-snapshot.json');
  return withFileLock(filename, async descriptor => {
    const snapshot = JSON.parse(fs.readFileSync(descriptor, 'utf8')), assignment = read(path.join(target, 'input.json'));
    require(object.document?.present === true && object.historical === false, 'reader requires a full current object');
    const address = text(object.address, 'object.address');
    let scope = snapshot, key = address, types = snapshot.schema.types;
    workspace = object.workspace_key || workspace;
    if (![assignment.workspace, assignment.joppa.workspace_key].includes(workspace)) {
      require(api !== null, 'remote capture needs the authenticated reader');
      scope = snapshot.remote ??= {schemas: {}, objects: {}};
      scope.schemas[workspace] ??= (await api.call('joppa_tree', {workspace})).schema;
      types = scope.schemas[workspace].types;
      key = remoteKey(workspace, address);
    }
    require(Object.hasOwn(types, object.kind), 'object schema changed during planning');
    const current = snapshotSource(object, types, scope !== snapshot ? [] : selectedCriteria(assignment).map(item => item.id));
    if (scope !== snapshot) current.workspace = workspace;
    if (Object.hasOwn(scope.objects, key)) { unchanged(scope.objects[key], current); return; }
    scope.objects[key] = current;
    const bytes = Buffer.from(JSON.stringify(snapshot, null, 2) + '\n');
    let offset = 0;
    while (offset < bytes.length) offset += fs.writeSync(descriptor, bytes, offset, bytes.length - offset, offset);
    fs.ftruncateSync(descriptor, bytes.length);
    fs.fsyncSync(descriptor);
  });
}

export async function refreshReads(api, config, assignment, snapshot, original) {
  for (const address of Object.keys(original.objects)) {
    if (!Object.hasOwn(snapshot.objects, address)) {
      const object = await objectRead(api, config.workspace, address);
      assignment.joppa.objects[address] = source(object);
      snapshot.objects[address] = snapshotSource(object, snapshot.schema.types, selectedCriteria(assignment).map(item => item.id));
    }
  }
  if (original.remote) {
    const remote = assignment.joppa.remote ??= {};
    await verifyRemote(api, remote, original.remote);
    snapshot.remote = remoteSnapshot(remote);
  }
  unchanged(original, snapshot);
}

export async function readAssignment(api, config, target) {
  const assignment = read(path.join(target, 'input.json')), snapshot = read(path.join(target, 'joppa-snapshot.json'));
  for (const [address, expected] of Object.entries(snapshot.objects)) {
    if (!Object.hasOwn(assignment.joppa.objects, address)) {
      const object = await objectRead(api, config.workspace, address);
      unchanged(expected, snapshotSource(object, snapshot.schema.types, selectedCriteria(assignment).map(item => item.id)));
      assignment.joppa.objects[address] = source(object);
    }
  }
  if (snapshot.remote) await verifyRemote(api, assignment.joppa.remote ??= {}, snapshot.remote);
  return assignment;
}
