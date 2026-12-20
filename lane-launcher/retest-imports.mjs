// Read the archive into memory. Never unpack or execute its contents.
import {execFileSync} from 'node:child_process';
import path from 'node:path';
import {isDeepStrictEqual as equal} from 'node:util';
import {hash, plain} from './group-repair.mjs';
import {digest} from './tester-receipt.mjs';

const check = (ok, text) => { if (!ok) throw Error(text); };
const safe = name => typeof name === 'string' && !/[\\\0\r\n]/.test(name) &&
  name.split('/').every(part => !['', '.', '..', '.git', 'node_modules', 'secrets'].includes(part));

export function frozenFiles(members, source) {
  check(source.identity === digest(members) && equal(source.members, members) &&
    members.every(row => safe(row.name)) && new Set(members.map(row => row.name)).size === members.length,
  'Different frozen runner members');
  const input = plain(source.archive);
  check(hash(input) === source.archive_sha256, 'Different frozen runner archive');
  const tar = (...args) => execFileSync('tar', [...args, '-'], {input, timeout: 30000,
    maxBuffer: 64 << 20, env: {PATH: process.env.PATH, LC_ALL: 'C'}});
  const names = tar('-tf').toString().trimEnd().split('\n');
  const rows = tar('--numeric-owner', '-tvf').toString().trimEnd().split('\n');
  check(equal(names, members.map(row => row.name)) && rows.length === names.length,
    'Different runner archive entries');
  const bytes = tar('-xOf'), files = new Map();
  let offset = 0;
  for (const [i, row] of members.entries()) {
    // Numeric ownership is "links uid gid" on BSD tar and "uid/gid" on GNU tar.
    const match = /^-\S+\s+(?:\d+\s+\d+\s+\d+|\d+\/\d+)\s+(\d+)\s/.exec(rows[i]);
    check(match, 'Expected a regular runner file');
    const end = offset + Number(match[1]), raw = bytes.subarray(offset, end);
    check(end <= bytes.length && hash(raw) === row.sha256, 'Different frozen runner file');
    files.set(row.name, raw);
    offset = end;
  }
  check(offset === bytes.length, 'Unexpected runner archive data');
  return files;
}

const named = /(?:^|[\n;}])\s*(?:import|export)\s*(?:[\w$]+\s*,\s*)?\{([^}]*)\}\s*from\s*['"](\.{1,2}\/[^'"]+)['"]/g;
const stars = /(?:^|[\n;}])\s*export\s*\*\s*from\s*['"](\.{1,2}\/[^'"]+)['"]/g;

function scanModule(parser, name, bytes) {
  if (!/\.(?:mjs|js|cjs)$/.test(name)) return {imports: new Map(), exports: [], stars: []};
  const source = bytes.toString(), scan = parser.scan(source), imports = new Map();
  const resolve = spec => {
    const target = path.posix.join(path.posix.dirname(name), spec);
    check(safe(target), 'Invalid runner import');
    return target;
  };
  for (const row of scan.imports) if (/^\.{1,2}\//.test(row.path)) imports.set(resolve(row.path), []);
  // The parser exposes module paths. Read named bindings only for the imports it found.
  for (const [, list, spec] of source.matchAll(named)) {
    const bindings = imports.get(resolve(spec));
    if (bindings) for (const item of list.split(',')) {
      const binding = item.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0].trim();
      if (/^[A-Za-z_$][\w$]*$/.test(binding) && binding !== 'default') bindings.push(binding);
    }
  }
  return {imports, exports: scan.exports, stars: [...source.matchAll(stars)].map(([, spec]) => resolve(spec))};
}

// Resolve missing files and missing named exports in rounds. Each path can change only once.
export function completeImports(files, replace) {
  const parser = new Bun.Transpiler({loader: 'js'}), modules = new Map();
  const load = name => {
    if (!modules.has(name)) modules.set(name, scanModule(parser, name, files.get(name)));
    return modules.get(name);
  };
  const provides = (name, symbol, seen = new Set()) => {
    if (!files.has(name) || seen.has(name)) return false;
    seen.add(name);
    const mod = load(name);
    return mod.exports.includes(symbol) || mod.stars.some(target => provides(target, symbol, seen));
  };
  for (;;) {
    const needed = new Set(), seen = new Set();
    const queue = [...files.keys()].filter(name => name.startsWith('tester/'));
    while (queue.length) {
      const name = queue.pop();
      if (seen.has(name)) continue;
      seen.add(name);
      for (const [target, bindings] of load(name).imports) {
        if (!files.has(target) || bindings.some(symbol => !provides(target, symbol))) needed.add(target);
        if (files.has(target)) queue.push(target);
      }
    }
    if (!needed.size) return;
    for (const target of needed) {
      check(target.startsWith('tester/'), 'Runner imports require an unauthorized file');
      replace(target);
      modules.delete(target);
    }
  }
}
