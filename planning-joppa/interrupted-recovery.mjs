// Release a reboot-interrupted planning claim. Retain all native source and draft evidence.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {configuration} from './flow-config.mjs';
import {Joppa} from './mcp.mjs';
import {claimed, currentOwned} from './planning-claims.mjs';
import {releaseOnce} from './flow-runtime.mjs';
import {recordHistory} from './run-history.mjs';
import {lock} from './run-files.mjs';
import {need, plain, json, hash, stopped, nativeEvidence, nativeLock, durable, argumentsFor} from '../lane-launcher/interrupted-proof.mjs';

export async function inspectInterruptedFlow(filename) {
  const file = fs.realpathSync(filename), bytes = plain(file), run = JSON.parse(bytes), folder = run.medullaRun;
  need(path.basename(file) === 'launch.json' && (!run.result || run.interruptedRecovery?.state === 'released'),
    'select a nonterminal planning launch');
  const index = run.args?.indexOf('--config');
  need(index > 0 && run.args[index + 1], 'launch has no frozen configuration');
  const configFile = fs.realpathSync(run.args[index + 1]), raw = plain(configFile);
  const config = configuration(configFile, raw, Number(run.input ?? 0));
  need(folder && path.dirname(fs.realpathSync(folder)) === fs.realpathSync(config.runs_folder) &&
    path.dirname(path.dirname(file)) === fs.realpathSync(config.runs_folder), 'native run or launch escaped configured runs');
  const native = nativeEvidence(folder, ['__exit_ok__', '__exit_fail__'], {allowRelease: Boolean(run.interruptedRecovery)});
  const receipt = json(path.join(native.artifacts, 'claim.json'));
  need(receipt.server === config.url && receipt.arguments.workspace === config.workspace, 'claim server or workspace differs');
  const expected = new Set(Object.keys(claimed(receipt)));
  stopped(run, [folder]);
  const api = new Joppa(config.url, config.token_file, config.mcp_command);
  await api.call('joppa_tree', {workspace: config.workspace});
  await api.call('joppa_help', {workspace: config.workspace});
  const held = await currentOwned(api, config.workspace, native.artifacts);
  need(Object.keys(held).every(address => expected.has(address)), 'this claim marker owns unexpected objects');
  need(fs.readFileSync(file).equals(bytes), 'launch changed during inspection');
  const digest = hash(JSON.stringify({launch: hash(bytes), config: hash(raw), native, claim: receipt, held}));
  return {file, run, config, native, held, digest};
}
export async function recoverInterruptedFlow(filename, apply = null) {
  let state = await inspectInterruptedFlow(filename);
  const preview = {run: path.basename(path.dirname(state.file)), next: state.native.next,
    owned: Object.keys(state.held), digest: state.digest, action: 'release original claims; preserve stages, counters, drafts and trees'};
  if (!apply) return preview;
  need(apply === state.digest, 'preview digest changed');
  const unlock = await lock(path.dirname(state.file), 'interrupted-recovery.lock');
  let unlockNative;
  try {
    state = await inspectInterruptedFlow(filename);
    need(apply === state.digest, 'execution changed before recovery');
    const {run, config, file, native} = state;
    if (run.interruptedRecovery?.state === 'released') return {...preview, confirmed: true};
    unlockNative = await nativeLock(native.folder);
    run.interruptedRecovery = {state: 'pending', journal: native.journal}; durable(file, run);
    stopped(run, [native.folder]);
    // A host restart is not a planning failure. Do not increment escalation counters or add hold tags.
    await releaseOnce({...config, failure_escalation: undefined, failure_notes: false}, native.artifacts,
      'Host restart interrupted this workflow before publication. Retry with current input.');
    const result = json(path.join(native.artifacts, 'result.json'));
    need(result.claim_released === true && !result.needs_recovery, 'planning claim release is not confirmed');
    run.interruptedRecovery.state = 'released';
    run.result = {code: 2, reasonCode: 'HOST_INTERRUPTED', released: true, finishedAt: new Date().toISOString()};
    durable(file, run);
    recordHistory(config, native.folder, {finished: true});
    return {...preview, confirmed: true, retainedTrees: fs.existsSync(path.join(native.artifacts, 'trees.json'))};
  } finally { unlockNative?.(); unlock(); }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { const args = argumentsFor(process.argv.slice(2)); console.log(JSON.stringify(await recoverInterruptedFlow(args.file, args.apply), null, 2)); }
  catch (error) { console.error(error.message); process.exitCode = 2; }
}
