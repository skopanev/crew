// A retry proof keeps the original failed receipt and every independent file sample.
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {digest, encode, equal, file, hash, identity, object, read, require, resolvePath, sortText, uuid, within} from './gate-files.mjs';
import {execute} from './gate-process.mjs';
import {load} from './no-new-red.mjs';
import * as report from './test-report.mjs';

const git = (...args) => execFileSync('git', args, {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  timeout: 120000, env: {...process.env, GIT_LITERAL_PATHSPECS: '1'}}).trim();

function policy() {
  const text = process.env.NOT_REPRODUCED?.trim();
  if (!text) return null;
  const value = JSON.parse(text);
  require(object(value) && Object.keys(value).sort().join() === 'attempts,command' && [1, 2].includes(value.attempts) &&
    Array.isArray(value.command) && value.command.length &&
    value.command.every(arg => typeof arg === 'string' && arg && !arg.includes('\0')), 'invalid NOT_REPRODUCED policy');
  return value;
}

function confined(root, name) {
  const resolved = resolvePath(name);
  require(within(resolvePath(root), resolved) && file(resolved), 'retry artifact leaves its receipt directory or is missing');
  return resolved;
}

function scope(receipt) {
  const who = identity(), {base, tree, commands, timeout_seconds} = receipt;
  require(Object.keys(who).every(k => receipt[k] === who[k]) && git('rev-parse', 'HEAD') === base &&
    git('rev-parse', 'HEAD^{tree}') === tree && !git('status', '--porcelain') && Number.isInteger(timeout_seconds) &&
    timeout_seconds > 0, 'retry scope, candidate or clean tree changed');
  return {...who, base, tree, commands, timeout_seconds};
}

function results(root, entry, started) {
  const settings = report.config();
  require(object(entry) && settings && Object.keys(settings).every(k => settings[k] === entry[k]) && !entry.error,
    'retry report settings changed or report is incomplete');
  const xml = confined(root, path.join(root, 'test-report', entry.path)), data = fs.readFileSync(xml);
  require(hash(data) === entry.sha256, 'retry report hash changed');
  require(fs.statSync(xml).mtimeMs >= Math.trunc(started) * 1000, 'retry report is stale');
  const rows = report.parse(data, settings.identity);
  require(equal(rows, entry.results), 'retry report results differ from hashed XML');
  return rows;
}

function initial(name, receipt, prefix = false) {
  load(name, prefix ? {...receipt, commands: receipt.commands.slice(0, receipt.checks.length)} : receipt);
  const context = scope(receipt);
  require(receipt.unchanged === true && receipt.passed === false && !('not_reproduced' in receipt) &&
    receipt.checks.every(c => Number.isInteger(c.exit_code)), 'initial gate is incomplete');
  require(receipt.checks.at(-1).exit_code === 1, 'initial test command is not red');
  const rows = results(path.dirname(name), receipt.test_report, Math.min(...receipt.checks.map(c => c.started_at)));
  require(rows.every(r => r.outcome === 'skip' || r.file), 'an executed identity has no file');
  const files = [...new Set(rows.filter(r => r.outcome === 'fail').map(r => r.file))].sort(sortText);
  require(files.length, 'initial gate has no failed file');
  for (const item of files) {
    require(typeof item === 'string' && !/^[-/]|[\\\x00-\x1f]/.test(item) &&
      item.split('/').every(part => part && part !== '.' && part !== '..') &&
      within(context.cwd, resolvePath(item)), 'failed test has no safe relative file');
    require(git('ls-files', '--error-unmatch', '--', item) === item && file(item) && !fs.lstatSync(item).isSymbolicLink(),
      'failed file is not one tracked regular file');
  }
  return {context, rows, files};
}

async function sample(folder, receipt, config, filename, attempt, signal) {
  fs.mkdirSync(folder);
  const previous = process.env[report.ENV], state = report.begin(folder);
  const argv = [...config.command, filename], started = Date.now() / 1000, log = path.join(folder, 'output.log');
  let code, entry;
  try {
    code = (await execute(argv, log, receipt.timeout_seconds, {sample: true, signal})).exit_code;
    entry = report.finish(state, started);
  } finally {
    if (previous == null) delete process.env[report.ENV];
    else process.env[report.ENV] = previous;
  }
  const value = {file: filename, attempt, argv, scope: scope(receipt), base: receipt.base, tree: receipt.tree,
    directory: folder, exit_code: code, started_at: started, finished_at: Date.now() / 1000,
    log, sha256: digest(log), test_report: entry};
  const green = code === 0 && entry?.results?.length && !entry.error &&
    entry.results.every(row => ['pass', 'skip'].includes(row.outcome));
  value.result = green ? 'green' : code === 1 ? 'red' : 'incomplete';
  fs.writeFileSync(path.join(folder, 'sample.json'), encode(value, true));
  return value;
}

function checkedSample(root, value, context, config, filename, attempt, expected, red = false) {
  const folder = resolvePath(value.directory);
  require(within(root, folder) && folder !== root, 'sample directory leaves the original receipt');
  const log = confined(folder, value.log);
  require(equal(value.scope, context) && value.base === context.base && value.tree === context.tree &&
    equal(value.argv, [...config.command, filename]) && value.file === filename && value.attempt === attempt &&
    value.exit_code === (red ? 1 : 0) && value.result === (red ? 'red' : 'green') && digest(log) === value.sha256 &&
    Number.isFinite(value.started_at) && Number.isFinite(value.finished_at) && value.finished_at >= value.started_at,
  'sample command, scope, result, time or log differs');
  const rows = results(folder, value.test_report, value.started_at);
  const executed = new Set(rows.filter(row => row.outcome !== 'skip').map(row => row.test));
  require(!red || rows.some(row => row.outcome === 'fail' && expected.get(row.test) === 'fail'),
    'file sample did not reproduce the original failure');
  require(rows.every(row => row.file === filename && (row.outcome === 'pass' || red && row.outcome === 'fail' ||
    (row.outcome === 'skip' && expected.get(row.test) === 'skip'))) &&
    [...expected].every(([test, outcome]) => outcome === 'skip' || executed.has(test)),
  'sample omits or skips an executed identity, or has a failure');
  return folder;
}

function* attempts(rows, files, config) {
  for (const filename of files) {
    const expected = new Map(rows.filter(r => r.file === filename).map(r => [r.test, r.outcome]));
    for (let i = 1; i <= config.attempts; i++) yield [filename, i, expected];
  }
}

// A sample can request one fresh full run. It cannot authorize publication.
export async function fileFirst(name, receipt, signal) {
  const config = policy(), root = path.dirname(name);
  const {context, rows, files} = initial(name, receipt, true);
  if (files.length !== 1) return false;
  const [filename, attempt, expected] = attempts(rows, files, config).next().value;
  const value = await sample(path.join(root, 'rerun-' + uuid()), receipt, config, filename, attempt, signal);
  checkedSample(root, value, context, config, filename, attempt, expected, value.exit_code === 1);
  receipt.file_sample = {directory: value.directory, result: value.result, sha256: digest(path.join(value.directory, 'sample.json'))};
  return value.result === 'green';
}

export function checkCoverage(before, after) {
  const current = new Map(after.map(row => [row.test, row]));
  for (const row of before) {
    const next = current.get(row.test);
    require(next && row.file === next.file && (row.outcome === 'skip' || next.outcome !== 'skip'),
      'full confirmation lost a test or skipped an executed test');
  }
}

export async function run(name, receipt, signal) {
  try {
    const config = policy();
    if (!config) return null;
    name = resolvePath(name);
    const {context, rows, files} = initial(name, receipt);
    const root = path.dirname(name), original = path.join(root, 'initial.json');
    const tmp = path.join(root, 'initial-' + uuid() + '.tmp');
    try {
      fs.writeFileSync(tmp, encode(receipt, true), {flag: 'wx'});
      fs.linkSync(tmp, original);
    } finally { fs.rmSync(tmp, {force: true}); }
    const proof = {schema: 1, status: 'not_reproduced', scope: context, policy: config,
      initial: {path: original, sha256: digest(original)}, filenames: files, reruns: []};
    for (const [filename, attempt, expected] of attempts(rows, files, config)) {
      const value = await sample(path.join(root, 'rerun-' + uuid()), receipt, config, filename, attempt, signal);
      proof.reruns.push(value);
      checkedSample(root, value, context, config, filename, attempt, expected);
    }
    scope(receipt);
    return proof;
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}

export function verify(name, receipt) {
  if (!('not_reproduced' in receipt)) return false;
  require(process.env.GATE_RETRY_FILE_FIRST !== '1' && !process.env.GATE_RESOURCE_INDEX,
    'file samples cannot replace full confirmation');
  const {not_reproduced: proof, ...rest} = receipt, config = policy();
  require(config && proof?.schema === 1 && proof.status === 'not_reproduced' && equal(proof.policy, config),
    'retry proof or policy is invalid');
  const root = path.dirname(resolvePath(name)), original = confined(root, proof.initial.path);
  require(original === path.join(root, 'initial.json') && digest(original) === proof.initial.sha256, 'initial snapshot changed');
  const raw = read(original);
  // The snapshot precedes the reruns. Only a passing final receipt can mark execution complete.
  const expected = {...rest, passed: false};
  if ('execution_finished' in raw) {
    require(rest.execution_finished === rest.passed, 'retry completion state differs');
    expected.execution_finished = false;
  }
  require(equal(raw, expected), 'original gate checks or results changed');
  const {context, rows, files} = initial(name, raw);
  require(equal(proof.scope, context) && equal(proof.filenames, files), 'retry scope or failed-file set changed');
  require(Array.isArray(proof.reruns) && proof.reruns.length === files.length * config.attempts,
    'retry samples are incomplete');
  const seen = new Set();
  for (const args of attempts(rows, files, config)) {
    const folder = checkedSample(root, proof.reruns[seen.size], context, config, ...args);
    require(!seen.has(folder), 'two samples reuse one report directory');
    seen.add(folder);
  }
  return true;
}
