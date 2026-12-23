import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual as equal} from 'node:util';
import {activeParents, guardParents, landerStops} from '../planning-joppa/ac-stop.mjs';
import {digest, read, require, write} from '../planning-joppa/common.mjs';
import {objectRead} from '../planning-joppa/context-reads.mjs';
import {ownsFileLock} from '../planning-joppa/file-lock.mjs';
import {admittedRows} from '../planning-joppa/flow-admission.mjs';
import {selectedMatches} from '../planning-joppa/flow-selection.mjs';
import {Joppa} from '../planning-joppa/mcp.mjs';
import {mutate} from '../planning-joppa/publication.mjs';
import {selectionQuery} from '../planning-joppa/urgent.mjs';
import {readContinuation} from './batch-continuation.mjs';
import {branchReturn} from './branch-return.mjs';
import {stageEvidence} from './evidence.mjs';
import {remoteHeads} from './git.mjs';

// Only the automatic dispatcher can return a pending delivery. Queue reads never write to Joppa.
export async function returnConflicts(config, stats, {root, tokenFile, configFile, digest: expected, lock, rows, pool, signal}) {
  const {workspace, publication, retained_runs_folder: retained, repair_budget: budget} = config;
  const failed = config.vars?.FAILED_DATA;
  if (!budget || !retained || !config.retain_failed_delivery || !failed?.stage || failed.tags ||
      !publication?.update_kinds?.includes('task') || !publication.allowed_operations?.includes('save_object') ||
      !publication.allowed_operations.includes('note') || config.runs_folder !== root) return;
  const folder = path.join(root, '.merge-returns'), pending = path.join(folder, 'pending');
  if (!stats.mergeConflicts?.length && !fs.existsSync(pending)) return;
  const api = new Joppa(config.url, tokenFile, config.mcp_command, {signal});
  const policy = fs.readFileSync(budget);
  const guard = () => {
    signal.throwIfAborted();
    require(ownsFileLock(lock, path.join(root, 'dispatch.lock')) && fs.readFileSync(budget).equals(policy) &&
      createHash('sha256').update(fs.readFileSync(configFile)).digest('hex') === expected, 'Conflict return lost dispatcher ownership or configuration');
  };
  guard();
  // A crash can leave a receipt between reservation and confirmation. Never send it twice.
  for (const name of fs.existsSync(pending) ? fs.readdirSync(pending) : []) try {
    if (!/^[a-f0-9]{64}$/.test(name)) continue;
    const file = path.join(pending, name), record = read(file);
    const [{command}, {command: note}] = record.arguments.operations;
    const address = command.kind + ':' + command.id;
    require(record.server === api.url && record.arguments.workspace === workspace && digest([workspace, address]) === name &&
      note.target === address && /^conflict-[a-f0-9]{64}$/.test(note.id), 'Invalid pending conflict receipt');
    if (record.status !== 'confirmed' && record.status !== 'rejected') {
      const current = await objectRead(api, workspace, address);
      const saved = current.annotations?.comments?.[note.id];
      if (current.address !== address || current.current_revision <= command.revision || saved?.withdrawn || saved?.text !== note.text) {
        (stats.waiting ??= {}).MERGE_RETURN_UNCONFIRMED = 1;
        continue;
      }
    }
    guard();
    const suffix = record.status === 'rejected' ? '-' + command.revision : '';
    fs.renameSync(file, path.join(folder, note.id + suffix));
  } catch (error) {
    guard();
    (stats.waiting ??= {}).MERGE_RETURN_UNCONFIRMED = 1;
    console.error('Cannot reconcile conflict receipt', name, error.message);
  }
  if (!stats.mergeConflicts?.length) return;
  await api.call('joppa_tree', {workspace});
  await api.call('joppa_help', {workspace, op:'save_object'});
  for (const pin of stats.mergeConflicts) try {
    const {address, revision, repository, branch, head, target, base, slot} = pin;
    const profile = config.inputs?.find(item => slot && item.slot === slot);
    if (config.inputs && !profile || rows.some(row => row.active && (row.repository ? row.repository === repository :
        !row.slot || !slot || row.slot === slot)) || pool.size > rows.filter(row => row.active).length) continue;
    const flow = {...config, ...profile, inputs:undefined}, repo = flow.repositories.find(item => item.id === repository);
    if (!repo || repo.targetBranch !== target || readContinuation(flow, repository)) continue;
    const run = 'conflict-' + digest([workspace, address, repository, base, head]);
    const receipt = path.join(pending, digest([workspace, address])), kept = path.join(retained, run + '-' + revision);
    if (fs.existsSync(receipt) || fs.existsSync(path.join(folder, run)) || fs.existsSync(path.join(folder, run + '-' + revision))) {
      (stats.waiting ??= {}).MERGE_RETURN_REVIEW = 1;
      continue;
    }
    const item = await objectRead(api, workspace, address), data = item.document.data, guards = new Map();
    if (item.address !== address || item.kind !== 'task' || item.current_revision !== revision || data.assignee ||
        data.repository !== repository || data.commit !== head || data.delivery?.state !== 'pending' ||
        data.delivery.branch !== branch || data.delivery.head !== head || data.delivery.target !== target ||
        data.tags?.some(tag => flow.exclude_tags?.includes(tag)) || !await selectedMatches(api, flow, item) ||
        !await activeParents(api, flow, [item], guards) || !guards.has(item.document.parent) ||
        !(await admittedRows(flow, [{...item, revision, parent:item.document.parent}])).length) continue;
    const query = selectionQuery(flow, flow.selection, {fields:['revision'], excludeTags:flow.exclude_tags, limit:2,
      candidate:Boolean(flow.wait_for_dependencies)});
    const current = await api.call('joppa_objects', {...query, workspace, data_any:{...query.data_any, 'delivery.branch':[branch]}});
    if (current.next_cursor || current.items.length !== 1 || current.items[0].address !== address || current.items[0].revision !== revision) continue;
    const change = branchReturn(item, revision, 'MERGE_CONFLICT', flow, failed);
    change.command.data.assignee = null;
    const operations = [change, {command:{op:'note', target:address, id:run,
      text:'MERGE_CONFLICT. Retained the original branch for repair. Target ' + base + '. Head ' + head + '.'}},
      ...await landerStops(api, flow, [item], [change], run)];
    guardParents(operations, guards);
    const members = await api.call('joppa_objects', {workspace, kind:'task', parent:'*', limit:2, fields:['revision'],
      data:{repository}, data_any:{'delivery.branch':[branch]}});
    if (members.next_cursor || members.items.length !== 1 || members.items[0].address !== address || members.items[0].revision !== revision) continue;
    let refs;
    try { refs = remoteHeads(repo.path, [target, branch]); } catch { continue; }
    if (refs.get('refs/heads/' + target) !== base || refs.get('refs/heads/' + branch) !== head || readContinuation(flow, repository)) continue;
    guard();
    const state = {repository, target, base, pins:[{address, branch, head}], failed:{[address]:'MERGE_CONFLICT'},
      targetConflicts:{[address]:{base, branch, tip:head}}};
    fs.mkdirSync(retained, {recursive:true, mode:0o700});
    if (!fs.existsSync(kept)) stageEvidence(kept, staging => {
      write(path.join(staging, 'artifacts/input.json'), {workspace, selected:item});
      write(path.join(staging, 'artifacts/lander.json'), state);
    });
    else require(equal(read(path.join(kept, 'artifacts/lander.json')), state) &&
      equal(read(path.join(kept, 'artifacts/input.json')).selected.document, item.document), 'Conflict evidence changed');
    guard();
    await mutate({url:api.url, call:(name, args) => api.rpc('tools/call', {name, arguments:args})},
      receipt, 'joppa_batch', {workspace, operations});
    fs.renameSync(receipt, path.join(folder, run));
  } catch (error) {
    guard();
    (stats.waiting ??= {}).MERGE_RETURN_REVIEW = 1;
    console.error('Cannot return conflicting branch', pin.address, error.message);
  }
}
