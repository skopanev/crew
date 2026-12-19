import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {spawnSync} from 'node:child_process';

export const FLOW_OPERATION_MS = 30_000;

export function require(condition, message) {
  if (!condition) throw new Error(message);
}

export function text(value, name) {
  require(typeof value === 'string' && Boolean(value.trim()), `${name}: nonempty string required`);
  return value;
}

export function strings(value, name, empty = false) {
  require(Array.isArray(value) && (empty || value.length > 0), `${name}: list required`);
  value.forEach(item => text(item, name));
  return value;
}

export const read = filename => JSON.parse(fs.readFileSync(filename, 'utf8'));

export function write(filename, value) {
  fs.mkdirSync(path.dirname(filename), {recursive: true});
  const temporary = filename + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', {flag: 'wx', mode: 0o600});
    fs.renameSync(temporary, filename);
  } finally {
    fs.rmSync(temporary, {force: true});
  }
}

function compareKeys(a, b) {
  const left = Array.from(a, character => character.codePointAt(0));
  const right = Array.from(b, character => character.codePointAt(0));
  for (let index = 0; index < Math.min(left.length, right.length); index++) {
    if (left[index] !== right[index]) return left[index] - right[index];
  }
  return left.length - right.length;
}

// Match the existing sorted JSON digest, including spaces and ASCII escapes.
export function digestJson(value) {
  if (Array.isArray(value)) return '[' + value.map(digestJson).join(', ') + ']';
  if (value !== null && typeof value === 'object') {
    return '{' + Object.keys(value).sort(compareKeys).map(key => digestJson(key) + ': ' + digestJson(value[key])).join(', ') + '}';
  }
  require(value !== undefined && (typeof value !== 'number' || Number.isFinite(value)), 'digest needs a JSON value');
  if (typeof value === 'number' && !Number.isInteger(value) && Math.abs(value) < 0.0001) {
    return value.toExponential().replace(/e([+-])(\d)$/, 'e$10$2');
  }
  return JSON.stringify(value).replace(/[\u007f-\uffff]/g, character =>
    '\\u' + character.charCodeAt(0).toString(16).padStart(4, '0'));
}

export const digest = value => createHash('sha256').update(digestJson(value)).digest('hex');

export function jsonText(value) {
  if (Array.isArray(value)) return '[' + value.map(jsonText).join(', ') + ']';
  if (value !== null && typeof value === 'object') return '{' + Object.entries(value)
    .map(([key, item]) => JSON.stringify(key) + ': ' + jsonText(item)).join(', ') + '}';
  return JSON.stringify(value);
}

export function run(argv, timeout = 45, options = {}) {
  const result = spawnSync(argv[0], argv.slice(1), {
    encoding: 'utf8', timeout: timeout * 1000, maxBuffer: 64 * 1024 * 1024, ...options,
  });
  if (result.error) throw result.error;
  require(result.status === 0, `${argv[0]} failed:\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  return result.stdout;
}

export function resolvePath(filename) {
  function resolve(absolute, links = 0) {
    try { return fs.realpathSync(absolute); }
    catch (error) { if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error; }
    let stat;
    try { stat = fs.lstatSync(absolute, {throwIfNoEntry: false}); }
    catch (error) { if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error; }
    const parent = path.dirname(absolute);
    if (stat?.isSymbolicLink()) {
      require(links < 40, `symbolic link cycle: ${filename}`);
      return resolve(path.resolve(parent, fs.readlinkSync(absolute)), links + 1);
    }
    require(parent !== absolute, `cannot resolve path: ${filename}`);
    return path.join(resolve(parent, links), path.basename(absolute));
  }
  return resolve(path.resolve(filename));
}

export function inside(root, relative) {
  text(relative, 'relative path');
  require(!path.isAbsolute(relative) && !relative.split('/').includes('..'), `invalid relative path: ${relative}`);
  const resolvedRoot = resolvePath(root), resolved = resolvePath(path.join(root, relative));
  const tail = path.relative(resolvedRoot, resolved);
  require(tail !== '..' && !tail.startsWith('../') && !path.isAbsolute(tail), `path escapes root: ${relative}`);
  return resolved;
}

export function validateInput(data) {
  require(data !== null && typeof data === 'object' && !Array.isArray(data), 'input must be an object');
  text(data.workspace, 'workspace');
  for (const level of ['domain', 'capability']) {
    const context = data[level];
    require(context !== null && typeof context === 'object' && !Array.isArray(context), `${level}: context object required`);
    text(context.id, `${level}.id`);
    text(context.text, `${level}.text`);
  }
  text(data.requirement?.id, 'requirement.id');
  text(data.requirement?.text, 'requirement.text');
  require(Number.isSafeInteger(data.requirement?.revision) && data.requirement.revision > 0, 'requirement.revision must be positive');
  text(data.ac?.id, 'ac.id');
  text(data.ac?.text, 'ac.text');
  strings(data.decisions ?? [], 'decisions', true);
  require(Array.isArray(data.repositories) && data.repositories.length > 0, 'repositories required');
  const ids = new Set();
  for (const repo of data.repositories) {
    const key = text(repo.id, 'repository.id');
    require(!ids.has(key), `duplicate repository: ${key}`);
    ids.add(key);
    const root = text(repo.path, 'repository.path');
    require(path.isAbsolute(root), 'repository paths must be absolute');
    text(repo.cbm_project, 'repository.cbm_project');
    require(Array.isArray(repo.modules) && repo.modules.length > 0, `${key}: modules required`);
    const names = new Set();
    for (const module of repo.modules) {
      const name = text(module.name, 'module.name');
      require(!names.has(name), `duplicate module: ${name}`);
      names.add(name);
      inside(root, module.path);
      strings(module.paths ?? [module.path], 'module.paths').forEach(filename => inside(root, filename));
    }
  }
  return data;
}

export function streamDigest(descriptor) {
  const hash = createHash('sha256'), buffer = Buffer.alloc(1024 * 1024);
  let size;
  while ((size = fs.readSync(descriptor, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, size));
  return hash.digest('hex');
}

export function fingerprint(repo) {
  const env = {...process.env, GIT_OPTIONAL_LOCKS: '0'};
  const git = (...args) => run(['git', '-C', repo.path, ...args], 45, {env});
  const head = git('rev-parse', 'HEAD').trim();
  const statusArgs = ['status', '--porcelain=v1', '-z', '--untracked-files=all'];
  const status = git(...statusArgs);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-fingerprint-'));
  let changes;
  try {
    const filename = path.join(directory, 'diff');
    const descriptor = fs.openSync(filename, 'wx', 0o600);
    try { run(['git', '-C', repo.path, 'diff', '--no-ext-diff', '--no-textconv', '--binary', 'HEAD', '--'],
      45, {env, stdio: ['ignore', descriptor, 'pipe']}); }
    finally { fs.closeSync(descriptor); }
    const input = fs.openSync(filename, 'r');
    try { changes = streamDigest(input); }
    finally { fs.closeSync(input); }
  } finally { fs.rmSync(directory, {recursive: true, force: true}); }
  const untracked = [];
  for (const name of git('ls-files', '--others', '--exclude-standard', '-z').split('\0').filter(Boolean)) {
    const filename = path.join(repo.path, name), before = fs.lstatSync(filename, {bigint: true});
    let hash;
    if (before.isSymbolicLink()) hash = createHash('sha256').update(fs.readlinkSync(filename, {encoding: 'buffer'})).digest('hex');
    else {
      const descriptor = fs.openSync(filename, 'r');
      try { hash = streamDigest(descriptor); }
      finally { fs.closeSync(descriptor); }
    }
    const after = fs.lstatSync(filename, {bigint: true});
    require(['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].every(key => before[key] === after[key]),
      `source changed while fingerprinting: ${name}`);
    untracked.push([name, hash]);
  }
  require(head === git('rev-parse', 'HEAD').trim() && status === git(...statusArgs), 'source changed while fingerprinting');
  return {head, worktree_digest: digest([head, status, changes, untracked])};
}

export function signal(name, message) {
  const safe = String(message).replaceAll('<', '[').replaceAll('>', ']').replaceAll('\n', ' ');
  console.log(`<signal:${name}>${safe}</signal:${name}>`);
}
