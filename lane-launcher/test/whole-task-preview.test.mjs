import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {execFileSync} from 'node:child_process';
import {hash} from '../group-repair.mjs';
import {reviewConflict, verifyResolution} from '../reviewed-conflict.mjs';
import {packageFixture} from '../test-support/launcher-joppa.fixture.mjs';
import {testPatchSubject, previewInput, previewInstruction, previewMerges, wholeTaskPreview} from '../whole-task-preview.mjs';

const pins = {kind: 'whole_task_preview', status: 'review_only', task: 'task:one', task_revision: 3, ac_revision: 4,
  repository: 'sample', source_head: 'a'.repeat(40), target_head: 'b'.repeat(40), base: 'c'.repeat(40),
  branch: 'source', target: 'target', source: 'source:policy', source_revision: 1, test: 'test:one', test_revision: 2,
  step: 2, before: 'Select a value.', after: 'Use the saved value.', paths: ['a', 'b', 'c.test.ts']};
const row = (address, revision, data = {}) => ({address, current_revision: revision, historical: false,
  parent_changed: false, contract_hash: 'd'.repeat(64), document: {revision, present: true, parent: 'ac:one', data}});
const node = row(pins.task, 3, {body: '1. Start.\n2. Select a value. Check the result.', implements: [pins.test]});
const source = row(pins.source, 1), check = row(pins.test, 2), parent = row('ac:one', 4, {tags: ['stop'], priority: 'high'});

function scratch(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'preview-')));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  return root;
}

test('reject apply before configuration, remote reads or publication', async t => {
  const root = scratch(t), review = path.join(root, 'review.json');
  fs.writeFileSync(review, JSON.stringify(pins), {mode: 0o600});
  await assert.rejects(reviewConflict('missing', 'run', parent.address, review, '0'.repeat(64)), /dry-run/);
  assert.deepEqual(fs.readdirSync(root), ['review.json']);
  assert.equal(previewInput(pins, true), true);
  for (const extra of [{previous_return: 'x'}, {bundle: 'other'}, {rejection_sha256: 'x'}, {fix: pins.base},
    {extra_paths: ['c']}, {status: 'approved'}, {source_revision: 0}, {after: 'New\n3. Other'}])
    assert.throws(() => previewInput({...pins, ...extra}, true));
});

test('bind one instruction, a current source and the implemented sibling Test', () => {
  const before = structuredClone(node);
  const proof = previewInstruction(node, source, check, pins);
  assert.equal(proof.proposedBodyHash, hash('1. Start.\n2. Use the saved value. Check the result.'));
  assert.deepEqual(before, node);
  for (const extra of [{before: 'Missing'}, {before: 'a'}, {step: 1}, {test_revision: 1}, {source_revision: 2}])
    assert.throws(() => previewInstruction(node, source, check, {...pins, ...extra}));
  const unrelated = structuredClone(check);
  unrelated.document.parent = 'ac:other';
  assert.throws(() => previewInstruction(node, source, unrelated, pins));
  assert.throws(() => previewInstruction(node, {...source, parent_changed: true}, check, pins));
});

function fixture(t) {
  const root = scratch(t), repo = {path: root, paths: ['.'], id: 'sample'};
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], {encoding: 'utf8'}).trim();
  const save = values => {
    for (const [file, value] of Object.entries(values)) fs.writeFileSync(path.join(root, file), value + '\n');
    git('add', ...Object.keys(values));
    git('commit', '-qm', 'sample');
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q', '-b', 'source');
  const initial = save({a: 'one', b: 'two', 'c.test.ts': 'three', d: 'four'});
  const head = save({a: 'left', b: 'left', 'c.test.ts': 'clean'});
  git('switch', '-qc', 'target', initial);
  const base = save({a: 'right'}), target = save({b: 'right'});
  git('remote', 'add', 'origin', root);
  git('switch', '-qc', 'scratch');
  const input = {...pins, source_head: head, target_head: target, base};
  function correction(changes = {}, parents = [head, target]) {
    const commit = save({a: 'both', b: 'both', 'c.test.ts': 'clean', ...changes});
    const tree = git('rev-parse', commit + '^{tree}');
    const fix = git('commit-tree', tree, ...parents.flatMap(id => ['-p', id]), '-m', 'resolution');
    git('update-ref', 'refs/heads/fix', fix);
    git('bundle', 'create', 'task-one.bundle', 'refs/heads/fix');
    const bundle = fs.readFileSync(path.join(root, 'task-one.bundle'));
    return [{...input, fix, fix_tree: tree, expected_tree: tree, bundle: 'task-one.bundle', bundle_sha256: hash(bundle)}, bundle];
  }
  return {repo, input, correction, git};
}

test('inspect both conflicts without a kit and require the complete source scope', t => {
  const {repo, input} = fixture(t);
  const proof = previewMerges(repo, input);
  assert.deepEqual(proof.original, ['a']);
  assert.deepEqual(proof.current, ['a', 'b']);
  assert.throws(() => previewMerges(repo, {...input, paths: ['a', 'b']}), /path set/);
  assert.throws(() => previewMerges({...repo, paths: ['a', 'c']}, input), /path set/);
  assert.throws(() => previewMerges(repo, {...input, base: input.target_head}), /new conflicts/);
});

test('require both current parents and preserve the automatic merge outside the two conflicts', t => {
  const {repo, input, correction} = fixture(t);
  const [picked, bundle] = correction();
  assert.equal(previewInput(picked, true), true);
  assert.equal(previewMerges(repo, picked, bundle).tree, picked.fix_tree);
  assert.throws(() => verifyResolution(repo, picked, bundle), /parents/);
  assert.throws(() => previewMerges(repo, picked, Buffer.from('other')), /bundle/);
  for (const parents of [[input.source_head], [input.target_head, input.source_head], [input.source_head, input.base]])
    assert.throws(() => previewMerges(repo, ...correction({a: parents.join(' ')}, parents)), /parents/);
  assert.throws(() => previewMerges(repo, ...correction({'c.test.ts': 'unreviewed'})), /preserve/);
  assert.throws(() => previewMerges(repo, ...correction({d: 'unrelated'})), /preserve/);
});

test('the preview never returns an applicable plan and rechecks the branch and all four nodes', async t => {
  const {repo, input, correction, git} = fixture(t);
  const rows = new Map([node, parent, source, check].map(item => [item.address, item]));
  const config = {workspace: 'sample', joppa: {url: 'local'}, repairDelivery: {maxAttempts: 2}};
  const context = {config, repo, pins: input, node, parent, read: async id => rows.get(id), attempt: {count: 2},
    run: 'run', review: path.join(repo.path, 'review.json'), receipt: JSON.stringify(input), log: '{}'};
  const report = await wholeTaskPreview(context);
  assert.equal(report.status, 'BUNDLE_REQUIRED');
  assert.equal(report.applicable, false);
  assert.equal(report.plan, undefined);
  const [picked] = correction();
  const next = await wholeTaskPreview({...context, pins: picked, receipt: JSON.stringify(picked)});
  assert.equal(next.status, 'REVIEW_REQUIRED');
  assert.equal(next.applicable, false);
  assert.notEqual(next.subjectHash, report.subjectHash);
  assert.equal(next.manifest, undefined);
  await assert.rejects(wholeTaskPreview({...context, attempt: {count: 1}}), /exhausted/);
  rows.set(parent.address, row(parent.address, 5));
  await assert.rejects(wholeTaskPreview(context), /reference changed/);
  rows.set(parent.address, parent);
  git('update-ref', 'refs/heads/target', input.base);
  await assert.rejects(wholeTaskPreview(context), /branch changed/);
});

test('one additional Test file requires the independently pinned exact diff and both blobs', async t => {
  const {repo, input, correction, git} = fixture(t);
  const file = 'c.test.ts';
  const [picked, bundle] = correction({[file]: 'updated'});
  const evidence = execFileSync('git', ['-C', repo.path, '--literal-pathspecs', 'diff', '--binary', '--full-index',
    '--no-renames', '--no-ext-diff', '--no-textconv', input.source_head, picked.fix, '--', file]);
  const extra = {...picked, test_path: file, review_node: 'bug:sample', review_id: 'check',
    before_blob: git('rev-parse', input.source_head + ':' + file), after_blob: git('rev-parse', picked.fix + ':' + file),
    patch_sha256: hash(evidence)};
  const auth = {verdict: 'CLEAR', product_hold: false, unresolved: [], rationale: 'Checked every assertion.',
    reviewer: 'reviewer', subjectHash: testPatchSubject(extra), evidence_sha256: hash(evidence)};
  const text = JSON.stringify(auth), testReview = hash(text);
  assert.throws(() => previewInput(extra, true), /whole Task/);
  assert.throws(() => previewInput(extra, false, testReview), /dry-run/);
  assert.throws(() => previewInput({...extra, test_path: 'other.ts'}, true, testReview));
  assert.throws(() => previewInput({...extra, extra_paths: ['d']}, true, testReview));
  assert.equal(previewInput(extra, true, testReview), true);
  assert.throws(() => previewMerges(repo, extra, bundle), /independent/);
  assert.throws(() => previewMerges(repo, {...extra, test_revision: 10}, bundle, auth), /independent/);
  for (const change of [{before_blob: input.base}, {after_blob: input.base}, {patch_sha256: hash('other')}]) {
    const wrong = {...extra, ...change};
    assert.throws(() => previewMerges(repo, wrong, bundle,
      {...auth, subjectHash: testPatchSubject(wrong), evidence_sha256: wrong.patch_sha256}), /diff changed/);
  }
  const f = await packageFixture(t);
  const comment = {alias: auth.reviewer, text};
  f.objects.set(extra.review_node, {...row(extra.review_node, 1), kind: 'bug', annotations: {comments: {check: comment}}});
  const rows = new Map([node, parent, source, check].map(item => [item.address, item]));
  const context = {config: {...f.run.config, repairDelivery: {maxAttempts: 2}}, worker: f.run.joppaWorker,
    repo, pins: extra, testReview, node, parent, read: async id => rows.get(id), attempt: {count: 2},
    run: 'run', review: path.join(repo.path, 'review.json'), receipt: JSON.stringify(extra), log: '{}'};
  const proof = path.join(repo.path, picked.bundle + '.evidence');
  fs.writeFileSync(proof, evidence);
  const report = await wholeTaskPreview(context);
  assert.equal(report.status, 'REVIEW_REQUIRED');
  assert.equal(report.applicable, false);
  assert.equal(report.subject.merges.testPatch.patchHash, hash(evidence));
  assert.equal(report.manifest, undefined);
  await assert.rejects(wholeTaskPreview({...context, testReview: hash('other')}), /absent or changed/);
  comment.alias = 'someone-else';
  await assert.rejects(wholeTaskPreview(context), /independent check/);
  comment.alias = auth.reviewer;
  fs.appendFileSync(proof, 'extra');
  await assert.rejects(wholeTaskPreview(context), /independent check/);
  assert.ok(f.calls.every(call => call.name === 'joppa_objects'));
});
