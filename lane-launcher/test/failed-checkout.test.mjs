import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {save} from '../runtime.mjs';
import {configFrom} from '../launcher-config.mjs';
import {prepareDiscardCheckout, removeEmptyDiscardCheckout, discardFailedCheckout} from '../failed-checkout.mjs';
import {recordRetained, prepareReuse, laneGit} from '../retained-checkout.mjs';
import {claimTask, finishTask, contractDigest} from '../joppa.mjs';
import {formatContexts, formatRecoveryNote, taskInput} from '../joppa-input.mjs';
import {packageFixture} from '../test-support/launcher-joppa.fixture.mjs';
import {setup} from '../test-support/launcher.fixture.mjs';
import {fakeDocker, stoppedPgid, laneCheckout, git} from '../test-support/retained-checkout.fixture.mjs';
import {failureDetails, recordTaskOutcome} from '../worker-outcome.mjs';

async function fixture(t) {
  const f = await packageFixture(t);
  t.after(fakeDocker(f.root));
  Object.assign(f.run.config, {discardFailedWorktree: true, worktreeRoot: path.join(f.root, 'worktrees')});
  f.run.tasks = [f.run.tasks[0]];
  await claimTask(f.run, f.persist, f.runId);
  const identity = prepareDiscardCheckout(f.run, f.persist), checkout = f.run.discardCheckout.path;
  fs.mkdirSync(f.run.runFolder, {recursive: true});
  f.run.launchPgid = stoppedPgid();
  const lines = [], announce = line => lines.push(line);
  return {...f, identity, checkout, lines, announce};
}

test('discard is opt-in and validates its config value', async t => {
  const f = await setup(t, {launchLanes: false});
  assert.equal(configFrom(f.configFile, f.env).discardFailedWorktree, false);
  save(f.configFile, {...f.config, discardFailedWorktree: true});
  assert.equal(configFrom(f.configFile, f.env).discardFailedWorktree, true);
  save(f.configFile, {...f.config, discardFailedWorktree: 'true'});
  assert.throws(() => configFrom(f.configFile, f.env), /discardFailedWorktree must be true or false/);
  assert.equal(prepareDiscardCheckout({config: {discardFailedWorktree: false}}, () => {}), '');
});

test('the host owns only a directory it creates, and removes an unused one before outcome writes', async t => {
  const f = await fixture(t), record = f.run.discardCheckout;
  assert.equal(f.identity, `${record.dev}:${record.ino}`);
  const other = {...f.run}; delete other.discardCheckout;
  assert.equal(prepareDiscardCheckout(other, () => {}), '');
  assert.equal(other.discardCheckout, undefined);
  removeEmptyDiscardCheckout(f.run, f.announce);
  assert.equal(fs.existsSync(f.checkout), false);
  assert.equal(f.run.discardCheckout.removed, true);
  assert.match(f.lines[0], /^run.sh: removed unused worktree:/);
  f.run.result = {status: 'failed', code: 2};
  discardFailedCheckout(f.run, f.stateFile, f.announce);
  assert.equal(f.lines.length, 1, 'an already absent checkout is a silent no-op');
});

test('a removed unrelated Docker container does not retain a startup claim', async t => {
  const f = await fixture(t);
  fs.writeFileSync(path.join(path.dirname(f.stateFile), 'output.log'), '[medulla] session container medulla-sess-fixture starting\n');
  fs.writeFileSync(path.join(f.root, 'bin/docker'), `#!/usr/bin/env node
if (process.argv[2] === 'ps') console.log(process.argv.includes('--filter') ? '' : 'live\\nvanished');
else { console.log(process.env.DOCKER_ROWS);
  console.error('Error: No such object: vanished'); process.exitCode = 1; }
`, {mode: 0o755});
  process.env.DOCKER_ROWS = JSON.stringify([{Id: 'live', Config: {Labels: {}}, Mounts: [{Source: f.checkout}]}]);
  removeEmptyDiscardCheckout(f.run, f.announce);
  assert.equal(fs.existsSync(f.checkout), true, 'A surviving writer still prevents removal');
  process.env.DOCKER_ROWS = JSON.stringify([{Id: 'live', Config: {Labels: {}}, Mounts: []}]);
  removeEmptyDiscardCheckout(f.run, f.announce);
  assert.equal(fs.existsSync(f.checkout), false);
  fs.writeFileSync(path.join(path.dirname(f.stateFile), 'output.log'), '[sync] shared CBM timed out during initialize\n');
  const result = {status: 'failed', code: 75};
  await finishTask(f.run, f.stateFile, result, null);
  assert.equal(result.blockConfirmed, true);
  assert.notEqual(result.held, true);
  assert.equal(f.objects.get('task:t1').document.data.assignee, undefined);
});

for (const harness of [null, 'codex']) test('checkout setup failure records the configured failure stage: ' + harness, async t => {
  const f = await fixture(t);
  fs.rmdirSync(f.checkout); f.run.discardCheckout.removed = true;
  const native = path.join(f.run.runFolder, 'native'); fs.mkdirSync(path.join(native, 'artifacts'), {recursive: true});
  fs.writeFileSync(path.join(native, 'journal.jsonl'), [
    {node: 'prepare', signal: 'READY'},
    {node: 'create_worktree', signal: '__failed__', harness, model: harness ? 'model' : null},
    {node: 'notify_failure', signal: '__timeout__'}].map(JSON.stringify).join('\n'));
  fs.writeFileSync(path.join(path.dirname(f.stateFile), 'output.log'),
    '[medulla] step 2 | create_worktree\nrun.sh: removed unchanged worktree: ' + f.checkout + '\n');
  const result = {status: 'failed', code: 2};
  await finishTask(f.run, f.stateFile, result, null);
  assert.equal(result.blockConfirmed, true);
  assert.equal(f.objects.get('task:t1').document.data.assignee, undefined);
  assert.equal(f.objects.get('task:t1').document.data.stage, f.run.config.FAILED_TASK_STAGE);
});

test('uncertain, active, pre-existing and replaced checkouts are preserved', async t => {
  const f = await fixture(t);
  fs.writeFileSync(path.join(f.checkout, 'work.txt'), 'implementation');
  for (const result of [{status: 'failed', code: 2, held: true}, {status: 'failed', code: 73, blockConfirmed: true},
    {status: 'exited', code: 0, completed: true}]) {
    f.run.result = result;
    discardFailedCheckout(f.run, f.stateFile, f.announce);
    assert.equal(fs.readFileSync(path.join(f.checkout, 'work.txt'), 'utf8'), 'implementation');
  }
  f.run.result = {status: 'failed', code: 2, blockConfirmed: true};
  process.env.DOCKER_ROWS = JSON.stringify([{Mounts: [{Source: f.checkout}], Config: {Labels: {}}}]);
  discardFailedCheckout(f.run, f.stateFile, f.announce);
  assert.equal(fs.existsSync(f.checkout), true);
  process.env.DOCKER_ROWS = '[]';
  fs.renameSync(f.checkout, f.checkout + '-original');
  fs.mkdirSync(f.checkout);
  fs.writeFileSync(path.join(f.checkout, 'foreign.txt'), 'another run');
  discardFailedCheckout(f.run, f.stateFile, f.announce);
  assert.equal(fs.readFileSync(path.join(f.checkout, 'foreign.txt'), 'utf8'), 'another run');
  assert.match(f.run.discardCheckout.error, /identity changed/);
});

test('a confirmed timeout saves recoverable work before discarding its private branch', async t => {
  const f = await fixture(t);
  laneCheckout(f.checkout, f.run.executionId);
  const base = fs.readFileSync(path.join(f.checkout, '.git/lane-base'), 'utf8').trim();
  f.run.recoveryBase = base;
  fs.writeFileSync(path.join(f.checkout, 'committed.txt'), 'private commit\n');
  git(f.checkout, 'add', 'committed.txt'); git(f.checkout, 'commit', '-qm', 'private work');
  fs.writeFileSync(path.join(f.checkout, '.git/lane-base'), git(f.checkout, 'rev-parse', 'HEAD'));
  fs.writeFileSync(path.join(f.checkout, 'staged.txt'), 'staged\n');
  git(f.checkout, 'add', 'staged.txt');
  fs.writeFileSync(path.join(f.checkout, 'a.txt'), 'committed and uncommitted  \n');
  fs.writeFileSync(path.join(f.checkout, 'staged.txt'), 'staged then edited\n');
  fs.writeFileSync(path.join(f.checkout, 'new binary.bin'), Buffer.from([0, 255, 7, 0, 128]));
  const restore = path.join(f.root, 'restore');
  git(f.checkout, 'clone', '-q', '--no-hardlinks', f.checkout, restore);
  git(restore, 'checkout', '-q', '--detach', base);
  const artifacts = path.join(f.run.runFolder, 'm1/artifacts');
  fs.mkdirSync(artifacts, {recursive: true});
  fs.writeFileSync(path.join(artifacts, 'failure.txt'), 'Coder exceeded the node deadline.\n');
  fs.writeFileSync(path.join(artifacts, 'origin.json'), JSON.stringify({node: 'implement_code', signal: '__timeout__'}));
  fs.writeFileSync(path.join(path.dirname(artifacts), 'journal.jsonl'), JSON.stringify({node: 'implement_code',
    signal: '__timeout__', timed_out: true, next: 'notify_failure'}) + '\n');
  fs.writeFileSync(path.join(artifacts, 'panel-findings.txt'), '- HIGH - Historical finding\n' + 'old'.repeat(10000) +
    '\n---\n- HIGH - Missing authorization - FIX: validate the actor\n' + '界'.repeat(10000) + '\n---\n');
  const result = {status: 'failed', code: 2};
  await finishTask(f.run, f.stateFile, result, artifacts);
  assert.equal(result.blockConfirmed, true);
  assert.equal(result.checkpointed, undefined);
  assert.equal(f.run.recovery, undefined);
  const notes = Object.values(f.objects.get('task:t1').annotations.comments);
  assert.ok(notes.some(note => note.text.includes('Missing authorization')));
  const note = notes.find(note => note.text.startsWith('CREW_FAILURE'));
  assert.ok(Buffer.byteLength(note.text, 'utf8') < 4096);
  assert.equal(note.text.includes('Historical finding'), false);
  assert.equal(note.text.includes('\uFFFD'), false);
  assert.ok(note.text.includes(`Full review: ${artifacts}/panel-findings.txt`));
  f.run.result = result; f.persist();
  const realIndex = fs.readFileSync(path.join(f.checkout, '.git/index'));
  discardFailedCheckout(f.run, f.stateFile, line => {
    if (line.includes('Recovery patch saved:')) assert.deepEqual(fs.readFileSync(path.join(f.checkout, '.git/index')), realIndex);
    f.announce(line);
  }, artifacts);
  assert.equal(fs.existsSync(f.checkout), false);
  assert.equal(fs.existsSync(f.run.discardCheckout.discardedPath), false);
  assert.equal(f.run.discardCheckout.removed, true);
  assert.equal(fs.existsSync(path.join(artifacts, 'panel-findings.txt')), true);
  const patch = path.join(artifacts, 'recovery.patch');
  assert.equal(fs.statSync(patch).mode & 0o777, 0o600);
  assert.match(fs.readFileSync(path.join(artifacts, 'failure.txt'), 'utf8'), /Recovery patch: .*recovery\.patch/);
  git(restore, 'apply', '--binary', patch);
  assert.equal(fs.readFileSync(path.join(restore, 'committed.txt'), 'utf8'), 'private commit\n');
  assert.equal(fs.readFileSync(path.join(restore, 'a.txt'), 'utf8'), 'committed and uncommitted  \n');
  assert.equal(fs.readFileSync(path.join(restore, 'staged.txt'), 'utf8'), 'staged then edited\n');
  assert.deepEqual(fs.readFileSync(path.join(restore, 'new binary.bin')), Buffer.from([0, 255, 7, 0, 128]));
  assert.equal(fs.existsSync(path.join(restore, 'node_modules')), false);
  assert.ok(prepareDiscardCheckout({...f.run, discardCheckout: undefined}, () => {}));
});

test('a workflow deadline blocks with OVER_TIME and preserves work despite an occupied discard name', async t => {
  const f = await fixture(t);
  laneCheckout(f.checkout, f.run.executionId);
  const base = git(f.checkout, 'rev-parse', 'HEAD');
  f.run.recoveryBase = base;
  fs.writeFileSync(path.join(f.checkout, 'changed.txt'), 'recover this work\n');
  const native = path.join(f.run.runFolder, 'deadline');
  fs.mkdirSync(native, {recursive: true});
  fs.writeFileSync(path.join(native, 'outcome.json'), JSON.stringify({outcome: 'crashed', error: {code: 'E_DEADLINE'}}));
  fs.writeFileSync(path.join(path.dirname(f.stateFile), 'output.log'), 'E_DEADLINE: workflow timeout exhausted\n');
  const occupied = path.join(path.dirname(f.checkout), `.discard-${f.runId}`);
  fs.writeFileSync(occupied, 'unrelated data');
  const artifacts = failureDetails(f.run, f.announce), result = {status: 'failed', code: 1};
  await finishTask(f.run, f.stateFile, result, artifacts);
  assert.equal(result.blockConfirmed, true);
  assert.equal(f.objects.get('task:t1').document.data.stage, f.run.config.FAILED_TASK_STAGE);
  f.run.result = result;
  discardFailedCheckout(f.run, f.stateFile, f.announce, artifacts);
  assert.equal(fs.existsSync(f.checkout), false);
  assert.equal(fs.readFileSync(occupied, 'utf8'), 'unrelated data');
  assert.ok(fs.readFileSync(path.join(artifacts, 'recovery.patch'), 'utf8').includes('recover this work'));
});

test('uncertain publication keeps its checkout and cannot adopt a forged recovery base', async t => {
  const f = await fixture(t);
  laneCheckout(f.checkout, f.run.executionId);
  f.run.recoveryBase = git(f.checkout, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(f.checkout, 'private.txt'), 'private work\n');
  git(f.checkout, 'add', '.'); git(f.checkout, 'commit', '-qm', 'private work');
  const native = path.join(f.run.runFolder, 'deadline');
  fs.mkdirSync(native, {recursive: true});
  fs.writeFileSync(path.join(native, 'outcome.json'), JSON.stringify({error: {code: 'E_DEADLINE', node: 'git_landing'}}));
  fs.writeFileSync(path.join(path.dirname(f.stateFile), 'output.log'), 'E_DEADLINE\n');
  const artifacts = failureDetails(f.run, f.announce);
  let result = {status: 'failed', code: 1};
  ({result} = await recordTaskOutcome({run: f.run, stateFile: f.stateFile, result, artifacts, announce: f.announce}));
  assert.equal(result.blockConfirmed, true);
  assert.equal(result.publicationUncertain, true);
  assert.equal(f.run.retained, null);
  f.run.result = result;
  fs.writeFileSync(path.join(artifacts, 'recovery.patch'), '');
  fs.appendFileSync(path.join(artifacts, 'failure.txt'), '\nRecovery base: ' + git(f.checkout, 'rev-parse', 'HEAD') + '\n');
  discardFailedCheckout(f.run, f.stateFile, f.announce, artifacts);
  assert.ok(fs.existsSync(f.checkout), 'A forged HEAD base cannot discard unpublished commits');
  fs.unlinkSync(path.join(artifacts, 'recovery.patch'));
  fs.writeFileSync(path.join(artifacts, 'failure.txt'), 'OVER_TIME\n');
  discardFailedCheckout(f.run, f.stateFile, f.announce, artifacts);
  assert.ok(fs.existsSync(f.checkout), 'Uncertain target publication retains its checkout even after verified export');
  const failure = fs.readFileSync(path.join(artifacts, 'failure.txt'), 'utf8');
  failureDetails(f.run, f.announce);
  assert.equal(fs.readFileSync(path.join(artifacts, 'failure.txt'), 'utf8'), failure);
  assert.ok(fs.readFileSync(path.join(artifacts, 'recovery.patch'), 'utf8').includes('private work'));
});

test('discard mode restores neither a retained checkout nor a prior recovery checkpoint', async t => {
  const f = await fixture(t), object = f.objects.get('task:t1'), contexts = f.run.claim.contexts;
  const recovery = {task: object.address, digest: contractDigest(object), contexts: formatContexts(contexts),
    ref: 'refs/heads/recovery/prior', sha: '1'.repeat(40), tree: '2'.repeat(40), base: '3'.repeat(40), runId: f.runId};
  object.annotations.comments.checkpoint = {actor: 'lane-1', text: formatRecoveryNote(recovery)};
  assert.ok(taskInput({...f.run.config, discardFailedWorktree: false}, object, contexts).ticket.recovery);
  assert.equal(taskInput(f.run.config, object, contexts).ticket.recovery, undefined);
  assert.equal(await prepareReuse(f.run, f.root, f.announce, f.persist), '');
  assert.equal(recordRetained(f.run, null), null);
});

test('a failed removal frees the ticket path and preserves the remaining files', async t => {
  const f = await fixture(t);
  laneCheckout(f.checkout, f.run.executionId);
  fs.writeFileSync(path.join(f.checkout, 'work.txt'), 'implementation');
  f.run.result = {status: 'failed', code: 2, blockConfirmed: true};
  const baseFile = path.join(f.checkout, '.git/lane-base'), base = fs.readFileSync(baseFile);
  f.run.recoveryBase = base.toString().trim();
  fs.unlinkSync(baseFile);
  discardFailedCheckout(f.run, f.stateFile, f.announce);
  assert.equal(fs.existsSync(f.checkout), true, 'A missing recovery base must prevent deletion');
  assert.match(f.run.discardCheckout.error, /lane-base/);
  fs.writeFileSync(baseFile, base);
  const nested = path.join(f.checkout, 'nested');
  laneCheckout(nested, 'nested');
  discardFailedCheckout(f.run, f.stateFile, f.announce);
  assert.equal(fs.existsSync(nested), true, 'A nested repository must prevent deletion');
  assert.match(f.run.discardCheckout.error, /nested repository/);
  fs.rmSync(nested, {recursive: true});
  const original = fs.rmSync;
  const remove = t.mock.method(fs, 'rmSync', (file, options) => {
    if (file === f.run.discardCheckout.discardedPath) throw Object.assign(new Error('permission denied'), {code: 'EACCES'});
    return original(file, options);
  });
  try { discardFailedCheckout(f.run, f.stateFile, f.announce); }
  finally { remove.mock.restore(); }
  assert.equal(fs.existsSync(f.checkout), false);
  assert.equal(fs.readFileSync(path.join(f.run.discardCheckout.discardedPath, 'work.txt'), 'utf8'), 'implementation');
  assert.match(f.run.discardCheckout.error, /permission denied/);
  assert.ok(prepareDiscardCheckout({...f.run, discardCheckout: undefined}, () => {}));
});


test('a released repair exports conflict markers before disposal and frees the next checkout', async t => {
  const f = await fixture(t);
  laneCheckout(f.checkout, f.run.executionId);
  f.run.recoveryBase = fs.readFileSync(path.join(f.checkout, '.git/lane-base'), 'utf8').trim();
  git(f.checkout, 'checkout', '-qb', 'incoming', f.run.recoveryBase);
  fs.writeFileSync(path.join(f.checkout, 'a.txt'), 'incoming\n');
  git(f.checkout, 'commit', '-qam', 'incoming');
  git(f.checkout, 'checkout', '-q', 'ticket-' + f.run.executionId);
  const merged = spawnSync('git', ['-c', 'user.name=lane', '-c', 'user.email=lane@local', 'merge', '--no-commit', '--no-ff', 'incoming'],
    {cwd: f.checkout, encoding: 'utf8'});
  assert.equal(merged.status, 1, merged.stdout + merged.stderr);
  const index = fs.readFileSync(path.join(f.checkout, '.git/index'));
  const mergeHead = fs.readFileSync(path.join(f.checkout, '.git/MERGE_HEAD'));
  const conflict = fs.readFileSync(path.join(f.checkout, 'a.txt'));
  assert.match(conflict.toString(), /<<<<<<< HEAD/);
  assert.throws(() => laneGit(f.checkout), /MERGE_HEAD/);
  const restore = path.join(f.root, 'restore');
  git(f.checkout, 'clone', '-q', '--no-hardlinks', f.checkout, restore);
  git(restore, 'checkout', '-q', '--detach', f.run.recoveryBase);
  f.run.releaseConfirmed = true;
  f.run.result = {status: 'failed', code: 2, released: true, repairPending: true};
  discardFailedCheckout(f.run, f.stateFile, line => {
    if (line.includes('Recovery patch saved:')) {
      assert.deepEqual(fs.readFileSync(path.join(f.checkout, '.git/index')), index);
      assert.deepEqual(fs.readFileSync(path.join(f.checkout, '.git/MERGE_HEAD')), mergeHead);
    }
    f.announce(line);
  });
  assert.equal(f.run.discardCheckout.error, undefined);
  assert.equal(f.run.discardCheckout.removed, true);
  assert.equal(fs.existsSync(f.checkout), false);
  const patch = path.join(f.run.runFolder, 'artifacts/recovery.patch');
  git(restore, 'apply', '--binary', patch);
  assert.deepEqual(fs.readFileSync(path.join(restore, 'a.txt')), conflict);
  assert.ok(prepareDiscardCheckout({...f.run, discardCheckout: undefined}, () => {}));
  assert.deepEqual(fs.readdirSync(f.checkout), []);
});
