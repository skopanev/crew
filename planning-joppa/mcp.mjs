import {setTimeout as sleep} from 'node:timers/promises';
import {DETAIL_FIELDS, completeDetail, requestJoppa} from '../lane-launcher/joppa-api.mjs';
import {joppaBudgetSignal} from '../lane-launcher/joppa-budget.mjs';
import {JoppaTransportError} from '../lane-launcher/mcp-client.mjs';

export {Reader} from './reader.mjs';
export {serve} from './reader-server.mjs';

export {DETAIL_FIELDS};
export const READ_TOOLS = new Set(['joppa_search', 'joppa_tree', 'joppa_objects', 'joppa_help']);
export class MCPError extends Error {}
export class Rejected extends MCPError {}
export class Maintenance extends MCPError {}
export class RPCError extends MCPError {
  constructor(message, error) {
    super(`${message} (code ${error?.code ?? 'unknown'})`);
    this.rpc_error = error ?? {};
  }
}

export const isMaintenance = error => error?.code === -32000 &&
  String(error.message ?? '').trim() === 'Maintenance. Try in 30 seconds.';

export function transientReadError(error) {
  if (error instanceof Rejected || error instanceof Maintenance) return false;
  return error instanceof JoppaTransportError || error instanceof RPCError && [-32603, -32001].includes(error.rpc_error.code) ||
    ['Joppa MCP transport failed', 'Joppa MCP command disconnected', 'Joppa MCP command timed out',
      'Joppa MCP command returned invalid JSON'].includes(error.message) || /^Joppa MCP HTTP (408|429|5\d\d)$/.test(error.message);
}

export class Joppa {
  constructor(url, tokenFile = null, mcpCommand = null, {signal} = {}) {
    const endpoint = new URL(url);
    const local = endpoint.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname);
    if (!(endpoint.protocol === 'https:' || local) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
      throw new MCPError('Joppa needs HTTPS or loopback HTTP, without URL credentials');
    }
    this.url = url;
    this.tokenFile = tokenFile;
    this.mcpCommand = mcpCommand;
    this.signal = signal;
  }

  async rpc(method, params = {}) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await requestJoppa(this.url, this.tokenFile, params.name, params.arguments ?? params, {
          method, signal: this.signal, ...(this.mcpCommand !== null ? {mcpCommand: this.mcpCommand} : {}),
        });
      } catch (error) {
        const maintenance = error.maintenance || isMaintenance(error.rpcError);
        if (maintenance && method === 'tools/call' && attempt < 3) {
          console.error('Joppa is in maintenance; the same request is sent again in 30 s');
          await sleep(30_000, undefined, {signal: joppaBudgetSignal(this.signal)});
          continue;
        }
        if (maintenance) throw new Maintenance(error.message);
        if (error.rejected && !error.rpcError) {
          const rejected = new Rejected(error.message);
          Object.assign(rejected, {rejected: true, tool: error.tool, toolError: error.toolError});
          throw rejected;
        }
        if (error.rpcError) throw new RPCError('Joppa rejected the MCP operation', error.rpcError);
        throw error;
      }
    }
  }

  async retry(name, send) {
    for (let attempt = 0; ; attempt++) {
      try { return await send(); }
      catch (error) {
        if (!transientReadError(error) || attempt === 2) throw error;
        console.error(`JOPPA_MCP_RETRY: ${name}, attempt ${attempt + 2} of 3; ${error.message}`);
        await sleep([2000, 5000][attempt], undefined, {signal: joppaBudgetSignal(this.signal)});
      }
    }
  }

  async tools() {
    const result = await this.retry('tools/list', () => this.rpc('tools/list'));
    return result.tools ?? [];
  }

  async rawCall(name, arguments_) {
    const args = structuredClone(arguments_);
    const send = () => this.rpc('tools/call', {name, arguments: args});
    const replay = name === 'joppa_batch' && typeof args.request_id === 'string' && Boolean(args.request_id.trim());
    return READ_TOOLS.has(name) || replay ? this.retry(name, send) : send();
  }

  async call(name, arguments_) {
    const args = {...arguments_};
    const detail = name === 'joppa_objects' && typeof args.address === 'string' && !args.address.includes(',') &&
      !args.history && !args.relations_of && !args.in_relation && !args.fields && !args.revision;
    if (detail) args.fields = [...DETAIL_FIELDS];
    const result = await this.rawCall(name, args);
    if (name === 'joppa_objects' && args.address && !args.address.includes(',') && !args.history) {
      return completeDetail(args, result, next => this.rawCall(name, next));
    }
    return result;
  }
}
