// A worker can load a new runtime while its dispatcher still uses the original selector.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {isDeepStrictEqual as equal} from 'node:util';
import {command, read, save} from './runtime.mjs';
import {scopeDirectory} from './scope.mjs';

export const dispatcherKinds = Object.freeze(['dolber', 'planning']);
const root = fs.realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const git = (cwd, ...args) => command('git', ['--no-optional-locks', '-C', cwd, ...args]);
const head = cwd => git(cwd, 'rev-parse', '--verify', 'HEAD^{commit}');
const stamp = directory => path.join(directory, 'first-selection.json');
const validId = id => typeof id === 'string' && id.trim().length > 0;
const need = (condition, reason) => { if (!condition) throw Error('DISPATCHER_VERSION: ' + reason); };
const started = pid => command('ps', ['-p', pid, '-o', 'lstart=']);

// Capture the loaded runtime under the dispatcher lock. Never move a receipt to a new owner.
function selectionProof(file, initial) {
  const pid = String(process.pid);
  const identity = () => ({pid, started: started(pid), root, commit: head(root)});
  let owner = path.isAbsolute(initial.engine || '') ? identity() : null;
  let recorded = false;
  function check(config) {
    const pin = config.engine;
    if (!owner && !path.isAbsolute(pin || '')) return false;
    need(path.isAbsolute(pin || '') && fs.realpathSync(pin) === root && read(file).engine === pin,
      'The configured runtime changed. Restart only the dispatcher before selecting work.');
    owner ??= identity();
    need(head(root) === owner.commit, 'The running engine changed on disk');
    return true;
  }
  function record(directory, candidate) {
    if (recorded) return;
    need(candidate === null || validId(candidate), 'Expected a completed selection');
    save(stamp(directory), {...owner, selectedAt: new Date().toISOString(), candidate});
    recorded = true;
  }
  return {check, record};
}

export function pinnedSelection(file, initial, nextTask, signal) {
  const proof = selectionProof(file, initial.launchLanes ? initial : {});
  return async (config, options) => {
    if (!config.launchLanes || !proof.check(config)) return nextTask(config, options);
    const selected = await nextTask(config, options);
    signal?.throwIfAborted();
    proof.check(config);
    const candidate = selected?.candidate;
    proof.record(path.join(config.stateDir, 'dispatcher.lock'), candidate === null ? null : candidate?.id ?? undefined);
    return selected;
  };
}

export function pinnedPlanningSelection(file, initial, runs, select) {
  const proof = selectionProof(file, initial);
  return async options => {
    if (!proof.check(options.config)) return select(options);
    let completed = false;
    const selected = await select({...options, onSelection: () => { completed = true; }});
    options.signal?.throwIfAborted();
    proof.check(options.config);
    if (completed) proof.record(runs, selected?.next === null ? null : selected?.next?.address ?? undefined);
    return selected;
  };
}

function location(config, kind) {
  if (kind === 'planning') {
    need(path.isAbsolute(config.runs_folder || '') && validId(config.workflow) &&
      [undefined, 'inline', 'detached'].includes(config.execution), 'Expected a configured planning dispatcher');
    return {directory: fs.realpathSync(config.runs_folder), lock: 'dispatch.lock', script: 'planning-joppa/dashboard.mjs'};
  }
  need(kind === 'dolber' && config.launchLanes === true, 'Expected a lane dispatcher');
  return {directory: path.join(scopeDirectory(config.stateDir, config.id), 'dispatcher.lock'),
    lock: 'mutex', script: 'lane-launcher/launcher.mjs --source joppa'};
}

// Probe a running panel only. The controller waits for startup and owns replacement.
async function holder(mutex, script, file) {
  const {acquireFileLock} = await import('../planning-joppa/file-lock.mjs');
  need(fs.lstatSync(mutex, {throwIfNoEntry: false})?.isFile(), 'No dispatcher mutex');
  let pid;
  try { pid = command('lsof', ['-nP', '-t', mutex]); }
  catch (error) {
    if (error.status !== 1 || error.stdout?.trim() || error.stderr?.trim()) throw error;
    throw Error('DISPATCHER_VERSION: The mutex is open but not locked');
  }
  need(/^[1-9][0-9]*$/.test(pid), 'Expected one dispatcher mutex owner');
  const args = command('ps', ['-ww', '-p', pid, '-o', 'command=']);
  need(/^(?:\S*\/)?bun$/.test(args.split(' ')[0]) &&
    args.slice(args.indexOf(' ')) === ' ' + script + ' ' + file, 'Expected the dispatcher and its exact configuration');
  const owner = {pid, started: started(pid)};
  const release = await acquireFileLock(mutex, {create: false}).catch(error => {
    if (!error.message.endsWith('(exit 75)')) throw error;
  });
  if (release) { release(); throw Error('DISPATCHER_VERSION: The mutex is open but not locked'); }
  const cwd = command('lsof', ['-a', '-nP', '-p', pid, '-d', 'cwd', '-Fn']).split('\n');
  need(cwd.length === 3 && cwd[0] === 'p' + pid && cwd[1] === 'fcwd' && cwd[2].startsWith('n/'),
    'Cannot identify the dispatcher runtime');
  const actual = fs.realpathSync(cwd[2].slice(1));
  need(git(actual, 'rev-parse', '--show-toplevel') === actual, 'Expected a runtime checkout');
  return {...owner, root: actual, commit: head(actual)};
}

export async function dispatcherVersion(file, expected, {kind = 'dolber'} = {}) {
  file = path.resolve(file);
  const bytes = fs.readFileSync(file), config = JSON.parse(bytes);
  const {directory, lock, script} = location(config, kind);
  need(path.isAbsolute(config.engine || '') && typeof expected === 'string' && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(expected),
    'Use a runtime path and full commit');
  const pin = fs.realpathSync(config.engine);
  need(git(pin, 'rev-parse', '--show-toplevel') === pin && head(pin) === expected &&
    git(pin, 'rev-parse', '--abbrev-ref', 'HEAD') === 'HEAD' && !git(pin, 'status', '--porcelain', '--untracked-files=no'),
  'The installed runtime differs from the requested commit');
  const probe = () => holder(path.join(directory, lock), script, file);
  const owner = await probe(), record = stamp(directory);
  const stat = fs.lstatSync(record, {throwIfNoEntry: false});
  if (stat) need(stat.isFile() && stat.uid === process.getuid() && !(stat.mode & 0o077), 'Unexpected selection receipt');
  const first = stat ? read(record) : null;
  const current = first?.pid === owner.pid && first.started === owner.started;
  const mismatch = owner.root !== pin || owner.commit !== expected || (current && (first.root !== pin || first.commit !== expected));
  need(equal(owner, await probe()) && bytes.equals(fs.readFileSync(file)) && head(pin) === expected &&
    fs.realpathSync(config.engine) === pin && equal(location(config, kind), {directory, lock, script}),
  'The pin or dispatcher changed during inspection');
  const completed = current && typeof first.selectedAt === 'string' && Number.isFinite(Date.parse(first.selectedAt)) &&
    (first.candidate === null || validId(first.candidate));
  const status = mismatch ? 'mismatch' : completed ? 'confirmed' : 'pending';
  return {status, ...owner, expected, first: current ? first : null};
}
