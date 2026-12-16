import fs from 'node:fs';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {jsonText, read, require, resolvePath as canonical} from '../../planning-joppa/common.mjs';

export {read, require};
export const resolvePath = name => name.split('/').includes('..')
  ? checkPath(path.isAbsolute(name) ? '/' : fs.realpathSync('.'), name) : canonical(name);
export {isDeepStrictEqual as equal} from 'node:util';
export const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const file = name => fs.statSync(name, {throwIfNoEntry: false})?.isFile() === true;
export const hash = bytes => createHash('sha256').update(bytes).digest('hex');
export const digest = name => hash(fs.readFileSync(name));
export const uuid = () => randomUUID().replaceAll('-', '');
export const sortText = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b));
const hostGit = process.env.LANE_RUNTIME === 'host'
  ? (await import('../../lane-launcher/retained-checkout.mjs')).laneGit : null;
export const git = (...args) => hostGit
  ? hostGit(fs.realpathSync('.'), {allowAlternates: true, maxBuffer: 64 * 1024 * 1024})(...args)
  : execFileSync('git', args, {encoding: 'utf8', maxBuffer: 64 * 1024 * 1024}).trim();
export const within = (root, name) => {
  const relative = path.relative(root, name);
  return relative !== '..' && !relative.startsWith('../') && !path.isAbsolute(relative);
};

// Resolve links before "..", including a dangling link at the end of a check path.
export function checkPath(root, name) {
  let current = root, links = 0;
  const parts = name.split('/').reverse();
  while (parts.length) {
    const part = parts.pop();
    if (!part || part === '.') continue;
    const next = path.resolve(current, part);
    if (!fs.lstatSync(next, {throwIfNoEntry: false})?.isSymbolicLink()) {
      current = next;
      continue;
    }
    require(++links <= 40, 'Too many symbolic links');
    const target = fs.readlinkSync(next);
    if (path.isAbsolute(target)) current = '/';
    parts.push(...target.split('/').reverse());
  }
  return current;
}

export function identity() {
  const env = process.env;
  for (const key of ['ticket_id', 'MEDULLA_RUN_DIR', 'project_dir', 'module_name']) require(key in env, repr(key));
  return {task: env.ticket_id, run: resolvePath(env.MEDULLA_RUN_DIR), repository: env.project_dir,
    module: env.module_name, cwd: fs.realpathSync('.')};
}

export function repr(value) {
  if (value == null) return 'None';
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'";
  return quote + value.replaceAll('\\', '\\\\').replaceAll(quote, '\\' + quote)
    .replaceAll('\n', '\\n').replaceAll('\r', '\\r').replaceAll('\t', '\\t') + quote;
}

// Keep the separators and escapes of existing receipt files.
export function encode(value, pretty = false) {
  return (pretty ? JSON.stringify(value, null, 2) + '\n' : jsonText(value))
    .replace(/[\u007f-\uffff]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}

export function atomic(name, value, pretty = false) {
  const temp = name + '.' + uuid() + '.tmp';
  try {
    fs.writeFileSync(temp, encode(value, pretty), {flag: 'wx'});
    fs.renameSync(temp, name);
  } finally { fs.rmSync(temp, {force: true}); }
}
