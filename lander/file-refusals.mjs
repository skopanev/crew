// An early size refusal is a scheduling hint. Only a fresh gate can approve the next batch.
import fs from 'node:fs';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify, stripVTControlCharacters, isDeepStrictEqual as equal} from 'node:util';
import {hash} from '../lane/bin/gate-files.mjs';
import {recordedPrepushProof} from './prepush-failure.mjs';

const exec = promisify(execFile);
const oid = value => typeof value === 'string' && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(value);
const plain = file => {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > 4 * 1024 * 1024 || fs.realpathSync(file) !== file) throw Error('Invalid gate evidence');
  return fs.readFileSync(file);
};

// Match only complete diagnostics from the verified early phase. The marker counts checked files, not violations.
export function diagnostics(repo, proof, strict) {
  const {log, base, heads, commit, tree} = proof;
  if (!oid(commit) || !oid(tree) || path.basename(log) !== '1.log') return [];
  const file = path.join(path.dirname(log), 'receipt.json');
  const bytes = plain(file), output = plain(log);
  if (hash(bytes) !== proof.receiptHash || hash(output) !== proof.logHash) return [];
  const receipt = JSON.parse(bytes), cwd = receipt.cwd;
  const candidate = {commit, tree, heads: heads.map(head => ({head}))};
  if (!path.isAbsolute(cwd) || !equal(proof, recordedPrepushProof({base, checkout: cwd}, repo, candidate,
    receipt.run, file, receipt))) return [];
  const lines = stripVTControlCharacters(output.toString('utf8')).trimEnd().split(/\r?\n/).slice(0, -2);
  const started = lines.findLastIndex(line => line.startsWith('[lander] early-max-lines started '));
  if (started < 0) return [];
  const failures = [];
  for (let i = started + 1; i < lines.length; i++) {
    const row = lines[i].match(/^\s+\d+:\d+\s+error\s+File has too many lines \((\d+)\)\. Maximum allowed is (\d+)\.?\s+max-lines\s*$/);
    const inline = lines[i].match(/^\[lander\] early max-lines: (.+):\d+:\d+ File has too many lines \((\d+)\)\. Maximum allowed is (\d+)\.?$/);
    if (!row && !inline) {
      if (strict && (/^\s*\d+:\d+\s+error\b|File has too many lines|^\[lander\] early max-lines:/.test(lines[i]))) return [];
      continue;
    }
    if (row && !lines[i - 1].startsWith(cwd + path.sep)) return [];
    const name = row ? lines[i - 1].slice(cwd.length + 1) : inline[1];
    const [count, limit] = (row || inline).slice(-2).map(Number);
    if (!name || /[\x00-\x1f\\\uFFFD]/.test(name) || name.split('/').some(s => !s || s === '.' || s === '..') ||
        !Number.isSafeInteger(count) || !Number.isSafeInteger(limit) || limit < 1 || count <= limit) return [];
    failures.push({name, count, limit});
  }
  if (strict) {
    if (new Set(failures.map(row => row.name)).size !== failures.length) return [];
    const totals = lines.slice(started + 1).filter(line => /^✖/.test(line));
    if (totals.length && (totals.length !== 1 || Number(totals[0].match(/\((\d+) errors?,/)?.[1]) !== failures.length)) return [];
  }
  return failures;
}

// Count blank lines unless the verified early check uses the policy that excludes them.
// Reject ambiguous multi-line strings. Do not execute code or load lint configuration from a candidate.
function baseFits(text, limit, name, policy) {
  const lines = text.split(/\r\n|[\n\r\u2028\u2029]/);
  if (lines.at(-1) === '') lines.pop();
  if (lines.length <= limit) return true;
  if (!/\.[cm]?[jt]s$/.test(name)) return false;
  const skipBlank = policy?.version === 'max-lines-1' && policy.exitCode === 2 &&
    policy.early?.phase === 'early-max-lines' && policy.early.marker === 'LANDER_EARLY_MAX_LINES_FAILED';
  let count = 0, doc = false;
  for (const line of lines) {
    const row = line.trim();
    if (skipBlank && !row) continue;
    if (doc) {
      if (row.includes('*/')) {
        if (row.indexOf('*/') !== row.length - 2) return false;
        doc = false;
      }
    } else if (row === '/**') doc = true;
    else if (!row.startsWith('//')) {
      const code = row.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`/g, '');
      if (/\\$/.test(row) || code.includes('`')) return false;
      count++;
    }
  }
  return !doc && count <= limit;
}

// Memoize by the pinned base and head only within one queue read. Git never fetches missing objects.
export function sizeAttribution(repo, signal, checkedTarget) {
  const changes = new Map(), baselines = new Map();
  const git = async (...args) => {
    const {stdout} = await exec('git', ['--no-replace-objects', '-C', repo.path, ...args],
      {signal, timeout: 5000, maxBuffer: 4 * 1024 * 1024, env: {...process.env, GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0'}});
    if (stdout.includes('\uFFFD')) throw Error('Ambiguous Git output');
    return stdout;
  };
  const changed = async (base, head) => {
    const ancestor = (await git('merge-base', '--all', base, head)).trim();
    if (!oid(ancestor)) throw Error('Ambiguous merge base');
    // No rename detection: both the deleted source and the added destination matter.
    const names = await git('diff', '--name-only', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', ancestor, head, '--');
    return {ancestor, paths: new Set(names.split('\0').filter(Boolean))};
  };
  const touches = (base, head) => {
    const id = base + ':' + head;
    if (!changes.has(id)) changes.set(id, changed(base, head));
    return changes.get(id);
  };
  const baseline = async (base, name, limit) => {
    const entry = await git('ls-tree', '-z', base, '--', ':(literal)' + name);
    if (!entry) return '';
    const blob = entry.split('\t', 1)[0].match(/^100(?:644|755) blob ([a-f0-9]+)$/)?.[1];
    if (!oid(blob)) return;
    // A strict replay can prove the exact target blob and limit with ESLint.
    if (checkedTarget?.base === base && equal(checkedTarget.files.get(name), {blob, limit})) return entry;
    if (baseFits(await git('cat-file', 'blob', blob), limit, name, repo.prepushFailure)) return entry;
  };
  const entryAt = (base, name, limit) => {
    const id = JSON.stringify([base, name, limit]);
    if (!baselines.has(id)) baselines.set(id, baseline(base, name, limit));
    return baselines.get(id);
  };
  return async (proof, diagnostic, base, heads) => {
    const {name, limit} = diagnostic;
    const entry = await entryAt(proof.base, name, limit);
    if (entry === undefined) return;
    const contributors = [];
    for (const head of new Set(proof.heads)) {
      if (!(await touches(proof.base, head)).paths.has(name)) continue;
      if (!heads.includes(head)) return;
      contributors.push(head);
    }
    if (!contributors.length) return;
    if (base !== proof.base) {
      // Only a proved single contributor can carry over. Require identical file and branch inputs.
      if (contributors.length !== 1 || await entryAt(base, name, limit) !== entry) return;
      const head = contributors[0];
      if ((await touches(base, head)).ancestor !== (await touches(proof.base, head)).ancestor) return;
    }
    // A new contributor may fix the file. Recheck that combination normally.
    for (const head of heads) {
      if (!contributors.includes(head) && (await touches(base, head)).paths.has(name)) return;
    }
    return {...diagnostic, contributors, base, proofBase: proof.base};
  };
}

export function fileRefusals(repo, proofs, signal, {requireAll = false} = {}) {
  const match = sizeAttribution(repo, signal), evidence = new Map();
  return async (base, heads) => {
    if (!oid(base) || !heads.every(oid) || heads.length > 50) return [];
    const matches = new Map();
    for (const proof of proofs) {
      if (!proof.heads.some(h => heads.includes(h))) continue;
      try {
        signal?.throwIfAborted();
        if (!evidence.has(proof)) evidence.set(proof, diagnostics(repo, proof, requireAll));
        for (const row of evidence.get(proof)) {
          const hint = await match(proof, row, base, heads);
          if (!hint && requireAll) return [];
          if (hint) matches.set(JSON.stringify([hint.name, hint.contributors]), hint);
        }
      } catch {
        signal?.throwIfAborted();
        if (requireAll) return [];
        // Missing historical data cannot extend an exact refusal to another batch.
      }
    }
    return [...matches.values()];
  };
}
