import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {agyArgs, agentArgs, prepareAgy} from './agent-reader.mjs';

test('AGY lane profiles keep the existing MCP tools without requiring a Joppa server', t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lane-')));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const home = path.join(root, 'profile'), config = path.join(root, 'mcp.json'), binary = path.join(root, 'agy');
  const servers = {'codebase-memory': {command: 'cbm', args: [], enabled_tools: ['search_code'],
    disabled_tools: ['index_repository']}};
  fs.writeFileSync(config, JSON.stringify({mcpServers: servers}));
  fs.writeFileSync(binary, '#!/usr/bin/env node\nconst fs=require("node:fs");console.log(fs.existsSync(process.env.BROKER_AGY_HOME+"/.gemini/config/mcp_config.json")?"codebase-memory":"No MCP servers configured.");', {mode: 0o755});
  prepareAgy(config, home, {...process.env, AGY_BIN: binary});
  const args = agyArgs(config, home, [root]), policy = JSON.parse(args.at(-1)).permissions;
  assert.deepEqual(policy.allow, ['mcp(codebase-memory/search_code)', `read_file(${root})`]);
  assert.deepEqual(policy.deny, ['mcp(codebase-memory/index_repository)']);
  const stored = JSON.parse(fs.readFileSync(path.join(home, '.gemini/config/mcp_config.json')));
  assert.deepEqual(stored.mcpServers['codebase-memory'].includeTools, ['search_code']);
  assert.deepEqual(stored.mcpServers['codebase-memory'].excludeTools, ['index_repository']);
  assert.throws(() => agyArgs(config, home, ['relative']), /absolute paths/);
  assert.throws(() => agentArgs('agy', config, home), /read-only joppa/);
  assert.equal(fs.lstatSync(path.join(home, '.gemini/antigravity-cli/mcp')).isSymbolicLink(), false);
});
