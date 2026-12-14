import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawn,spawnSync} from 'node:child_process';
import {packageFixture, packageLanding} from '../test-support/launcher-joppa.fixture.mjs';
import {nextTask as selectTask, claimTask, guardTaskClaims, finishTask, executionId, runHoldsTasks} from '../joppa.mjs';
import {repairEvidence} from '../repair-delivery.mjs';
import {api} from '../joppa-common.mjs';
import {recordPendingDelivery} from '../pending-delivery.mjs';
import {save} from '../runtime.mjs';
import {fakeDocker,git,laneCheckout,stoppedPgid} from '../test-support/retained-checkout.fixture.mjs';
import {laneGit} from '../retained-checkout.mjs';

async function fixture(t) {
  const f = await packageFixture(t), address = 'task:t2', head = 'a'.repeat(40), branch = 'saved-task-branch';
  f.run.config.delivery = 'branch';
  f.run.config.sourceRoot = f.root;
  f.run.config.worktreeRoot = path.join(f.root, 'worktrees');
  f.run.config.pendingDeliveryData = {stage: 'ready'};
  f.run.config.repositories[0].targetBranch = 'main';
  const task = f.objects.get(address);
  task.document.data.repository = 'app'; task.document.data.commit = head;
  task.document.data.delivery = {state: 'pending', branch, head, target: 'main'};
  const original = structuredClone(task);
  task.document.data.tags = ['keep', 'integration-red']; task.document.data.hold = 'RED';
  for (const ac of ['ac:a1', 'ac:a2']) f.objects.get(ac).document.data.stage = 'ready';
  f.schema.types.ac.fields = {stage: {from: 'own', values: ['ready', 'decide']}};
  const runsFolder = path.join(f.root, 'integration-runs'), artifacts = path.join(runsFolder, 'red-run', 'artifacts');
  fs.mkdirSync(artifacts, {recursive: true});
  fs.writeFileSync(path.join(artifacts, 'input.json'), JSON.stringify({selected: original}));
  fs.writeFileSync(path.join(artifacts, 'lander.json'), JSON.stringify({repository: 'app', target: 'main',
    failed: {[address]: 'BRANCH_GATE_FAIL'}, pins: [{address, branch, head}]}));
  f.run.config.joppa.excludeTags = [...(f.run.config.joppa.excludeTags || []), 'stuck'];
  const policy = {redTag: 'integration-red', redData: {hold: 'RED'}, runsFolder, parentStage: 'ready', returnStage: 'decide', defectTaskStage: 'review',
    attemptField: 'repair_attempt', maxAttempts: 2, exhaustedTag: 'stuck'};
  return {...f, policy, address, head, branch, task};
}
function chooseRepair(f) {
  f.run.config.repairDelivery = f.policy;
  f.run.task = f.address; f.run.taskRevision = 3;
  f.run.tasks = [{address: f.address, revision: 3}]; f.run.executionId = executionId(f.address);
}

test('ordinary pending stays excluded while configured red pending wins before new work', async t => {
  const f = await fixture(t);
  assert.equal((await nextTask(f.run.config)).candidate.id, 'task:t1');
  f.run.config.repairDelivery = f.policy;
  assert.equal((await nextTask(f.run.config)).candidate.id, f.address);
  f.objects.get('ac:a2').document.data.stage = 'decide';
  assert.equal((await nextTask(f.run.config)).candidate.id, f.address);
  chooseRepair(f);
  await assert.rejects(claimTask(f.run, f.persist, f.runId), /parent|stage|ready/);
});

test('a finished lane run that waits for the Lander does not block the repair of its red Task', async t => {
  const f = await fixture(t);
  f.run.config.repairDelivery = f.policy;
  const first = {task: f.address, tasks: [{address: f.address, revision: 3}], claim: {tasks: [{address: f.address, revision: 3}]},
    pendingDeliveryRequest: {workspace: 'fixture'}, pendingDeliveryConfirmed: true,
    result: {code: 0, status: 'DONE', pendingDelivery: true, tasks: [{address: f.address, status: 'pending', revision: 3}], finishedAt: new Date().toISOString()}};
  const earlier = (name, run) => {
    const dir = path.join(f.root, 'runs', name);
    fs.mkdirSync(dir, {recursive: true});
    save(path.join(dir, 'launch.json'), {...structuredClone(f.run), ...run});
  };
  const holds = run => runHoldsTasks({...structuredClone(f.run), ...run});
  assert.equal(holds(first), false, 'a delivery that Joppa confirmed holds no Task');
  assert.equal(holds({...first, pendingDeliveryConfirmed: false}), true, 'a delivery that waits for the confirmation holds its Task');
  assert.equal(holds({...first, result: {...first.result, code: 1}}), true);
  assert.equal(holds({...first, result: {...first.result, held: true}}), true);
  earlier('delivered', first);
  assert.equal((await nextTask(f.run.config)).candidate.id, f.address, 'the repair continues the delivery of the first lane');
  // The first lane stays in the folder. It must not free a Task that another run still holds.
  const {result, pendingDeliveryConfirmed, pendingDeliveryRequest, ...active} = first;
  earlier('active', active);
  assert.equal((await nextTask(f.run.config)).candidate.id, 'task:t1', 'a repair that still runs keeps its Task');
  fs.rmSync(path.join(f.root, 'runs', 'active'), {recursive: true});
  earlier('unconfirmed', {...first, pendingDeliveryConfirmed: false});
  assert.equal((await nextTask(f.run.config)).candidate.id, 'task:t1', 'a delivery that Joppa did not confirm keeps its Task');
  fs.rmSync(path.join(f.root, 'runs', 'unconfirmed'), {recursive: true});
  earlier('failed-repair', {...first, result: {code: 1, status: 'failed', held: true, finishedAt: first.result.finishedAt}});
  assert.equal((await nextTask(f.run.config)).candidate.id, 'task:t1', 'a failed repair that waits for its release keeps its Task');
});

test('repair claim keeps the Task, exact branch and evidence and refuses a changed marker', async t => {
  const f = await fixture(t); chooseRepair(f);
  await claimTask(f.run, f.persist, f.runId);
  assert.equal(f.run.claim.address, f.address);
  assert.equal(f.run.deliveryBranch, f.branch);
  assert.equal(f.run.claim.ticket.integrationRepair.head, f.head);
  assert.match(f.run.claim.ticket.integrationRepair.evidence, /integration-runs\/red-run\/artifacts$/);
  f.task.document.data.tags = ['keep'];
  await assert.rejects(guardTaskClaims(f.run, f.persist), /frozen repair marker/);
});

test('repair refuses failure evidence from a different contract or saved head', async t => {
  const f = await fixture(t); chooseRepair(f);
  f.task.document.data.steps = ['Change a different mechanism.'];
  assert.throws(() => repairEvidence(f.run.config, f.task), /original Task contract changed/);
});

test('repair cannot take another worker claim or start after its acceptance parent leaves implementation', async t => {
  const f = await fixture(t); chooseRepair(f);
  f.task.document.data.assignee = 'another-worker';
  await assert.rejects(claimTask(f.run, f.persist, f.runId), /TASK_ASSIGNED/);
  f.task.document.data.assignee = undefined;
  await claimTask(f.run, f.persist, f.runId);
  f.objects.get('ac:a2').document.data.stage = 'decide';
  await assert.rejects(guardTaskClaims(f.run, f.persist), /acceptance parent/);
  assert.equal(f.task.document.data.assignee, f.run.claim.assignee);
});

test('failed repair releases only its claim and preserves the original pending branch without Tasker stage', async t => {
  const f = await fixture(t); chooseRepair(f);
  await claimTask(f.run, f.persist, f.runId);
  const artifacts = path.join(f.root, 'failed-artifacts'); fs.mkdirSync(artifacts);
  fs.writeFileSync(path.join(artifacts, 'origin.json'), JSON.stringify({signal: 'GATE_FAIL'}));
  fs.writeFileSync(path.join(artifacts, 'failure.txt'), 'The verification check failed.');
  const result = {code: 2, status: 'failed'};
  await finishTask(f.run, f.stateFile, result, artifacts);
  assert.equal(result.repairPending, true);
  assert.equal(result.released, true);
  assert.equal(f.task.document.data.stage, 'ready');
  assert.equal(f.task.document.data.delivery.head, f.head);
  assert.equal(f.task.document.data.delivery.branch, f.branch);
  assert.equal(f.task.document.data.assignee, undefined);
  assert.equal(f.task.document.data.hold, 'RED');
  assert.deepEqual(f.task.document.data.repair_attempt, {branch: f.branch, head: f.head, count: 1});
});

test('the configured attempt limit excludes a persistent repair and preserves its pending branch', async t => {
  const f = await fixture(t); chooseRepair(f);
  f.task.document.data.repair_attempt = {branch: f.branch, head: f.head, count: 1};
  await claimTask(f.run, f.persist, f.runId);
  const result = {code: 2, status: 'failed', reasonCode: 'GATE_FAIL'};
  await finishTask(f.run, f.stateFile, result, null);
  assert.equal(f.task.document.data.repair_attempt.count, 2);
  assert.deepEqual(f.objects.get('ac:a2').document.data.tags, undefined);
  assert.ok(f.task.document.data.tags.includes('stuck'));
  assert.equal(f.task.document.data.delivery.head, f.head);
  assert.equal((await nextTask(f.run.config)).candidate.id, 'task:t1');
});

test('a stopped failed repair releases its claim and preserves a real unmerged checkout', async t => {
  const f = await fixture(t); chooseRepair(f);
  t.after(fakeDocker(f.root));
  await claimTask(f.run, f.persist, f.runId);
  const checkout=path.join(f.run.config.worktreeRoot,f.run.executionId);
  laneCheckout(checkout,f.run.executionId);
  git(checkout,'checkout','-qb','incoming');
  fs.writeFileSync(path.join(checkout,'a.txt'),'incoming\n');git(checkout,'commit','-qam','incoming');
  git(checkout,'checkout','-q','ticket-'+f.run.executionId);
  fs.writeFileSync(path.join(checkout,'a.txt'),'local\n');git(checkout,'commit','-qam','local');
  const merge=spawnSync('git',['-c','user.name=lane','-c','user.email=lane@local','merge','--no-commit','--no-ff','incoming'],
    {cwd:checkout,encoding:'utf8'});
  assert.equal(merge.status,1,merge.stdout+merge.stderr);
  const directory=path.join(checkout,'.git');
  const index=fs.readFileSync(path.join(directory,'index')),mergeHead=fs.readFileSync(path.join(directory,'MERGE_HEAD'));
  const conflict=fs.readFileSync(path.join(checkout,'a.txt')),head=git(checkout,'rev-parse','HEAD');
  assert.throws(()=>laneGit(checkout),/MERGE_HEAD/,'The strict checkout guard must still reject conflicts');
  f.run.launchPgid=stoppedPgid();
  const result={code:2,status:'failed'};
  await finishTask(f.run,f.stateFile,result,null);
  assert.equal(result.released,true);assert.equal(result.repairPending,true);assert.equal(f.run.releaseConfirmed,true);
  assert.equal(f.task.document.data.assignee,undefined);
  assert.equal(f.task.document.data.repair_attempt,undefined);
  assert.equal(f.task.document.data.infra_failures,1);
  assert.equal(f.task.document.data.delivery.head,f.head);assert.equal(f.task.document.data.delivery.branch,f.branch);
  assert.equal(git(checkout,'rev-parse','HEAD'),head);
  assert.deepEqual(fs.readFileSync(path.join(directory,'index')),index);
  assert.deepEqual(fs.readFileSync(path.join(directory,'MERGE_HEAD')),mergeHead);
  assert.deepEqual(fs.readFileSync(path.join(checkout,'a.txt')),conflict);
  f.run.result=result;assert.equal(runHoldsTasks(f.run),false);
  assert.throws(()=>laneGit(checkout),/MERGE_HEAD/);
});

test('a live repair writer keeps its claim before any failure-release request',async t=>{
  const f=await fixture(t);chooseRepair(f);
  await claimTask(f.run,f.persist,f.runId);
  const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore'});
  const closed=new Promise(resolve=>child.once('close',resolve));
  t.after(()=>{try{process.kill(-child.pid,'SIGTERM');}catch{}return closed;});
  f.run.launchPgid=child.pid;
  await assert.rejects(finishTask(f.run,f.stateFile,{code:2,status:'failed'},null),/stopped writers remain unconfirmed/);
  assert.equal(f.task.document.data.assignee,f.run.claim.assignee);
  assert.equal(f.run.repairFailureRequest,undefined);
});

for(const detail of [{publicationUncertain:true},{cleanupError:'Container stop was not confirmed'}]) {
  test('an uncertain repair keeps its claim: '+Object.keys(detail)[0],async t=>{
    const f=await fixture(t);chooseRepair(f);await claimTask(f.run,f.persist,f.runId);
    await assert.rejects(finishTask(f.run,f.stateFile,{code:2,status:'failed',...detail},null),/remain unconfirmed/);
    assert.equal(f.task.document.data.assignee,f.run.claim.assignee);
    assert.equal(f.run.repairFailureRequest,undefined);
  });
}

test('an explicit acceptance defect returns its parent with a finding and preserves the pending Task', async t => {
  const f = await fixture(t); chooseRepair(f);
  await claimTask(f.run, f.persist, f.runId);
  const artifacts = path.join(f.root, 'ac-defect'); fs.mkdirSync(artifacts);
  fs.writeFileSync(path.join(artifacts, 'origin.json'), JSON.stringify({signal: 'AC_DEFECT', message: 'The AC requires contradictory outcomes.'}));
  const result = {code: 2, status: 'failed'};
  await finishTask(f.run, f.stateFile, result, artifacts);
  assert.equal(f.objects.get('ac:a2').document.data.stage, 'decide');
  assert.equal(f.task.document.data.stage, 'review');
  assert.equal(f.task.document.data.delivery.head, f.head);
  assert.equal(f.task.document.present, true);
  assert.equal(result.completed, undefined);
});

test('new checked head reuses the saved branch and clears only configured red markers', async t => {
  const f = await fixture(t); chooseRepair(f);
  await claimTask(f.run, f.persist, f.runId);
  const node = await api(f.run.config, f.run.joppaWorker, 'joppa_objects', {workspace: f.run.workspace, address: f.address});
  const result = {}, sha = 'b'.repeat(40);
  await recordPendingDelivery({run: f.run, objects: [node], sha, branch: f.run.deliveryBranch, runId: f.runId,
    persist: f.persist, result});
  assert.equal(result.pendingDelivery, true);
  assert.equal(f.task.document.data.delivery.branch, f.branch);
  assert.equal(f.task.document.data.delivery.head, sha);
  assert.equal(f.task.document.data.hold, undefined);
  assert.deepEqual(f.task.document.data.tags, ['keep']);
  assert.equal(f.task.document.data.repair_attempt.count, 1);
  assert.equal(f.task.document.present, true);
});

test('repair reads the evidence that the Lander kept after Medulla removed the run', async t => {
  const f = await fixture(t), kept = path.join(f.root, 'lander-runs-retained');
  fs.mkdirSync(kept);
  fs.renameSync(path.join(f.policy.runsFolder, 'red-run'), path.join(kept, 'red-run'));
  f.run.config.repairDelivery = {...f.policy, evidenceFolders: [kept, path.join(f.root, 'not-created-yet')]};
  assert.deepEqual(repairEvidence(f.run.config, f.objects.get(f.address)), {branch: f.branch, head: f.head, target: 'main',
    reason: 'BRANCH_GATE_FAIL', run: 'red-run',
    evidence: '/workspace/' + path.basename(fs.realpathSync(f.root)) + '/lander-runs-retained/red-run/artifacts'});
  f.run.config.repairDelivery = {...f.policy, evidenceFolders: ['relative']};
  assert.throws(() => repairEvidence(f.run.config, f.objects.get(f.address)), /configure repair stages/);
  f.run.config.repairDelivery = f.policy;
  assert.throws(() => repairEvidence(f.run.config, f.objects.get(f.address)), /no saved Lander failure matches/);
});

test('a checked red repair precedes a workspace urgent Task and keeps its saved evidence', async t => {
  const f = await fixture(t);
  f.run.config.repairDelivery = f.policy;
  f.run.config.urgent_tag = 'dispatch-now';
  f.run.config.joppa.order = ['age asc'];
  f.objects.get('task:t1').document.data.tags = ['dispatch-now'];
  const result = await nextTask(f.run.config);
  assert.equal(result.candidate.id, f.address);
  assert.equal(f.calls.filter(call => call.name === 'joppa_objects' && call.args.tiers?.[0]?.data_any?.tags?.includes('dispatch-now') && !call.args.data?.delivery).length, 0);
  assert.equal(repairEvidence(f.run.config, f.task).head, f.head);
});

test('urgent red repair within its domain precedes another urgent Task and passes the claim filter', async t => {
  const f = await fixture(t);
  f.run.config.repairDelivery = f.policy;
  f.run.config.urgent_tag = 'dispatch-now';
  f.run.config.joppa.order = ['age asc'];
  f.run.config.joppa.filter = {parent: 'req:r', depth: 2, data: {stage: 'ready'}};
  f.objects.get('task:t1').document.data.tags = ['dispatch-now'];
  f.task.document.data.tags.push('dispatch-now');
  assert.equal((await nextTask(f.run.config)).candidate.id, f.address);
  chooseRepair(f);
  await claimTask(f.run, f.persist, f.runId);
  assert.equal(f.run.claim.address, f.address);
});

const nextTask = config => selectTask({...config});
