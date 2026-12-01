import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {McpClient, JoppaTransportError} from './mcp-client.mjs';
import {setTimeout as sleep} from 'node:timers/promises';

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const maxBytes = 8 * 1024 * 1024;
const clients = new Map();
process.once('beforeExit', () => { for (const client of clients.values()) client.close(); });

function toolValue(result, tool, token = '') {
  if (!object(result)) throw new Error('Joppa returned an invalid tool result');
  let structured = result.structuredContent;
  const texts = (result.content || []).filter(item => item.type === 'text').map(item => item.text);
  if (!object(structured)) {
    try { structured = texts.length === 1 ? JSON.parse(texts[0]) : null; }
    catch { structured = null; }
  }
  if (result.isError) {
    let detail = object(structured) ? structured.error : null;
    if (object(detail)) detail = detail.message || detail.code;
    if (typeof detail !== 'string') detail = texts.join(' ') || 'TOOL_ERROR';
    if (token) detail = detail.replaceAll(token, '[credential]');
    const error = new Error(`Joppa ${tool}: ${detail.replaceAll('\n', ' ').slice(0, 2000)}`);
    error.rejected = true;
    throw error;
  }
  if (!object(structured)) throw new Error(`Joppa ${tool} returned no object`);
  return structured;
}

async function responseMessage(response, id) {
  const reader = response.body?.getReader();
  const decoder = new TextDecoder('utf-8', {fatal: true});
  const stream = response.headers.get('Content-Type')?.includes('text/event-stream');
  let buffer = '', size = 0;
  try {
    while (reader) {
      const {value, done} = await reader.read();
      if (done) { buffer += decoder.decode(); break; }
      size += value.byteLength;
      if (size > maxBytes) throw new Error('Joppa response exceeds 8 MiB');
      buffer += decoder.decode(value, {stream: true});
      if (!stream) continue;
      let boundary;
      while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
        const event = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + boundary[0].length);
        const data = event.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart());
        if (!data.length) continue;
        const item = JSON.parse(data.join('\n'));
        if (object(item) && item.id === id) return item;
      }
    }
    return stream ? undefined : JSON.parse(buffer);
  } finally {
    await reader?.cancel().catch(() => {});
  }
}

// A detail read names its fields: a sparse default omits comments, files and references.
// With fields, status is a tone string, status.label is separate and an absent optional key is null.
// current_revision is not a detail key. present keeps an archived node archived.
export const DETAIL_FIELDS = Object.freeze(['revision', 'parent', 'data', 'computed', 'present', 'status', 'status.label',
  'process', 'relations', 'references', 'comments', 'files', 'remote_links', 'remote_review_required',
  'remote_links_revision', 'result']);

// A revision read keeps the native historical detail: it carries current_revision, which the selection omits.
const detailRead = args => args.address && !args.address.includes(',') && !args.history && !args.relations_of &&
  !args.in_relation && !args.fields && !args.revision;

// Only reads can restart after a lost reply. Writes use their durable request receipt.
export async function readJoppa(url, tokenFile, tool, arguments_, options = {}) {
  if (!['joppa_objects', 'joppa_tree', 'joppa_help', 'joppa_search'].includes(tool)) throw new Error('Read retry refuses mutations');
  for (let attempt = 0; ; attempt++) {
    try {
      const result = await callJoppa(url, tokenFile, tool, arguments_, options);
      return tool === 'joppa_objects' && result.document?.present === false ? {address: result.address, archived: true} : result;
    }
    catch (error) {
      if (options.signal?.aborted) throw error;
      if (tool === 'joppa_objects' && error.rejected && arguments_.address && !arguments_.address.includes(',') &&
          error.message.includes(`archived object ${arguments_.address}:`))
        return {address: arguments_.address, archived: true};
      if (error.rejected || !(error instanceof JoppaTransportError) && error.rpcError?.code !== -32000 &&
          !/^Joppa MCP HTTP (408|429|5\d\d)$/.test(error.message)) throw error;
      if (attempt === 2) { error.code = 'JOPPA_UNAVAILABLE'; throw error; }
      console.error(`JOPPA_READ_RETRY: ${tool}, attempt ${attempt + 2} of 3`);
      await sleep([2000, 5000][attempt], undefined, {signal: options.signal});
    }
  }
}

export async function callJoppa(url, tokenFile, tool, arguments_, options = {}) {
  if (tool === 'joppa_objects' && detailRead(arguments_)) {
    const args = {...arguments_, fields: DETAIL_FIELDS};
    const result = await rawCall(url, tokenFile, tool, args, options);
    return completeDetail(args, result, next => rawCall(url, tokenFile, tool, next, options));
  }
  const result = await rawCall(url, tokenFile, tool, arguments_, options);
  // A read of more addresses gives {items}; readDetails completes each item.
  if (tool === 'joppa_objects' && arguments_.address && !arguments_.address.includes(',') && !arguments_.history) {
    return completeDetail(arguments_, result, args => rawCall(url, tokenFile, tool, args, options));
  }
  return result;
}

const REPLY_TOO_LARGE = /^Joppa joppa_objects: reply exceeds 256 KB;/;

// Detail reads of 2 to 25 addresses in one call, as a Map of address to the single-read result.
// Archive entries need no object body. Missing addresses, aliases and paged comments use a single read.
// Transport, authentication and other protocol errors still fail.
export async function readDetails(url, tokenFile, arguments_, addresses, options = {}) {
  const found = new Map();
  if (addresses.length < 2) return found;
  if (addresses.length > 25) throw new Error('Joppa reads at most 25 addresses in one call');
  const args = {...arguments_, address: addresses.join(','), fields: DETAIL_FIELDS};
  let reply;
  try { reply = await rawCall(url, tokenFile, 'joppa_objects', args, options); }
  catch (error) {
    if (!error.rejected) throw error;
    if (REPLY_TOO_LARGE.test(error.message)) {
      const half = Math.ceil(addresses.length / 2);
      for (const part of [addresses.slice(0, half), addresses.slice(half)]) {
        for (const [address, value] of await readDetails(url, tokenFile, arguments_, part, options)) found.set(address, value);
      }
    }
    return found;
  }
  if (!Array.isArray(reply?.items)) return found;
  for (const address of reply.archived || []) if (addresses.includes(address)) found.set(address, {address, archived: true});
  for (const item of reply.items) {
    const address = item?.address;
    if (!object(item) || !addresses.includes(address) || item.comments?.next_cursor) continue;
    try {
      found.set(address, await completeDetail({...args, address}, item, () => {
        throw new Error('Joppa batch item needs another comment page');
      }));
    } catch {}
  }
  return found;
}

async function rawCall(url, tokenFile, tool, arguments_, {signal, mcpCommand} = {}) {
  const endpoint = new URL(url);
  const local = endpoint.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname);
  if (!(endpoint.protocol === 'https:' || local) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error('Joppa needs HTTPS or loopback HTTP without URL credentials');
  }
  if (mcpCommand !== undefined) {
    if (!Array.isArray(mcpCommand) || !mcpCommand.length ||
        mcpCommand.some(arg => typeof arg !== 'string' || !arg.trim() || arg.includes('\0'))) {
      throw new Error('Joppa mcpCommand must contain an executable and its arguments');
    }
    const key = JSON.stringify(mcpCommand);
    if (!clients.has(key)) clients.set(key, new McpClient(mcpCommand));
    const client = clients.get(key);
    try {
      return toolValue(await client.request('tools/call', {name: tool, arguments: arguments_}, {signal}), tool);
    } catch (error) {
      if (!error.rejected) { client.close(); clients.delete(key); }
      throw error;
    }
  }
  if (typeof tokenFile !== 'string') throw new Error('Joppa needs mcpCommand or a token file');
  const filename = tokenFile.startsWith('~/') ? path.join(os.homedir(), tokenFile.slice(2)) : tokenFile;
  const token = (await fs.readFile(filename, 'utf8')).trim();
  if (!token) throw new Error('Joppa token file is empty');
  const total = AbortSignal.timeout(120_000);
  let sequence = 0, session, protocol;

  async function rpc(method, params, notification = false) {
    const id = ++sequence;
    const headers = {Authorization: `Bearer ${token}`, 'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream'};
    if (session) headers['Mcp-Session-Id'] = session;
    if (protocol) headers['MCP-Protocol-Version'] = protocol;
    const payload = {jsonrpc: '2.0', method, params, ...(!notification ? {id} : {})};
    let message;
    try {
      const response = await fetch(endpoint, {method: 'POST', headers, body: JSON.stringify(payload),
        redirect: 'manual', signal: AbortSignal.any([total,
          ...(method === 'tools/call' ? [] : [AbortSignal.timeout(30_000)]), ...(signal ? [signal] : [])])});
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`Joppa MCP HTTP ${response.status}`);
      }
      session = response.headers.get('Mcp-Session-Id') || session;
      if (notification) { await response.body?.cancel(); return; }
      message = await responseMessage(response, id);
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      if (/^Joppa (MCP HTTP \d+|response exceeds 8 MiB)$/.test(error.message)) throw error;
      throw new JoppaTransportError();
    }
    if (!object(message) || message.id !== id) throw new Error('Joppa returned a different MCP response');
    if ('error' in message || !('result' in message)) {
      const error = new Error('Joppa rejected the MCP operation');
      error.rpcError = message.error;
      throw error;
    }
    return message.result;
  }

  try {
    const initialized = await rpc('initialize', {protocolVersion: '2025-03-26', capabilities: {},
      clientInfo: {name: 'crew-joppa', version: '1'}});
    if (!object(initialized)) throw new Error('Joppa returned an invalid initialization');
    protocol = initialized.protocolVersion || '2025-03-26';
    await rpc('notifications/initialized', {}, true);
    const result = await rpc('tools/call', {name: tool, arguments: arguments_});
    return toolValue(result, tool, token);
  } finally {
    if (session) {
      try {
        const response = await fetch(endpoint, {method: 'DELETE', redirect: 'manual',
          headers: {Authorization: `Bearer ${token}`, 'Mcp-Session-Id': session,
            'MCP-Protocol-Version': protocol || '2025-03-26'}, signal: AbortSignal.timeout(2000)});
        await response.body?.cancel();
      } catch {}
    }
  }
}

// Local edges arrive as relations {key: {edges: [{to, revision?}]}}. Only depends_on blocks.
// Only the system keys depends_on and related carry meaning. Flow keys are display only and stay in relations.
// Remote links of set_remote_links keep their own payload and are not read here.
const SYSTEM_RELATIONS = new Set(['depends_on', 'related']);
const relationLinks = relations => Object.entries(relations || {}).filter(([relation]) => SYSTEM_RELATIONS.has(relation))
  .flatMap(([relation, group]) => (group?.edges || []).map(edge => ({blocking: relation === 'depends_on', relation,
    revision: edge.revision ?? null, target: edge.to})));

function normalizeDetail(args, value) {
  const result = {...value};
  if (typeof result.status === 'string') result.status = {tone: result.status, label: result['status.label'] ?? null};
  delete result['status.label'];
  for (const key of ['computed', 'process', 'result', 'remote_links', 'remote_review_required', 'current_revision',
    'present', 'files', 'references', 'remote_links_revision']) {
    if (result[key] === null) delete result[key];
  }
  if (!object(result.document)) {
    if (!object(result.data) || !Number.isSafeInteger(result.revision) || result.revision < 1) {
      throw new Error('Joppa object detail is incomplete');
    }
    result.document = {revision: result.revision, parent: result.parent ?? null, present: result.present ?? true,
      data: result.data, links: relationLinks(result.relations)};
    result.current_revision ??= result.revision;
  }
  result.address ??= args.address;
  result.kind ??= result.address.split(':', 1)[0];
  result.historical ??= result.document.revision !== undefined && result.document.revision !== result.current_revision;
  result.process = {...result.process};
  result.annotations = {...result.annotations};
  result.files ??= [];
  result.references ??= [];
  result.remote_links_revision ??= 0;
  return result;
}

async function completeDetail(args, value, readPage) {
  const result = normalizeDetail(args, value);
  if (!object(result.comments)) return result;
  const comments = {}, seen = new Set(), total = result.comments.total;
  const {comments_cursor, ...firstArgs} = args;
  const first = comments_cursor ? normalizeDetail(firstArgs, await readPage(firstArgs)) : result;
  let page = first, paged = false;
  const sameObject = other => other.address === result.address && other.current_revision === result.current_revision &&
    JSON.stringify(other.document) === JSON.stringify(result.document);
  for (;;) {
    if (!sameObject(page)) throw new Error('Joppa object changed during comment read');
    if (!Array.isArray(page.comments?.items)) throw new Error('Joppa comment page is incomplete');
    for (const comment of page.comments.items) {
      if (typeof comment.id !== 'string' || Object.hasOwn(comments, comment.id)) throw new Error('Joppa comment page overlaps');
      comments[comment.id] = comment;
    }
    const cursor = page.comments.next_cursor;
    if (!cursor) break;
    if (seen.has(cursor)) throw new Error('Joppa comment pagination did not advance');
    seen.add(cursor);
    // A cursor reply can hold only the comment page. Its object fields, when present, must match.
    const next = await readPage({...args, comments_cursor: cursor});
    page = object(next) && Object.keys(next).every(key => key === 'comments') ? {...result, comments: next.comments}
      : normalizeDetail(args, next);
    paged = true;
  }
  if (Number.isInteger(total) && Object.keys(comments).length !== total) throw new Error('Joppa comment list is incomplete');
  if (paged) {
    const check = normalizeDetail(firstArgs, await readPage(firstArgs));
    if (!sameObject(check) || JSON.stringify(check.comments) !== JSON.stringify(first.comments)) {
      throw new Error('Joppa comments changed during read');
    }
  }
  result.annotations.comments = comments;
  delete result.comments;
  return result;
}
