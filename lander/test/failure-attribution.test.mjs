import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {failurePaths, failureEvidence, referenceFiles} from '../failure-attribution.mjs';

test('the recorded reversal failure identifies only Task 77r2jk6p from its five-Task batch', () => {
  const fixture = JSON.parse(fs.readFileSync(new URL('./fixtures/reverse-write-tasks.json',import.meta.url)));
  const log = fs.readFileSync(new URL('./fixtures/reverse-write-failure.txt',import.meta.url),'utf8');
  const known = new Set([...fixture.tasks.flatMap(item => item.files),
    'apps/api/src/flows/withdraw-on-us-settlement-posted-only.test.ts', 'packages/ledger/src/core/post-internal.ts']);
  const files = failurePaths(log,'',known);
  assert.deepEqual(files,[
    'apps/api/src/flows/withdraw-on-us-settlement-posted-only.test.ts',
    'packages/ledger/src/core/post-internal.ts',
    'packages/ledger/src/core/reverse-write.ts',
    'packages/ledger/src/core/reverse.ts',
  ]);
  const matches = fixture.tasks.filter(item => item.files.some(file => files.includes(file)));
  assert.deepEqual(matches.map(item => item.address),[fixture.culprit]);
  assert.equal(matches[0].head,'94d1b3f1f7cc3f9117e30b296b28c6e3b66f6e95');
});

test('only failed JUnit cases and native failure blocks contribute paths', () => {
  const known = new Set(['src/pass.test.ts','src/fail.test.ts','src/assertion.ts','src/other.test.ts']);
  const log = '✔ src/other.test.ts passed\n✖ failing tests:\ntest at src/fail.test.ts:1:1\n' +
    '  AssertionError: src/assertion.ts\n[test] file src/fail.test.ts: rc=1 in 1s\n✔ src/other.test.ts passed\n';
  const xml = '<testsuite><testcase file="src/pass.test.ts"/>' +
    '<testcase file="src/fail.test.ts"><failure>src/assertion.ts</failure></testcase>' +
    '<testcase file="src/other.test.ts"><skipped/></testcase></testsuite>';
  assert.deepEqual(failurePaths(log,xml,known),['src/assertion.ts','src/fail.test.ts']);
  assert.deepEqual(failurePaths('✔ src/other.test.ts passed','',known),[]);
});

test('Bun failure symbols work and dependency paths cannot match repository root files', () => {
  const known = new Set(['package.json','tsconfig.json','src/fail.test.ts','src/pass.test.ts']);
  const log = '✗ src/fail.test.ts\n Error at /workspace/node_modules/pkg/package.json:1\n' +
    ' Error at /workspace/node_modules/pkg/tsconfig.json:2\n✓ src/pass.test.ts\n package.json\n';
  assert.deepEqual(failurePaths(log,'',known),['src/fail.test.ts']);
});

test('the recorded missing client card relation preserves its failed path and SQL reference',()=>{
  const log=fs.readFileSync(new URL('./fixtures/client-card-relation-failure.txt',import.meta.url),'utf8');
  const file='packages/assets/src/admin-network-fees.itest.ts';
  assert.deepEqual(failureEvidence(log,'',new Set([file])),{files:[file],
    references:[{kind:'relation',name:'compliance.client_card_name_variants'}]});
});

test('only failed native blocks and failed JUnit cases supply SQL references',()=>{
  const log='✔ passing test\nrelation "passing.table" does not exist\n'+
    '✖ failing tests:\n Error: relation "failed.table" does not exist\n'+
    '✔ passing test\nrelation "another.table" does not exist\n';
  const xml='<testsuite><testcase name="pass"><system-out>relation &quot;pass.table&quot; does not exist</system-out></testcase>'+
    '<testcase name="skip"><skipped>relation &quot;skip.table&quot; does not exist</skipped></testcase>'+
    '<testcase name="fail"><failure>relation &quot;xml.table&quot; does not exist</failure></testcase></testsuite>';
  assert.deepEqual(failureEvidence(log,xml,new Set()).references,
    [{kind:'relation',name:'failed.table'},{kind:'relation',name:'xml.table'}]);
});

test('escaped quoted names, columns and simple functions have stable evidence',()=>{
  const log='✖ failing tests:\n'+JSON.stringify({message:'relation "compliance.client_card_name_variants" does not exist'})+'\n'+
    ' column "account_id" does not exist\n function compliance.resolve_client(uuid) does not exist\n'+
    ' column "email" of relation "existing_table" does not exist\n'+
    ' relation "not a simple name" does not exist\n';
  assert.deepEqual(failureEvidence(log,'',new Set()).references,[
    {kind:'column',name:'email',relation:'existing_table'},
    {kind:'function',name:'compliance.resolve_client',arguments:['uuid']},{kind:'relation',name:'compliance.client_card_name_variants'}]);
});

test('SQL references match quoted identifiers in changed migration, index and schema sources',()=>{
  const references=[{kind:'relation',name:'compliance.client_card_name_variants'}];
  const sources={
    'packages/db/migrations/0890_names.sql':'CREATE TABLE "compliance" . "client_card_name_variants" (id text);',
    'packages/db/indexes/0215_names.sql':'CREATE INDEX names ON compliance.client_card_name_variants (id);',
    'packages/db/src/schema/names.ts':'const relation = "compliance.client_card_name_variants";',
    'docs/names.md':'compliance.client_card_name_variants',
    'packages/db/schema/README.md':'compliance.client_card_name_variants',
    'packages/db/schema/diagram.png':'compliance.client_card_name_variants',
    'src/unrelated.ts':'compliance.client_card_name_variants',
    'packages/db/src/schema/names.test.ts':'compliance.client_card_name_variants',
    'packages/db/migrations/deleted.sql':null,
  };
  const matches=referenceFiles(references,Object.keys(sources),file=>sources[file]);
  assert.deepEqual(matches.map(item=>item.file),[
    'packages/db/indexes/0215_names.sql','packages/db/migrations/0890_names.sql','packages/db/src/schema/names.ts']);
  assert.ok(matches.every(item=>JSON.stringify(item.references)===JSON.stringify(references)));
});

test('identifier matching uses literal names and refuses partial identifiers',()=>{
  const relation={kind:'relation',name:'compliance.client_card_name_variants'};
  const column={kind:'column',name:'account_id',relation:'client'};
  for(const source of ['complianceXclient_card_name_variants','othercompliance.client_card_name_variants',
    'compliance.client_card_name_variants_archive','account_id_total'])
    assert.deepEqual(referenceFiles([relation,column],['schema.sql'],()=>source),[]);
  assert.deepEqual(referenceFiles([column],['schema.sql'],()=>'CREATE TABLE client ("account_id" text);'),
    [{file:'schema.sql',references:[column]}]);
  assert.deepEqual(referenceFiles([],['schema.sql'],()=>assert.fail('No reference needs no source read')),[]);
});

test('a bare missing column cannot identify a database branch',()=>{
  const evidence=failureEvidence('✖ failing tests:\nPostgresError: column "status" does not exist','',new Set());
  assert.deepEqual(evidence.references,[]);
  assert.deepEqual(referenceFiles([{kind:'column',name:'status'}],['packages/db/migrations/0891_a.sql'],
    ()=>'CREATE TABLE compliance.audit (id uuid, status text);'),[]);
});

test('column evidence keeps its relation and requires matching SQL table scope',()=>{
  const evidence=failureEvidence('✖ failing tests:\nPostgresError: column "status" of relation "postings" does not exist','',new Set());
  const reference={kind:'column',name:'status',relation:'postings'};
  assert.deepEqual(evidence.references,[reference]);
  const sources={
    'packages/db/migrations/0891_audit.sql':'CREATE TABLE compliance.audit (id uuid, status text);',
    'packages/db/indexes/postings.sql':'CREATE INDEX posting_status ON ledger.postings (status);',
    'packages/db/migrations/postings.sql':'ALTER TABLE ledger.postings ADD COLUMN status text;',
    'packages/db/migrations/many.sql':'CREATE TABLE ledger.postings (id uuid); CREATE TABLE compliance.audit (status text);',
    'packages/db/migrations/fk.sql':'CREATE TABLE ledger.postings (id uuid REFERENCES audit(status));',
    'apps/admin-api/src/routes/x/schemas.ts':'postings status',
    'packages/ledger/src/q.ts':'postings status',
  };
  assert.deepEqual(referenceFiles(evidence.references,Object.keys(sources),file=>sources[file]).map(row=>row.file),
    ['packages/db/indexes/postings.sql','packages/db/migrations/postings.sql']);
});

test('PostgreSQL missing-object notices cannot supply attribution',()=>{
  const log='✖ failing tests:\n'+[
    'NOTICE: relation "missing_table" does not exist, skipping',
    'NOTICE: column "status" of relation "postings" does not exist, skipping',
    'NOTICE: function compliance.fn(uuid) does not exist, skipping',
  ].join('\n');
  assert.deepEqual(failureEvidence(log,'',new Set()).references,[]);
});

test('function evidence uses PostgreSQL argument syntax and preserves overloads',()=>{
  const evidence=failureEvidence('✖ failing tests:\nfunction compliance.fn(uuid) does not exist\n'+
    'function compliance.fn(text) does not exist','',new Set());
  assert.deepEqual(evidence.references,[{kind:'function',name:'compliance.fn',arguments:['text']},
    {kind:'function',name:'compliance.fn',arguments:['uuid']}]);
  const uuid={kind:'function',name:'compliance.fn',arguments:['uuid']};
  const sources={
    'packages/db/migrations/uuid.sql':'CREATE FUNCTION compliance.fn(uuid) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;',
    'packages/db/migrations/text.sql':'CREATE FUNCTION compliance.fn(text) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;',
  };
  assert.deepEqual(referenceFiles([uuid],Object.keys(sources),file=>sources[file]),
    [{file:'packages/db/migrations/uuid.sql',references:[uuid]}]);
});

test('HTTP route schemas cannot supply SQL object evidence',()=>{
  const reference={kind:'relation',name:'compliance.client_card_name_variants'};
  const files=['apps/admin-api/src/routes/x/schemas.ts','apps/admin-api/src/routes/x/db/schemas.ts'];
  assert.deepEqual(referenceFiles([reference],files,()=>assert.fail('HTTP schema must not be read')),[]);
});

test('quoted database names preserve case while unquoted SQL folds case',()=>{
  const reference={kind:'column',name:'status',relation:'postings'};
  assert.deepEqual(referenceFiles([reference],['migration.sql'],()=> 'CREATE TABLE "Postings" (status text);'),[]);
  assert.deepEqual(referenceFiles([reference],['migration.sql'],()=> 'CREATE TABLE POSTINGS (STATUS text);'),
    [{file:'migration.sql',references:[reference]}]);
});
