// Inspect the whole plan and both merges. No receipt, manifest or return can result from this preview.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {isDeepStrictEqual as equal} from 'node:util';
import {hash, need, verifyPins} from './group-repair.mjs';
import {clearance} from './review-clearance.mjs';
import {bytes} from './host-pressure.mjs';
import {contractDigest} from './joppa-common.mjs';
import {requireCurrentParent} from './parent-state.mjs';
import {reviewGit, unpackResolution} from './review-source.mjs';
import {withinTaskPaths} from './task-contract.mjs';

const fields = ['kind', 'status', 'task', 'task_revision', 'ac_revision', 'repository', 'branch', 'source_head',
  'target', 'target_head', 'base', 'source', 'source_revision', 'test', 'test_revision', 'step', 'before', 'after', 'paths'];
const kit = ['bundle', 'bundle_sha256', 'fix', 'fix_tree', 'expected_tree'];
const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;
const line = value => typeof value === 'string' && value.length && value.trim() === value && !/[\r\n\0]/.test(value);

const patchFields = ['test_path', 'before_blob', 'after_blob', 'patch_sha256', 'review_node', 'review_id'];
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

export function previewInput(pins, allowed, testReview) {
  need(testReview === undefined || pins.kind === 'whole_task_preview', 'Unexpected separate review');
  if (pins.kind !== 'whole_task_preview') return false;
  need(allowed === true, 'A whole Task preview requires --dry-run');
  const bundled = Object.hasOwn(pins, 'bundle');
  const extra = testReview !== undefined;
  if (extra) need(bundled && digest(testReview) && digest(pins.patch_sha256) &&
    sha(pins.before_blob) && sha(pins.after_blob) && pins.before_blob !== pins.after_blob &&
    line(pins.test_path) && /\.test\.[cm]?[jt]sx?$/.test(pins.test_path) &&
    /^bug:[\w-]+$/.test(pins.review_node) && line(pins.review_id), 'Expected one pinned Test patch and separate review');
  need(equal(Object.keys(pins).sort(), fields.concat(bundled ? kit : [], extra ? patchFields : []).sort()) &&
    pins.status === 'review_only' && /^source:[\w-]+$/.test(pins.source) && /^test:[\w-]+$/.test(pins.test) &&
    [pins.source_revision, pins.test_revision, pins.step].every(positive) &&
    [pins.before, pins.after].every(line) && pins.before !== pins.after &&
    [pins.base, pins.source_head, pins.target_head].every(sha) && pins.base !== pins.target_head &&
    (!bundled || pins.bundle === pins.task.replace(':', '-') + '.bundle' && sha(pins.fix) &&
      sha(pins.fix_tree) && pins.expected_tree === pins.fix_tree && /^[a-f0-9]{64}$/.test(pins.bundle_sha256)),
  'Expected only the whole Task review fields and one complete optional bundle');
  return true;
}

function reference(row, address, revision) {
  requireCurrentParent(row);
  need(row.address === address && row.historical === false && row.document.present &&
    row.current_revision === revision && row.document.revision === revision &&
    /^[a-f0-9]{64}$/.test(row.contract_hash), 'The review reference changed');
  return {address, revision, contractHash: row.contract_hash, digest: contractDigest(row)};
}

export function previewInstruction(node, source, test, pins) {
  const {step, before, after} = pins, {body, implements: tests} = node.document.data;
  const policy = reference(source, pins.source, pins.source_revision);
  const check = reference(test, pins.test, pins.test_revision);
  need(test.document.parent === node.document.parent && equal(tests, [test.address]) &&
    typeof body === 'string' && body.split(before).length === 2, 'Expected one linked Test and one exact instruction');
  const lines = body.split('\n').filter(row => row.startsWith(step + '. '));
  need(lines.length === 1 && lines[0].slice(String(step).length + 2).includes(before),
    'The instruction must belong to the selected step');
  const proposed = body.replace(before, () => after);
  return {policy, test: check, step, before, after, bodyHash: hash(body), proposedBodyHash: hash(proposed),
    changeHash: hash(JSON.stringify([body, proposed]))};
}

// The reviewer signs a separate subject before the operator supplies the comment hash.
export function testPatchSubject(pins) {
  return hash(JSON.stringify([pins.task, pins.task_revision, pins.ac_revision, pins.source, pins.source_revision,
    pins.test, pins.test_revision, pins.source_head, pins.target_head, pins.test_path, pins.before_blob,
    pins.after_blob, pins.patch_sha256]));
}

function verifyTestPatch(git, automatic, current, pins, auth) {
  const {test_path: file, fix, before_blob: before, after_blob: after} = pins;
  need(auth?.subjectHash === testPatchSubject(pins) && auth.evidence_sha256 === pins.patch_sha256 &&
    auth.verdict === 'CLEAR' && pins.paths.includes(file) && !current.includes(file),
  'No matching independent Test patch review');
  const blob = (tree, id) => equal(git('--literal-pathspecs', 'ls-tree', '-z', tree, '--', file),
    ['100644 blob ' + id + '\t' + file]);
  need(blob(automatic, before) && blob(pins.source_head, before) && blob(fix, after) &&
    hash(git.patch(automatic, fix, file)) === pins.patch_sha256, 'The independently reviewed Test diff changed');
  return {file, before, after, patchHash: pins.patch_sha256, reviewer: auth.reviewer, subjectHash: auth.subjectHash};
}

export function previewMerges(repo, pins, bundle, auth) {
  const {source_head: head, target_head: target, base, paths, fix, fix_tree: tree} = pins;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'whole-task-'));
  try {
    const git = reviewGit(tmp, repo, head);
    const files = (a, b) => git('diff', '--name-only', '--no-renames', '-z', a, b).sort();
    const merge = (a, b) => git('merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', a, b);
    git('merge-base', '--is-ancestor', base, target);
    const ancestor = git('merge-base', '--all', head, target);
    need(sha(ancestor) && equal(files(ancestor, head), paths) && paths.length &&
      paths.every(name => !/[\s\\\uFFFD]/.test(name) && withinTaskPaths(name, repo.paths)),
    'Expected the complete source path set inside the repository scope');
    const [, ...original] = merge(head, base);
    const [automatic, ...current] = merge(head, target);
    original.sort();
    current.sort();
    need(original.length && original.length < current.length && original.every(name => current.includes(name)) &&
      current.every(name => paths.includes(name)) && equal(merge(target, head).slice(1).sort(), current),
    'Expected the original conflicts and new conflicts on the current target');
    const result = {ancestor, paths, original, current};
    if (!bundle) return result;
    need(hash(bundle) === pins.bundle_sha256, 'Different correction bundle');
    unpackResolution(git, tmp, bundle, fix, tree);
    need(git('show', '-s', '--format=%P', fix) === head + ' ' + target &&
      git('rev-parse', fix + '^{tree}') === pins.expected_tree, 'Expected source and current target parents');
    const permitted = [...current];
    if (Object.hasOwn(pins, 'test_path')) {
      result.testPatch = verifyTestPatch(git, automatic, current, pins, auth);
      permitted.push(pins.test_path);
    }
    need(equal(files(automatic, fix), permitted.sort()) && equal(files(target, fix), paths),
      'Resolve all conflicts and preserve every other automatic merge result');
    git('--literal-pathspecs', 'diff', '--check', target, fix, '--', ...paths);
    return {...result, fix, tree, bundleHash: pins.bundle_sha256};
  } finally { fs.rmSync(tmp, {recursive: true, force: true}); }
}

export async function wholeTaskPreview(context) {
  const {config, configHash, landerHash, node, parent, repo, pins, read, run,
    review, receipt, log, firstPriorityEdit, attempt} = context;
  const {branch, source_head: head, target, target_head: base, task} = pins;
  need(config.repairDelivery.maxAttempts === 2 && attempt.count === 2 &&
    node.document.revision === pins.task_revision && parent.document.revision === pins.ac_revision,
  'Expected the exhausted Task and the exact parent revision');
  const source = await read(pins.source), test = await read(pins.test);
  const instruction = previewInstruction(node, source, test, pins);
  const bundle = context.replay?.bundle ?? (pins.bundle ? bytes(path.resolve(path.dirname(review), pins.bundle)) : null);
  const auth = context.testReview === undefined ? undefined : await clearance(config, context.worker, review,
    {...pins, clearance_sha256: context.testReview}, testPatchSubject(pins), context.replay?.patch);
  const merges = previewMerges(repo, pins, bundle, auth);
  await verifyPins(config, repo, {target, base, pins: [{address: task, head, branch}]});
  const guards = [node, parent, source, test];
  for (const row of guards) {
    const current = await read(row.address);
    need(equal(reference(current, row.address, row.current_revision), reference(row, row.address, row.current_revision)) &&
      equal(current.document.data, row.document.data), 'The preview inputs changed during inspection');
  }
  const subject = {workspace: config.workspace, server: config.joppa.url, run, task, revision: pins.task_revision,
    taskDigest: contractDigest(node), ac: parent.address, acRevision: pins.ac_revision, acDigest: contractDigest(parent),
    priority: parent.document.data.priority, firstPriorityEdit, attempt, repository: repo.id, branch, head,
    archivedBase: pins.base, target, targetHead: base, instruction, merges, configHash, landerHash,
    testReview: context.testReview, historyHash: hash(log), inputHash: hash(receipt)};
  return {status: bundle ? 'REVIEW_REQUIRED' : 'BUNDLE_REQUIRED', applicable: false,
    subject, subjectHash: hash(JSON.stringify(subject))};
}
