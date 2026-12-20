// The dispatcher imports the selector once. A worker pin cannot identify the selector that chose it.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {isDeepStrictEqual as equal} from 'node:util';
import {command, read, save} from './runtime.mjs';
import {scopeDirectory} from './scope.mjs';

const root = fs.realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const git = (cwd, ...args) => command('git', ['--no-optional-locks', '-C', cwd, ...args]);
const head = cwd => git(cwd, 'rev-parse', '--verify', 'HEAD^{commit}');
const stamp = config => path.join(config.stateDir, 'dispatcher.lock', 'first-selection.json');
const validId = id => typeof id === 'string' && id.trim().length > 0;
const need = (condition, reason) => { if (!condition) throw Error('DISPATCHER_VERSION: ' + reason); };

// Call only after acquiring the dispatcher mutex. Capacity waits and failed reads cannot confirm a selection.
export function pinnedSelection(file, initial, nextTask, signal) {
  const pid = String(process.pid);
  const identity = () => ({pid, started: command('ps', ['-p', pid, '-o', 'lstart=']), root, commit: head(root)});
  let owner = initial.launchLanes && path.isAbsolute(initial.engine || '') ? identity() : null;
  let recorded = false;
  function check(config) {
    const pin = config.engine;
    need(fs.realpathSync(pin) === root && read(file).engine === pin,
      'The configured runtime changed. Restart only the dispatcher before selecting work.');
    owner ??= identity();
    need(head(root) === owner.commit, 'The running engine changed on disk');
  }
  return async (config, options) => {
    if (!config.launchLanes || !path.isAbsolute(config.engine || '')) return nextTask(config, options);
    check(config);
    const selected = await nextTask(config, options);
    signal?.throwIfAborted();
    check(config);
    if (!recorded) {
      const candidate = selected?.candidate === null ? null : selected?.candidate?.id;
      need(selected?.candidate === null || validId(candidate), 'Expected a completed selection');
      save(stamp(config), {...owner, selectedAt: new Date().toISOString(), candidate});
      recorded = true;
    }
    return selected;
  };
}

// The controller owns replacement. Read the process that holds the mutex before and after the inspection.
export async function dispatcherVersion(file, expected) {
  const {acquireFileLock} = await import('../planning-joppa/file-lock.mjs');
  const {dispatcher} = await import('./initial-timeout.mjs');
  file = path.resolve(file);
  const bytes = fs.readFileSync(file), config = JSON.parse(bytes);
  config.stateDir = scopeDirectory(config.stateDir, config.id);
  need(config.launchLanes === true && path.isAbsolute(config.engine) && typeof expected === 'string' && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(expected), 'Use a runtime path and full commit');
  const pin = fs.realpathSync(config.engine);
  need(git(pin, 'rev-parse', '--show-toplevel') === pin && head(pin) === expected &&
    git(pin, 'rev-parse', '--abbrev-ref', 'HEAD') === 'HEAD' && !git(pin, 'status', '--porcelain', '--untracked-files=no'), 'The installed runtime differs from the requested commit');
  const mutex = path.join(config.stateDir, 'dispatcher.lock', 'mutex');
  need(fs.lstatSync(mutex, {throwIfNoEntry: false})?.isFile(), 'No dispatcher mutex');
  async function requireHolder() {
    const release = await acquireFileLock(mutex, {create: false}).catch(error => {
      if (!error.message.endsWith('(exit 75)')) throw error;
    });
    if (release) { release(); throw Error('DISPATCHER_VERSION: The mutex is open but not locked'); }
  }
  await requireHolder();
  const owner = dispatcher(config, file);
  const cwd = command('lsof', ['-a', '-nP', '-p', owner.pid, '-d', 'cwd', '-Fn']).split('\n');
  need(cwd.length === 3 && cwd[0] === 'p' + owner.pid && cwd[1] === 'fcwd' && cwd[2].startsWith('n/'),
    'Cannot identify the dispatcher runtime');
  const actual = fs.realpathSync(cwd[2].slice(1)), args = command('ps', ['-ww', '-p', owner.pid, '-o', 'command=']);
  need(/^(?:\S*\/)?bun$/.test(args.split(' ')[0]) &&
    args.slice(args.indexOf(' ')) === ' lane-launcher/launcher.mjs --source joppa ' + file &&
    git(actual, 'rev-parse', '--show-toplevel') === actual, 'Expected the runtime launcher and its exact configuration');
  const commit = head(actual), record = stamp(config);
  if (fs.existsSync(record)) {
    const stat = fs.lstatSync(record);
    need(stat.isFile() && stat.uid === process.getuid() && !(stat.mode & 0o077), 'Unexpected selection receipt');
  }
  const first = fs.existsSync(record) ? read(record) : null;
  const current = first?.pid === owner.pid && first.started === owner.started;
  const mismatch = actual !== pin || commit !== expected || (current && (first.root !== pin || first.commit !== expected));
  await requireHolder();
  need(bytes.equals(fs.readFileSync(file)) && head(pin) === expected && equal(owner, dispatcher(config, file)),
    'The pin or dispatcher changed during inspection');
  const completed = current && typeof first.selectedAt === 'string' && Number.isFinite(Date.parse(first.selectedAt)) &&
    (first.candidate === null || validId(first.candidate));
  const status = mismatch ? 'mismatch' : completed ? 'confirmed' : 'pending';
  return {status, ...owner, root: actual, commit, expected, first: current ? first : null};
}
