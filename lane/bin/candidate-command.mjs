import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';

const need = (ok, text) => { if (!ok) throw new Error('HOST_CANDIDATE: ' + text); };
export function candidateCommand(argv, env = process.env) {
  need(Array.isArray(argv) && argv.length > 0 && argv.every(value => typeof value === 'string' && !value.includes('\0')),
    'command must be an argument array');
  if (!env.HOST_CANDIDATE_PREFIX) {
    need(env.LANE_RUNTIME !== 'host', 'host execution requires the trusted candidate prefix');
    return argv;
  }
  const prefix = JSON.parse(env.HOST_CANDIDATE_PREFIX);
  need(Array.isArray(prefix) && prefix.length > 0 && prefix.every(value => typeof value === 'string' && !value.includes('\0')) &&
    path.isAbsolute(prefix[0]), 'prefix must start with an absolute executable');
  const supplied = argv[0];
  const candidates = supplied.includes('/') ? [path.resolve(supplied)] :
    (env.LANE_PATH ?? env.PATH ?? '').split(path.delimiter).filter(value => path.isAbsolute(value))
      .map(folder => path.join(folder, supplied));
  const executable = candidates.find(file => {
    try { fs.accessSync(file, fs.constants.X_OK); return fs.statSync(file).isFile(); }
    catch { return false; }
  });
  if (!executable) throw Object.assign(new Error('HOST_CANDIDATE: candidate executable is unavailable'), {code: 'ENOENT', gateStart: true});
  return [...prefix, fs.realpathSync(executable), ...argv.slice(1)];
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const handlers = new Map();
  try {
    const [command, ...args] = candidateCommand(process.argv.slice(2));
    const child = spawn(command, args, {stdio: 'inherit'});
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
      const handler = () => child.kill(signal);
      handlers.set(signal, handler);
      process.on(signal, handler);
    }
    const status = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code, signal) => resolve({code, signal}));
    });
    for (const [signal, handler] of handlers) process.off(signal, handler);
    handlers.clear();
    if (status.signal) process.kill(process.pid, status.signal);
    else process.exitCode = status.code;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  } finally {
    for (const [signal, handler] of handlers) process.off(signal, handler);
  }
}
