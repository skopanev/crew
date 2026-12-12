// Use the same connector and native MCP client as the lane.
import fs from 'node:fs';
import path from 'node:path';
import {McpClient} from '../../lane-launcher/mcp-client.mjs';

export async function session(connector, image = null) {
  const filename = fs.realpathSync(connector), directory = path.dirname(filename);
  const command = image ? ['docker', 'run', '--rm', '-i', '--entrypoint', 'bun',
    '--add-host=host.docker.internal:host-gateway', '-v', `${directory}:${directory}:ro`, image, filename] : ['bun', filename];
  const client = new McpClient(command, {handshakeTimeoutMs: Number(process.env.LANE_CBM_INIT_TIMEOUT_S || 90) * 1000});
  const call = async (method, params, timeout = 30) => {
    const value = await client.request(method, params, {timeoutMs: timeout * 1000});
    if (value?.isError) throw new Error('Shared CBM refused ' + method);
    return value;
  };
  try { await call('initialize', {}, Number(process.env.LANE_CBM_INIT_TIMEOUT_S || 90)); }
  catch (error) { client.close(); throw error; }
  return {call, close: () => client.close()};
}

export async function probe(connector, projects, image = null) {
  const connection = await session(connector, image);
  try {
    const available = new Set((await connection.call('tools/list', {})).tools?.map(tool => tool.name));
    const missing = ['search_code', 'search_graph'].filter(name => !available.has(name));
    if (missing.length) throw new Error('Shared CBM lacks tools: ' + missing.join(', '));
    for (const project of projects) {
      await connection.call('tools/call', {name: 'search_code', arguments: {
        project, pattern: 'import', mode: 'files', max_results: 1}});
      console.log('shared CBM: ' + project + ' responds; search_code and search_graph available');
    }
  } finally { connection.close(); }
}

if (import.meta.main) {
  try {
    const [connector, ...projects] = process.argv.slice(2);
    const position = projects.indexOf('--image');
    const image = position < 0 ? null : projects.splice(position, 2)[1];
    if (!connector || position >= 0 && !image) throw new Error('Use cbm:probe CONNECTOR [PROJECT...] [--image IMAGE]');
    await probe(connector, projects, image);
  } catch (error) { console.error('CBM preflight: ' + error.message); process.exitCode = 2; }
}
