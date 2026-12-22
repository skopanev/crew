// Persist a reduced Lander batch before the next full gate.
import fs from 'node:fs';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {batchField} from '../planning-joppa/flow-batch.mjs';

const oid = value => typeof value === 'string' && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(value);
const address = value => typeof value === 'string' && /^[\w-]+:[\w-]+$/.test(value);
const text = value => typeof value === 'string' && value.trim() === value && value.length > 0;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function continuationFile(config, repository) {
  if (!text(config?.runs_folder) || !path.isAbsolute(config.runs_folder) || !text(repository) ||
      config.batch?.by !== 'data.repository' || config.batch.unit_field !== 'data.delivery.branch') return null;
  return path.join(config.runs_folder, '.batch-continuation-' + digest([config.workspace, repository]) + '.json');
}

function exactRemainder(config, data) {
  const {original, items, excluded} = data;
  if (!Array.isArray(original) || !original.every(p => address(p?.address) && text(p.branch) && oid(p.head)) ||
      new Set(original.map(p => p.address)).size !== original.length) return false;
  const count = new Set(original.map(p => p.branch)).size;
  if (count < (config.batch.min_size ?? 1) || count > config.batch.size) return false;
  const keep = original.filter(p => !excluded.includes(p.address));
  return keep.length === items.length && keep.length + excluded.length === original.length &&
    keep.every(p => items.some(i => i.address === p.address && i.branch === p.branch && i.head === p.head));
}

export function confirmRemaining(state, selected) {
  if (!state.continuation || !selected.accepted?.length) return;
  const pins = state.continuation.items;
  if (selected.checked?.passed !== true || pins.length !== selected.accepted.length ||
      pins.some(p => !selected.accepted.some(i => i.address === p.address && i.branch === p.branch && i.head === p.head)))
    Object.assign(selected, {accepted:[], pending:'CONTINUATION_CHANGED'});
}

function valid(config, repository, data) {
  const repo = config.repositories?.find(item => item.id === repository);
  return data?.schema === 1 && data.workspace === config.workspace && data.repository === repository &&
    text(data.target) && data.target === repo?.targetBranch && text(data.source_run) && oid(data.base) &&
    Array.isArray(data.required) && data.required.every(c => text(c?.test) && text(c.file) && text(c.marker)) &&
    Array.isArray(data.items) && data.items.length && data.items.every(p => address(p?.address) && text(p.branch) && oid(p.head)) &&
    new Set(data.items.map(p => p.branch)).size <= config.batch.size &&
    Array.isArray(data.excluded) && data.excluded.length && data.excluded.every(address) &&
    new Set([...data.excluded, ...data.items.map(p => p.address)]).size === data.excluded.length + data.items.length &&
    exactRemainder(config, data);
}

export function readContinuation(config, repository) {
  const file = continuationFile(config, repository);
  if (!file) return null;
  const stat = fs.lstatSync(file, {throwIfNoEntry:false});
  if (!stat) return null;
  if (!stat.isFile()) throw new Error('Invalid continuation file');
  const {record, sha256} = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!valid(config, repository, record) || digest(record) !== sha256) throw new Error('Invalid continuation record');
  return record;
}

export function saveContinuation(config, record) {
  const file = continuationFile(config, record.repository);
  if (!file) return;
  if (!valid(config, record.repository, record)) throw new Error('Cannot save a partial continuation');
  const temp = file + '.' + randomUUID();
  fs.writeFileSync(temp, JSON.stringify({record, sha256: digest(record)}) + '\n', {flag:'wx', mode:0o600, flush:true});
  fs.renameSync(temp, file);
}

export function rememberRemaining(state, items, cases) {
  const required = [...(state.requiredCases ?? []), ...(cases ?? [])];
  state.requiredCases = [...new Map(required.map(c => [digest(c), c])).values()];
  if (!process.env.PLANNING_JOPPA_CONFIG || !process.env.MEDULLA_RUN_DIR) return;
  const config = JSON.parse(fs.readFileSync(process.env.PLANNING_JOPPA_CONFIG, 'utf8'));
  const {repository, target, base} = state;
  if (!continuationFile(config, repository)) return;
  const prior = readContinuation(config, repository);
  if (digest(prior) !== digest(state.continuation ?? null)) throw new Error('Continuation changed during checks');
  const original = prior?.original ?? state.pins;
  if (new Set(original.map(p => p.branch)).size < (config.batch.min_size ?? 1)) return;
  const excluded = original.filter(p => !items.some(i => i.address === p.address)).map(p => p.address).sort();
  const record = {schema:1, workspace:config.workspace, repository, target, base:prior?.base ?? base,
    source_run:prior?.source_run ?? path.basename(process.env.MEDULLA_RUN_DIR), original, excluded, items,
    required:state.requiredCases};
  saveContinuation(config, record);
  state.continuation = record;
}

export function finishRemaining(config, state, done, operations = []) {
  const record = readContinuation(config, state.repository);
  if (!record || digest(record) !== digest(state.continuation ?? null)) return;
  // A member returned for repair cannot rejoin this exact batch. End the continuation.
  // A missing branch or an interrupted gate only adds a note and keeps the record.
  const returned = new Set(operations.filter(({command}) => command.op === 'save_object')
    .map(({command}) => command.kind + ':' + command.id).filter(address => !done.has(address)));
  if (record.items.some(p => returned.has(p.address)) || record.items.every(p => done.has(p.address)))
    fs.rmSync(continuationFile(config, state.repository));
}

export function matchContinuation(config, repository, rows, record = readContinuation(config, repository)) {
  if (!record) return null;
  const byAddress = new Map(rows.map(row => [row.address, row]));
  const branches = new Set(record.items.map(p => p.branch));
  const members = rows.filter(row => branches.has(batchField(row, 'data.delivery.branch')));
  const items = record.items.map(p => byAddress.get(p.address));
  if (members.length !== items.length || items.some((row, i) => !row ||
      batchField(row, 'data.repository') !== repository ||
      batchField(row, 'data.delivery.branch') !== record.items[i].branch ||
      batchField(row, 'data.delivery.head') !== record.items[i].head)) return {record, items:[]};
  return {record, items};
}

export async function collectContinuation(config, group, candidates, remaining) {
  const record = readContinuation(config, group);
  if (!record) return null;
  if (remaining) {
    const have = new Set(candidates.map(item => item.address));
    while (!record.items.every(item => have.has(item.address))) {
      const extra = await remaining.next();
      if (extra.done) break;
      for (const item of extra.value) { candidates.push(item); have.add(item.address); }
    }
  }
  return matchContinuation(config, group, candidates, record);
}
