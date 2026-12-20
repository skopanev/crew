import test from 'node:test';
import assert from 'node:assert/strict';
import {firstConflictStop} from '../reviewed-conflict.mjs';

const node = (revision, tags, priority = 'low') => ({address: 'ac:one', contract_hash: 'a'.repeat(64), parent_changed: false, current_revision: revision,
  document: {revision, present: true, parent: 'req:one', data: {tags, priority, body: 'Keep'}, links: []}});

test('the first conflict transfer keeps the current priority and the stop', async () => {
  const prior = node(1, []), stop = node(2, ['stop']), live = node(3, ['stop'], 'high');
  const at = async (_, revision) => [null, prior, stop][revision];
  assert.equal(await firstConflictStop(stop, 'stop', at), undefined);
  const receipt = await firstConflictStop(live, 'stop', at);
  assert.deepEqual([receipt.stopRevision, receipt.from, receipt.to], [2, 'low', 'high']);
  assert.deepEqual(live, node(3, ['stop'], 'high'));
  assert.notEqual(receipt.previousDigest, receipt.currentDigest);
  for (const change of [{body: 'Changed'}, {tags: []}, {assignee: 'other'}, {priority: 'low'}]) {
    const next = structuredClone(live);
    Object.assign(next.document.data, change);
    await assert.rejects(firstConflictStop(next, 'stop', at));
  }
  prior.document.data.tags = ['stop'];
  await assert.rejects(firstConflictStop(live, 'stop', at), /original conflict/);
});

test('the first review requires the exact source and base parents even for identical trees', async t => {
  const {execFileSync} = await import('node:child_process');
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path');
  const {verifyResolution} = await import('../reviewed-conflict.mjs');
  const {hash} = await import('../group-repair.mjs');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'first-review-')));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], {encoding: 'utf8'}).trim();
  git('init', '-q');
  const save = value => {
    fs.writeFileSync(path.join(root, 'item'), value + '\n');
    git('add', 'item');
    git('commit', '-qm', value);
    return git('rev-parse', 'HEAD');
  };
  const initial = save('initial'), source = save('source');
  git('switch', '-qc', 'base', initial);
  const base = save('base');
  save('resolved');
  const tree = git('rev-parse', 'HEAD^{tree}');
  const check = (...parents) => {
    const fix = git('commit-tree', tree, ...parents.flatMap(id => ['-p', id]), '-m', 'resolution');
    git('update-ref', 'refs/heads/fix', fix);
    git('bundle', 'create', 'resolution.bundle', 'refs/heads/fix');
    const bundle = fs.readFileSync(path.join(root, 'resolution.bundle'));
    return verifyResolution({path: root, paths: ['item']}, {source_head: source, target_head: base, base,
      fix, fix_tree: tree, expected_tree: tree, bundle_sha256: hash(bundle)}, bundle);
  };
  assert.throws(() => check(base), /parents/);
  assert.throws(() => check(base, source), /parents/);
  assert.equal(check(source, base).merged, tree);
});
