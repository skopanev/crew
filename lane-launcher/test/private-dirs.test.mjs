import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {privateDirs, privateTargets} from '../private-dirs.mjs';
import {configFrom} from '../launcher-config.mjs';
import {setup} from '../test-support/launcher.fixture.mjs';

test('private storage defaults to no targets and stays inside its selected checkout', () => {
  assert.deepEqual(privateTargets(undefined, undefined), []);
  assert.deepEqual(privateTargets('lane-one', ['node_modules/.bun', 'node_modules/.bun']),
    ['lane-one/node_modules/.bun']);
  assert.deepEqual(privateTargets('lane-two', ['node_modules']), ['lane-two/node_modules']);
  assert.deepEqual(privateTargets('lane-two', undefined), []);
  assert.deepEqual(privateDirs(['cache dir']), ['cache dir']);
});

test('private paths reject escapes, Git metadata, delimiters and overlapping targets', () => {
  for (const dir of ['', '.', '..', '/tmp/cache', 'a/../b', 'a//b', 'a/', './a',
    '.git', '.GIT/objects', 'a/.git/objects', '~cache', 'a:b', 'a,b', 'a=b', 'a\\b',
    'a\nb', 'a\tb', 'a\0b', 'a\x7fb', '\ud800'])
    assert.throws(() => privateDirs([dir]), Error, JSON.stringify(dir));
  for (const value of [null, true, 'cache', {}, [null], [12]]) assert.throws(() => privateDirs(value));
  assert.throws(() => privateDirs(['node_modules', 'node_modules/.bun']), /overlap/);
  for (const ticket of ['../other', '/tmp', '.git', '.', '', undefined])
    assert.throws(() => privateTargets(ticket, ['cache']));
});

test('the Bun command emits only native relative targets and refuses invalid input', () => {
  const command = args => spawnSync('bun', ['run', 'private:paths', ...args], {encoding: 'utf8',
    cwd: new URL('../..', import.meta.url),
    env: {...process.env, LANE_PRIVATE_DIRS_JSON: '["node_modules/.bun"]'}});
  const valid = command(['lane-one']);
  assert.equal(valid.status, 0, valid.stderr);
  assert.equal(valid.stdout, 'lane-one/node_modules/.bun\n');
  const invalid = command(['../other']);
  assert.equal(invalid.status, 2);
  assert.equal(invalid.stdout, '');
});

test('repository config requires the existing bootstrap and protects tracked source', async t => {
  const f = await setup(t, {launchLanes: false}), c = structuredClone(f.config), repo = c.repositories[0];
  execFileSync('git', ['init', '--quiet', repo.path]);
  fs.writeFileSync(path.join(repo.path, 'src/a/source.js'), 'export const value = 1;\n');
  execFileSync('git', ['-C', repo.path, 'add', 'src/a/source.js']);
  const read = () => configFrom(f.configFile, f.env, {bytes: Buffer.from(JSON.stringify(c))});
  repo.privateDirs = ['node_modules/.bun'];
  assert.throws(read, /existing dockerEngine bootstrap/);
  c.dockerEngine = true;
  assert.deepEqual(read().repositories[0].privateDirs, repo.privateDirs);
  repo.privateDirs = ['src/a'];
  assert.throws(read, /tracked source/);
  fs.mkdirSync(path.join(repo.path, 'src/cache[1]'));
  fs.writeFileSync(path.join(repo.path, 'src/cache[1]/source.js'), 'export const value = 2;\n');
  execFileSync('git', ['--literal-pathspecs', '-C', repo.path, 'add', 'src/cache[1]/source.js']);
  repo.privateDirs = ['src/cache[1]'];
  assert.throws(read, /tracked source/);
  repo.privateDirs = ['node_modules/.bun'];
  c.launchLanes = true;
  fs.writeFileSync(path.join(f.root, 'bin/medulla'), '#!/bin/sh\necho --docker-engine --node-timeout\n', {mode: 0o755});
  const config = read(), source = new URL('../launcher-config.mjs', import.meta.url).href;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import fs from 'node:fs';import {preflight} from ${JSON.stringify(source)};preflight(JSON.parse(fs.readFileSync(0,'utf8')));`],
  {encoding: 'utf8', env: f.env, input: JSON.stringify(config)});
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /privateDirs requires Medulla with --private support; no ticket was claimed/);
  assert(!f.calls.some(call => call.name === 'joppa_batch'));
});
