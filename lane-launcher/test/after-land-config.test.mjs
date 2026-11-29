import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {setup} from '../test-support/launcher.fixture.mjs';
import {validateJoppa} from '../joppa-config.mjs';

test('afterLand accepts an absolute host hook and contains relative hooks within the repository', async t => {
  const f = await setup(t), config = {...f.config, delivery: 'target'};
  const repo = config.repositories[0], external = path.join(f.root, 'host-hook');
  fs.writeFileSync(external, '#!/bin/sh\nexit 0\n', {mode: 0o755});
  repo.afterLand = external;
  validateJoppa(config);
  fs.symlinkSync(external, path.join(repo.path, 'escape'));
  repo.afterLand = 'escape';
  assert.throws(() => validateJoppa(config), /stay inside/);
  repo.afterLand = '../escape';
  assert.throws(() => validateJoppa(config), /absolute or repository-relative/);
  fs.writeFileSync(path.join(repo.path, 'local-hook'), '#!/bin/sh\nexit 0\n', {mode: 0o755});
  repo.afterLand = 'local-hook';
  validateJoppa(config);
  fs.chmodSync(external, 0o644);
  repo.afterLand = external;
  assert.throws(() => validateJoppa(config), /EACCES/);
});

test('readerTokenFile accepts only a private read-only key',async t=>{
  const f=await setup(t),config={...structuredClone(f.config),delivery:'target'},file=path.join(f.root,'reader');
  config.joppa.readerTokenFile=file;
  fs.writeFileSync(file,`jpr_${'a'.repeat(64)}\n`,{mode:0o600});
  validateJoppa(config);
  config.joppa.readerTokenFile='relative';
  assert.throws(()=>validateJoppa(config),/must be absolute/);
  config.joppa.readerTokenFile=file;
  fs.chmodSync(file,0o644);
  assert.throws(()=>validateJoppa(config),/private read-only/);
  fs.chmodSync(file,0o600);
  fs.writeFileSync(file,`jpw_${'a'.repeat(64)}`);
  assert.throws(()=>validateJoppa(config),/read-only key/);
  fs.writeFileSync(file,`jpr_${'a'.repeat(64)}`);
  config.joppa.workers[0].tokenFile=file;
  assert.throws(()=>validateJoppa(config),/worker mutation token/);
});
