// Session failures never prove that a particular mutation was refused.
import {joppaRpcError} from './joppa-errors.mjs';

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export function acceptMcpChunk(client, child, chunk, transportError) {
  if (client.child !== child) return;
  client.bufferBytes += chunk.byteLength;
  if (client.bufferBytes > client.limit) {
    client._failAll(new Error('Joppa response exceeds 8 MiB'));
    return;
  }
  client.buffer += client.decoder.write(chunk);
  let newline;
  while ((newline = client.buffer.indexOf('\n')) !== -1) {
    const raw = client.buffer.slice(0, newline).replace(/\r$/, '');
    client.buffer = client.buffer.slice(newline + 1);
    client.bufferBytes = Buffer.byteLength(client.buffer, 'utf8');
    if (!raw.trim()) continue;
    let message;
    try { message = JSON.parse(raw); }
    catch { client._failAll(transportError()); return; }
    if (!object(message)) {
      client._failAll(new Error('Joppa returned a different MCP response'));
      return;
    }
    if (!('jsonrpc' in message) && !('id' in message) && !('result' in message) &&
        !('method' in message) && typeof message.error === 'string') {
      const error = new Error('Joppa MCP connector refused startup before JSON-RPC');
      error.code = 'JOPPA_MCP_STARTUP_FAILED';
      client._failAll(error);
      return;
    }
    if (message.jsonrpc === '2.0' && message.id === null && !('method' in message) &&
        !('result' in message) && object(message.error) && Number.isInteger(message.error.code) &&
        typeof message.error.message === 'string') {
      const error = joppaRpcError(message.error);
      delete error.rejected;
      client._failAll(error);
      return;
    }
    if ('method' in message && !('id' in message)) continue;
    if ('method' in message && 'id' in message) {
      const reply = message.method === 'ping'
        ? {jsonrpc: '2.0', id: message.id, result: {}}
        : {jsonrpc: '2.0', id: message.id, error: {code: -32601, message: 'Method not found'}};
      try { child.stdin.write(JSON.stringify(reply) + '\n'); } catch {}
      continue;
    }
    const entry = client.pending.get(message.id);
    if (!entry || message.jsonrpc !== '2.0') {
      client._failAll(new Error('Joppa returned a different MCP response'));
      return;
    }
    client.pending.delete(message.id);
    clearTimeout(entry.timer);
    if (entry.signal && entry.onAbort) entry.signal.removeEventListener('abort', entry.onAbort);
    client._syncRef();
    if ('error' in message || !('result' in message)) entry.reject(joppaRpcError(message.error));
    else entry.resolve(message.result);
  }
}
