// Check a single rejected sample. Never convert its infrastructure exit into a passing receipt.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {execFileSync} from 'node:child_process';
import {isDeepStrictEqual as same} from 'node:util';
import {parse} from '../lane/bin/test-report.mjs';
import {load} from '../lane/bin/no-new-red.mjs';
import {hash} from '../lane-launcher/group-repair.mjs';
import {require as need} from '../planning-joppa/common.mjs';
import {sampleCommand} from './branch-check.mjs';

const ids = rows => rows.map(row => row.test).sort();
const failures = rows => ids(rows.filter(row => row.outcome === 'fail'));
const valid = value => /^[a-f0-9]{40}$/.test(value);

// The worker can remove its checkout. Compute the merge in a separate object store.
function trees(repo, base, head) {
  need(valid(base) && valid(head) && head !== base, 'Invalid Git inputs');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'isolated-tree-'));
  try {
    const env = {PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
      GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0'};
    const git = (cwd, ...args) => execFileSync('git', args, {cwd, env, timeout: 60000, encoding: 'utf8'}).trim();
    const objects = git(repo.path, 'rev-parse', '--path-format=absolute', '--git-path', 'objects');
    need(!objects.includes(':') && git(repo.path, 'rev-parse', '--is-shallow-repository') === 'false',
      'The configured repository needs complete ancestry');
    git(temp, 'init', '-q', '--bare', '--template=');
    env.GIT_ALTERNATE_OBJECT_DIRECTORIES = objects;
    need(git(temp, 'merge-base', base, head) !== head, 'The head already landed');
    const target = git(temp, 'rev-parse', base + '^{tree}');
    const isolated = git(temp, 'merge-tree', '--write-tree', base, head);
    need(valid(isolated) && isolated !== target, 'Expected one clean, nonempty merge');
    return {target, isolated};
  } finally { fs.rmSync(temp, {recursive: true, force: true}); }
}

function report(context, check, tree, code, full = false) {
  const {root, run, repo, file, bytes} = context;
  const {attempt, receipt, commit} = check;
  const gate = path.dirname(receipt), directory = path.join(gate, 'test-report');
  need(path.dirname(attempt) === path.join(root, 'checks') && path.resolve(attempt) === attempt &&
    receipt === path.resolve(gate, 'receipt.json') && gate.startsWith(attempt + '/') && valid(commit) &&
    check.passed === (code === 0) && !check.skipped && !check.tolerated && !check.compilerFailure &&
    (code === 2 || !check.infrastructure && !check.incomplete), 'Invalid gate attempt');
  const value = JSON.parse(bytes(receipt)), xml = value.test_report;
  const plan = full ? repo.gateCommands : [sampleCommand(repo, [file])];
  need(value.task === 'lander-' + run.slice(-8) && value.repository === repo.path &&
    (full ? value.run === attempt : path.dirname(value.run) === attempt) &&
    path.dirname(gate) === path.join(value.run, 'artifacts/gates') &&
    value.base === commit && value.tree === tree && value.execution_finished === true &&
    !value.interrupted && value.unchanged === true && value.passed === check.passed &&
    same(value.commands, plan) && value.checks.length > 0 && value.checks.length <= plan.length &&
    xml.format === 'junit' && !xml.error && same(repo.testReport, {path: xml.path, format: xml.format, identity: xml.identity}) &&
    path.basename(xml.path) === xml.path, 'Receipt does not match the candidate or check plan');
  for (const [i, row] of value.checks.entries()) {
    need(row.command === plan[i] && row.timed_out === false && row.stdout_matches === true &&
      row.exit_code === (i === value.checks.length - 1 ? code : 0) && row.log === path.join(gate, (i + 1) + '.log') &&
      hash(bytes(row.log)) === row.sha256, 'The check log or exit status changed');
  }
  if (code !== 2) load(receipt, {...value, commands: plan.slice(0, value.checks.length)});
  else need(same(check.incomplete.evidence, value.checks.map(({log, sha256}) => ({log, sha256}))),
    'The incomplete verdict belongs to another log');
  const raw = bytes(path.join(directory, xml.path)), rows = parse(raw, xml.identity);
  need(hash(raw) === xml.sha256 && same(rows, xml.results) && rows.length &&
    (full || rows.every(row => row.file === file && ['pass', 'fail'].includes(row.outcome))),
  'The saved cases differ from the original report');
  const verdict = JSON.parse(bytes(path.join(directory, 'verdict.json')));
  need(verdict.rc === (code ? 1 : 0) && verdict.complete === (code !== 2) &&
    same(verdict.failures.slice().sort(), failures(rows)) && (code === 2 || same(verdict.reasons, [])),
  'The native verdict does not match the report');
  return {rows, directory, verdict};
}

function replay({bytes, parser, file}, {rows, directory, verdict}) {
  need(verdict.mode === 'file' && verdict.entry === file && same(verdict.reasons, [file + ' has no terminal code']),
    'Expected one incomplete file verdict');
  const source = path.join(directory, 'native.jsonl');
  const raw = bytes(source), log = bytes(path.join(directory, 'native.log'));
  const native = parser.readRows(source);
  const proof = parser.reconcile({mode: verdict.mode, entry: file, rc: verdict.rc, ...native,
    log: parser.readLog(log.toString())});
  need(bytes(source).equals(raw) && same(native.errors, []) && native.rows.length === rows.length &&
    native.rows.every(row => row.entry === file && rows.some(r => r.test === row.test && r.outcome === row.status)) &&
    same(ids(native.rows), ids(rows)) && proof.complete === true && same(proof.reasons, []) &&
    same(proof.failures.slice().sort(), failures(rows)), 'The corrected parser did not prove the same failure');
}

export function proveIsolation(context) {
  const {state, pin, repo, bytes} = context;
  const {base, checkpoint, batchInteraction: group, branchChecks: samples} = state;
  const [full] = state.fullCheckHistory, [combined, baseline] = samples;
  const units = samples.slice(2).filter(s => s.tasks.includes(pin.address));
  const [single] = units;
  const cleanRed = single?.passed === false && !single.infrastructure && !single.incomplete &&
    Array.isArray(single.failedTests) && single.failedTests.length > 0 &&
    state.checked?.infrastructure === 'GATE_INCOMPLETE';
  const incompleteSingle = same(single, state.checked) && single.infrastructure === 'GATE_INCOMPLETE' &&
    single.incomplete?.code === 'INCOMPLETE' && same(single.incomplete.files, []);
  need(state.fullCheckCount === 1 && state.fullCheckHistory.length === 1 && group.base === base &&
    group.files.length === 1 && group.tasks.length > 1 && group.tasks.includes(pin.address) &&
    same(combined.tasks, group.tasks) && group.groups[0].receipt === combined.receipt &&
    combined.commit === full.commit && full.commit === checkpoint.commit && full.tree === checkpoint.tree &&
    same(baseline.tasks, []) && baseline.commit === base && units.length === 1 &&
    same(single.tasks, [pin.address]) && (cleanRed || incompleteSingle) &&
    [single, combined, baseline].every(s => s.base === base) &&
    same(JSON.parse(bytes(path.join(single.attempt, 'artifacts/branch-check.json'))), single),
  'No unique isolated failure sample for the requested Task');
  let previous = base;
  need(checkpoint.mergeOrder.length === group.tasks.length && new Set(group.tasks).size === group.tasks.length,
    'Incomplete candidate history');
  for (const [i, step] of checkpoint.mergeOrder.entries()) {
    const item = state.pins.find(row => row.address === group.tasks[i]);
    need(item && step.before === previous && valid(step.after) && step.branch === item.branch && step.head === item.head,
      'The combined merge order does not match the inputs');
    previous = step.after;
  }
  const [file] = group.files;
  need(previous === full.commit && typeof file === 'string' && file && !path.isAbsolute(file) && !file.split('/').includes('..'),
    'Invalid candidate or sample file');
  const {target, isolated} = trees(repo, base, pin.head);
  const scope = {...context, file};
  const original = report(scope, full, full.tree, 1, true);
  const batch = report(scope, combined, full.tree, 1);
  const clean = report(scope, baseline, target, 0);
  const bad = report(scope, single, isolated, cleanRed ? 1 : 2);
  const failed = failures(bad.rows);
  need(failed.length && !failures(clean.rows).length && same(ids(clean.rows), ids(bad.rows)) &&
    same(ids(batch.rows), ids(bad.rows)) && same(failures(original.rows), failed) &&
    same(failures(batch.rows), failed) && same(combined.failedTests.slice().sort(), failed) &&
    (!cleanRed || same(single.failedTests.slice().sort(), failed)) &&
    original.rows.every(row => row.outcome !== 'fail' || row.file === file),
  'The failed identities do not isolate this branch on a green baseline');
  if (!cleanRed) replay(scope, bad);
  return {failed, isolated, target, file, attempt: single.attempt};
}
