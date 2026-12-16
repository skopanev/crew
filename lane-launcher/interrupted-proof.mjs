// Reconcile only an execution interrupted by a host restart.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {alive, command} from './runtime.mjs';
import {acquireFileLock} from '../planning-joppa/file-lock.mjs';

export const need = (ok, message) => { if (!ok) throw new Error('INTERRUPTED_RECOVERY: ' + message); };
export const hash = bytes => createHash('sha256').update(bytes).digest('hex');
export function plain(file) {
  need(fs.lstatSync(file).isFile() && fs.realpathSync(file) === file, 'evidence must be a canonical plain file');
  return fs.readFileSync(file);
}
export const json = file => JSON.parse(plain(file));
export async function nativeLock(folder) {
  const file = path.join(folder, '.lock');
  plain(file);
  return acquireFileLock(file);
}
export function stopped(run, folders) {
  const boot = Date.now() - os.uptime() * 1000, started = Date.parse(run.worker?.startedAt);
  need(Number.isFinite(started) && started < boot - 5000, 'worker did not start before this host boot');
  need(!alive(run.worker.pid), 'the saved worker PID is active; possible PID reuse');
  if (run.launchPgid) {
    need(Number.isSafeInteger(run.launchPgid) && run.launchPgid > 1, 'invalid launch process group');
    try { process.kill(-run.launchPgid, 0); need(false, 'the saved process group is active'); }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
  return {bootAfterWorker: true, containersChecked: checkContainers(folders)};
}
export function checkContainers(folders) {
  const ids = command('docker', ['ps', '-q', '--no-trunc']).split('\n').filter(Boolean);
  if (ids.length) {
    const format = '{"id":{{json .Id}},"labels":{{json .Config.Labels}},"mounts":{{json .Mounts}}}';
    const rows = command('docker', ['inspect', '--format', format, ...ids]).split('\n').filter(Boolean).map(JSON.parse);
    need(rows.length === ids.length, 'Docker inspection is incomplete');
    const inside = (file, root) => file === root || file.startsWith(root + path.sep);
    need(!rows.some(row => folders.includes(row.labels?.['medulla.runs_under']) ||
      row.mounts?.some(mount => mount.RW && folders.some(folder => inside(folder, mount.Source) || inside(mount.Source, folder)))),
    'a container can still write the execution folders');
  }
  return ids.length;
}
export function nativeEvidence(folder, forbidden = [], {allowRelease = false} = {}) {
  need(fs.lstatSync(folder).isDirectory() && fs.realpathSync(folder) === folder, 'native run is not canonical');
  need(!fs.existsSync(path.join(folder, 'outcome.json')), 'native terminal outcome needs its own recovery');
  const bytes = plain(path.join(folder, 'journal.jsonl'));
  const rows = bytes.toString().trim().split('\n').filter(Boolean).map(JSON.parse);
  need(rows.length && !rows.some(row => forbidden.includes(row.node) || forbidden.includes(row.next)),
    'publication or a terminal transition may have started');
  const artifacts = path.join(folder, 'artifacts');
  for (const name of ['publication.json', 'release.json', 'result.json', 'landing.txt', 'verification.txt', 'tester-offer.json'])
    need(allowRelease && ['release.json', 'result.json'].includes(name) || !fs.existsSync(path.join(artifacts, name)),
      'publication or release evidence needs its own recovery: ' + name);
  const last = rows.at(-1);
  return {folder, artifacts, journal: hash(bytes), next: last.next};
}
export function durable(file, value) {
  const bytes = Buffer.from(JSON.stringify(value, null, 2) + '\n');
  fs.mkdirSync(path.dirname(file), {recursive: true, mode: 0o700});
  const temporary = file + '.pending-' + process.pid;
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try { fs.writeSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(temporary, file);
  const parent = fs.openSync(path.dirname(file), 'r');
  try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
}
export function argumentsFor(argv) {
  need(argv.length === 1 || argv.length === 2 && argv[1] === '--dry-run' ||
    argv.length === 3 && argv[1] === '--apply' && /^[a-f0-9]{64}$/.test(argv[2]),
  'use LAUNCH.json [--dry-run | --apply DIGEST]');
  return {file: path.resolve(argv[0]), apply: argv[1] === '--apply' ? argv[2] : null};
}
