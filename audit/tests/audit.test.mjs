import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {Worker} from 'node:worker_threads';
import {createHash} from 'node:crypto';
import {execFileSync, spawn} from 'node:child_process';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {confirmed, corrected, findingKey, hash, parseReport, source, validate} from '../common.mjs';
import {contract} from '../contracts.mjs';
import {prepare, publish, recheck, verifySearches as verifySpecificationSearches} from '../../audit-joppa/adapter.mjs';
import {preflight, verifySearches} from '../cbm.mjs';

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-audit-test-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const repo = path.join(root, 'source'); fs.mkdirSync(repo);
  fs.writeFileSync(path.join(repo, 'package.json'), '{"type":"module"}\n');
  fs.writeFileSync(path.join(repo, 'access.js'), 'export function allowed() {\n  return true;\n}\n'
    + "export function reportRoute(path) {\n  return path === '/legacy-export' ? {body: 'report'} : null;\n}\n");
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], {encoding: 'utf8'}).trim();
  git('init', '-q'); git('add', '.');
  git('-c', 'user.name=fixture', '-c', 'user.email=fixture@invalid', 'commit', '-qm', 'source fixture');
  const schema = {types: {
    outcome: {role: 'requirement', root: true},
    measure: {role: 'ac', parents: ['outcome']},
    incoming: {role: 'document', root: true, inbox: true, question: 'What discrepancy was observed?'}
  }};
  const object = (address, data, parent = null) => ({address, kind: address.split(':')[0],
    historical: false, current_revision: 1, document: {data, parent, links: [], present: true}});
  const objects = new Map([
    ['outcome:access', object('outcome:access', {title: 'Access', body: 'Only the owner can read.', owner: 'person'})],
    ['measure:private', object('measure:private', {title: 'Owner access', description: 'A non-owner receives refusal.', owner: 'person'}, 'outcome:access')]
  ]);
  const calls = [];
  const readKey = 'jpr_' + 'c'.repeat(64);
  const contextStateFile = path.join(root, 'context-state.json');
  const contextCallsFile = path.join(root, 'context-calls.json');
  fs.writeFileSync(contextStateFile, JSON.stringify({
    position: 17,
    items: [
      {address: 'canon_note:shared-10', kind: 'canon_note', revision: 3, title: 'Shared Step 10',
        body: 'Step 10 common rules for every pass.'},
      {address: 'workflow_spec:inspector', kind: 'workflow_spec', revision: 5, title: 'Inspector Workflow',
        body: 'Base text replaced per phase.', closing_gate: 'Return valid JSON.',
        first_pass_text: 'Step 20 audit phase rules.', second_pass_text: 'Step 30 review phase rules.'}
    ]
  }));
  fs.writeFileSync(contextCallsFile, '[]');
  // A worker thread serves /api/data while contract() blocks the main thread in execFileSync.
  const dataWorker = new Worker(`
    const fs = require('node:fs');
    const http = require('node:http');
    const {parentPort, workerData} = require('node:worker_threads');
    const server = http.createServer(async (req, res) => {
      let body = '';
      for await (const part of req) body += part;
      if (req.method !== 'POST' || req.url !== '/api/data') {
        res.writeHead(404).end();
        return;
      }
      const payload = JSON.parse(body);
      const recorded = JSON.parse(fs.readFileSync(workerData.callsFile, 'utf8'));
      recorded.push({auth: req.headers.authorization, body: payload});
      fs.writeFileSync(workerData.callsFile, JSON.stringify(recorded));
      if (req.headers.authorization !== 'Bearer ' + workerData.readKey) {
        res.writeHead(401, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({error: 'unauthorized'}));
        return;
      }
      const state = JSON.parse(fs.readFileSync(workerData.stateFile, 'utf8'));
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({workspace: payload.workspace, position: state.position, items: state.items}));
    });
    server.listen(0, '127.0.0.1', () => parentPort.postMessage(server.address().port));
    parentPort.on('message', () => { server.closeAllConnections?.(); server.close(() => process.exit(0)); });
  `, {eval: true, workerData: {stateFile: contextStateFile, callsFile: contextCallsFile, readKey}});
  const dataPort = await new Promise((resolve, reject) => {
    dataWorker.once('message', resolve);
    dataWorker.once('error', reject);
  });
  t.after(async () => {
    dataWorker.postMessage('close');
    await new Promise(resolve => dataWorker.once('exit', resolve));
  });
  let loseReply = false, rejectBatch = false;
  const server = http.createServer(async (request, response) => {
    try {
      if (request.method === 'DELETE') { response.end(); return; }
      let body = ''; for await (const part of request) body += part;
      const rpc = JSON.parse(body);
      let result;
      if (rpc.method === 'initialize') result = {protocolVersion: '2025-03-26', capabilities: {}, serverInfo: {name: 'fixture', version: '1'}};
      else if (rpc.method === 'notifications/initialized') { response.end(); return; }
      else {
        const {name, arguments: args} = rpc.params;
        calls.push({name, args});
        let value;
        if (name === 'joppa_tree') value = {schema};
        else if (name === 'joppa_objects') {
          if (args.address) value = objects.get(args.address);
          else {
            const rows = [...objects.values()].filter(item => !args.kind || item.kind === args.kind)
              .map(item => ({address: item.address, kind: item.kind, parent: item.document.parent,
                present: item.document.present, revision: item.current_revision}));
            const start = Number(args.cursor || 0), end = start + Math.min(args.limit || 25, 25);
            value = {items: rows.slice(start, end).map(row => Object.fromEntries(Object.entries(row)
              .filter(([key]) => key === 'address' || args.fields?.includes(key)))),
              ...(end < rows.length ? {next_cursor: String(end)} : {})};
          }
        } else if (name === 'joppa_batch') {
          if (rejectBatch) {
            response.setHeader('Content-Type', 'application/json');
            response.end(JSON.stringify({jsonrpc: '2.0', id: rpc.id,
              result: {isError: true, structuredContent: {error: 'Rejected fixture publication'}}}));
            return;
          }
          value = {results: args.operations.map(({command: op}) => {
            if (op.op === 'note') {
              const object = objects.get(op.target);
              assert(object, 'Evidence comment needs its saved inbox object');
              assert(!object.annotations?.comments?.[op.id], 'Evidence comment already exists');
              object.annotations = {comments: {...object.annotations?.comments,
                [op.id]: {text: op.text, withdrawn: false, actor: 'person'}}};
              return {command: {op: 'note'}, position: 2};
            }
            assert.equal(op.op, 'save_object'); assert.equal(op.kind, 'incoming');
            assert.equal(Object.hasOwn(op, 'question_checked'), false);
            assert.equal(Object.hasOwn(op, 'links'), false);
            assert.ok(typeof op.reason === 'string' && op.reason.trim().length > 0);
            assert.ok([...op.data.title].length <= (schema.types.incoming.title_max_length ?? schema.types.incoming.title_preview_length ?? 64));
            const edges = op.relations?.related?.edges || [];
            assert.equal(new Set(edges.map(edge => edge.to)).size, edges.length);
            const checkLimit = value => {
              if (typeof value === 'string') assert([...value].length <= 1024);
              else if (value && typeof value === 'object') Object.values(value).forEach(checkLimit);
            };
            checkLimit(op.data);
            const address = `${op.kind}:${op.id}`;
            objects.set(address, object(address, op.data, op.parent));
            objects.get(address).document.links = edges.map(edge => ({target: edge.to,
              revision: edge.revision ?? null, relation: 'related', blocking: false}));
            return {command: {op: 'save_object'}, object: {address, revision: 1}};
          })};
          if (loseReply) { response.destroy(); return; }
        } else throw new Error(`Unexpected mutation or tool: ${name}`);
        result = {content: [{type: 'text', text: JSON.stringify(value)}], structuredContent: value};
      }
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({jsonrpc: '2.0', id: rpc.id, result}));
    } catch (error) {
      if (!response.headersSent) response.writeHead(500, {'Content-Type': 'application/json'});
      response.end(JSON.stringify({error: error.message}));
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }));
  const token = path.join(root, 'user-token'); fs.writeFileSync(token, 'fixture-only');
  const contextToken = path.join(root, 'context-read-key');
  fs.writeFileSync(contextToken, `${readKey}\n`, {mode: 0o600});
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const context = {url: `http://127.0.0.1:${dataPort}/api/data`, workspace: 'ctx-space', root: 'canon_root:audit',
    token_file: contextToken, roles: {auditor: 'custom-inspector-role'},
    filter_env: {role: 'LANE_MEMORY_ROLE', name: 'LANE_MEMORY_PROCESS', project: 'LANE_MEMORY_PROJECT'},
    session: {kind: ['canon_note', 'workflow_spec'],
      fields: ['title', 'body', 'closing_gate', 'first_pass_text', 'second_pass_text'], max_chars: 16384},
    stop: {kind: 'workflow_spec', field: 'closing_gate'},
    phase_kind: 'workflow_spec', phase_fields: {audit: 'first_pass_text', review: 'second_pass_text'}};
  const config = {url: baseUrl, token_file: token, workspace: 'fixture', project: 'fixture', context,
    repositories: [{id: 'backend', path: repo, cbm_project: 'backend-index'}], inbox: {kind: 'incoming', owner: 'person'}};
  const input = await prepare(config);
  input.repositories = config.repositories.map(repo => ({...repo, head: source(repo)}));
  const finding = {id: 'access', kind: 'contradiction', title: 'Non-owner reads private data',
    actual: 'Every caller is allowed.', required: 'Only the owner is allowed.', impact: 'Private data is exposed.',
    code: [{repository: 'backend', path: 'access.js', line: 2, quote: '  return true;'}],
    spec: [{address: 'outcome:access', revision: 1, quote: 'Only the owner can read.'}]};
  const report = {inspected: [{repository: 'backend', path: 'access.js'}], limitations: [], findings: [finding]};
  const readContextState = () => JSON.parse(fs.readFileSync(contextStateFile, 'utf8'));
  return {root, repo, config, input, finding, report, objects, calls, readKey, schema,
    get dataCalls() { return JSON.parse(fs.readFileSync(contextCallsFile, 'utf8')); },
    contextItems: () => readContextState().items,
    setContextItems: items => fs.writeFileSync(contextStateFile, JSON.stringify({...readContextState(), items})),
    setContextPosition: position => fs.writeFileSync(contextStateFile, JSON.stringify({...readContextState(), position})),
    loseReply: () => { loseReply = true; }, rejectBatch: value => { rejectBatch = value; }};
}

test('missing implementation cannot become an inbox finding', async t => {
  const f = await fixture(t);
  assert.throws(() => validate({...f.report, findings: [{...f.finding, kind: 'missing'}]}, f.input), /Only implemented/);
  const empty = validate({...f.report, findings: []}, f.input);
  assert.deepEqual(await publish(f.config, empty.findings, f.input, path.join(f.root, 'run')), {published: [], reused: []});
  assert.equal(f.calls.filter(call => call.name === 'joppa_batch').length, 0);
});

test('audit reads every compact list page with explicit inventory fields', async t => {
  const f = await fixture(t), sample = f.objects.get('outcome:access');
  for (let i = 0; i < 28; i++) f.objects.set(`outcome:extra${i}`, {...structuredClone(sample), address: `outcome:extra${i}`});
  const input = await prepare(f.config);
  assert.equal(input.specification.length, 30);
  const lists = f.calls.filter(call => call.name === 'joppa_objects' && !call.args.address);
  assert(lists.some(call => call.args.cursor === '25'));
  assert(lists.every(call => call.args.limit === 25 && call.args.fields.includes('kind') && call.args.fields.includes('revision')));
});
test('invented source, stale spec and unsupported finding kinds are rejected', async t => {
  const f = await fixture(t);
  for (const change of [
    {code: [{...f.finding.code[0], quote: '  return false;'}]},
    {spec: [{...f.finding.spec[0], revision: 2}]},
    {kind: 'unrequested-helper'}
  ]) assert.throws(() => validate({...f.report, findings: [{...f.finding, ...change}]}, f.input));
  assert.throws(() => validate({...f.report, inspected: [{repository: 'backend', path: '../user-token'}]}, f.input), /path|escapes/);
});

test('independent review must cover each finding and can dismiss it', async t => {
  const f = await fixture(t);
  assert.deepEqual(confirmed(f.report, {verdicts: [{id: 'access', verdict: 'dismissed', reason: 'The cited path is not reachable.'}]}), []);
  assert.throws(() => confirmed(f.report, {verdicts: []}), /every finding/);
  assert.throws(() => confirmed(f.report, {verdicts: [{id: 'another', verdict: 'confirmed', reason: 'Claim'}]}), /Invalid/);
});

test('an audit correction cannot silently lose a proposed finding', () => {
  const previous = {findings: [{id: 'first'}, {id: 'second'}]};
  const report = {findings: [{id: 'first'}], limitations: []};
  assert.throws(() => corrected(report, previous), /withdrawal of finding second/);
  assert.throws(() => corrected({...report, limitations: ['Withdrawn second: ']}, previous), /withdrawal/);
  corrected({...report, limitations: ['Withdrawn second: The quotation is absent from the current specification.']}, previous);
  corrected({findings: previous.findings, limitations: []}, previous);
  corrected(report, undefined);
});

function uncovered(f) {
  return {id: 'legacy-export', kind: 'uncovered', title: 'Public export has no requirement',
    actual: 'The legacy export route returns a public report.', impact: 'A public feature has no specification owner decision.',
    code: [{repository: 'backend', path: 'access.js', line: 5,
      quote: "  return path === '/legacy-export' ? {body: 'report'} : null;"}],
    spec: [], spec_searches: ['legacy export report'], why_uncovered: 'Current requirements describe access control and do not describe report export.',
    decision: 'Should the owner specify, change or remove this public export?'};
}

test('observable behavior without a requirement can enter the inbox as an owner decision', async t => {
  const f = await fixture(t), finding = uncovered(f);
  const {reportRoute} = await import(pathToFileURL(path.join(f.repo, 'access.js')));
  assert.equal(reportRoute('/legacy-export').body, 'report');
  validate({...f.report, findings: [finding]}, f.input);
  const result = await publish(f.config, [finding], f.input, path.join(f.root, 'run'));
  const note = f.objects.get(result.published[0]);
  const evidence = Object.values(note.annotations.comments)[0].text;
  assert.match(note.document.data.body, /Kind: uncovered/);
  assert.match(evidence, /Owner decision: Should/);
  assert.match(evidence, /Specification snapshot:/);
  assert.doesNotMatch(evidence, /Required: undefined/);
});

test('an incomplete specification cannot prove that a behavior has no requirement', async t => {
  const f = await fixture(t);
  f.config.roots = ['outcome:access'];
  const partial = {...await prepare(f.config), repositories: f.input.repositories};
  assert.throws(() => validate({...f.report, findings: [uncovered(f)]}, partial), /Partial specification/);
  await assert.rejects(recheck(f.config, f.input, [uncovered(f)]).then(async () => {
    f.objects.get('measure:private').annotations = {comments: [{text: 'The owner approves the export.'}]};
    await recheck(f.config, f.input, [uncovered(f)]);
  }), /owner context changed/);
});

test('both stages must actually search the full specification before declaring uncovered behavior', async t => {
  const f = await fixture(t), finding = uncovered(f);
  const call = {type: 'item.completed', item: {type: 'mcp_tool_call', server: 'joppa', tool: 'joppa_search',
    status: 'completed', arguments: {workspace: 'fixture', query: finding.spec_searches[0]}}};
  verifySpecificationSearches([call], 'codex', [finding], f.input);
  verifySpecificationSearches([{...call, item: {...call.item,
    arguments: {query: finding.spec_searches[0]}}}], 'codex', [finding], f.input);
  assert.throws(() => verifySpecificationSearches([{...call, item: {...call.item,
    arguments: {...call.item.arguments, workspace: 'another-workspace'}}}], 'codex', [finding], f.input), /whole-workspace/);
  assert.throws(() => verifySpecificationSearches([], 'codex', [finding], f.input), /whole-workspace/);
  assert.throws(() => verifySpecificationSearches([{...call, item: {...call.item,
    arguments: {...call.item.arguments, kind: 'measure'}}}], 'codex', [finding], f.input), /whole-workspace/);
  const uses = [{type: 'assistant', message: {content: [{type: 'tool_use', id: 'spec-search',
    name: 'mcp__joppa__joppa_search', input: call.item.arguments}]}},
  {type: 'user', message: {content: [{type: 'tool_result', tool_use_id: 'spec-search', content: 'No matching requirement'}]}}];
  verifySpecificationSearches(uses, 'claude-code', [finding], f.input);
});

test('only configured inbox documents are created and a repeated audit reuses them', async t => {
  const f = await fixture(t);
  validate(f.report, f.input);
  await recheck(f.config, f.input);
  const first = await publish(f.config, [f.finding], f.input, path.join(f.root, 'run'));
  assert.equal(first.published.length, 1);
  const saved = f.objects.get(first.published[0]);
  assert.equal(saved.kind, 'incoming'); assert.equal(saved.document.data.owner, 'person');
  assert.equal(saved.document.data.status, 'unprocessed');
  const evidence = Object.values(saved.annotations.comments)[0].text;
  assert.match(evidence, /Actual: Every caller/);
  assert.match(evidence, /Source commits: backend=/);
  const second = await publish(f.config, [{...f.finding, title: 'Another wording'}], f.input, path.join(f.root, 'another-run'));
  assert.deepEqual(second.reused, first.published);
  assert.equal(f.calls.filter(call => call.name === 'joppa_batch').length, 1);
  await recheck(f.config, f.input);
});

test('long audit evidence stays exact in an atomic comment instead of an oversized field', async t => {
  const f = await fixture(t);
  const finding = {...f.finding, actual: 'Observed 🙂\n'.repeat(300)};
  const result = await publish(f.config, [finding], f.input, path.join(f.root, 'run'));
  const batch = f.calls.find(call => call.name === 'joppa_batch').args;
  assert.deepEqual(batch.operations.map(op => op.command.op), ['save_object', 'note']);
  const saved = f.objects.get(result.published[0]);
  const evidence = Object.values(saved.annotations.comments)[0].text;
  assert(evidence.includes(finding.actual));
  assert.match(evidence, /Source commits: backend=/);
  assert([...evidence].length > 1024);
  assert([...saved.document.data.body].length <= 1024);
  assert.equal(saved.document.links[0].target, 'outcome:access');
  const retry = await publish(f.config, [finding], f.input, path.join(f.root, 'retry'));
  assert.deepEqual(retry.reused, result.published);
  assert.equal(f.calls.filter(call => call.name === 'joppa_batch').length, 1);
});

test('two quotations from one specification object produce one link', async t => {
  const f = await fixture(t);
  const finding = {...f.finding, spec: [...f.finding.spec, {...f.finding.spec[0], quote: 'owner can read.'}]};
  validate({...f.report, findings: [finding]}, f.input);
  await publish(f.config, [finding], f.input, path.join(f.root, 'run'));
  assert.equal(f.calls.find(call => call.name === 'joppa_batch').args.operations[0].command.relations.related.edges.length, 1);
});

test('inbox schema supplies the title limit in Unicode characters', async t => {
  const f = await fixture(t);
  assert.equal(f.input.title_limit, 64);
  assert.throws(() => validate({...f.report, findings: [{...f.finding, title: 'x'.repeat(65)}]}, f.input), /character limit/);
  f.schema.types.incoming.title_preview_length = 2;
  const input = {...await prepare(f.config), repositories: f.input.repositories};
  assert.equal(input.title_limit, 2);
  validate({...f.report, findings: [{...f.finding, title: '🟢🟢'}]}, input);
  assert.throws(() => validate(f.report, input), /2 character limit/);
  f.schema.types.incoming.title_max_length = 4;
  const current = {...await prepare(f.config), repositories: f.input.repositories};
  assert.equal(current.title_limit, 4);
  validate({...f.report, findings: [{...f.finding, title: 'ABCD'}]}, current);
  assert.throws(() => validate({...f.report, findings: [{...f.finding, title: 'ABCDE'}]}, current), /4 character limit/);
});

test('an archived finding is not reused or overwritten', async t => {
  const f = await fixture(t);
  const result = await publish(f.config, [f.finding], f.input, path.join(f.root, 'first'));
  f.objects.get(result.published[0]).document.present = false;
  await assert.rejects(publish(f.config, [f.finding], f.input, path.join(f.root, 'second')), /archived/);
  assert.equal(f.calls.filter(call => call.name === 'joppa_batch').length, 1);
});

test('a confirmed service refusal permits an explicit corrected retry', async t => {
  const f = await fixture(t), run = path.join(f.root, 'run');
  f.rejectBatch(true);
  await assert.rejects(publish(f.config, [f.finding], f.input, run), /Rejected fixture/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(run, 'publication.json'))).status, 'rejected');
  assert.equal(f.calls.filter(call => call.name === 'joppa_batch').length, 1);
  f.rejectBatch(false);
  const corrected = {...f.finding, title: 'Corrected title'};
  assert.equal((await publish(f.config, [corrected], f.input, run)).published.length, 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(run, 'publication.json'))).status, 'confirmed');
});

test('parent kinds and new specification objects are checked', async t => {
  const f = await fixture(t);
  f.config.inbox.parent = 'outcome:access';
  await assert.rejects(prepare(f.config), /parent/);
  f.schema.types.incoming.parents = ['outcome'];
  await prepare(f.config);
  f.schema.types.incoming.parents = ['*'];
  const input = await prepare(f.config);
  f.config.inbox.parent = 'outcome:absent';
  await assert.rejects(prepare(f.config), /parent/);
  f.config.inbox.parent = 'outcome:access';
  const current = structuredClone(f.objects.get('measure:private'));
  current.address = 'measure:added';
  f.objects.set(current.address, current);
  await assert.rejects(recheck(f.config, input), /Specification changed/);
});

test('multiline owner comments remain exact citable text', async t => {
  const f = await fixture(t), quote = 'Owner decision:\nKeep access private.';
  f.objects.get('outcome:access').annotations = {comments: [{text: quote}]};
  const input = {...await prepare(f.config), repositories: f.input.repositories};
  validate({...f.report, findings: [{...f.finding, spec: [{...f.finding.spec[0], quote}]}]}, input);
});

test('source and specification changes invalidate the audit', async t => {
  const f = await fixture(t);
  f.objects.get('outcome:access').current_revision = 2;
  await assert.rejects(recheck(f.config, f.input), /Specification changed/);
  fs.appendFileSync(path.join(f.repo, 'access.js'), '// later edit\n');
  assert.throws(() => source(f.config.repositories[0]), /dirty/);
});

test('a workspace schema change keeps the audit when it loses nothing that the audit uses', async t => {
  const f = await fixture(t);
  f.schema.types.note = {role: 'document', root: true};
  f.schema.types.measure.fields = {priority: {type: 'string'}};
  await recheck(f.config, f.input);
});

test('a workspace schema change that removes a type of the audit stops the recheck', async t => {
  const f = await fixture(t);
  delete f.schema.types.measure;
  await assert.rejects(recheck(f.config, f.input), /Joppa schema changed during audit\. Lost or tightened: type measure/);
});

test('a workspace schema change that breaks the inbox of the audit stops the audit', async t => {
  const f = await fixture(t);
  delete f.schema.types.incoming.inbox;
  await assert.rejects(recheck(f.config, f.input), /Joppa schema changed during audit\. Lost or tightened: incoming\.inbox/);
  await assert.rejects(prepare(f.config), /Configured type is not an inbox/);
  f.schema.types.incoming.inbox = true;
  f.schema.types.incoming.title_max_length = 2;
  await assert.rejects(recheck(f.config, f.input), /Lost or tightened: incoming\.title_max_length/);
  f.schema.types.incoming.title_max_length = 8;
  const input = await prepare(f.config);
  assert.equal(input.title_limit, 8, 'the title limit comes from the schema that the audit uses');
});

test('lost publication response leaves a durable uncertain receipt', async t => {
  const f = await fixture(t), run = path.join(f.root, 'run');
  f.loseReply();
  await assert.rejects(publish(f.config, [f.finding], f.input, run), /transport/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(run, 'publication.json'))).status, 'uncertain');
  const repeated = await publish(f.config, [f.finding], f.input, path.join(f.root, 'next-run'));
  assert.equal(repeated.reused.length, 1);
  assert.equal(f.calls.filter(call => call.name === 'joppa_batch').length, 1);
});

test('owner context changes invalidate a finding even without a document revision change', async t => {
  const f = await fixture(t);
  const childFinding = {...f.finding, spec: [{address: 'measure:private', revision: 1, quote: 'A non-owner receives refusal.'}]};
  await recheck(f.config, f.input, [childFinding]);
  f.objects.get('outcome:access').annotations = {comments: [{text: 'The owner approved a different access boundary.'}]};
  await assert.rejects(recheck(f.config, f.input, [childFinding]), /owner context changed/);
  assert.equal(f.calls.filter(call => call.name === 'joppa_batch').length, 0);
});

test('remote link edits invalidate cited audit context without changing the document revision', async t => {
  const f = await fixture(t), object = f.objects.get('outcome:access');
  object.remote_links_revision = 1;
  object.remote_links = [{workspace: 'other', target: 'outcome:access', relation: 'related', blocking: false,
    revision: 1, status: {access: true, present: true, current_revision: 1}}];
  const input = {...await prepare(f.config), repositories: f.input.repositories};
  object.remote_links[0].status.current_revision = 2;
  await recheck(f.config, input, [f.finding]);
  object.remote_links = [];
  object.remote_links_revision++;
  await assert.rejects(recheck(f.config, input, [f.finding]), /owner context changed/);
});

test('finding identity ignores display wording and evidence ordering', async t => {
  const f = await fixture(t);
  assert.equal(findingKey(f.finding), findingKey({...f.finding, title: 'Another title', actual: 'Same effect'}));
});

test('both harnesses need successful CBM searches in the configured project', () => {
  const repos = [{cbm_project: 'backend-index'}];
  const call = {type: 'item.completed', item: {type: 'mcp_tool_call', server: 'codebase-memory',
    tool: 'search_graph', status: 'completed', arguments: {project: 'backend-index'}, result: {isError: false}}};
  verifySearches([call], 'codex', repos);
  assert.throws(() => verifySearches([], 'codex', repos), /CBM search/);
  assert.throws(() => verifySearches([{...call, item: {...call.item, error: 'Disconnected'}}], 'codex', repos), /CBM search/);
  assert.throws(() => verifySearches([call], 'codex', [{cbm_project: 'another-index'}]), /CBM search/);
  const use = {type: 'assistant', message: {content: [{type: 'tool_use', id: 'cbm',
    name: 'mcp__codebase-memory__search_code', input: {project: 'backend-index'}}]}};
  const result = {type: 'user', message: {content: [{type: 'tool_result', tool_use_id: 'cbm', content: 'Search result'}]}};
  verifySearches([use, result], 'claude-code', repos);
  assert.throws(() => verifySearches([use], 'claude-code', repos), /CBM search/);
  assert.throws(() => verifySearches([use, {type: 'user', message: {content: [{...result.message.content[0], is_error: true}]}}],
    'claude-code', repos), /CBM search/);
});

test('a final fenced report can follow a status sentence without accepting multiple reports', () => {
  const body = 'Review complete.\n```json\n{"verdicts":[]}\n```';
  assert.deepEqual(parseReport(body), {verdicts: []});
  assert.throws(() => parseReport(body + '\n```json\n{}\n```'), /one final JSON/);
});

test('CBM preflight rejects an unavailable shared project before agents start', async t => {
  const f = await fixture(t), binary = path.join(f.root, 'cbm');
  const config = {...f.config, cbm_command: binary, cbm_store: f.root, cbm_root: f.root};
  fs.writeFileSync(binary, `#!${process.execPath}\nconsole.log(JSON.stringify({isError:true}));\n`, {mode: 0o755});
  assert.throws(() => preflight(config), /CBM refused/);
  fs.writeFileSync(binary, `#!${process.execPath}\nconsole.log(JSON.stringify({structuredContent:{status:'ready',project:'backend-index',root_path:${JSON.stringify(f.root)}}}));\n`);
  assert.throws(() => preflight(config), /not ready/);
});

test('contract reads Joppa data with a Read key, splits phase views and ignores workspace position', async t => {
  const f = await fixture(t);
  const rules = contract(f.config);
  assert.equal(f.dataCalls.length, 1);
  assert.equal(f.dataCalls[0].auth, `Bearer ${f.readKey}`);
  assert.deepEqual(f.dataCalls[0].body, {
    root: 'canon_root:audit',
    workspace: 'ctx-space',
    kind: ['canon_note', 'workflow_spec'],
    filter: {role: 'custom-inspector-role', name: 'custom-inspector-role', project: 'fixture'},
    fields: ['title', 'body', 'closing_gate', 'first_pass_text', 'second_pass_text'],
    max_chars: 16384
  });
  assert.match(rules.audit, /Step 10 common rules/);
  assert.match(rules.audit, /Step 20 audit phase rules/);
  assert.match(rules.audit, /closing_gate: Return valid JSON\./);
  assert.doesNotMatch(rules.audit, /Step 30 review phase rules|Base text replaced|first_pass_text|second_pass_text/);
  assert.match(rules.review, /Step 10 common rules/);
  assert.match(rules.review, /Step 30 review phase rules/);
  assert.match(rules.review, /closing_gate: Return valid JSON\./);
  assert.doesNotMatch(rules.review, /Step 20 audit phase rules|Base text replaced|first_pass_text|second_pass_text/);
  assert.deepEqual(rules.record_ids, ['canon_note:shared-10@3', 'workflow_spec:inspector@5']);
  assert.equal(rules.digest, createHash('sha256').update(`${rules.audit}\n\n${rules.review}`).digest('hex'));

  f.setContextPosition(99);
  assert.equal(contract(f.config).digest, rules.digest);

  const original = f.contextItems();
  f.setContextItems(original.filter(item => item.kind !== 'workflow_spec'));
  assert.throws(() => contract(f.config), /exactly one selected process/);
  f.setContextItems([...original, {...original[1], address: 'workflow_spec:second'}]);
  assert.throws(() => contract(f.config), /exactly one selected process/);
  f.setContextItems([original[0], {...original[1], first_pass_text: '   '}]);
  assert.throws(() => contract(f.config), /missing the configured first_pass_text/);
  f.setContextItems([original[0], {...original[1], revision: 0}]);
  assert.throws(() => contract(f.config), /Audit context is incomplete/);
  f.setContextItems(original);
  assert.throws(() => contract({...f.config, context: {...f.config.context,
    session: {...f.config.context.session, fields: ['title', 'body', 'first_pass_text']}}}),
  /session\.fields must include both phase fields/);
  const badToken = path.join(f.root, 'bad-key');
  fs.writeFileSync(badToken, 'not-a-read-key\n', {mode: 0o600});
  assert.throws(() => contract({...f.config, context: {...f.config.context, token_file: badToken}}), /workspace Read key/);
});

test('real Medulla audits, reviews and publishes only confirmed findings', async t => {
  const medulla = execFileSync('which', ['medulla'], {encoding: 'utf8'}).trim();
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const mode of ['contradiction', 'uncovered', 'none']) {
    const found = mode !== 'none';
    await t.test(mode, async t => {
      const f = await fixture(t), bins = path.join(f.root, 'bin');
      fs.mkdirSync(bins);
      const report = {...f.report, findings: found ? [mode === 'uncovered' ? uncovered(f) : f.finding] : []};
      fs.writeFileSync(path.join(f.root, 'report.json'), JSON.stringify(report));
      for (const name of ['codex', 'claude', 'cbm']) {
        const script = path.join(bins, name);
        fs.writeFileSync(script, `#!${process.execPath}\n` + `
const fs = require('node:fs');
const name = require('node:path').basename(process.argv[1]);
if (name === 'cbm') {
 console.log(JSON.stringify({structuredContent:{status:'ready',project:'backend-index',root_path:require('node:path').join(process.env.CBM_ALLOWED_ROOT,'source')}}));
} else {
 let prompt=''; process.stdin.on('data', part=>{prompt+=part;});
 process.stdin.resume(); process.stdin.on('end',()=>{
  fs.writeFileSync(require('node:path').join(process.env.AUDIT_TEST_PROMPTS,name),prompt);
  fs.appendFileSync(process.env.AUDIT_TEST_EVENTS,name+'\\n');
  const report=JSON.parse(fs.readFileSync(process.env.AUDIT_TEST_REPORT));
  const result=name==='codex'?report:{verdicts:report.findings.map(x=>({id:x.id,verdict:'confirmed',reason:'Both source and specification support the discrepancy.'}))};
  if(name==='codex') console.log(JSON.stringify({type:'item.completed',item:{type:'mcp_tool_call',server:'codebase-memory',tool:'search_graph',status:'completed',arguments:{project:'backend-index'},result:{isError:false}}}));
  else {
   console.log(JSON.stringify({type:'assistant',message:{content:[{type:'tool_use',id:'cbm',name:'mcp__codebase-memory__search_graph',input:{project:'backend-index'}}]}}));
   console.log(JSON.stringify({type:'user',message:{content:[{type:'tool_result',tool_use_id:'cbm',content:'Verified source result'}]}}));
  }
  for(const [index,query] of report.findings.flatMap(x=>x.spec_searches||[]).entries()) {
   if(name==='codex') console.log(JSON.stringify({type:'item.completed',item:{type:'mcp_tool_call',server:'joppa',tool:'joppa_search',status:'completed',arguments:{workspace:'fixture',query}}}));
   else {
    console.log(JSON.stringify({type:'assistant',message:{content:[{type:'tool_use',id:'spec-'+index,name:'mcp__joppa__joppa_search',input:{workspace:'fixture',query}}]}}));
    console.log(JSON.stringify({type:'user',message:{content:[{type:'tool_result',tool_use_id:'spec-'+index,content:'No matching requirement'}]}}));
   }
  }
  const fence=String.fromCharCode(96).repeat(3);
  const delivery='Review complete.\\n'+fence+'json\\n'+JSON.stringify(result)+'\\n'+fence;
  console.log(JSON.stringify(name==='codex'?{type:'item.completed',item:{type:'agent_message',text:JSON.stringify(result)}}:{type:'result',is_error:false,result:delivery}));
 });
}
`);
        fs.chmodSync(script, 0o755);
      }
      const configuration = {...f.config,
        cbm_root: f.root, cbm_store: f.root, cbm_command: path.join(bins, 'cbm'),
        reader_toml: 'mcp_servers={}', reader_config: '{"mcpServers":{}}', reader_tools: 'Read,Grep,Glob'};
      const configFile = path.join(f.root, 'config.json'); fs.writeFileSync(configFile, JSON.stringify(configuration));
      const runs = path.join(f.root, 'runs');
      const args = ['-w', path.join(here, '..'), '--runs-folder', runs];
      const vars = {AUDIT_CONFIG: configFile, AUDIT_ADAPTER: path.join(here, '../../audit-joppa/adapter.mjs'),
        AUDIT_NO_PUBLISH: 'false', AUDIT_MODEL: 'fixture-auditor', REVIEW_MODEL: 'fixture-reviewer'};
      for (const [key, value] of Object.entries(vars)) args.push('--var', `${key}=${value}`);
      const result = await new Promise(resolve => {
        const child = spawn(medulla, args, {cwd: f.root,
          env: {...process.env, PATH: bins + path.delimiter + process.env.PATH,
            MEDULLA_DOCKER: '1', MEDULLA_STREAM: '0',
            AUDIT_TEST_REPORT: path.join(f.root, 'report.json'), AUDIT_TEST_EVENTS: path.join(f.root, 'events'),
            AUDIT_TEST_PROMPTS: f.root},
          stdio: ['ignore', 'pipe', 'pipe']});
        let output = ''; child.stdout.on('data', part => { output += part; }); child.stderr.on('data', part => { output += part; });
        const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
        child.on('close', code => { clearTimeout(timer); resolve({code, output}); });
      });
      assert.equal(result.code, 0, result.output);
      const run = fs.readdirSync(runs)[0];
      const outcome = JSON.parse(fs.readFileSync(path.join(runs, run, 'artifacts/result.json')));
      assert.equal(outcome.status, 'audited'); assert.equal(outcome.acceptance_verified, false);
      assert.equal(outcome.published.length, found ? 1 : 0);
      assert.equal(f.calls.filter(call => call.name === 'joppa_batch').length, found ? 1 : 0);
      assert.equal(f.dataCalls.length, 2);
      assert.ok(f.dataCalls.every(call => call.auth === `Bearer ${f.readKey}`));
      assert.deepEqual(fs.readFileSync(path.join(f.root, 'events'), 'utf8').trim().split('\n'), found ? ['codex', 'claude'] : ['codex']);
      const auditPrompt = fs.readFileSync(path.join(f.root, 'codex'), 'utf8');
      const artifactRoot = path.join(runs, run, 'artifacts');
      const auditContract = fs.readFileSync(path.join(artifactRoot, 'audit-contract.md'), 'utf8');
      assert.match(auditPrompt, /audit-instructions\.md/);
      assert.ok(auditPrompt.length <= 1024);
      const auditInstructions = fs.readFileSync(path.join(artifactRoot, 'audit-instructions.md'), 'utf8');
      assert.match(auditInstructions, /audit-contract\.md/);
      assert.doesNotMatch(auditInstructions, /\{\{/);
      assert.doesNotMatch(auditPrompt, /Step 10 common rules|Step 20 audit phase rules/);
      assert.match(auditContract, /Step 10 common rules/);
      assert.match(auditContract, /Step 20 audit phase rules/);
      assert.doesNotMatch(auditPrompt, /Step 30 review phase rules/);
      if (found) {
        const reviewPrompt = fs.readFileSync(path.join(f.root, 'claude'), 'utf8');
        const reviewContract = fs.readFileSync(path.join(artifactRoot, 'review-contract.md'), 'utf8');
        assert.match(reviewPrompt, /review-instructions\.md/);
        assert.ok(reviewPrompt.length <= 1024);
        const reviewInstructions = fs.readFileSync(path.join(artifactRoot, 'review-instructions.md'), 'utf8');
        assert.match(reviewInstructions, /review-contract\.md/);
        assert.doesNotMatch(reviewInstructions, /\{\{/);
        assert.match(reviewContract, /Step 10 common rules/);
        assert.match(reviewContract, /Step 30 review phase rules/);
        assert.doesNotMatch(reviewPrompt, /Step 10 common rules|Step 30 review phase rules/);
        assert.doesNotMatch(reviewPrompt, /Step 20 audit phase rules/);
        assert.match(reviewInstructions, /review-context\.json/);
        const reviewContext = JSON.parse(fs.readFileSync(path.join(artifactRoot, 'review-context.json')));
        assert.deepEqual(reviewContext.scope, [{repository: 'backend', project: 'backend-index'}]);
      }
    });
  }
});

test('finish rejects stale inputs before any inbox write', async t => {
  for (const changed of ['source', 'specification', 'rules']) await t.test(changed, async t => {
    const f = await fixture(t), run = path.join(f.root, 'run'), artifacts = path.join(run, 'artifacts');
    fs.mkdirSync(artifacts, {recursive: true});
    const configFile = path.join(f.root, 'config.json');
    fs.writeFileSync(configFile, JSON.stringify(f.config));
    const initialRules = contract(f.config);
    for (const [name, value] of Object.entries({'input.json': f.input, 'config-digest.json': hash(f.config),
      'contract.json': initialRules, 'findings.json': f.report,
      'review.json': {verdicts: [{id: f.finding.id, verdict: 'confirmed', reason: 'Verified'}]}})) {
      fs.writeFileSync(path.join(artifacts, name), JSON.stringify(value));
    }
    f.setContextPosition(88);
    if (changed === 'source') execFileSync('git', ['-C', f.repo, '-c', 'user.name=fixture',
      '-c', 'user.email=fixture@invalid', 'commit', '--allow-empty', '-qm', 'advance source']);
    else if (changed === 'specification') f.objects.get('outcome:access').current_revision++;
    else {
      const items = f.contextItems();
      items[1].second_pass_text = 'Updated review phase rules.';
      f.setContextItems(items);
    }
    f.calls.length = 0;
    const result = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [fileURLToPath(new URL('../stages.mjs', import.meta.url)), 'finish'],
        {env: {...process.env, MEDULLA_RUN_DIR: run, AUDIT_CONFIG: configFile,
          AUDIT_ADAPTER: fileURLToPath(new URL('../../audit-joppa/adapter.mjs', import.meta.url))},
        stdio: ['ignore', 'pipe', 'pipe']});
      let output = '';
      child.stdout.on('data', part => { output += part; });
      child.stderr.on('data', part => { output += part; });
      child.once('error', reject);
      child.once('close', code => resolve({code, output}));
    });
    assert.equal(result.code, 2);
    assert.match(result.output, changed === 'source' ? /Source changed during audit/
      : changed === 'specification' ? /Specification changed during audit/ : /Audit rules changed; rerun it/);
    assert.equal(f.calls.some(call => call.name === 'joppa_batch'), false);
    assert.equal(fs.existsSync(path.join(artifacts, 'publication.json')), false);
  });
});

test('runner retries once on pre-publication finish freshness refusal only', async t => {
  const f = await fixture(t), here = path.dirname(fileURLToPath(import.meta.url));
  const runner = path.join(here, '../../audit-joppa/run.mjs');
  const python = path.join(f.root, 'python-ok'), medulla = path.join(f.root, 'medulla-stub');
  const runs = path.join(f.root, 'runs'), stateFile = path.join(f.root, 'state.json');
  fs.mkdirSync(runs);
  fs.writeFileSync(python, `#!${process.execPath}\nprocess.exit(0);\n`, {mode: 0o755});
  fs.writeFileSync(medulla, `#!${process.execPath}\n` + `
const fs = require('node:fs');
const path = require('node:path');
const stateFile = process.env.AUDIT_TEST_STATE;
const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
const attempt = state.calls.length + 1;
const plan = state.plans[attempt - 1];
state.calls.push(process.argv.slice(2));
fs.writeFileSync(stateFile, JSON.stringify(state));
const runsIndex = process.argv.indexOf('--runs-folder');
const runsFolder = process.argv[runsIndex + 1];
const runDir = path.join(runsFolder, 'run-' + attempt);
fs.rmSync(runDir, {recursive: true, force: true});
const artifacts = path.join(runDir, 'artifacts');
const stepDir = path.join(runDir, 'steps/004-finish');
fs.mkdirSync(artifacts, {recursive: true});
fs.mkdirSync(stepDir, {recursive: true});
if (plan.findings !== false) fs.writeFileSync(path.join(artifacts, 'findings.json'), '{"findings":[]}');
if (plan.publication) fs.writeFileSync(path.join(artifacts, 'publication.json'), '{"status":"uncertain"}');
if (plan.result) fs.writeFileSync(path.join(artifacts, 'result.json'), '{"status":"audited"}');
if (plan.ConcurrentDir) {
  const other = path.join(runsFolder, 'run-zz-concurrent');
  fs.mkdirSync(path.join(other, 'artifacts'), {recursive: true});
  fs.writeFileSync(path.join(other, 'artifacts/publication.json'), '{"status":"uncertain"}');
}
if (!plan.missingLog) fs.writeFileSync(path.join(stepDir, 'attempt-1-shell.txt'), '[err] ' + (plan.stderr || '') + '\\n');
fs.writeFileSync(path.join(runDir, 'journal.jsonl'), JSON.stringify({
  step: 4, node: plan.node || 'finish', kind: 'decision',
  signal: plan.signal || '__failed__', next: plan.next || '__exit_fail__',
  log_dir: 'steps/004-finish', message: 'body died: rc=2, 1 attempt(s); stderr: ' + (plan.stderr || '')
}) + '\\n');
process.stdout.write(runDir + '\\n');
process.stderr.write((plan.stderr || 'ok') + '\\n');
process.exit(plan.exitCode);
`, {mode: 0o755});
  const configFile = path.join(f.root, 'runner-config.json');
  fs.writeFileSync(configFile, JSON.stringify({...f.config,
    runs_folder: runs, cbm_root: f.root, cbm_store: f.root}));
  const invoke = plans => {
    fs.writeFileSync(stateFile, JSON.stringify({calls: [], plans}));
    const out = execFileSync(process.execPath, [runner, configFile], {
      env: {...process.env, PLANNING_PYTHON: python, MEDULLA_BIN: medulla, AUDIT_TEST_STATE: stateFile},
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']
    });
    return {out, calls: JSON.parse(fs.readFileSync(stateFile, 'utf8')).calls};
  };
  const retried = invoke([
    {exitCode: 2, stderr: 'audit: Source changed during audit; rerun it', ConcurrentDir: true},
    {exitCode: 0, signal: 'AUDITED', next: '__exit_ok__', result: true, stderr: 'AUDITED'}
  ]);
  assert.equal(retried.calls.length, 2);
  assert.match(retried.out, /run-1\n.*run-2/s);

  for (const blocked of [
    [{exitCode: 2, stderr: 'audit: Source changed during audit; rerun it', publication: true},
      {exitCode: 0, signal: 'AUDITED', next: '__exit_ok__', result: true}],
    [{exitCode: 2, stderr: 'audit: Joppa schema changed during audit'},
      {exitCode: 0, signal: 'AUDITED', next: '__exit_ok__', result: true}],
    [{exitCode: 2, stderr: 'audit: Source changed during audit; rerun it', missingLog: true},
      {exitCode: 0, signal: 'AUDITED', next: '__exit_ok__', result: true}],
    [{exitCode: 2, stderr: 'audit: Specification changed during audit; rerun it'},
      {exitCode: 2, stderr: 'audit: Specification changed during audit; rerun it'},
      {exitCode: 0, signal: 'AUDITED', next: '__exit_ok__', result: true}]
  ]) {
    assert.throws(() => invoke(blocked));
    assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).calls.length, blocked.length === 3 ? 2 : 1);
  }
  assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).calls.length, 2);
});
