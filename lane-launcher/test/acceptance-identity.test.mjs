import test from 'node:test';
import assert from 'node:assert/strict';
import {acceptanceSnapshot, currentContext} from '../acceptance-identity.mjs';
import {claimTask, guardTaskClaims} from '../joppa.mjs';
import {requireHostCurrent} from '../requirement-current.mjs';
import {packageFixture} from '../test-support/launcher-joppa.fixture.mjs';

test('a live claim accepts a priority change and still rejects a changed native contract', async t => {
  const f = await packageFixture(t);
  const ac = f.objects.get('ac:a1');
  ac.contract_hash = 'a'.repeat(64);
  ac.document.data.priority = 'low';
  f.run.tasks = [{address: 'task:t1', revision: 3}];
  await claimTask(f.run, f.persist, f.runId);
  assert.equal(f.run.claim.tasks[0].parent.contract_hash, ac.contract_hash);
  ac.current_revision++;
  ac.document.data.priority = 'high';
  await guardTaskClaims(f.run, f.persist);
  const host = {...f.run, config: {...f.run.config, laneRuntime: 'host'}};
  await requireHostCurrent(host);
  ac.document.data.tags = ['blocked'];
  await assert.rejects(requireHostCurrent({...host, config: {...host.config,
    joppa: {...host.config.joppa, excludeTags: ['blocked']}}}), /QUESTION_TAG/);
  ac.document.data.tags = [];
  ac.contract_hash = 'b'.repeat(64);
  await assert.rejects(requireHostCurrent(host), /Task parent context changed/);
  await assert.rejects(guardTaskClaims(f.run, f.persist), /Acceptance context changed/);
});

test('legacy priority changes require the exact historical digest, parent, links and both native hashes', async () => {
  const old = {address: 'ac:a', contract_hash: 'a'.repeat(64), current_revision: 3, document: {
    revision: 2, present: true, parent: 'req:a', links: [], data: {body: 'Keep', priority: 'low'}}};
  const snapshot = acceptanceSnapshot({...old, current_revision: 2}, true);
  const legacy = {address: old.address, criterion: true, revision: 2, digest: snapshot.digest};
  const current = structuredClone(old);
  current.document.revision = 3;
  current.document.data.priority = 'high';
  current.document.data.tags = ['ordinary'];
  const check = (node = current, saved = old) => currentContext(node, legacy, {}, async (_, args) => {
    assert.equal(args.revision, 2);
    return saved;
  });
  assert.equal(await check(), true);
  assert.equal(await check(current, {...old, contract_hash: undefined}), false);
  assert.equal(await check({...current, contract_hash: undefined}), false);
  assert.equal(await check(current, {...old, document: {...old.document, revision: 1}}), false);
  assert.equal(await check({...current, parent_changed: true}), false);
  for (const change of [{parent: 'req:b'}, {links: [{target: 'ac:b'}]}, {data: {body: 'Other'}}]) {
    const node = {...current, document: {...current.document, ...change}};
    assert.equal(await check(node), false);
    assert.equal(await currentContext(node, snapshot, {}), false);
  }
});

test('admission binds both revisions and rejects a different parent, hash, tag, body or second edit', async () => {
  const {approvedParent} = await import('../admission-review.mjs');
  const {priorityEdit} = await import('../acceptance-identity.mjs');
  const old = {address: 'ac:a', contract_hash: 'b'.repeat(64), current_revision: 4, parent_changed: false,
    document: {revision: 4, present: true, parent: 'req:a', links: [], data: {priority: 'low', tags: [], body: 'Keep'}}};
  const live = structuredClone(old);
  live.current_revision = live.document.revision = 5;
  live.document.data.priority = 'high';
  const proof = {parent: acceptanceSnapshot(old, true), parentData: structuredClone(live.document.data),
    pause: {parentRevision: 5, priorityEdit: priorityEdit(old, live)}};
  assert.ok(approvedParent(live, proof));
  assert.equal(approvedParent({...live, current_revision: 6}, proof), false);
  for (const change of [{contract_hash: 'c'.repeat(64)}, {parent_changed: true}, {current_revision: 6},
    {document: {...live.document, parent: 'req:b'}}, {relations: {other: {}}}])
    assert.throws(() => priorityEdit(old, {...live, ...change}));
  for (const change of [{tags: ['held']}, {body: 'New'}]) {
    const next = structuredClone(live);
    Object.assign(next.document.data, change);
    assert.throws(() => priorityEdit(old, next));
    assert.equal(approvedParent(next, proof), false);
  }
});
