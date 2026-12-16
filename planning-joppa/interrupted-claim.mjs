// Recover a pre-boot claim whose native evidence an operator cleanup removed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {configuration} from './flow-config.mjs';
import {Joppa} from './mcp.mjs';
import {claimed, currentOwned, runId} from './planning-claims.mjs';
import {releaseOnce} from './flow-runtime.mjs';
import {lock} from './run-files.mjs';
import {command} from '../lane-launcher/runtime.mjs';
import {need, plain, json, hash, checkContainers, durable} from '../lane-launcher/interrupted-proof.mjs';

export async function inspectRemovedClaim(configFile, receiptFile, removalLog, removalRoot) {
  configFile = fs.realpathSync(configFile); receiptFile = fs.realpathSync(receiptFile);
  const raw = plain(configFile), config = configuration(configFile, raw, 0), receipt = json(receiptFile);
  const target = path.dirname(receiptFile), root = fs.realpathSync(config.runs_folder), id = runId(target);
  need(path.basename(receiptFile) === 'claim.json' && path.basename(target) === 'artifacts' &&
    path.dirname(path.dirname(target)) === path.join(root, '.config-snapshots'), 'claim is not an original selection snapshot');
  need(receipt.server === config.url && receipt.arguments.workspace === config.workspace, 'claim service or workspace differs');
  const claims = claimed(receipt), expected = new Set(Object.keys(claims));
  const markers = [...new Set(Object.values(claims).map(([owner]) => owner))];
  need(markers.length === 1 && markers[0].endsWith(':' + id), 'original claim marker differs from its snapshot run');
  const boot = Date.now() - os.uptime() * 1000;
  need(fs.statSync(receiptFile).mtimeMs < boot - 5000, 'claim receipt does not predate this host boot');
  const native = path.join(root, id);
  need(!fs.existsSync(native), 'native run still exists; use flow:recover with its launch');
  removalRoot = fs.realpathSync(removalRoot);
  need(fs.statSync(removalLog).size <= 32 * 1024 * 1024, 'removal log exceeds inspection limit');
  const log = plain(fs.realpathSync(removalLog)), rows = [];
  for (const line of log.toString().split('\n').filter(line => line.includes(id))) {
    let row;
    try { row = JSON.parse(line); } catch { need(false, 'a malformed removal entry names this execution'); }
    if (row && typeof row.path === 'string' && path.resolve(removalRoot, row.path) === native) rows.push(row);
  }
  const removed = rows.at(-1), removedAt = Date.parse(removed?.time);
  need(removed && Object.keys(removed).sort().join(',') === 'path,result,step,time' &&
    removed.step === 'runs' && removed.result === 'removed' && removedAt > boot && removedAt <= Date.now(),
  'no strict post-boot operator removal record covers this native run');
  const processes = command('ps', ['-axo', 'pid=,command=']).split('\n');
  need(!processes.some(row => Number(row.trim().split(/\s+/, 1)[0]) !== process.pid && row.includes(native)),
    'a current process references the original native run');
  checkContainers([native, path.dirname(target)]);
  const recoveryFile = path.join(target, 'interrupted-recovery.json');
  need(!fs.existsSync(path.join(target, 'publication.json')) &&
    (fs.existsSync(recoveryFile) || !fs.existsSync(path.join(target, 'release.json'))), 'another publication or release needs inspection');
  const api = new Joppa(config.url, config.token_file, config.mcp_command);
  await api.call('joppa_tree', {workspace: config.workspace});
  await api.call('joppa_help', {workspace: config.workspace});
  const held = await currentOwned(api, config.workspace, target);
  need(Object.keys(held).every(address => expected.has(address)), 'claim marker owns unexpected objects');
  const digest = hash(JSON.stringify({config: hash(raw), receipt, removed, held}));
  return {config, target, recoveryFile, id, held, removed, digest};
}
export async function recoverRemovedClaim(configFile, receiptFile, removalLog, removalRoot, apply = null) {
  const args = [configFile, receiptFile, removalLog, removalRoot];
  let state = await inspectRemovedClaim(...args);
  const preview = {run: state.id, owned: Object.keys(state.held), removal: state.removed.time, digest: state.digest,
    action: 'release only the original claim; preserve nodes, stages, counters and existing results'};
  if (!apply) return preview;
  need(apply === state.digest, 'preview digest changed');
  const unlock = await lock(state.target, 'interrupted-recovery.lock');
  try {
    state = await inspectRemovedClaim(...args);
    need(apply === state.digest, 'claim changed before recovery');
    durable(state.recoveryFile, {state: 'pending', digest: state.digest, removal: state.removed});
    await releaseOnce({...state.config, failure_escalation: undefined, failure_notes: false}, state.target,
      'Host interruption left this original claim after operator removal of its native run. Retry current input.');
    const result = json(path.join(state.target, 'result.json'));
    need(result.claim_released === true && !result.needs_recovery, 'original claim release is not confirmed');
    durable(state.recoveryFile, {state: 'released', digest: state.digest, removal: state.removed,
      acceptance_verified: false, finished_at: new Date().toISOString()});
    return {...preview, confirmed: true};
  } finally { unlock(); }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    need(args.length === 4 || args.length === 5 && args[4] === '--dry-run' ||
      args.length === 6 && args[4] === '--apply' && /^[a-f0-9]{64}$/.test(args[5]),
    'use CONFIG.json CLAIM.json REMOVAL.jsonl REMOVAL_ROOT [--dry-run | --apply DIGEST]');
    console.log(JSON.stringify(await recoverRemovedClaim(...args.slice(0, 4), args[4] === '--apply' ? args[5] : null), null, 2));
  } catch (error) { console.error(error.message); process.exitCode = 2; }
}
