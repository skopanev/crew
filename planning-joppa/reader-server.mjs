import {createInterface} from 'node:readline';
import {jsonText} from './common.mjs';

export async function serve(reader, input = process.stdin, output = process.stdout) {
  let structuredTools;
  const send = response => output.write(JSON.stringify(response) + '\n');
  for await (const line of createInterface({input, crlfDelay: Infinity})) {
    let request;
    try { request = JSON.parse(line); }
    catch { send({jsonrpc: '2.0', id: null, error: {code: -32700, message: 'Invalid JSON'}}); continue; }
    if (!request || typeof request !== 'object' || Array.isArray(request)) {
      send({jsonrpc: '2.0', id: null, error: {code: -32600, message: 'Request must be an object'}});
      continue;
    }
    if (!Object.hasOwn(request, 'id')) continue;
    const response = {jsonrpc: '2.0', id: request.id}, method = request.method, params = request.params ?? {};
    try {
      if (!params || typeof params !== 'object' || Array.isArray(params)) throw new Error('Request params must be an object');
      let result;
      if (method === 'initialize') result = {protocolVersion: params.protocolVersion ?? '2025-03-26',
        capabilities: {tools: {}}, serverInfo: {name: 'crew-joppa-reader', version: '1'}};
      else if (method === 'ping') result = {};
      else if (method === 'tools/list') {
        const tools = await reader.tools();
        structuredTools = new Set(tools.filter(tool => tool.outputSchema !== undefined).map(tool => tool.name));
        result = {tools};
      } else if (method === 'tools/call') {
        if (!structuredTools) structuredTools = new Set((await reader.tools()).filter(tool => tool.outputSchema !== undefined).map(tool => tool.name));
        const value = await reader.call(params.name, params.arguments ?? {});
        result = {content: [{type: 'text', text: jsonText(value)}]};
        if (structuredTools.has(params.name)) result.structuredContent = value;
      } else throw new Error('The planning reader does not support this method');
      response.result = result;
    } catch (error) {
      if (method === 'tools/call') response.result = {isError: true, content: [{type: 'text', text: error.message}]};
      else response.error = {code: -32601, message: error.message};
    }
    send(response);
  }
}
