import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {isDeepStrictEqual} from 'node:util';
import {spawnSync} from 'node:child_process';
import {read, require, resolvePath, run, write} from './common.mjs';
import {emit} from './flow-signals.mjs';

export function prepareOpencode(readPaths, servers = {}) {
  const command = [process.env.OPENCODE_BIN || 'opencode', '--pure', 'debug', 'config'];
  const query = (env, phase) => {
    const result = spawnSync(command[0], command.slice(1), {env, encoding: 'utf8', timeout: 120_000, maxBuffer: 8 * 1024 * 1024});
    require(result.status === 0, `OpenCode ${phase} config query failed (exit ${result.status}):\n` +
      (result.stderr?.trim() || result.error?.message || 'OpenCode returned no error details on stderr'));
    return JSON.parse(result.stdout);
  };
  const source = query({...process.env, OPENCODE_DISABLE_PROJECT_CONFIG: 'true'}, 'source'), providers = source.provider ?? {};
  require(providers && typeof providers === 'object' && !Array.isArray(providers), 'OpenCode provider configuration is invalid');
  const root = process.env.OPENCODE_CONFIG_HOME;
  require(root && fs.statSync(root, {throwIfNoEntry: false})?.isDirectory(), 'OpenCode runtime config directory is unavailable');
  const directory = path.join(root, 'opencode'), external = {'*': 'deny'};
  fs.mkdirSync(directory, {recursive: true, mode: 0o700});
  for (let value of readPaths) {
    if (value.startsWith('~/')) value = path.join(os.homedir(), value.slice(2));
    for (const candidate of [path.resolve(value), resolvePath(value)]) {
      require(candidate !== '/' && !/[*?]/.test(candidate), 'OpenCode read path is too broad');
      external[candidate] = 'allow'; external[candidate.replace(/\/$/, '') + '/**'] = 'allow';
    }
  }
  const mcp = Object.fromEntries(Object.entries(servers).map(([name, server]) => [name, {type: 'local',
    command: [server.command, ...server.args], enabled: true, ...(server.env ? {environment: server.env} : {})}]));
  write(path.join(directory, 'opencode.json'), {snapshot: false, provider: providers, permission: {external_directory: external}, mcp});
  const readonly = Object.fromEntries(['edit', 'write', 'patch', 'bash'].map(key => [key, 'deny']));
  const isolated = query({...process.env, XDG_CONFIG_HOME: root, OPENCODE_CONFIG_DIR: directory, OPENCODE_CONFIG: '',
    OPENCODE_CONFIG_CONTENT: JSON.stringify({permission: readonly}), OPENCODE_DISABLE_PROJECT_CONFIG: 'true'}, 'isolated');
  require(isolated.snapshot === false, 'OpenCode snapshots remain enabled');
  require(isDeepStrictEqual(isolated.mcp ?? {}, mcp), 'OpenCode isolation failed: MCP inventory differs');
  require(isDeepStrictEqual(isolated.provider ?? {}, providers), 'OpenCode isolation changed provider settings');
  require(isDeepStrictEqual(isolated.permission?.external_directory, external) &&
    Object.keys(readonly).every(key => isolated.permission?.[key] === 'deny'), 'OpenCode isolation changed read-only permissions');
  return root;
}

export function prepareAgy(servers = null) {
  const root = process.env.AGY_PROFILE_HOME;
  require(root && fs.statSync(root, {throwIfNoEntry: false})?.isDirectory(), 'AGY runtime profile directory is unavailable');
  const filename = path.join(root, '.gemini/config/mcp_config.json');
  const installed = fs.existsSync(filename) ? read(filename).mcpServers ?? {} : {};
  require(!Object.keys(installed).length || isDeepStrictEqual(installed, servers ?? {}), 'AGY isolation failed: unexpected MCP remains');
  const query = () => run([process.env.AGY_BIN || 'agy', 'mcp', 'list'], 45,
    {env: {...process.env, BROKER_AGY_HOME: root, BROKER_ISOLATE_MCP: '1'}});
  const result = query();
  require(Object.keys(installed).length ? Object.keys(installed).every(name => result.includes(name)) :
    result.trim() === 'No MCP servers configured.', 'AGY isolation failed: inherited MCP remains; update broker');
  require(fs.statSync(path.dirname(filename), {throwIfNoEntry: false})?.isDirectory() &&
    resolvePath(filename).startsWith(resolvePath(root) + path.sep), 'AGY isolation failed: MCP configuration points outside the runtime profile; update broker');
  if (servers && Object.keys(servers).length) {
    write(filename, {mcpServers: servers});
    const loaded = query();
    require(Object.keys(servers).every(name => loaded.includes(name)), 'AGY did not load the configured planning MCP');
    require(isDeepStrictEqual(read(filename).mcpServers, servers), 'AGY changed the configured planning MCP');
  }
}

export async function prepareCritic() {
  const role = process.env.PLANNING_READER_ROLE;
  if (!role) { if (process.env.MEDULLA_HARNESS === 'agy') prepareAgy(); return; }
  require(['research', 'necessity', 'design', 'critic', 'drift'].includes(role), 'unknown planning reader role');
  const target = path.join(process.env.MEDULLA_RUN_DIR, 'artifacts'), assignment = read(path.join(target, 'assignment.json'));
  const seat = ['research', 'critic', 'drift'].includes(role) ? JSON.parse(process.env.MEDULLA_INPUT || '{}') : {};
  require(seat && typeof seat === 'object' && !Array.isArray(seat), 'planning reader seat must be an object');
  const slug = seat.slug ?? role;
  require(['code', 'knowledge', 'external', 'necessity', 'simplicity', 'correctness', 'design'].includes(slug), 'unknown planning reader seat');
  const name = `planning_${role}_${slug}`, reference = path.join(target, name + '-reference.json');
  write(reference, {role, perspective: slug, question: seat.question ?? '', read_instruction: seat.read_instruction ?? '',
    contract_role: role === 'research' ? 'researcher' : role === 'design' ? 'designer' : 'critic'});
  const files = ['assignment.json', 'input.json', 'contracts.json', 'history.json', 'knowledge.json', 'lessons.json',
    'snapshots.json', 'cbm-projects.json', 'output-contracts.json', role + '-rules.md'].map(name => path.join(target, name));
  files.push(reference);
  if (role !== 'research') files.push(path.join(target, 'research.json'));
  if (['design', 'critic', 'drift'].includes(role)) files.push(path.join(target, 'necessity.json'));
  if (['critic', 'drift'].includes(role)) files.push(path.join(target, 'plan.json'));
  if (role === 'design' && fs.existsSync(path.join(target, 'critique.json'))) files.push(path.join(target, 'critique.json'));
  if (role === 'drift') files.push(path.join(target, 'drift.json'), path.join(target, 'drift.diff'));
  const roots = assignment.repositories.map(repo => path.resolve(repo.path));
  for (const filename of read(path.join(target, 'planning-read-paths.json'))) {
    if (fs.statSync(filename, {throwIfNoEntry: false})?.isDirectory()) roots.push(filename);
    else files.push(filename);
  }
  write(path.join(target, name + '-files.json'), {files, roots});
  const helper = process.env.PLANNING_READER_HELPER ? pathToFileURL(process.env.PLANNING_READER_HELPER).href : new URL('./agent-reader.mjs', import.meta.url).href;
  const {prepare, prepareAgy: readerAgy, agentArgs} = await import(helper);
  const result = prepare(name, {files, roots}, path.join(target, 'planning-base-mcp.json'));
  if (process.env.MEDULLA_HARNESS === 'agy') readerAgy(result.file, result.home);
  if (process.env.MEDULLA_HARNESS === 'opencode') prepareOpencode([...roots, ...files], read(result.file).mcpServers);
  const codex = process.env.MEDULLA_HARNESS === 'codex';
  for (const [key, value] of Object.entries({PLANNING_MCP_CONFIG: result.file, PLANNING_READER_HOME: result.home,
    PLANNING_MCP_OPTION: codex ? '-c' : '', PLANNING_MCP_TOML: codex ? agentArgs('codex', result.file).at(-1) : '',
    PLANNING_MCP_TOOLS_OPTION: '--allowedTools', PLANNING_MCP_TOOLS: 'mcp__joppa__*'})) emit(key, value);
}
