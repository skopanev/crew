// A detached Docker client can retain lane output after its container disappears.
import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
import {setTimeout as sleep} from 'node:timers/promises';

const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const processFields = 'pid=,ppid=,lstart=,command=';
const call = (name, args) => spawnSync(name, args, {encoding: 'utf8', timeout: 5000,
  maxBuffer: 8 << 20, stdio: ['ignore', 'pipe', 'pipe']});
function processes(pid) {
  const result = call('ps', [...(pid ? ['-p', String(pid)] : ['-axww']), '-o', processFields]);
  if (result.error || result.status !== 0 && !(pid && result.status === 1 && !result.stdout.trim()))
    throw new Error('Cannot inspect orphan Docker clients');
  return result.stdout.split('\n').flatMap(line => {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+\S+\s+\d+)\s+(.+)$/);
    if (!match) return [];
    return [{pid: Number(match[1]), parent: Number(match[2]), started: match[3], command: match[4]}];
  });
}
function absentContainer(name) {
  const result = call('docker', ['inspect', '--type', 'container', name]);
  if (result.error) throw new Error('Cannot inspect the orphan client container');
  if (result.status === 0) return false;
  if (result.status !== 1) throw new Error('Cannot inspect the orphan client container');
  const error = result.stderr.trim();
  const absent = /(?:^|\n)(?:Error: |Error response from daemon: )?No such (?:object|container): /i.test(error) &&
    error.split('\n').every(line => line.endsWith(': ' + name)) &&
    ['', '[]'].includes(result.stdout.trim());
  if (!absent) throw new Error('Cannot confirm that the orphan client container is absent');
  return true;
}
const sameProcess = prior => processes(prior.pid).some(current =>
  current.pid === prior.pid && current.parent === 1 && current.started === prior.started && current.command === prior.command);

export async function closeOrphanedDocker(run, announce) {
  if (process.platform === 'win32') return;
  const folders = [...new Set([run.runFolder, fs.realpathSync(run.runFolder)])];
  const labels = folders.map(folder => new RegExp('(?:^|\\s)--label(?:=|\\s+)medulla\\.runs_under=' + escape(folder) + '(?=\\s|$)'));
  const candidates = processes().filter(row => row.pid > 1 && row.parent === 1 &&
    /^(?:\S*\/)?docker\s+run\s/.test(row.command) && labels.some(label => label.test(row.command)));
  for (const candidate of candidates) {
    const name = candidate.command.match(/(?:^|\s)--name(?:=|\s+)([A-Za-z0-9][A-Za-z0-9_.-]*)(?=\s|$)/)?.[1];
    if (!name || !absentContainer(name) || !sameProcess(candidate)) continue;
    const signal = value => {
      if (!sameProcess(candidate) || !absentContainer(name) || !sameProcess(candidate)) return false;
      try { process.kill(candidate.pid, value); return true; }
      catch (error) { if (error.code !== 'ESRCH') throw error; return false; }
    };
    if (!signal('SIGTERM')) continue;
    announce(`[lane] ORPHAN_DOCKER_CLI · TERM · pid ${candidate.pid}`);
    const deadline = performance.now() + 5000;
    while (performance.now() < deadline && sameProcess(candidate)) await sleep(250);
    if (sameProcess(candidate) && signal('SIGKILL'))
      announce(`[lane] ORPHAN_DOCKER_CLI · KILL · pid ${candidate.pid}`);
  }
}
