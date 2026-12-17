// Compiler diagnostics stop the candidate before test isolation.
import fs from 'node:fs';
import path from 'node:path';
import {stripVTControlCharacters} from 'node:util';

const defaults = [String.raw`\berror TS\d+:`, String.raw`\bTS\d+: error\b`,
  String.raw`\bNo matching export in\b`, String.raw`\bdoes not provide an export named\b`];
export function compilerFailure(attempt, patterns = defaults) {
  if (!Array.isArray(patterns) || !patterns.length || patterns.some(pattern => typeof pattern !== 'string'))
    throw new Error('compilerFailurePatterns must contain regular expressions');
  const expressions = patterns.map(pattern => new RegExp(pattern));
  const diagnostics = [];
  const walk = (folder, depth) => {
    if (depth < 0 || !fs.existsSync(folder)) return;
    for (const entry of fs.readdirSync(folder, {withFileTypes: true})) {
      const file = path.join(folder, entry.name);
      if (entry.isDirectory() && !entry.name.startsWith('setup-')) walk(file, depth - 1);
      else if (entry.isFile() && entry.name.endsWith('.log')) {
        const fd = fs.openSync(file, 'r');
        try {
          const bytes = Buffer.alloc(Math.min(fs.fstatSync(fd).size, 2 * 1024 * 1024));
          fs.readSync(fd, bytes, 0, bytes.length, 0);
          let text = bytes.toString('utf8');
          if (fs.fstatSync(fd).size > bytes.length) {
            fs.readSync(fd, bytes, 0, bytes.length, fs.fstatSync(fd).size - bytes.length);
            text += '\n' + bytes.toString('utf8');
          }
          for (const line of text.replace(/\x1b\[[0-9;]*m/g, '').split('\n')) {
            if (expressions.some(expression => expression.test(line)) && diagnostics.length < 50)
              diagnostics.push({log: file, message: line.slice(0, 2000)});
          }
        } finally { fs.closeSync(fd); }
      }
    }
  };
  walk(attempt, 7);
  return diagnostics.length ? {code: 'BUILD_FAILED', diagnostics} : null;
}

// Resolve package names from the failed candidate, never from installed dependencies.
function workspaceRoots(checkout, tracked, git) {
  const roots = new Map();
  if (!tracked.has('package.json')) return roots;
  const manifest = file => JSON.parse(git(checkout, 'cat-file', 'blob', 'HEAD:' + file));
  try {
    const {workspaces} = manifest('package.json');
    const patterns = Array.isArray(workspaces) ? workspaces : workspaces?.packages;
    if (!Array.isArray(patterns) || patterns.some(pattern => typeof pattern !== 'string' || pattern.startsWith('!')))
      return roots;
    for (const file of tracked) {
      if (!file.endsWith('/package.json')) continue;
      const dir = path.posix.dirname(file);
      if (!patterns.some(pattern => path.posix.matchesGlob(dir, pattern.replace(/^\.\//, '').replace(/\/$/, '')))) continue;
      const {name} = manifest(file);
      if (typeof name === 'string') roots.set(name, roots.has(name) ? null : dir);
    }
    return roots;
  } catch { return new Map(); }
}

export function compilerOwners(state, heads, failure, git) {
  const tracked = new Set(git(state.checkout, 'ls-files', '-z').split('\0').filter(Boolean));
  const found = new Set();
  let roots;
  for (const {message} of failure.diagnostics) {
    const prefix = /^\s*(?!error TS\d+:)((?:@[\w.-]+\/)?[\w.-]+)\s+[\w.:-]+:\s+/.exec(message);
    const text = message.slice(prefix?.[0].length ?? 0).trimStart();
    const location = /^(.+?)(?=\(\d+,\s*\d+\)|:\d+(?:\D|$)|:?\s+(?:- )?error TS\d+:)/.exec(text);
    let file = location?.[1].replace(/^\.\//, '');
    if (file?.startsWith(state.checkout + '/')) file = file.slice(state.checkout.length + 1);
    else if (prefix) {
      if (!file) continue;
      roots ??= workspaceRoots(state.checkout, tracked, git);
      const dir = roots.get(prefix[1]);
      if (!dir || file.includes('\\') || file.split('/').some(part => !part || part === '.' || part === '..')) continue;
      const relative = dir + '/' + file;
      if (file.startsWith(dir + '/') && tracked.has(file)) {
        if (tracked.has(relative)) continue;
      } else file = relative;
    }
    if (tracked.has(file)) found.add(file);
    else if (!prefix) {
      // A missing-export message can quote a path before another location.
      for (const match of text.matchAll(/"([^"]+)"|'([^']+)'|[^\s"']+/g)) {
        const token = (match[1] ?? match[2] ?? match[0]).replace(/^\.\//, '');
        if (tracked.has(token)) found.add(token);
      }
    }
  }
  const files = [...tracked].filter(file => found.has(file));
  const owners = heads.filter(item => git(state.checkout, 'diff', '--name-only', '-z',
    `${state.base}...${item.head}`).split('\0').some(file => files.includes(file)));
  return {...failure, files, owners: owners.map(({address, branch, head}) => ({address, branch, head})),
    attribution: new Set(owners.map(item => item.branch)).size === 1 ? 'single_branch' : 'unresolved'};
}

function failureSummary(log) {
  const fd = fs.openSync(log, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const bytes = Buffer.alloc(Math.min(size, 128 * 1024));
    const offset = size - bytes.length;
    fs.readSync(fd, bytes, 0, bytes.length, offset);
    const lines = stripVTControlCharacters(bytes.toString('utf8')).split('\n');
    // Ignore a partial line at the start of the log tail.
    let test;
    for (const raw of lines.slice(offset ? 1 : 0)) {
      const line = raw.replace(/^[^|]*:test\s*\|/, '').trim();
      if (!line) continue;
      if (test && /^(?:AssertionError\b|(?:Type|Range|Reference|Syntax)?Error:|expect\()/.test(line))
        return ('FAIL ' + test + '\n' + line).slice(0, 2000);
      test = /^FAIL\s+(\S.* > \S.*)$/.exec(line)?.[1];
    }
  } finally { fs.closeSync(fd); }
}

export function gateError(receipt, process) {
  if (process.error) return process.error.message;
  if (process.signal) return 'Gate stopped by ' + process.signal;
  const failed = receipt?.checks?.find(check => check.exit_code !== 0 || check.stdout_matches === false);
  const report = receipt?.test_report;
  const rows = report?.error ? undefined : report?.results;
  if (Array.isArray(rows) && rows.length) {
    const row = rows.find(row => row?.outcome === 'fail' && typeof row.test === 'string' && row.test.trim());
    if (row) {
      const name = row.file && !row.test.startsWith(row.file + ' > ') ? row.file + ' > ' + row.test : row.test;
      return stripVTControlCharacters(['FAIL ' + name, row.message].filter(Boolean).join('\n')).slice(0, 2000);
    }
  } else if (failed?.log && fs.existsSync(failed.log)) {
    const summary = failureSummary(failed.log);
    if (summary) return summary;
  }
  const log = failed?.log || receipt?.checks?.at(-1)?.log;
  const reason = report?.error ? ' (' + stripVTControlCharacters(report.error).slice(0, 500) + ')' : '';
  return 'Gate exited ' + (failed?.exit_code || process.status) + reason + (log ? '; log: ' + log : ' without a log');
}
