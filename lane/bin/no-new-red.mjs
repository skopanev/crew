// Compare complete reports for the same target. Only the last command can report test failures.
import path from 'node:path';
import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {digest, encode, equal, file, object, read, require, resolvePath, sortText, within} from './gate-files.mjs';

const check = (ok, message) => require(ok, 'no-new-red refused: ' + message);
const git = (...args) => spawnSync('git', args, {encoding: 'utf8', timeout: 120000});

export function load(filename, receipt = null) {
  filename = resolvePath(filename);
  const root = path.dirname(filename);
  receipt ??= read(filename);
  const {commands, checks, test_report: report} = receipt;
  check(Array.isArray(commands) && commands.length && Array.isArray(checks) && checks.length === commands.length,
    'incomplete gate plan in ' + filename);
  for (const [i, row] of checks.entries()) {
    const log = resolvePath(row.log || '');
    check(equal(commands[i], row.command) && within(root, log) && digest(log) === row.sha256,
      'gate log does not match ' + filename);
    check(!row.timed_out && (row.exit_code === 0 || (i === checks.length - 1 && row.exit_code === 1)) &&
      row.stdout_matches === true, 'gate ' + (i + 1) + ' exited ' + row.exit_code + ' in ' + filename);
  }
  check(receipt.unchanged === true, 'checks changed the candidate in ' + filename);
  check(object(report) && !report.error && Array.isArray(report.results),
    'no complete test report in ' + filename + ': ' + (report?.error || 'missing'));
  const xml = resolvePath(path.isAbsolute(report.path) ? report.path : root + '/test-report/' + report.path);
  check(within(root, xml) && file(xml) && digest(xml) === report.sha256, 'test report does not match ' + filename);
  const outcomes = new Map();
  for (const {test, outcome} of report.results) {
    check(!outcomes.has(test) && ['pass', 'fail', 'skip'].includes(outcome), 'duplicate or unknown test result in ' + filename);
    outcomes.set(test, outcome);
  }
  const code = checks.at(-1).exit_code;
  check([...outcomes.values()].includes('fail') === (code === 1),
    'test command exit ' + code + ' disagrees with its report in ' + filename);
  return [receipt, outcomes];
}

export function green(filename, receipt) {
  if (process.env.NO_NEW_RED !== 'last' && !process.env.NOT_REPRODUCED?.trim()) return true;
  try { return ![...load(filename, receipt)[1].values()].includes('fail'); }
  catch { return false; }
}

export function compare(baseline, candidate) {
  const [base, before] = load(baseline), [current, after] = load(candidate);
  check(base.checks.at(-1).exit_code === 1, 'the baseline is not red in its designated test command');
  check(['commands', 'repository', 'module', 'cwd', 'timeout_seconds'].every(k => equal(base[k], current[k])) &&
    ['path', 'format', 'identity'].every(k => base.test_report[k] === current.test_report[k]),
  'baseline and candidate used different commands, report settings or scope');
  const tree = git('rev-parse', base.base + '^{tree}');
  check(tree.status === 0 && tree.stdout.trim() === base.tree, 'the baseline did not check the clean target tree');
  check(git('merge-base', '--is-ancestor', base.base, current.base).status === 0,
    'the candidate is not built on the baseline target');
  for (const [name, outcome] of before) {
    if (outcome !== 'skip') check(['pass', 'fail'].includes(after.get(name)),
      'executed baseline test is ' + (after.get(name) || 'missing') + ' in the candidate: ' + name);
  }
  const names = outcome => [...after.keys()].filter(name => after.get(name) === outcome).sort(sortText);
  for (const [outcome, label] of [['skip', 'skipped'], ['fail', 'failing']]) {
    const added = names(outcome).filter(name => before.get(name) !== outcome);
    check(!added.length, 'new ' + label + ' tests: ' + added.slice(0, 5).join(', '));
  }
  return names('fail');
}

export function pointer(root, settings) {
  const current = path.join(root, 'current.json');
  if (fs.existsSync(current) || process.env.NO_NEW_RED !== 'last') return [read(current), null];
  const proof = read(path.join(root, 'no-new-red.json'));
  const baseline = resolvePath(proof.baseline), candidate = resolvePath(proof.candidate);
  check(within(path.dirname(resolvePath(process.env.MEDULLA_RUN_DIR)), baseline) &&
    digest(baseline) === proof.baseline_sha256 && digest(candidate) === proof.candidate_sha256,
  'the baseline is outside this batch, or a receipt has changed');
  const report = read(candidate).test_report;
  check(settings && Object.keys(settings).every(k => report?.[k] === settings[k]),
    'the candidate does not use the configured test report');
  compare(baseline, candidate);
  return [{receipt: candidate, sha256: proof.candidate_sha256}, proof];
}

if (import.meta.main ?? (process.argv[1] && resolvePath(process.argv[1]) === fileURLToPath(import.meta.url))) {
  try {
    const [mode, first, second] = process.argv.slice(2);
    if (mode === 'base' && process.argv.length === 4) console.log(read(read(first).baseline).base);
    else if (mode === 'compare' && process.argv.length === 5) console.log(encode({tolerated: compare(first, second)}));
    else throw new Error('usage: no-new-red.mjs compare BASELINE CANDIDATE | base PROOF');
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
