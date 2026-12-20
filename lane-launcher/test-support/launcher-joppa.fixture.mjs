import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';

import {save, read} from '../runtime.mjs';
import {executionId} from '../joppa.mjs';

const contains = (actual, expected) => Array.isArray(expected) ? Array.isArray(actual) && expected.every(value => actual.some(item => contains(item, value))) :
  expected && typeof expected === 'object' ? actual && typeof actual === 'object' && Object.entries(expected).every(([key, value]) => contains(actual[key], value)) : actual === expected;

async function packageFixture(t, mode = 'success') {
  // The run folder name is the launch UUID, as in launcher state.
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-package-')));
  t.after(() => fs.rmSync(temp, {recursive: true, force: true}));
  const runId = randomUUID(), root = path.join(temp, runId);
  fs.mkdirSync(root);
  const tokenFile = path.join(root, 'token');
  fs.writeFileSync(tokenFile, 'fixture-token');
  const contextTokenFile = path.join(root, 'context-read-key');
  fs.writeFileSync(contextTokenFile, `jpr_${'a'.repeat(64)}\n`, {mode: 0o600});
  const objects = new Map(), calls = [], queue = ['task:t2', 'task:t1'];
  const make = (address, kind, parent, data) => ({address, kind, historical: false, parent_changed: false, current_revision: 3,
    status: {tone: 'blue'}, document: {present: true, parent, data, links: []},
    process: {}, annotations: {comments: {}}});
  objects.set('req:r', make('req:r', 'req', null, {title: 'Requirement'}));
  for (let index = 1; index <= 2; index++) {
    objects.set(`ac:a${index}`, make(`ac:a${index}`, 'ac', 'req:r', {title: `AC ${index}`}));
    objects.set(`task:t${index}`, make(`task:t${index}`, 'task', `ac:a${index}`, {
      title: `[0${index}] Task ${index}`, stage: 'ready', projects: ['app'],
      body: `Goal: scoped change ${index}\nRepository: app\nModule: m${index}\nChecks: exact check ${index}`}));
  }
  // Tests can add Task references, a test type or test_results rules to this schema.
  const types = {req: {role: 'requirement'}, ac: {role: 'ac'},
    task: {role: 'task', fields: {stage: {values: ['ready', 'review', 'done']}},
      ...(mode === 'no-question' ? {} : {question: 'Which change does this Task make?'})}};
  const schema = {types};
  // Tests can lower the batch size cap, alias an address, give an object more comment pages
  // or make batch reads unavailable.
  const batch = {cap: 25, alias: {}, paged: [], unavailable: false};
  let created = 0;
  const server = http.createServer(async (req, res) => {
    if (req.method === 'DELETE') { res.writeHead(204).end(); return; }
    let body = '';
    for await (const part of req) body += part;
    const message = JSON.parse(body);
    res.setHeader('Content-Type', 'application/json');
    if (message.method === 'notifications/initialized') { res.writeHead(204).end(); return; }
    if (message.method === 'initialize') {
      res.end(JSON.stringify({jsonrpc: '2.0', id: message.id, result: {protocolVersion: '2025-03-26'}})); return;
    }
    const {name, arguments: args} = message.params;
    calls.push({name, args});
    assert.equal(Object.hasOwn(args, 'purpose'), false, 'The removed purpose filter was sent');
    let value, rejected = false;
    if (batch.unavailable && args.address?.includes(',')) { res.writeHead(503).end(); return; }
    if (name === 'joppa_tree') value = {schema: structuredClone(schema)};
    else if (name === 'joppa_help') value = {operation: 'save_object'};
    // A read of 2 to 25 addresses gives items in request order. One unknown address or a reply
    // over the size cap refuses the whole call, as the live server does.
    else if (name === 'joppa_objects' && args.address?.includes(',')) {
      const addresses = args.address.split(',');
      if (addresses.length > batch.cap) {
        rejected = true; value = {error: 'reply exceeds 256 KB; narrow the request with fields, fewer addresses or a smaller limit'};
      } else if (addresses.some(address => !objects.has(address))) {
        rejected = true; value = {error: 'object not found'};
      } else value = {items: addresses.map(address => ({...served(objects.get(address)),
        ...(batch.alias[address] ? {address: batch.alias[address]} : {}),
        ...(batch.paged.includes(address) ? {comments: {items: [], total: 30, next_cursor: 'c1'}} : {})}))};
    }
    // A detail read has the live server shape: no document, edges in relations.
    else if (name === 'joppa_objects' && args.address) value = served(objects.get(args.address));
    else if (name === 'joppa_objects') {
      if (args.data) batch.beforeFilter?.();
      assert.equal(Object.hasOwn(args, 'work_filter'), false);
      const kinds = args.kind && [args.kind].flat(), tones = args.status && [args.status].flat();
      const descendant = (object, filter = args) => {
        if (!filter.parent || filter.parent === '*') return true;
        let parent = object.document.parent, depth = 1;
        while (parent) {
          if ([filter.parent].flat().includes(parent)) return !filter.depth || depth <= filter.depth;
          parent = objects.get(parent)?.document.parent;
          depth++;
        }
        return false;
      };
      const field = (data, key) => key.split('.').reduce((value, part) => value?.[part], data);
      const matches = (object, filter) => descendant(object, filter) &&
        (filter.kind === undefined || [filter.kind].flat().includes(object.kind)) &&
        (filter.status === undefined || [filter.status].flat().includes(object.status?.tone)) &&
        (filter.assignee === undefined || (object.document.data.assignee ?? '') === filter.assignee) &&
        contains(object.document.data, filter.data || {}) &&
        (!filter.not_data || !contains(object.document.data, filter.not_data)) &&
        Object.entries(filter.data_any || {}).every(([key, values]) =>
          values.some(value => [field(object.document.data, key)].flat().includes(value))) &&
        Object.entries(filter.data_none || {}).every(([key, values]) =>
          !values.some(value => [field(object.document.data, key)].flat().includes(value)));
      const tier = object => args.tiers?.findIndex(filter => matches(object, filter)) ?? 0;
      let selected = [...objects.values()].filter(object => matches(object, args) && tier(object) >= 0 &&
        (!kinds || kinds.includes(object.kind)) && (object.kind !== 'task' || queue.includes(object.address)) &&
        (args.blocked === undefined || object.blocked !== true));
      if (args.tiers || args.order) selected.sort((left, right) => {
        const rank = tier(left) - tier(right);
        if (rank) return rank;
        for (const order of [args.order || []].flat()) {
          const [key, direction] = order.split(' ');
          const a = key.startsWith('data.') ? field(left.document, key) : field(left, key) ?? left.document.data[key];
          const b = key.startsWith('data.') ? field(right.document, key) : field(right, key) ?? right.document.data[key];
          if (a === undefined || b === undefined || a === b) continue;
          const comparison = typeof a === 'number' ? a - b : String(a).localeCompare(String(b));
          if (comparison) return direction === 'desc' ? -comparison : comparison;
        }
        return 0;
      });
      const rows = selected
        .map(object => ({address: object.address, revision: object.current_revision,
          kind: object.kind, parent_changed: object.parent_changed, parent: object.document.parent, present: object.document.present,
          status: object.document.present ? object.status?.tone || 'blue' : 'purple',
          title: object.document.data.title,
          data: object.document.data,
          'data.assignee': object.document.data.assignee ?? null, 'data.commit': object.document.data.commit ?? null,
          'data.projects': object.document.data.projects ?? null, 'data.priority': object.document.data.priority ?? null,
          'data.stage': object.document.data.stage ?? null,
          // A computed field of the Joppa server; a test sets it on the object.
          ...(object.blocked === undefined ? {} : {blocked: object.blocked}),
          ...Object.fromEntries((args.fields || []).filter(field => field.startsWith('data.') &&
            !['data.assignee', 'data.commit', 'data.projects', 'data.priority'].includes(field))
            .map(field => [field, object.document.data[field.slice(5)] ?? null]))}))
        .filter(row => tones ? tones.includes(row.status) : row.present);
      const start = Number(args.cursor || 0), end = start + Math.min(args.limit || 25, args.fields ? 100 : 25);
      value = {total: rows.length, items: rows.slice(start, end).map(row => Object.fromEntries(Object.entries(row)
        .filter(([key]) => key === 'address' || args.fields?.includes(key)))),
        ...(end < rows.length ? {next_cursor: String(end)} : {})};
      if (args.count) value = {total: rows.length};
      if (args.group_by) {
        const groups = new Map();
        for (const row of rows) {
          const fields = Object.fromEntries(args.group_by.map(key => [key,
            key === 'kind' ? row.kind : key === 'status' ? row.status : row.data[key.replace(/^data\./, '')] ?? null]));
          const key = JSON.stringify(fields);
          if (!groups.has(key)) groups.set(key, {...fields, count: 0});
          groups.get(key).count++;
        }
        value = {total: rows.length, groups: [...groups.values()]};
      }
      if (args.cursor && batch.rejectCursorOnce) {
        delete batch.rejectCursorOnce;
        rejected = true; value = {error: 'object list changed, start again without cursor'};
      }
    }
    else if (name === 'joppa_tasks') throw new Error('The removed Task tool was called');
    else if (name === 'joppa_batch') {
      batch.beforeWrite?.();
      const commands = args.operations.map(({command}) => command);
      const removed = commands.findIndex(command => command.op === 'assess' || Object.hasOwn(command, 'links') ||
        Object.hasOwn(command, 'question_checked') || command.op === 'save_object' && !command.reason);
      // Joppa reserves data.acceptance for process commands. Earlier fixtures accepted it.
      const reserved = commands.findIndex(command => command.op === 'save_object' && Object.hasOwn(command.data || {}, 'acceptance'));
      const claim = commands.every(command => command.op === 'save_object' && command.data.assignee);
      // A new node save has revision 0 and no ID. The fixture gives it the next address of its type.
      for (const command of commands) if (command.op === 'save_object' && command.revision === 0 && !command.id) {
        command.id = `n${++created}`;
        objects.set(`${command.kind}:${command.id}`, {address: `${command.kind}:${command.id}`, kind: command.kind,
          historical: false, current_revision: 0, status: {tone: 'orange'},
          document: {present: true, parent: command.parent, data: {}, links: []}, process: {}, annotations: {comments: {}}});
      }
      const target = command => objects.get(command.target || `${command.kind}:${command.id}`);
      // Revision checks refuse the whole batch. A changed save advances the revision; batch refs read the saved one.
      const planned = new Map(), refs = new Map();
      for (const [index, command] of commands.entries()) if (command.op === 'save_object') {
        const merged = mergedData(target(command).document.data, command);
        const revision = JSON.stringify(target(command).document.data) === JSON.stringify(merged) &&
          command.relations === undefined && command.parent === undefined ? command.revision : command.revision + 1;
        planned.set(target(command), revision);
        if (args.operations[index].ref) refs.set(`${args.operations[index].ref}/saved_revision`, revision);
      }
      const resolve = value => value?.$ref ? refs.get(value.$ref) : value;
      const stale = commands.some(command => command.op === 'save_object' ? target(command)?.current_revision !== command.revision
        : command.op === 'archive_object' && (planned.get(target(command)) ?? target(command)?.current_revision) !== resolve(command.revision));
      if (removed >= 0) {
        rejected = true; value = {error: `operation ${removed + 1}: links, assess and question_checked were removed; reason is required`};
      }
      else if (reserved >= 0) {
        rejected = true; value = {error: `operation ${reserved + 1}: use process commands for acceptance`};
      }
      else if (mode === 'reject' || mode === 'outcome-reject' && !claim || stale) {
        rejected = true; value = {error: 'operation 2 revision changed'};
      }
      else {
        value = {results: commands.map(command => {
          const object = target(command);
          if (command.op === 'save_object') {
            const data = mode === 'wrong-commit' && command.data.commit ? {...command.data, commit: '0'.repeat(40)} : command.data;
            applyData(object.document.data, mergedData(object.document.data, {...command, data}));
            if (mode === 'wrong-stage' && data.stage) object.document.data.stage = 'other';
            if (command.parent !== undefined) object.document.parent = command.parent;
            for (const [relation, group] of Object.entries(command.relations || {})) {
              object.document.links = object.document.links.filter(link => link.relation !== relation);
              for (const edge of group?.edges || []) object.document.links.push({target: edge.to, relation,
                blocking: relation === 'depends_on', revision: edge.revision ?? null});
            }
            object.current_revision = planned.get(object);
            return {command: {op: command.op}, object: {address: object.address, revision: object.current_revision}};
          }
          if (command.op === 'note') object.annotations.comments[command.id] = {actor: 'lane-1', text: command.text, withdrawn: false};
          if (command.op === 'archive_object' && mode !== 'archive-present') {
            object.document.present = false;
            object.current_revision++;
            if (mode === 'archive-historical') object.historical = true;
            if (mode === 'archive-assigned') object.document.data.assignee = 'other-run';
            if (mode === 'archive-missing-commit') delete object.document.data.commit;
          }
          return {command: {...command, ...(command.op === 'archive_object' ? {revision: resolve(command.revision)} : {})}};
        })};
        if (mode === 'incomplete') value.results.pop();
      }
    }
    res.end(JSON.stringify({jsonrpc: '2.0', id: message.id,
      result: {structuredContent: value, ...(rejected ? {isError: true} : {})}}));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const proxy = path.join(root, 'oauth-fixture.mjs');
  fs.writeFileSync(proxy, `import {callJoppa} from ${JSON.stringify(new URL('../joppa-api.mjs', import.meta.url).href)};
import {createInterface} from 'node:readline';
for await(const line of createInterface({input:process.stdin})) {
 const request=JSON.parse(line);if(!('id' in request))continue;
 const result=request.method==='initialize'?{protocolVersion:'2025-03-26',capabilities:{tools:{}}}:
  {structuredContent:await callJoppa(${JSON.stringify(baseUrl)},${JSON.stringify(tokenFile)},request.params.name,request.params.arguments)};
 console.log(JSON.stringify({jsonrpc:'2.0',id:request.id,result}));
}
`);
  const mcpCommand = [process.execPath, proxy];
  const context = {url: `${baseUrl}/api/data`, workspace: 'fixture', root: 'req:r', token_file: contextTokenFile,
    roles: {scout: 'fixture-scout', coder: 'fixture-coder', qa: 'fixture-qa', reviewer: 'fixture-reviewer', gitfix: 'fixture-gitfix'},
    filter_env: {role: 'LANE_MEMORY_ROLE', name: 'LANE_MEMORY_PROCESS', project: 'LANE_MEMORY_PROJECT'},
    session: {kind: ['guide', 'process', 'rule'], fields: ['title', 'body', 'ends_when'], max_chars: 32768},
    stop: {kind: 'process', field: 'ends_when'},
    query: {kind: 'lesson', filter_env: {project: 'LANE_MEMORY_PROJECT'}, fields: ['title', 'body'], limit: 10, max_chars: 32768}};
  // The fixture Task bodies use explicit legacy line labels.
  const config = {id: 'fixture', source: 'joppa', workspace: 'fixture', stateDir: root, context, FAILED_TASK_STAGE: 'review', taskFields: {repository: 'body:Repository'}, joppa: {url: baseUrl, filter: {data: {stage: 'ready'}},
    workers: [{actor: 'lane-1', tokenFile}]}, repositories: [{id: 'app', path: root,
    paths: ['src/a', 'tests/a', 'src/b', 'tests/b']}]};
  const run = {config, workspace: 'fixture', joppaWorker: config.joppa.workers[0], requirement: 'req:r',
    task: 'task:t1', taskRevision: 3, tasks: [1, 2].map(index => ({address: `task:t${index}`, revision: 3})),
    executionId: executionId('req:r\napp'), runFolder: path.join(root, 'lane')};
  const stateFile = path.join(root, 'launch.json');
  fs.writeFileSync(path.join(root, 'output.log'), '');
  return {root, runId, run, stateFile, calls, objects, queue, schema, batch, mcpCommand, persist: () => save(stateFile, run)};
}

// Update a document in place so test getters on unchanged fields keep working.
// Joppa merges data: a sent field replaces its value and null removes it. clean replaces data whole.
function mergedData(current, command) {
  const data = command.clean ? {} : structuredClone(current);
  for (const [key, value] of Object.entries(command.data || {})) {
    if (value === null) delete data[key];
    else data[key] = value;
  }
  return data;
}

// The live detail shape. Crew rebuilds document and links from it.
function served(object) {
  if (!object) return object;
  const relations = {};
  for (const link of object.document.links || []) {
    (relations[link.relation] ||= {edges: []}).edges.push({to: link.target, ...(link.revision != null ? {revision: link.revision} : {})});
  }
  return {address: object.address, kind: object.kind, revision: object.current_revision, current_revision: object.current_revision,
    historical: object.historical, contract_hash: object.contract_hash, parent_changed: object.parent_changed, parent: object.document.parent, present: object.document.present,
    data: structuredClone(object.document.data), relations, status: object.status,
    // Live detail reads give comments as one page {items, total, next_cursor}, not annotations.
    comments: comments(object), ...(object.remote_links ? {remote_links: object.remote_links} : {}),
    ...(object.remote_links_revision ? {remote_links_revision: object.remote_links_revision} : {}),
    ...(object.files ? {files: object.files} : {}),
    ...(object.workspace_key ? {workspace_key: object.workspace_key} : {}), ...(object.item_id ? {item_id: object.item_id} : {})};
}

function comments(object) {
  const items = Object.entries(object.annotations?.comments || {}).map(([id, comment]) => ({id, ...structuredClone(comment)}));
  return {items, total: items.length, next_cursor: null};
}

function applyData(target, data) {
  for (const key of Object.keys(target)) if (!Object.hasOwn(data, key)) delete target[key];
  for (const [key, value] of Object.entries(data)) {
    if (JSON.stringify(target[key]) !== JSON.stringify(value)) target[key] = value;
  }
}

function blockedPackage(f) {
  const root = path.join(f.root, 'worktrees'), runs = path.join(f.root, 'receipts');
  fs.mkdirSync(root);
  const runId = '11111111-1111-4111-8111-111111111111';
  fs.mkdirSync(path.join(runs, runId), {recursive: true});
  const run = {...f.run, repositoryId: 'app', config: {...f.run.config, worktreeRoot: root},
    claim: {tasks: f.run.tasks}, result: {code: 1, blockConfirmed: true, finishedAt: new Date().toISOString()}};
  const folder = path.join(root, run.executionId);
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, 'retained.txt'), 'Retained package work');
  run.blockRequest = {operations: []};
  const tasks = f.run.tasks.map(({address}) => {
    run.blockRequest.operations.push({command: {op: 'save_object', kind: 'task', id: address.split(':')[1], revision: 2,
      data: {assignee: null, stage: 'review'}, reason: 'Crew lane failed: GATE_FAIL.'}});
    return {address, kind: 'task', current_revision: 3, historical: false,
      document: {present: true, data: {title: address, stage: 'review'}, links: [], parent: 'ac:a1'},
      annotations: {comments: {}}};
  });
  save(path.join(runs, runId, 'launch.json'), run);
  const operations = tasks.map(task => ({command: {op: 'archive_object', target: task.address, revision: 3, reason: 'Retire'}}));
  return {root, runs, run, folder, runId, input: {tasks, operations, config: {workspace: 'fixture', FAILED_TASK_STAGE: 'review',
    url: f.run.config.joppa.url, worktree_root: root, lane_runs_folder: runs, repositories: [{path: f.root}]}}};
}

function packageLanding(f, delivery = 'target') {
  const remote = path.join(f.root, 'remote.git');
  const git = (args, input) => {
    const result = spawnSync('git', args, {encoding: 'utf8', input, env: {...process.env,
      GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'fixture@example.com',
      GIT_COMMITTER_NAME: 'fixture', GIT_COMMITTER_EMAIL: 'fixture@example.com'}});
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git(['init', '--bare', remote]);
  const tree = git(['-C', remote, 'mktree'], '');
  const sha = git(['-C', remote, 'commit-tree', tree, '-m', 'Checked fixture']);
  git(['-C', remote, 'update-ref', 'refs/heads/checked-package', sha]);
  git(['-C', remote, 'config', 'remote.origin.url', remote]);
  f.run.repository.path = remote;
  f.run.repository.targetBranch = delivery === 'target' ? 'checked-package' : 'main';
  f.run.deliveryBranch = 'checked-package';
  f.run.config.delivery = delivery;
  if (delivery === 'branch') f.run.config.pendingDeliveryData = {stage: 'to_review'};
  f.run.config.sshDir = f.root;
  const artifacts = path.join(f.root, 'artifacts');
  fs.mkdirSync(artifacts);
  fs.writeFileSync(path.join(artifacts, 'landing.txt'), `Landed SHA: ${sha}\nTarget: checked-package\n`);
  return artifacts;
}

export {packageFixture, blockedPackage, packageLanding};
