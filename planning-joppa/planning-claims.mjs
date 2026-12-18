import {HOLDER_FIELDS} from '../lane-launcher/joppa-detail.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {read, require, resolvePath, write} from './common.mjs';
import {objectRead} from './context-reads.mjs';
import {objectPages} from './flow-reads.mjs';
import {field} from './flow-batch-api.mjs';
import {mutate} from './publication.mjs';

export const PREFIX = 'crew-planning:', MAX_BATCH = 100, RELEASE_OPERATIONS = 2, MAX_CLAIMED_CRITERIA = 50;
export const KEEP = Symbol('keep');
export class ClaimRefused extends Error {
  constructor(address) { super(`Requirement already has an active planning run on ${address}`); this.address = address; }
}
export const runId = target => path.basename(path.dirname(resolvePath(target)));
export const marker = target => `${PREFIX}${os.hostname()}:${runId(target)}`;
export const addressOf = command => command.ac || command.target || command.kind + ':' + command.id;
export const assigneeOf = object => {
  const assignee = (object.document ?? object).data?.assignee;
  return assignee === '' ? null : assignee ?? null;
};

export function saveCommand(object, assignee, reason, stage = KEEP) {
  const data = {};
  if (assignee !== KEEP) data.assignee = assignee || null;
  if (stage !== KEEP) data.stage = stage;
  return {op: 'save_object', kind: object.kind, id: object.address.slice(object.address.indexOf(':') + 1),
    revision: object.current_revision, data, reason};
}

export function note(target, notes) {
  const suffix = createHash('sha256').update(target).digest('hex').slice(0, 12);
  return {op: 'note', target, id: notes.id + '-' + suffix, text: notes.text};
}

export function noteProblem(notes) {
  if (!notes || typeof notes !== 'object' || Array.isArray(notes)) return 'invalid note';
  if (Object.hasOwn(notes, 'dropped')) return String(notes.dropped).slice(0, 200) || 'invalid note';
  return Object.keys(notes).length === 2 && typeof notes.id === 'string' && /^[-_.A-Za-z0-9]+$/.test(notes.id) &&
    notes.id.length <= 107 && typeof notes.text === 'string' && Array.from(notes.text).length > 0 &&
    Array.from(notes.text).length <= 1000 ? null : 'invalid note';
}

export function claimOperations(assignment, criteria, assignee) {
  require(criteria.length <= MAX_CLAIMED_CRITERIA,
    `Requirement has ${criteria.length} criteria; a failed release needs 2 operations per criterion in one batch of at most 100, so claim at most 50; no claim was sent`);
  return criteria.map(item => {
    const object = assignment.joppa.objects[item.id];
    require(object.current_revision === item.revision, `criterion changed before its claim: ${item.id}`);
    if (assigneeOf(object) !== null) throw new ClaimRefused(item.id);
    return {command: saveCommand(object, assignee, 'Take this criterion for Crew planning.')};
  });
}

export function claimed(receipt) {
  require(receipt.status === 'confirmed', 'planning claim was not confirmed');
  const args = receipt.arguments, commands = args.command ? [args.command] : args.operations.map(item => item.command);
  const results = receipt.result.results ?? [receipt.result];
  require(results.length === commands.length, 'planning claim response is incomplete; inspect claim.json');
  return Object.fromEntries(commands.map(command => {
    const assignee = command.data?.assignee;
    require(command.op === 'save_object' && typeof assignee === 'string' && assignee.startsWith(PREFIX),
      'planning claim receipt has no Crew planning assignee; inspect claim.json');
    return [addressOf(command), [assignee, command]];
  }));
}

export function claimedRevisions(receipt) {
  const results = receipt.result.results ?? [receipt.result];
  return Object.fromEntries(Object.entries(claimed(receipt)).map(([address, [, command]], index) => {
    const saved = results[index]?.object?.revision;
    return [address, Number.isSafeInteger(saved) ? saved : command.revision + 1];
  }));
}

// The native client supports 25 addresses per request. Other readers can supply a single object.
async function readRevisions(api, workspace, claims, inputs) {
  const addresses = [...new Set([...Object.keys(claims), ...Object.keys(inputs)])];
  const checked = new Map();
  for (let offset = 0; offset < addresses.length; offset += 25) {
    const part = addresses.slice(offset, offset + 25);
    if (part.length > 1 && typeof api.rawCall === 'function') {
      const fields = part.some(address => Object.hasOwn(claims, address)) ? HOLDER_FIELDS : ['revision', 'present'];
      const page = await api.rawCall('joppa_objects', {workspace, address: part.join(','), fields});
      require(Array.isArray(page.items) && !page.next_cursor, 'planning revision batch is incomplete');
      for (const row of page.items) {
        require(part.includes(row.address) && !checked.has(row.address), 'unexpected planning revision address');
        require(row.present === true && !row.historical && Number.isSafeInteger(row.revision) && row.revision > 0,
          'current object required: ' + row.address);
        checked.set(row.address, {revision: row.revision, assignee: row['data.assignee']});
      }
    }
    // A missing item can be archived or an alias. Confirm it through the normal single read.
    for (const address of part) {
      if (checked.has(address)) continue;
      const value = await objectRead(api, workspace, address, {fields: HOLDER_FIELDS});
      checked.set(address, {revision: value.current_revision ?? value.revision, assignee: assigneeOf(value)});
    }
  }
  return checked;
}

export async function owned(api, workspace, receipt, inputs = {}) {
  const claims = claimed(receipt), expected = claimedRevisions(receipt);
  const revisions = {...expected, ...receipt.revisions}, result = {};
  const checked = await readRevisions(api, workspace, claims, inputs);
  for (const [address, [assignee]] of Object.entries(claims)) {
    const {revision, assignee: current} = checked.get(address);
    require(current === assignee, `this run does not hold the planning claim ${address}`);
    require(revision === revisions[address],
      `criterion ${address} changed after this run claimed it: revision ${revision}, expected ${revisions[address]}`);
    result[address] = assignee;
  }
  for (const [address, before] of Object.entries(inputs)) {
    require(checked.get(address).revision === (expected[address] ?? before.current_revision), 'flow input changed: ' + address);
  }
  return result;
}

export async function selectionReceipt(api, config) {
  const filename = process.env.PLANNING_JOPPA_CLAIM;
  if (!filename) return null;
  const target = path.join(process.env.MEDULLA_RUN_DIR, 'artifacts'), receipt = read(filename);
  require(receipt.server === config.url && receipt.arguments.workspace === config.workspace, 'Selection claim workspace or server differs');
  const owners = [...new Set(Object.values(claimed(receipt)).map(([owner]) => owner))];
  require(owners.length === 1 && owners[0].endsWith(':' + runId(target)), 'Selection claim run differs');
  const local = path.join(target, 'claim.json');
  if (fs.existsSync(local)) require(isDeepStrictEqual(read(local), receipt), 'Selection claim receipt differs');
  else write(local, receipt);
  await owned(api, config.workspace, receipt);
  return receipt;
}

export async function acquire(api, config, target, items) {
  const filename = path.join(target, 'claim.json');
  if (process.env.PLANNING_JOPPA_CLAIM) {
    const receipt = read(filename);
    require(isDeepStrictEqual(claimedRevisions(receipt), Object.fromEntries(items.map(item => [item.address, item.current_revision]))),
      'Selected claim members or revisions differ');
    await owned(api, config.workspace, receipt);
    return receipt;
  }
  const rows = claimOperations({joppa: {objects: Object.fromEntries(items.map(item => [item.address, item]))}},
    items.map(item => ({id: item.address, revision: item.current_revision})), marker(target));
  await mutate(api, filename, 'joppa_batch', {workspace: config.workspace, operations: rows});
  const receipt = read(filename);
  await owned(api, config.workspace, receipt);
  return receipt;
}

export function requireFenced(operations) {
  const saved = new Set();
  for (const {command} of operations) {
    if (command.op === 'save_object' && command.revision && command.id) saved.add(command.kind + ':' + command.id);
    else if (command.op === 'note') require(saved.has(command.target), `${command.op} ${command.target} needs an earlier save in its batch`);
  }
  return operations;
}

export async function currentAssignees(api, workspace, addresses) {
  const result = {};
  for (const address of addresses) {
    try {
      const value = await objectRead(api, workspace, address, {optional: true, fields: HOLDER_FIELDS});
      result[address] = value ? assigneeOf(value) : null;
    } catch (error) { result[address] = 'unreadable: ' + error.message; }
  }
  return result;
}

export async function currentOwned(api, workspace, target) {
  let owner = marker(target);
  try {
    const args = read(path.join(target, 'claim.json')).arguments ?? {};
    require((args.workspace ?? workspace) === workspace, 'Claim workspace differs');
    const commands = args.command ? [args.command] : (args.operations ?? []).map(row => row.command);
    const owners = [...new Set(commands.map(command => command.data?.assignee).filter(value => value !== null && value !== undefined))];
    require(!owners.length || owners.length === 1 && owners.every(value => typeof value === 'string' &&
      value.startsWith(PREFIX) && value.endsWith(':' + runId(target))), 'Claim run identity differs');
    owner = owners[0] ?? owner;
  } catch { owner = marker(target); }
  const result = {};
  for await (const page of objectPages(api, workspace, {parent: '*', assignee: owner, fields: ['revision', 'data.assignee'],
    status: ['red', 'yellow', 'orange', 'blue', 'green']})) {
    for (const row of page.items) {
      const assignee = field(row, 'data.assignee') || row.assignee;
      require(assignee === owner && Number.isSafeInteger(row.revision) && row.revision > 0, 'Current claim metadata is incomplete');
      result[row.address] = {address: row.address, kind: row.address.split(':', 1)[0], current_revision: row.revision,
        document: {present: true, data: {assignee: owner}}};
    }
  }
  return result;
}
