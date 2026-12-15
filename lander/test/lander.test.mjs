import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {git, create, targetHead, pin, candidate, cleanup, environment, tooling} from '../git.mjs';
import {report} from '../report.mjs';
import {packageFixture} from '../../lane-launcher/test-support/launcher-joppa.fixture.mjs';

const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
test('hourly report counts branches once and separates target evidence from publication confirmation', async t => {
  const f = await packageFixture(t), now = Date.now();
  const delivery = {state: 'pending', branch: 'ticket-one', head: 'a'.repeat(40), pushed_at: new Date(now - 600_000).toISOString()};
  for (const id of ['task:t1', 'task:t2']) Object.assign(f.objects.get(id).document.data, {repository: 'service', delivery});
  const root = path.join(f.root, 'lander'), artifacts = path.join(root, 'run', 'artifacts');
  fs.mkdirSync(artifacts, {recursive: true});
  const write = (file, data) => fs.writeFileSync(path.join(artifacts, file), JSON.stringify(data));
  write('input.json', {items: ['task:t1', 'task:t2'].map(id => f.objects.get(id))});
  write('lander.json', {landed_at: new Date(now - 60_000).toISOString(), accepted: [{address: 'task:t1'}, {address: 'task:t2'}]});
  write('result.json', {reason_code: 'LANDED', claim_released: true});
  const resultFile = path.join(artifacts, 'result.json');
  fs.utimesSync(resultFile, new Date(now - 60_000), new Date(now - 60_000));
  const value = await report({workspace: 'fixture', url: f.run.config.joppa.url, token_file: f.run.joppaWorker.tokenFile,
    selection: {kind: 'task'}, repositories: [{id: 'service'}], runs_folder: root}, now);
  assert.equal(value.pending_branches, 1);
  assert.equal(value.runs[0].batch_size, 1);
  assert.equal(value.outcomes.LANDED, 1);
  assert.equal(value.outcomes.PARTIAL_LANDING, 0);
  write('result.json', {reason_code:'PARTIAL_LANDING', claim_released:true});
  fs.utimesSync(resultFile, new Date(now - 60_000), new Date(now - 60_000));
  const partial = await report({workspace:'fixture', url:f.run.config.joppa.url, token_file:f.run.joppaWorker.tokenFile,
    selection:{kind:'task'}, repositories:[{id:'service'}], runs_folder:root}, now);
  assert.equal(partial.outcomes.PARTIAL_LANDING,1);
  assert.equal(partial.outcomes.LANDED,0);
  assert.deepEqual(value.push_to_landing, [{branch: 'ticket-one', seconds: 540}]);
  assert.equal(value.runs[0].publication_confirmed, true);
});

function fixture(t, gate = 'test ! -e bad.txt', names = ['one', 'two', 'bad']) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-lander-git-')));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const seed = path.join(root, 'seed'), origin = path.join(root, 'remote.git'), source = path.join(root, 'source');
  fs.mkdirSync(seed); fs.mkdirSync(source);
  git(root, 'init', '--bare', origin);
  git(seed, 'init', '-b', 'main');
  git(seed, 'config', 'user.name', 'Fixture'); git(seed, 'config', 'user.email', 'fixture@example.test');
  fs.writeFileSync(path.join(seed, 'base.txt'), 'base\n'); git(seed, 'add', '.'); git(seed, 'commit', '-m', 'Base');
  git(seed, 'remote', 'add', 'origin', origin); git(seed, 'push', 'origin', 'main');
  const base = git(seed, 'rev-parse', 'HEAD'), heads = {};
  for (const name of names) {
    git(seed, 'checkout', '-b', 'task-' + name, base);
    fs.writeFileSync(path.join(seed, name + '.txt'), name + '\n'); git(seed, 'add', '.');
    git(seed, 'commit', '-m', name); git(seed, 'push', 'origin', 'HEAD'); heads[name] = git(seed, 'rev-parse', 'HEAD');
  }
  // The canonical source has only target objects. pin must fetch a new branch itself.
  git(source, 'init'); git(source, 'remote', 'add', 'origin', origin);
  git(source, 'fetch', 'origin', 'main'); git(source, 'checkout', '-b', 'main', 'FETCH_HEAD');
  const count = path.join(root, 'gate-count');
  const repo = {id: 'service', path: source, targetBranch: 'main',
    gateCommands: ['printf x >> ' + quote(count) + '; ' + gate], gateTimeoutSeconds: 20};
  const state = create(repo, path.join(root, 'candidates'), 'proof'); state.base = targetHead(state);
  const row = name => ({address: 'task:' + name, document: {data: {implements: [], commit: heads[name], delivery:
    {state: 'pending', branch: 'task-' + name, head: heads[name], target: 'main'}}}});
  const pins = names => names.map((name, index) => pin(state, row(name), index));
  return {root, seed, source, origin, repo, state, heads, row, pins,
    calls: () => fs.existsSync(count) ? fs.readFileSync(count, 'utf8').length : 0};
}
test('a landed branch emits the configured completion stage before archive', t => {
  const f = fixture(t), folder = path.join(f.root, 'flow'), artifacts = path.join(folder, 'artifacts');
  fs.mkdirSync(artifacts, {recursive: true});
  const configFile = path.join(f.root, 'config.json'), item = {...f.row('one'), kind: 'task', current_revision: 2};
  item.document.present = true;
  item.document.data.stage = 'pending';
  item.document.data.repository = f.repo.id;
  fs.writeFileSync(path.join(artifacts, 'input.json'), JSON.stringify({selected: item, items: [item],
    claim_revisions: {[item.address]: 3}, schema: {types: {task: {role: 'task',
      fields: {stage: {type: 'enum', values: ['pending', 'closed']}}}}}}));
  fs.writeFileSync(configFile, JSON.stringify({runs_folder: folder, repositories: [f.repo], DONE_TASK_STAGE: 'closed',
    publication: {file: 'operations.json'}}));
  const script = path.resolve('lander/lander.mjs');
  const env = {...process.env, MEDULLA_RUN_DIR: folder, MEDULLA_RUN_ID: 'stage-proof',
    PLANNING_JOPPA_CONFIG: configFile, WORKTREE_ROOT: path.join(f.root, 'candidates'),
    FAILED_DATA: JSON.stringify({stage: 'failed'})};
  for (const command of ['build', 'push']) {
    const result = spawnSync(process.execPath, [script, command], {env, encoding: 'utf8'});
    assert.equal(result.status, 0, result.stdout + result.stderr);
  }
  const value = JSON.parse(fs.readFileSync(path.join(artifacts, 'operations.json')));
  assert.equal(value.outcome.reason_code, 'LANDED');
  assert.deepEqual(value.operations.map(row => row.command.op), ['save_object', 'archive_object']);
  assert.deepEqual(value.operations[0].command.data, {stage: 'closed'});
  assert.equal(value.operations[0].command.revision, 3);
  assert.equal(value.operations[1].command.revision, 3, 'The host replaces this with the guarded save reference');
});

for (const count of [0, 2]) test(`a red branch preserves its pending evidence and marks exhausted repair budget (${count})`, t => {
  const f = fixture(t), folder = path.join(f.root, 'red-flow'), artifacts = path.join(folder, 'artifacts');
  fs.mkdirSync(artifacts, {recursive: true});
  const item = {...f.row('bad'), kind: 'task', current_revision: 2};
  Object.assign(item.document, {present: true});
  Object.assign(item.document.data, {repository: f.repo.id, stage: 'pending', tags: ['keep-this-tag']});
  item.document.data.repair_attempt = {count};
  fs.writeFileSync(path.join(artifacts, 'input.json'), JSON.stringify({selected: item, items: [item],
    claim_revisions: {[item.address]: 3}, schema: {types: {task: {role: 'task', fields: {stage: {values: ['pending', 'done']}}}}}}));
  const configFile = path.join(f.root, 'red-config.json');
  const dolberConfig = path.join(f.root, 'dolber.json');
  fs.writeFileSync(dolberConfig, JSON.stringify({repairDelivery: {attemptField: 'repair_attempt', maxAttempts: 2, exhaustedTag: 'stuck'}}));
  fs.writeFileSync(configFile, JSON.stringify({runs_folder: folder, repositories: [f.repo], retain_failed_delivery: true,
    repair_budget: dolberConfig,
    exclude_tags: ['integration-red', 'stuck'], publication: {file: 'operations.json'}}));
  const result = spawnSync(process.execPath, [path.resolve('lander/lander.mjs'), 'build'], {encoding: 'utf8', env: {
    ...process.env, MEDULLA_RUN_DIR: folder, MEDULLA_RUN_ID: 'red-proof', PLANNING_JOPPA_CONFIG: configFile,
    WORKTREE_ROOT: path.join(f.root, 'candidates'), FAILED_DATA: JSON.stringify({hold: 'RED', tags: ['integration-red']})}});
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const value = JSON.parse(fs.readFileSync(path.join(artifacts, 'operations.json')));
  const save = value.operations.find(row => row.command.op === 'save_object').command;
  assert.equal(save.data.stage, undefined);
  assert.equal(Object.hasOwn(save.data, 'delivery'), false);
  assert.equal(Object.hasOwn(save.data, 'commit'), false);
  assert.deepEqual(save.data.tags, ['keep-this-tag', 'integration-red', ...(count >= 2 ? ['stuck'] : [])]);
  assert.equal(value.operations.some(row => row.command.text?.includes('Owner review required')), count >= 2);
  assert.equal(item.document.data.delivery.head, f.heads.bad);
  assert.match(save.reason, /BRANCH_GATE_FAIL/);
  assert.equal(value.outcome.reason_code,'TASK_REJECTED');
  assert.equal(value.operations.some(row => row.command.op === 'archive_object'),false);
  assert.equal(git(f.seed,'ls-remote','origin','refs/heads/main').split(/\s/)[0],f.state.base);
});

test('a unique failed file rejects the batch before the baseline or branch checks', t => {
  const gate = `if [ -e bad.txt ]; then
    printf '<testsuite><testcase name="proof" file="bad.txt"><failure>bad.txt</failure></testcase></testsuite>' > "$CREW_TEST_REPORT_DIR/results.xml"
    exit 1
  fi
  printf '<testsuite><testcase name="proof" file="base.txt"/></testsuite>' > "$CREW_TEST_REPORT_DIR/results.xml"`;
  const f = fixture(t,gate);
  f.repo.testReport = {path:'results.xml',format:'junit',identity:'{name}'};
  const result = candidate(f.state,f.repo,f.pins(['one','bad']),f.root);
  assert.equal(result.pending,'TASK_REJECTED');
  assert.deepEqual(result.accepted,[]);
  assert.deepEqual(result.failed,{'task:bad':'BRANCH_GATE_FAIL'});
  assert.deepEqual(result.attribution.matches.map(item => item.address),['task:bad']);
  assert.equal(f.calls(),1);
});

test('two matching Tasks use prefix bisection and verify the isolated culprit', t => {
  const gate = `if [ -e bad.txt ]; then
    printf '<testsuite><testcase name="proof"><failure>one.txt bad.txt</failure></testcase></testsuite>' > "$CREW_TEST_REPORT_DIR/results.xml"
    exit 1
  fi
  printf '<testsuite><testcase name="proof"/></testsuite>' > "$CREW_TEST_REPORT_DIR/results.xml"`;
  const f = fixture(t,gate);
  f.repo.testReport = {path:'results.xml',format:'junit',identity:'{name}'};
  const result = candidate(f.state,f.repo,f.pins(['one','bad','two']),f.root);
  assert.equal(result.pending, undefined);
  assert.deepEqual(result.accepted.map(item => item.address), ['task:one', 'task:two']);
  assert.deepEqual(result.failed,{'task:bad':'BRANCH_GATE_FAIL'});
  assert.equal(f.calls(), 6);
});

test('a failure in the first branch triggers one confirmation of the other branches', t => {
  const f = fixture(t), result = candidate(f.state,f.repo,f.pins(['bad','one','two']),f.root);
  assert.equal(result.pending, undefined);
  assert.deepEqual(result.accepted.map(item => item.address), ['task:one', 'task:two']);
  assert.deepEqual(result.failed,{'task:bad':'BRANCH_GATE_FAIL'});
  assert.equal(f.calls(), 4);
});

function conflictingBranches(f) {
  for (const name of ['one','two']) {
    git(f.seed,'checkout','task-'+name);
    fs.writeFileSync(path.join(f.seed,'base.txt'),name+'\n');
    git(f.seed,'commit','-am','Conflicting change'); git(f.seed,'push','origin','HEAD');
    f.heads[name] = git(f.seed,'rev-parse','HEAD');
  }
  git(f.seed,'checkout','-b','task-later',f.state.base);
  fs.writeFileSync(path.join(f.seed,'later.txt'),'later\n');git(f.seed,'add','.');
  git(f.seed,'commit','-m','Independent later Task');git(f.seed,'push','origin','HEAD');
  f.heads.later=git(f.seed,'rev-parse','HEAD');
}

for(const position of ['first','middle'])test(`a ${position} merge conflict excludes its Task and checks the remaining candidate`,t=>{
  const f=fixture(t);conflictingBranches(f);
  if(position==='first'){
    git(f.seed,'checkout','main');git(f.seed,'merge','--ff-only',f.heads.one);git(f.seed,'push','origin','main');
    f.state.base=targetHead(f.state);
  }
  const names=position==='first'?['two','later']:['one','two','later'];
  const expected=position==='first'?['task:later']:['task:one','task:later'];
  const result=candidate(f.state,f.repo,f.pins(names),f.root);
  assert.equal(result.pending,undefined);
  assert.deepEqual(result.accepted.map(item=>item.address),expected);
  assert.deepEqual(result.failed,{'task:two':'MERGE_CONFLICT'});
  assert.equal(result.checked.passed,true);assert.equal(f.calls(),1);
  assert.equal(fs.existsSync(path.join(f.state.checkout,'later.txt')),true);
  assert.equal(fs.existsSync(path.join(f.state.checkout,'two.txt')),false);
  for(const name of names.filter(name=>name!=='two'))
    git(f.state.checkout,'merge-base','--is-ancestor',f.heads[name],result.checked.commit);
  assert.equal(spawnSync('git',['-C',f.state.checkout,'merge-base','--is-ancestor',f.heads.two,result.checked.commit]).status,1);
});

test('a conflict and an isolated failure keep both reasons and leave the other branches eligible',t=>{
  const f=fixture(t);conflictingBranches(f);
  const result=candidate(f.state,f.repo,f.pins(['one','two','bad','later']),f.root);
  assert.equal(result.pending, undefined);
  assert.deepEqual(result.accepted.map(item => item.address), ['task:one', 'task:later']);
  assert.deepEqual(result.failed,{'task:two':'MERGE_CONFLICT','task:bad':'BRANCH_GATE_FAIL'});
  assert.equal(f.calls(), 6);
});

test('every selected head conflicts and no gate runs on the bare target',t=>{
  const f=fixture(t);conflictingBranches(f);
  git(f.seed,'checkout','main');fs.writeFileSync(path.join(f.seed,'base.txt'),'new target\n');
  git(f.seed,'commit','-am','Advance target');git(f.seed,'push','origin','main');f.state.base=targetHead(f.state);
  const result=candidate(f.state,f.repo,f.pins(['one','two']),f.root);
  assert.deepEqual(result.accepted,[]);assert.equal(result.pending,'TASK_REJECTED');
  assert.deepEqual(result.failed,{'task:one':'MERGE_CONFLICT','task:two':'MERGE_CONFLICT'});
  assert.equal(result.checked,undefined);assert.equal(f.calls(),0);
  assert.equal(fs.existsSync(path.join(f.root,'checks')),false);
});

test('an interaction after a merge conflict still rejects the batch and keeps both reasons',t=>{
  const f=fixture(t,'if [ -e one.txt ] && [ -e later.txt ]; then exit 1; fi');conflictingBranches(f);
  const result=candidate(f.state,f.repo,f.pins(['one','two','later']),f.root);
  assert.equal(result.pending,'TASK_REJECTED');assert.deepEqual(result.accepted,[]);
  assert.deepEqual(result.failed,{'task:two':'MERGE_CONFLICT','task:later':'INTERACTION_FAIL'});
  assert.equal(f.calls(),4);
});

test('native failure attribution excludes a conflicted branch that changed the same failed file',t=>{
  const gate=`printf '<testsuite><testcase name="proof" file="bad.txt"><failure>bad.txt</failure></testcase></testsuite>' > "$CREW_TEST_REPORT_DIR/results.xml"; exit 1`;
  const f=fixture(t,gate);conflictingBranches(f);f.repo.testReport={path:'results.xml',format:'junit',identity:'{name}'};
  git(f.seed,'checkout','task-two');fs.writeFileSync(path.join(f.seed,'bad.txt'),'also changed by excluded Task\n');
  git(f.seed,'add','.');git(f.seed,'commit','-m','Excluded change to failed file');git(f.seed,'push','origin','HEAD');
  f.heads.two=git(f.seed,'rev-parse','HEAD');
  const result=candidate(f.state,f.repo,f.pins(['one','two','bad','later']),f.root);
  assert.equal(result.pending,'TASK_REJECTED');assert.deepEqual(result.accepted,[]);
  assert.deepEqual(result.failed,{'task:two':'MERGE_CONFLICT','task:bad':'BRANCH_GATE_FAIL'});
  assert.deepEqual(result.attribution.matches.map(item=>item.address),['task:bad']);
  assert.equal(f.calls(),1);
});
test('a green batch runs the full gates once and reuses the exact receipt', t => {
  const f = fixture(t), heads = f.pins(['one', 'two']);
  f.repo.preflight = 'printf "node_modules/\\n" > .git/info/exclude; mkdir -p node_modules; touch node_modules/ready';
  f.repo.gateCommands[0] += '; test -f node_modules/ready';
  let result = candidate(f.state, f.repo, heads, f.root);
  assert.equal(result.checked.passed, true); assert.equal(result.accepted.length, 2);
  assert.equal(f.calls(), 1);
  result = candidate(f.state, f.repo, heads, f.root);
  assert.equal(result.checked.passed, true); assert.equal(f.calls(), 1);
  assert.equal(fs.existsSync(path.join(f.state.checkout, 'node_modules/ready')), true);
  cleanup(f.state, path.join(f.root, 'candidates'));
  assert.equal(fs.existsSync(f.state.checkout), false);
});
test('a red target baseline leaves every branch pending without assigning blame', t => {
  const f = fixture(t, 'exit 1');
  const result = candidate(f.state, f.repo, f.pins(['one', 'two']), f.root);
  assert.equal(result.pending, 'BASELINE_RED'); assert.deepEqual(result.failed, {});
  assert.deepEqual(result.accepted, []); assert.equal(f.calls(), 2);
});
test('two branches that pass alone report an interaction when they fail together', t => {
  const f = fixture(t, 'if [ -e one.txt ] && [ -e two.txt ]; then exit 1; fi');
  const result = candidate(f.state, f.repo, f.pins(['one', 'two']), f.root);
  assert.deepEqual(result.accepted, []);
  assert.deepEqual(result.failed, {'task:two': 'INTERACTION_FAIL'});
  assert.equal(result.pending,'TASK_REJECTED');
  assert.equal(result.checked.passed, false); assert.equal(f.calls(), 4);
});

test('bisection isolates the tenth branch and confirms the other nine once', t => {
  const names = [...Array.from({length: 9}, (_, i) => 'good-' + i), 'bad'];
  const f = fixture(t, 'test ! -e bad.txt', names);
  const result = candidate(f.state, f.repo, f.pins(names), f.root);
  assert.deepEqual(result.accepted.map(item => item.address), names.slice(0, -1).map(name => 'task:' + name));
  assert.deepEqual(result.failed, {'task:bad': 'BRANCH_GATE_FAIL'});
  assert.equal(result.pending, undefined);
  assert.equal(result.checked.passed, true);
  assert.equal(f.calls(), 8);
});

for (const position of ['early', 'late']) test(`bisection proves an ${position} interaction within seven full gates`, t => {
  const other = Array.from({length: 8}, (_, i) => 'good-' + i);
  const names = position === 'early' ? ['one', 'two', ...other] : ['one', ...other, 'two'];
  const f = fixture(t, 'if [ -e one.txt ] && [ -e two.txt ]; then exit 1; fi', names);
  const result = candidate(f.state, f.repo, f.pins(names), f.root);
  assert.deepEqual(result.accepted, []);
  assert.deepEqual(result.failed, {'task:two': 'INTERACTION_FAIL'});
  assert.equal(result.pending, 'TASK_REJECTED');
  assert.equal(result.checked.passed, false);
  assert.equal(git(f.state.checkout, 'rev-parse', 'HEAD'), result.checked.commit);
  assert.ok(f.calls() <= 7, `full gate calls: ${f.calls()}`);
});

test('bisection proves a green-to-red boundary even when earlier prefixes are not monotonic', t => {
  const names = ['one', 'two', ...Array.from({length: 6}, (_, i) => 'good-' + i), 'start', 'end'];
  const gate = 'if [ -e one.txt ] && [ ! -e two.txt ]; then exit 1; fi; if [ -e start.txt ] && [ -e end.txt ]; then exit 1; fi';
  const f = fixture(t, gate, names);
  const result = candidate(f.state, f.repo, f.pins(names), f.root);
  assert.deepEqual(result.accepted, []);
  assert.deepEqual(result.failed, {'task:end': 'INTERACTION_FAIL'});
  assert.equal(result.pending, 'TASK_REJECTED');
  assert.equal(git(f.state.checkout, 'rev-parse', 'HEAD'), result.checked.commit);
  assert.ok(f.calls() <= 7, `full gate calls: ${f.calls()}`);
});

test('bisection keeps every Task of a failing delivery branch in one unit', t => {
  const names = [...Array.from({length: 4}, (_, i) => 'good-' + i), 'bad'];
  const f = fixture(t, 'test ! -e bad.txt', names), pins = f.pins(names);
  pins.push({...pins.at(-1), address: 'task:bad-second'}, {...pins.at(-1), address: 'task:bad-third'});
  const result = candidate(f.state, f.repo, pins, f.root);
  assert.deepEqual(result.accepted, pins.slice(0, 4));
  assert.deepEqual(result.failed, {'task:bad': 'BRANCH_GATE_FAIL', 'task:bad-second': 'BRANCH_GATE_FAIL', 'task:bad-third': 'BRANCH_GATE_FAIL'});
  assert.equal(f.calls(), 7);
});

test('bisection stops on an interrupted midpoint without blaming a Task', t => {
  const names = [...Array.from({length: 9}, (_, i) => 'good-' + i), 'bad'];
  const f = fixture(t, 'if [ -e bad.txt ]; then exit 1; fi; if [ -e good-4.txt ]; then exit 124; fi', names);
  const result = candidate(f.state, f.repo, f.pins(names), f.root);
  assert.deepEqual(result.accepted, []); assert.deepEqual(result.failed, {});
  assert.equal(result.pending, 'GATE_TIMEOUT');
  assert.equal(f.calls(), 3);
});
test('a moved branch is not replaced with an unchecked head', t => {
  const f = fixture(t);
  git(f.seed, 'checkout', 'task-one'); fs.appendFileSync(path.join(f.seed, 'one.txt'), 'new\n');
  git(f.seed, 'commit', '-am', 'Move head'); git(f.seed, 'push', 'origin', 'HEAD');
  assert.throws(() => pin(f.state, f.row('one'), 1), /BRANCH_MOVED/);
  assert.equal(f.calls(), 0);
});

// The designated test command: legacy fails on the target; core fails with bad.txt and is skipped with one.txt.
const JUNIT = `r="$CREW_TEST_REPORT_DIR/r.xml"; { echo '<testsuite name="s">';
  echo '<testcase classname="c" name="legacy" file="two.txt"><failure message="old"/></testcase>';
  if [ -e bad.txt ]; then echo '<testcase classname="c" name="core"><failure message="new"/></testcase>';
  elif [ -e one.txt ]; then echo '<testcase classname="c" name="core"><skipped/></testcase>';
  else echo '<testcase classname="c" name="core"/>'; fi; echo '</testsuite>'; } > "$r"; grep -q '<failure' "$r" && exit 1; exit 0`;

test('bisection uses the existing no-new-red comparison on every prefix and singleton', t => {
  const names = [...Array.from({length: 9}, (_, i) => 'good-' + i), 'bad'];
  const f = fixture(t, JUNIT, names);
  Object.assign(f.repo, {noNewRed: {testCommand: f.repo.gateCommands[0]},
    testReport: {path: 'r.xml', format: 'junit', identity: '{classname}.{name}'}});
  const result = candidate(f.state, f.repo, f.pins(names), f.root);
  assert.deepEqual(result.accepted.map(item => item.address), names.slice(0, -1).map(name => 'task:' + name));
  assert.deepEqual(result.failed, {'task:bad': 'BRANCH_GATE_FAIL'});
  assert.equal(result.pending, undefined);
  assert.deepEqual(result.checked.tolerated, ['c.legacy']);
  assert.equal(result.checked.repeatedTree, true);
  assert.equal(f.calls(), 7);
});

function redTarget(t, gate = JUNIT) {
  const f = fixture(t, gate);
  Object.assign(f.repo, {noNewRed: {testCommand: f.repo.gateCommands[0]},
    testReport: {path: 'r.xml', format: 'junit', identity: '{classname}.{name}'}});
  return f;
}

test('a tolerated baseline failure does not blame the Task that changed its file', t => {
  const f = redTarget(t);
  const result = candidate(f.state,f.repo,f.pins(['two','one']),f.root);
  assert.equal(result.pending, undefined);
  assert.deepEqual(result.accepted.map(item => item.address), ['task:two']);
  assert.deepEqual(result.failed,{'task:one':'BRANCH_GATE_FAIL'});
});

test('a one-Task red baseline stays unassigned even when its failed file matches the Task', t => {
  const f = fixture(t,`printf '<testsuite><testcase name="old" file="one.txt"><failure>one.txt</failure></testcase></testsuite>' > "$CREW_TEST_REPORT_DIR/results.xml"; exit 1`);
  f.repo.testReport = {path:'results.xml',format:'junit',identity:'{name}'};
  const result = candidate(f.state,f.repo,f.pins(['one']),f.root);
  assert.equal(result.pending,'BASELINE_RED');
  assert.deepEqual(result.failed,{});
  assert.deepEqual(result.accepted,[]);
  assert.equal(f.calls(),2);
});
const verifyPush = (f, checked) => {
  const sha = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  fs.writeFileSync(path.join(checked.attempt, 'artifacts/gates/no-new-red.json'), JSON.stringify({candidate: checked.receipt,
    candidate_sha256: sha(checked.receipt), baseline: checked.baseline, baseline_sha256: sha(checked.baseline)}));
  git(f.state.checkout, 'reset', '--hard', checked.commit);
  return spawnSync('bun', ['run', path.join(tooling, 'lane/bin/gates.mjs'), 'verify'],
    {cwd: f.state.checkout, env: environment(f.state, f.repo, checked.attempt), encoding: 'utf8'});
};
test('no-new-red lands a red-target candidate that adds no failure and rejects a new failure or skip', t => {
  const f = redTarget(t);
  const result = candidate(f.state, f.repo, f.pins(['two', 'bad']), f.root);
  assert.equal(result.pending, undefined);
  assert.deepEqual(result.failed, {'task:bad': 'BRANCH_GATE_FAIL'});
  assert.equal(git(f.seed,'ls-remote','origin','refs/heads/main').split(/\s/)[0],f.state.base);
  assert.deepEqual(result.accepted.map(item => item.address),['task:two']);
  assert.equal(result.checked.passed, false); assert.deepEqual(result.checked.tolerated, ['c.legacy']);
  let verified = verifyPush(f, result.checked);
  assert.equal(verified.status, 0, verified.stderr);
  const land = () => spawnSync('bash', [path.join(tooling, 'lane/bin/land.sh'), 'main'],
    {cwd: f.state.checkout, env: environment(f.state, f.repo, result.checked.attempt), encoding: 'utf8'});
  let landed = land();
  assert.equal(landed.status, 0, landed.stderr);
  assert.equal(git(f.seed, 'ls-remote', 'origin', 'refs/heads/main').split(/\s/)[0], result.checked.commit);
  // The proof belongs to the baseline target. A moved target refuses it.
  landed = land();
  assert.equal(landed.status, 3); assert.match(landed.stderr, /not the checked red baseline/);
  // A changed report or a stale proof is refused before any push.
  const receipt = JSON.parse(fs.readFileSync(result.checked.receipt, 'utf8'));
  fs.appendFileSync(path.join(path.dirname(result.checked.receipt), 'test-report', receipt.test_report.path), ' ');
  verified = spawnSync('bun', ['run', path.join(tooling, 'lane/bin/gates.mjs'), 'verify'],
    {cwd: f.state.checkout, env: environment(f.state, f.repo, result.checked.attempt), encoding: 'utf8'});
  assert.notEqual(verified.status, 0); assert.match(verified.stderr, /test report does not match/);
  const skip = candidate(f.state, f.repo, f.pins(['one']), f.root);
  assert.deepEqual(skip.accepted, []); assert.deepEqual(skip.failed, {'task:one': 'BRANCH_GATE_FAIL'});
});
test('no-new-red stays closed without a complete report or with an incomplete test exit', t => {
  const missing = redTarget(t, 'exit 1');
  assert.equal(candidate(missing.state, missing.repo, missing.pins(['two']), missing.root).pending, 'BASELINE_RED');
  const crashed = redTarget(t, JUNIT.replace('exit 1;', 'exit 2;'));
  assert.equal(candidate(crashed.state, crashed.repo, crashed.pins(['two']), crashed.root).pending, 'BASELINE_RED');
});
test('no-new-red requires a complete green report for a passing exit 0, in run and in verify', t => {
  const lying = redTarget(t, JUNIT.replace(`grep -q '<failure' "$r" && exit 1; exit 0`, 'exit 0'));
  const result = candidate(lying.state, lying.repo, lying.pins(['two']), lying.root);
  assert.equal(result.pending, 'BASELINE_RED'); assert.equal(result.checked.passed, false);
  // A pass recorded without the opt-in is refused once the opt-in applies.
  const plain = fixture(t), passed = candidate(plain.state, plain.repo, plain.pins(['two']), plain.root).checked;
  assert.equal(passed.passed, true);
  Object.assign(plain.repo, {noNewRed: {testCommand: plain.repo.gateCommands[0]},
    testReport: {path: 'r.xml', format: 'junit', identity: '{classname}.{name}'}});
  const verified = spawnSync('bun', ['run', path.join(tooling, 'lane/bin/gates.mjs'), 'verify'],
    {cwd: plain.state.checkout, env: environment(plain.state, plain.repo, passed.attempt), encoding: 'utf8'});
  assert.notEqual(verified.status, 0); assert.match(verified.stderr, /no passing receipt/);
  assert.equal(environment(plain.state, {...plain.repo, noNewRed: undefined}, passed.attempt).NO_NEW_RED, '');
});
test('a cached tolerated candidate whose setup fails loses its approval', t => {
  const f = redTarget(t), heads = f.pins(['two']);
  f.repo.preflight = 'true';
  assert.deepEqual(candidate(f.state, f.repo, heads, f.root).checked.tolerated, ['c.legacy']);
  f.repo.preflight = 'exit 3';
  const result = candidate(f.state, f.repo, heads, f.root);
  assert.deepEqual(result.accepted, []); assert.equal(result.checked.tolerated, undefined);
  assert.ok(result.pending);
});

test('a red pending Task keeps its evidence and gate logs outside the run folder, until it lands', async t => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-lander-evidence-')));
  t.after(() => fs.rmSync(base, {recursive: true, force: true}));
  const run = path.join(base, 'run', 'artifacts'), kept = path.join(base, 'retained');
  const write = (name, content) => { fs.mkdirSync(path.dirname(path.join(run, name)), {recursive: true}); fs.writeFileSync(path.join(run, name), content); };
  write('checks/1/output.log', 'gate output');
  write('checks/1/artifacts/gates/g1/3.log', 'tests');
  write('checks/1/setup-abc/bundle/source.tgz', 'source');
  write('checks/.1.in-progress', 'partial');
  write('lander.json', JSON.stringify({failed: {'task:red': 'BRANCH_GATE_FAIL', 'task:other': 'BRANCH_GATE_FAIL'}}));
  write('input.json', '{}');
  process.env.MEDULLA_RUN_DIR = path.join(base, 'run');
  const {retainEvidence, releaseEvidence} = await import('../lander.mjs');
  const items = [{address: 'task:red'}, {address: 'task:other'}, {address: 'task:done'}, {address: 'task:moved'}];
  const state = {failed: {'task:red': 'BRANCH_GATE_FAIL', 'task:other': 'BRANCH_GATE_FAIL', 'task:moved': 'BRANCH_MOVED'}};
  const value = {retain_failed_delivery: true, retained_runs_folder: kept};
  const files = folder => fs.readdirSync(folder, {recursive: true, withFileTypes: true}).filter(entry => entry.isFile())
    .map(entry => path.join(entry.parentPath, entry.name).slice(folder.length + 1)).sort();
  assert.equal(retainEvidence(value, state, items, run, 'run-1'), path.join(kept, 'run-1'));
  assert.deepEqual(files(path.join(kept, 'run-1')), ['artifacts/checks/1/artifacts/gates/g1/3.log', 'artifacts/checks/1/output.log',
    'artifacts/input.json', 'artifacts/lander.json'], 'the gate logs go along, the setup folders and dot entries stay out');
  assert.equal(retainEvidence(value, state, items, run, 'run-1'), path.join(kept, 'run-1'), 'a run is kept once');
  assert.equal(retainEvidence({...value, retained_runs_folder: undefined}, state, items, run, 'run-3'), null);
  assert.equal(retainEvidence(value, {failed: {'task:moved': 'BRANCH_MOVED'}}, items, run, 'run-4'), null);
  assert.deepEqual(fs.readdirSync(kept), ['run-1']);
  releaseEvidence(kept, 'task:red');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(kept, 'run-1', 'artifacts', 'lander.json'), 'utf8')).failed,
    {'task:other': 'BRANCH_GATE_FAIL'}, 'the other red Task keeps its evidence');
  releaseEvidence(kept, 'task:other');
  assert.deepEqual(fs.readdirSync(kept), [], 'no red Task is left in the run, so its evidence goes');
  releaseEvidence(kept, 'task:other');
  releaseEvidence(path.join(base, 'missing'), 'task:other');
});

function publicationFixture(f, names) {
  const folder = path.join(f.root, 'publication'), artifacts = path.join(folder, 'artifacts');
  fs.mkdirSync(artifacts, {recursive:true});
  const items = names.map(name => ({...f.row(name), kind:'task', current_revision:2}));
  for (const item of items) Object.assign(item.document.data, {repository:f.repo.id, stage:'pending'});
  fs.writeFileSync(path.join(artifacts,'input.json'), JSON.stringify({items, selected:items[0],
    claim_revisions:Object.fromEntries(items.map(item => [item.address,3])),
    schema:{types:{task:{role:'task',fields:{stage:{values:['pending','done']}}}}}}));
  const configFile = path.join(f.root,'publication-config.json');
  fs.writeFileSync(configFile,JSON.stringify({runs_folder:folder,repositories:[f.repo],publication:{file:'operations.json'}}));
  const verify = path.join(f.root,'verify.py');
  fs.writeFileSync(verify,'import sys\nsys.exit(0)\n');
  const env = {...process.env,MEDULLA_RUN_DIR:folder,MEDULLA_RUN_ID:'publication-proof',
    PLANNING_JOPPA_CONFIG:configFile,WORKTREE_ROOT:path.join(f.root,'candidates'),
    CREW_FLOW_STAGES:verify,FAILED_DATA:JSON.stringify({stage:'failed'})};
  return {artifacts, items, run(command) {
    const result = spawnSync(process.execPath,[path.resolve('lander/lander.mjs'),command],{env,encoding:'utf8'});
    assert.equal(result.status,0,result.stdout+result.stderr);
    return result;
  }, read(name) {return JSON.parse(fs.readFileSync(path.join(artifacts,name+'.json')));}};
}

test('a mixed batch publishes completed Tasks and excluded Tasks with PARTIAL_LANDING',async t=>{
  const f=fixture(t);conflictingBranches(f);
  f.repo.afterLanded=['sh','-c','echo "$2 $4"','hook'];
  const flow=publicationFixture(f,['one','two','later']);
  flow.run('build');flow.run('push');
  const state=flow.read('lander'), result=flow.read('operations');
  assert.equal(result.outcome.reason_code,'PARTIAL_LANDING');
  assert.equal(result.outcome.status,'blocked');
  assert.deepEqual(state.failed,{'task:two':'MERGE_CONFLICT'});
  assert.deepEqual(result.operations.filter(row=>row.command.op==='archive_object').map(row=>row.command.target),
    ['task:one','task:later']);
  const rejected=result.operations.find(row=>row.command.op==='save_object'&&row.command.id==='two').command;
  assert.equal(rejected.data.stage,'failed');
  assert.match(rejected.reason,/MERGE_CONFLICT/);
  const target=targetHead(state);
  for(const name of ['one','later'])git(state.checkout,'merge-base','--is-ancestor',f.heads[name],target);
  assert.equal(spawnSync('git',['-C',state.checkout,'merge-base','--is-ancestor',f.heads.two,target]).status,1);
  const save=(file,value)=>fs.writeFileSync(path.join(flow.artifacts,file+'.json'),JSON.stringify(value));
  const log=path.join(flow.artifacts,'after-landed.log');
  save('result',{...result.outcome,claim_released:true});
  save('publication',{status:'confirmed',arguments:{operations:result.operations}});
  save('lander',{...state,checked:{...state.checked,tree:'0'.repeat(40)}});
  flow.run('cleanup');
  assert.equal(fs.existsSync(log),false);
  save('lander',state);
  flow.run('cleanup');flow.run('cleanup');
  for(let i=0;i<100 && !fs.statSync(log).size;i++) await new Promise(resolve=>setTimeout(resolve,10));
  const digest=createHash('sha256').update(fs.readFileSync(state.checked.receipt)).digest('hex');
  assert.equal(fs.readFileSync(log,'utf8'),target+' '+digest+'\n');
});

test('Lander excludes a Task without implements and lands valid siblings',t=>{
  const f=fixture(t), flow=publicationFixture(f,['one','two']);
  delete flow.items[1].document.data.implements;
  fs.writeFileSync(path.join(flow.artifacts,'input.json'),JSON.stringify({items:flow.items,selected:flow.items[0],
    claim_revisions:{'task:one':3,'task:two':3},schema:{types:{task:{role:'task',fields:{stage:{values:['pending','done']}}}}}}));
  flow.run('build');flow.run('push');
  assert.deepEqual(flow.read('lander').failed,{'task:two':'MISSING_TASK_IMPLEMENTS'});
  assert.equal(flow.read('operations').outcome.reason_code,'PARTIAL_LANDING');
});

test('a resolved descendant and its conflicting older Task stay in one branch unit',t=>{
  const f=fixture(t);conflictingBranches(f);
  git(f.seed,'checkout','main');git(f.seed,'merge','--ff-only',f.heads.two);git(f.seed,'push','origin','main');
  f.state.base=targetHead(f.state);
  git(f.seed,'checkout','-b','task-shared',f.heads.one);
  fs.writeFileSync(path.join(f.seed,'base.txt'),'two\n');git(f.seed,'commit','-am','Resolve against target');
  git(f.seed,'push','origin','HEAD');
  const head=git(f.seed,'rev-parse','HEAD');
  git(f.state.checkout,'fetch','origin','task-shared','task-one');
  const heads=[{address:'task:older',branch:'task-shared',head:f.heads.one},
    {address:'task:newer',branch:'task-shared',head}];
  const result=candidate(f.state,f.repo,heads,f.root);
  assert.deepEqual(result.accepted,heads);assert.deepEqual(result.failed,{});assert.equal(f.calls(),1);
  for(const item of heads)git(f.state.checkout,'merge-base','--is-ancestor',item.head,result.checked.commit);
});

for(const mode of ['conflict','gate','interaction'])test(`a shared branch rejects all its Tasks after ${mode}`,t=>{
  const gate=mode==='gate'?'test ! -e two.txt':mode==='interaction'?'test ! -e one.txt || test ! -e two.txt':'true';
  const f=fixture(t,gate);
  if(mode==='conflict')conflictingBranches(f);
  const pins=f.pins(['one','two']);
  const shared={...pins[1],address:'task:shared'};
  const result=candidate(f.state,f.repo,[...pins,shared],f.root);
  const reason=mode==='conflict'?'MERGE_CONFLICT':mode==='gate'?'BRANCH_GATE_FAIL':'INTERACTION_FAIL';
  assert.equal(result.failed['task:two'],reason);assert.equal(result.failed['task:shared'],reason);
  assert.equal(result.accepted.some(item=>item.address==='task:two'),false);
  assert.equal(result.accepted.some(item=>item.address==='task:shared'),false);
});

test('publication archives every Task that shares the checked branch',t=>{
  const f=fixture(t),flow=publicationFixture(f,['one','one']);
  flow.items[1].address='task:shared';
  const input=flow.read('input');input.items=flow.items;input.claim_revisions['task:shared']=3;
  fs.writeFileSync(path.join(flow.artifacts,'input.json'),JSON.stringify(input));
  flow.run('build');flow.run('push');
  const result=flow.read('operations');assert.equal(result.outcome.reason_code,'LANDED');
  assert.deepEqual(result.operations.filter(row=>row.command.op==='archive_object').map(row=>row.command.target),
    ['task:one','task:shared']);
});

test('a target rebuild replaces stale merge failures before a later rejected push',t=>{
  const f=fixture(t);conflictingBranches(f);
  const flow=publicationFixture(f,['one','two','later']);flow.run('build');
  assert.deepEqual(flow.read('lander').failed,{'task:two':'MERGE_CONFLICT'});
  git(f.seed,'checkout','main');git(f.seed,'merge','--ff-only',f.heads.one);
  const merged=spawnSync('git',['-C',f.seed,'merge','--no-ff','--no-edit',f.heads.two]);assert.equal(merged.status,1);
  fs.writeFileSync(path.join(f.seed,'base.txt'),'resolved\n');git(f.seed,'add','.');
  git(f.seed,'commit','-m','Resolve both heads');git(f.seed,'push','origin','main');
  fs.writeFileSync(path.join(f.origin,'hooks/pre-receive'),'#!/bin/sh\nexit 1\n',{mode:0o755});
  flow.run('push');
  const state=flow.read('lander'),result=flow.read('operations');
  assert.equal(state.rebuilds,1);assert.deepEqual(state.failed,{});
  assert.deepEqual(state.accepted.map(item=>item.address),['task:one','task:two','task:later']);
  assert.equal(result.outcome.reason_code,'PUSH_FAILED');
  assert.equal(result.operations.some(row=>row.command.op==='save_object'),false);
  assert.equal(JSON.stringify(result).includes('MERGE_CONFLICT'),false);
});


test('native failure attribution marks every Task in the matching branch unit',t=>{
  const gate=`if [ -e bad.txt ]; then
    printf '<testsuite><testcase name="proof" file="bad.txt"><failure>bad.txt</failure></testcase></testsuite>' > "$CREW_TEST_REPORT_DIR/results.xml"
    exit 1
  fi
  printf '<testsuite><testcase name="proof"/></testsuite>' > "$CREW_TEST_REPORT_DIR/results.xml"`;
  const f=fixture(t,gate);f.repo.testReport={path:'results.xml',format:'junit',identity:'{name}'};
  const pins=f.pins(['one','bad']);
  const result=candidate(f.state,f.repo,[...pins,{...pins[1],address:'task:shared'}],f.root);
  assert.equal(result.pending,'TASK_REJECTED');assert.deepEqual(result.accepted,[]);
  assert.deepEqual(result.failed,{'task:bad':'BRANCH_GATE_FAIL','task:shared':'BRANCH_GATE_FAIL'});
  assert.equal(f.calls(),1);
});


function migrationBranches(f) {
  f.repo.migrationPaths=['packages/db/migrations/'];
  for(const name of ['one','two','bad']) {
    git(f.seed,'checkout','task-'+name);
    const file=path.join(f.seed,'packages/db/migrations/0890_'+name+'.sql');
    fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,'select 1;\n');
    git(f.seed,'add','.');git(f.seed,'commit','-m','Add migration '+name);git(f.seed,'push','origin','HEAD');
    f.heads[name]=git(f.seed,'rev-parse','HEAD');
  }
  git(f.seed,'checkout','-b','task-plain',f.state.base);
  fs.writeFileSync(path.join(f.seed,'plain.txt'),'ordinary branch\n');git(f.seed,'add','.');
  git(f.seed,'commit','-m','Ordinary change');git(f.seed,'push','origin','HEAD');
  f.heads.plain=git(f.seed,'rev-parse','HEAD');
}

test('all migration branches stay in the batch after removal of the v85 limit',t=>{
  const f=fixture(t,'true');migrationBranches(f);
  const result=candidate(f.state,f.repo,f.pins(['plain','two','one','bad']),f.root);
  assert.deepEqual(result.accepted.map(item=>item.address),['task:plain','task:two','task:one','task:bad']);
  assert.deepEqual(result.deferred,[]);assert.deepEqual(result.failed,{});assert.equal(f.calls(),1);
});

test('a failed multi-tip branch removes every earlier tip in its unit',t=>{
  const f=fixture(t,'true');
  for(const name of ['one','two']) {
    git(f.seed,'checkout','task-'+name);fs.writeFileSync(path.join(f.seed,'base.txt'),name+'\n');
    git(f.seed,'add','.');git(f.seed,'commit','-m','Change shared content');git(f.seed,'push','origin','HEAD');
    f.heads[name]=git(f.seed,'rev-parse','HEAD');
  }
  const pins=f.pins(['one','two','bad']);
  const result=candidate(f.state,f.repo,[{...pins[0],branch:'shared'},{...pins[1],branch:'shared'},pins[2]],f.root);
  assert.deepEqual(result.failed,{'task:one':'MERGE_CONFLICT','task:two':'MERGE_CONFLICT'});
  assert.deepEqual(result.accepted.map(x=>x.address),['task:bad']);assert.equal(f.calls(),1);
  assert.equal(fs.existsSync(path.join(f.state.checkout,'one.txt')),false);
  assert.equal(fs.existsSync(path.join(f.state.checkout,'two.txt')),false);
  assert.equal(fs.readFileSync(path.join(f.state.checkout,'base.txt'),'utf8'),'base\n');
});

test('the migration command runs once per branch before the one final gate',t=>{
  const f=fixture(t,'true');migrationBranches(f);f.repo.id='example-backend';
  const log=path.join(f.root,'renumber.jsonl');
  const script=path.join(f.root,'renumber.mjs');
  fs.writeFileSync(script,`import fs from 'node:fs';import {execFileSync} from 'node:child_process';
    const keys=['LANDER_MERGE_BASE','LANDER_MERGE_TARGET','LANDER_MERGE_HEAD'];
    const refs=Object.fromEntries(keys.map(key=>[key,process.env[key]]));
    for(const value of Object.values(refs))if(!/^[a-f0-9]{40}$/.test(value))throw Error('Missing merge ref');
    if(execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim()!==refs.LANDER_MERGE_TARGET)throw Error('Wrong target');
    if(!fs.existsSync('.git/MERGE_HEAD'))throw Error('Missing merge parent');
    fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(refs)+'\\n');`);
  f.repo.migrationRenumber='node '+quote(script);
  const pins=f.pins(['one','two','bad','plain']);
  const result=candidate(f.state,f.repo,[pins[0],{...pins[0],address:'task:copy'},...pins.slice(1)],f.root);
  assert.equal(result.accepted.length,5);assert.deepEqual(result.failed,{});assert.equal(f.calls(),1);
  const rows=fs.readFileSync(log,'utf8').trim().split('\n').map(row=>JSON.parse(row));
  assert.deepEqual(rows.map(row=>row.LANDER_MERGE_HEAD),pins.slice(0,3).map(item=>item.head));
  for(const pin of pins)git(f.state.checkout,'merge-base','--is-ancestor',pin.head,result.checked.commit);
  assert.equal(git(f.state.checkout,'log','--format=%s',f.state.base+'..HEAD').split('\n').filter(x=>x==='Renumber migrations').length,3);
});

for(const code of [1,125])test('a migration command failure restores the candidate: '+code,t=>{
  const f=fixture(t,'true');migrationBranches(f);f.repo.id='example-backend';
  f.repo.migrationRenumber='echo dirty > generated.sql; exit '+code;
  const result=candidate(f.state,f.repo,f.pins(['one','plain']),f.root);
  if(code===1){assert.deepEqual(result.failed,{'task:one':'MERGE_CONFLICT'});assert.deepEqual(result.accepted.map(x=>x.address),['task:plain']);}
  else {assert.equal(result.pending,'GATE_INTERRUPTED');assert.deepEqual(result.failed,{});assert.deepEqual(result.accepted,[]);}
  assert.equal(f.calls(),code===1?1:0);assert.equal(fs.existsSync(path.join(f.state.checkout,'generated.sql')),false);
  assert.equal(git(f.state.checkout,'status','--porcelain'),'');
});

for(const command of [null,'',42])test('an invalid migration command refuses before gates: '+command,t=>{
  const f=fixture(t);f.repo.id='example-backend';f.repo.migrationRenumber=command;
  assert.throws(()=>candidate(f.state,f.repo,f.pins(['one']),f.root),/migrationRenumber/);assert.equal(f.calls(),0);
});

for(const rebuild of [false,true])test('all migration branches publish after removal of the batch limit: '+rebuild,t=>{
  const f=fixture(t,'true');migrationBranches(f);
  const flow=publicationFixture(f,['one','two','bad','plain']);flow.run('build');
  const built=flow.read('lander');assert.equal(built.pins.length,4);assert.deepEqual(built.deferred,[]);
  if(rebuild){git(f.seed,'checkout','main');fs.writeFileSync(path.join(f.seed,'target.txt'),'advanced\n');
    git(f.seed,'add','.');git(f.seed,'commit','-m','Advance target');git(f.seed,'push','origin','main');}
  flow.run('push');const state=flow.read('lander'),output=flow.read('operations');
  assert.equal(output.outcome.reason_code,'LANDED');assert.deepEqual(state.failed,{});assert.equal(state.rebuilds,rebuild?1:0);
  assert.equal(output.operations.filter(row=>row.command.op==='archive_object').length,4);
  for(const name of ['one','two','bad','plain'])git(state.checkout,'merge-base','--is-ancestor',f.heads[name],targetHead(state));
});

test('a descendant tip that removes a new migration does not run the migration command',t=>{
  const f=fixture(t,'true');migrationBranches(f);const older=f.heads.one;
  f.repo.id='example-backend';f.repo.migrationRenumber='exit 1';
  git(f.seed,'checkout','task-one');git(f.seed,'rm','packages/db/migrations/0890_one.sql');
  git(f.seed,'commit','-m','Remove unused migration');git(f.seed,'push','origin','HEAD');
  f.heads.one=git(f.seed,'rev-parse','HEAD');const pins=f.pins(['one','plain']);
  const result=candidate(f.state,f.repo,[{...pins[0],head:older,address:'task:older'},...pins],f.root);
  assert.equal(result.accepted.length,3);assert.deepEqual(result.failed,{});assert.equal(f.calls(),1);
});

test('a synthetic missing relation identifies its migration branch before baseline checks',t=>{
  const gate=`if [ -e packages/db/indexes/0215_item_labels_item_key_idx.sql ]; then
    printf '%s\n' '✖ failing tests:' 'test at packages/service/src/item-list.itest.ts:249:3' '  Error [PostgresError]: relation "sample.item_labels" does not exist'
    printf '<testsuite><testcase name="lists each sample item" file="packages/service/src/item-list.itest.ts"><failure>relation &quot;sample.item_labels&quot; does not exist</failure></testcase></testsuite>' > "$CREW_TEST_REPORT_DIR/results.xml"
    exit 1
  fi
  printf '<testsuite><testcase name="lists each sample item"/></testsuite>' > "$CREW_TEST_REPORT_DIR/results.xml"`;
  const f=fixture(t,gate);f.repo.testReport={path:'results.xml',format:'junit',identity:'{name}'};
  git(f.seed,'checkout','task-one');
  const files=['packages/db/migrations/0890_item_labels.sql',
    'packages/db/indexes/0215_item_labels_item_key_idx.sql'];
  const contents=['CREATE TABLE "sample"."item_labels" (item_id text);\n',
    'CREATE INDEX item_key_idx ON sample.item_labels (item_id);\n'];
  for(let i=0;i<files.length;i++) {
    fs.mkdirSync(path.dirname(path.join(f.seed,files[i])),{recursive:true});fs.writeFileSync(path.join(f.seed,files[i]),contents[i]);
  }
  git(f.seed,'add','.');git(f.seed,'commit','-m','Add the sample item table and index');
  git(f.seed,'push','origin','HEAD');f.heads.one=git(f.seed,'rev-parse','HEAD');
  const result=candidate(f.state,f.repo,f.pins(['two','one','bad']),f.root);
  assert.equal(result.pending,'TASK_REJECTED');assert.deepEqual(result.failed,{'task:one':'BRANCH_GATE_FAIL'});
  assert.equal(f.calls(),1);
  assert.deepEqual(result.attribution.references,[{kind:'relation',name:'sample.item_labels'}]);
  assert.deepEqual(result.attribution.matches.map(item=>item.address),['task:one']);
  assert.deepEqual(result.attribution.matches[0].files,[...files].sort());
});


function addRelationSource(f,name,file='packages/db/schema/'+name+'.sql') {
  git(f.seed,'checkout','task-'+name);fs.mkdirSync(path.dirname(path.join(f.seed,file)),{recursive:true});
  fs.writeFileSync(path.join(f.seed,file),'CREATE TABLE "sample"."item_labels" (id text);\n');
  git(f.seed,'add','.');git(f.seed,'commit','-m','Add relation source');git(f.seed,'push','origin','HEAD');
  f.heads[name]=git(f.seed,'rev-parse','HEAD');
}
const missingRelationGate=`printf '%s\n' '✖ failing tests:' '  Error [PostgresError]: relation "sample.item_labels" does not exist'
  printf '<testsuite><testcase name="missing relation"><failure>relation &quot;sample.item_labels&quot; does not exist</failure></testcase></testsuite>' > "$CREW_TEST_REPORT_DIR/results.xml"
  exit 1`;

test('several matching SQL branches preserve the baseline path instead of assigning a unique culprit',t=>{
  const f=fixture(t,missingRelationGate);f.repo.testReport={path:'results.xml',format:'junit',identity:'{name}'};
  addRelationSource(f,'one');addRelationSource(f,'two');
  const result=candidate(f.state,f.repo,f.pins(['one','two']),f.root);
  assert.equal(result.pending,'BASELINE_RED');assert.deepEqual(result.failed,{});assert.equal(f.calls(),2);
  const evidence=JSON.parse(fs.readFileSync(path.join(f.root,'checks/1/artifacts/failure-attribution.json')));
  assert.deepEqual(evidence.matches.map(item=>item.address),['task:one','task:two']);
});

test('a matching SQL branch marks every Task in that branch unit',t=>{
  const f=fixture(t,'if [ -e packages/db/schema/one.sql ]; then '+missingRelationGate+'; fi');
  f.repo.testReport={path:'results.xml',format:'junit',identity:'{name}'};addRelationSource(f,'one');
  const pins=f.pins(['one','two']);
  const result=candidate(f.state,f.repo,[pins[0],{...pins[0],address:'task:shared'},pins[1]],f.root);
  assert.equal(result.pending,'TASK_REJECTED');assert.equal(f.calls(),1);
  assert.deepEqual(result.failed,{'task:one':'BRANCH_GATE_FAIL','task:shared':'BRANCH_GATE_FAIL'});
});

test('an unchanged SQL source cannot attribute the target failure to an unrelated Task',t=>{
  const f=fixture(t,missingRelationGate);f.repo.testReport={path:'results.xml',format:'junit',identity:'{name}'};
  git(f.seed,'checkout','main');const file=path.join(f.seed,'packages/db/schema/existing.sql');
  fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,'CREATE TABLE sample.item_labels (id text);\n');
  git(f.seed,'add','.');git(f.seed,'commit','-m','Existing relation source');git(f.seed,'push','origin','main');
  f.state.base=targetHead(f.state);
  const result=candidate(f.state,f.repo,f.pins(['one','two']),f.root);
  assert.equal(result.pending,'BASELINE_RED');assert.deepEqual(result.failed,{});assert.equal(f.calls(),2);
  const evidence=JSON.parse(fs.readFileSync(path.join(f.root,'checks/1/artifacts/failure-attribution.json')));
  assert.deepEqual(evidence.matches,[]);
});

test('SQL evidence combines with path evidence without overriding another matching branch',t=>{
  const gate=missingRelationGate.replace('name="missing relation"','name="missing relation" file="two.txt"');
  const f=fixture(t,gate);f.repo.testReport={path:'results.xml',format:'junit',identity:'{name}'};addRelationSource(f,'one');
  const result=candidate(f.state,f.repo,f.pins(['one','two']),f.root);
  assert.equal(result.pending,'BASELINE_RED');assert.deepEqual(result.failed,{});assert.equal(f.calls(),2);
  const evidence=JSON.parse(fs.readFileSync(path.join(f.root,'checks/1/artifacts/failure-attribution.json')));
  assert.deepEqual(evidence.matches.map(item=>item.address),['task:one','task:two']);
  assert.deepEqual(evidence.matches[1].files,['two.txt']);
});


for(const innocent of ['migration','HTTP schema'])test('a missing postings column cannot blame an innocent '+innocent,t=>{
  const gate=`if [ -e packages/ledger/src/q.ts ]; then
    printf '%s\n' '✖ failing tests:' 'PostgresError: column "status" of relation "postings" does not exist'
    printf '<testsuite><testcase name="read postings"><failure>column &quot;status&quot; of relation &quot;postings&quot; does not exist</failure></testcase></testsuite>' > "$CREW_TEST_REPORT_DIR/results.xml"
    exit 1
  fi
  printf '<testsuite><testcase name="read postings"/></testsuite>' > "$CREW_TEST_REPORT_DIR/results.xml"`;
  const f=fixture(t,gate);f.repo.testReport={path:'results.xml',format:'junit',identity:'{name}'};
  git(f.seed,'checkout','task-one');
  const file=innocent==='migration'?'packages/db/migrations/0891_audit.sql':'apps/admin-api/src/routes/x/schemas.ts';
  fs.mkdirSync(path.dirname(path.join(f.seed,file)),{recursive:true});
  fs.writeFileSync(path.join(f.seed,file),innocent==='migration'?'CREATE TABLE sample.audit (id uuid, status text);\n':'export const status = "status";\n');
  git(f.seed,'add','.');git(f.seed,'commit','-m','Unrelated status field');git(f.seed,'push','origin','HEAD');f.heads.one=git(f.seed,'rev-parse','HEAD');
  git(f.seed,'checkout','task-two');const query=path.join(f.seed,'packages/ledger/src/q.ts');
  fs.mkdirSync(path.dirname(query),{recursive:true});fs.writeFileSync(query,'export const query = "select status from postings";\n');
  git(f.seed,'add','.');git(f.seed,'commit','-m','Invalid postings query');git(f.seed,'push','origin','HEAD');f.heads.two=git(f.seed,'rev-parse','HEAD');
  const result=candidate(f.state,f.repo,f.pins(['one','two']),f.root);
  assert.deepEqual(result.failed,{'task:two':'BRANCH_GATE_FAIL'});assert.equal(f.calls(),4);
  const attribution=JSON.parse(fs.readFileSync(path.join(f.root,'checks/1/artifacts/failure-attribution.json')));
  assert.deepEqual(attribution.matches,[]);
});
