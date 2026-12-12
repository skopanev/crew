// Keep hook deduplication under the same kernel file locks as other lane readers.
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {digest} from '../../planning-joppa/common.mjs';
import {withFileLock} from '../../planning-joppa/file-lock.mjs';

const env = process.env;
const scope = () => ['MEDULLA_RUN_DIR', 'LANE_MEMORY_CONFIG', 'LANE_MEMORY_ROLE', 'LANE_MEMORY_PROCESS',
  'LANE_MEMORY_TICKET'].map(name => env[name] || '');
const input = () => JSON.parse(fs.readFileSync(0, 'utf8'));
const show = value => process.stdout.write(JSON.stringify(value) + '\n');

async function cache(filename, update) {
  fs.closeSync(fs.openSync(filename, 'a', 0o600));
  return withFileLock(filename, async descriptor => {
    let rows;
    try { rows = JSON.parse(fs.readFileSync(descriptor, 'utf8')); } catch { rows = []; }
    const result = await update(rows);
    const bytes = Buffer.from(JSON.stringify(result.rows));
    let offset = 0;
    while (offset < bytes.length) offset += fs.writeSync(descriptor, bytes, offset, bytes.length - offset, offset);
    fs.ftruncateSync(descriptor, bytes.length);
    return result.value;
  }, {timeoutMs: null});
}

export async function main(mode, argument) {
  if (mode === 'session') {
    const data = input();
    console.log(digest([...scope(), data.session_id || data.transcript_path || '']));
  } else if (mode === 'agy-key') console.log(digest([...scope(), env.CONVERSATION || '']));
  else if (mode === 'calls-add' || mode === 'calls-take') {
    const call = mode === 'calls-add' ? input().toolCall || {} : null;
    show(await cache(env.CALLS, rows => ({rows: call ? [...rows, {tool_use_id: call.id ?? null,
      tool_name: call.name || '', tool_input: call.args || {}}].slice(-10) : [], value: call ? null : rows})));
  } else if (mode === 'events') {
    const data = input(), phase = env.PHASE === 'Pre' ? 'pre:' : '';
    data.tool_calls = await cache(env.SEEN_FILE, rows => {
      const fresh = [];
      for (const tool of data.tool_calls || []) {
        const identity = tool.tool_use_id || tool.tool_call_id || tool.id;
        const key = phase + (identity ? 'id:' + String(identity) : 'content:' +
          digest([tool.tool_name || '', tool.tool_input || {}, tool.tool_response || '']));
        if (!rows.includes(key)) { fresh.push(tool); rows.push(key); }
      }
      return {rows: rows.slice(-256), value: fresh};
    });
    show(data);
  } else if (mode === 'lessons') {
    const reply = input();
    const key = item => item.address && item.revision != null ? item.address + '@' + item.revision : null;
    const text = await cache(env.LESSONS_FILE, rows => {
      reply.items = reply.items.filter(item => key(item) === null || !rows.includes(key(item)));
      if (!reply.items.length) return {rows, value: ''};
      const rendered = spawnSync('bash', [env.DATA, 'render', env.FIELDS], {input: JSON.stringify(reply), encoding: 'utf8'});
      if (rendered.error || rendered.status !== 0) throw new Error('Cannot render lessons');
      return {rows: [...new Set([...rows, ...reply.items.map(key).filter(Boolean)])].slice(-1024), value: rendered.stdout};
    });
    process.stdout.write(text);
  } else if (mode === 'codex-home') {
    const connector = env.CBM_MCP_COMMAND || '';
    const servers = connector ? {'codebase-memory': {command: 'bun', args: [connector]}} : {};
    fs.writeFileSync(path.join(argument, 'config.toml'), connector ?
      '[mcp_servers.codebase-memory]\ncommand = "bun"\nargs = ' + JSON.stringify([connector]) + '\n' : '');
    fs.writeFileSync(path.join(argument, 'mcp.json'), JSON.stringify({mcpServers: servers}));
  } else throw new Error('Unknown hook state operation');
}

if (import.meta.main) {
  try { await main(...process.argv.slice(2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
