import fs from 'node:fs';
import {require} from './common.mjs';

function parseContainer(message, start) {
  let depth = 0, quoted = false, escaped = false;
  for (let index = start; index < message.length; index++) {
    const character = message[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') quoted = false;
    } else if (character === '"') quoted = true;
    else if (character === '{' || character === '[') depth++;
    else if (character === '}' || character === ']') {
      depth--;
      if (!depth) return {result: JSON.parse(message.slice(start, index + 1)), end: index + 1};
    }
  }
  throw new SyntaxError('Agent response contains an incomplete JSON container');
}

function trailingObject(message, starts) {
  for (const start of [...starts].reverse()) {
    let value;
    try { value = parseContainer(message, start); } catch { continue; }
    if (!value.result || typeof value.result !== 'object' || Array.isArray(value.result) || value.end !== message.length) continue;
    const prefix = message.slice(0, start).replace(/\$\{[A-Za-z_][A-Za-z0-9_]*\}/g, '')
      .replace(/`\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}`/g, (match, name) => ['true', 'false', 'null'].includes(name) ? match : '');
    if (!/[{}\[\]]/.test(prefix)) return value;
  }
  return null;
}

export function finalResponse(events, harness) {
  let message;
  if (harness === 'codex') {
    const messages = events.filter(event => event.type === 'item.completed' && event.item?.type === 'agent_message');
    require(messages.length > 0, 'no completed Codex response');
    message = messages.at(-1).item.text ?? '';
  } else if (harness === 'claude-code') {
    const results = events.filter(event => event.type === 'result');
    require(results.length > 0 && !results.at(-1).is_error, 'no successful Claude result');
    message = results.at(-1).result ?? '';
    if (message && typeof message === 'object' && !Array.isArray(message)) message = message.output ?? '';
  } else if (harness === 'agy') {
    const results = events.filter(event => event.event === 'result').map(event => event.result ?? {});
    require(results.length > 0 && results.at(-1).status === 'SUCCESS', 'no successful Gemini result');
    message = results.at(-1).response ?? '';
  } else if (harness === 'opencode') {
    require(!events.some(event => event.type === 'error'), 'OpenCode reported an error');
    const parts = events.filter(event => event.type === 'text').map(event => event.part ?? {});
    require(parts.length > 0, 'no OpenCode assistant text');
    const key = parts.at(-1).messageID;
    message = key ? parts.filter(part => part.messageID === key).map(part => part.text ?? '').join('') : parts.at(-1).text ?? '';
  } else throw new Error('unsupported planning harness: ' + harness);
  require(typeof message === 'string' && Boolean(message.trim()), 'empty assistant delivery; emit final JSON after tool reads');
  message = message.trim();
  if (message.startsWith('```json\n') && message.endsWith('```')) message = message.slice(8, -3).trim();
  const tokens = [...message.matchAll(/\$\{[A-Za-z_][A-Za-z0-9_]*\}|[{}\[\]]/g)];
  const starts = tokens.filter(token => ['{', '['].includes(token[0])).map(token => token.index);
  require(starts.length > 0, 'agent response contains no JSON object');
  const start = Math.min(...starts);
  require(!tokens.some(token => ['}', ']'].includes(token[0]) && token.index < start), 'agent response contains a broken JSON container');
  let value;
  try { value = parseContainer(message, start); }
  catch (error) { value = trailingObject(message, starts); if (!value) throw error; }
  require(!tokens.some(token => ['{', '}', '[', ']'].includes(token[0]) && token.index >= value.end),
    'agent response contains more than one JSON result; put all fields inside one root JSON object');
  require(value.result !== null && typeof value.result === 'object' && !Array.isArray(value.result), 'agent response must be one JSON object');
  return value.result;
}

export function bodyResult(env = process.env) {
  require(env.MEDULLA_BODY_RC === '0', 'agent did not complete successfully');
  const events = [];
  for (let line of fs.readFileSync(env.MEDULLA_ATTEMPT_LOG, 'utf8').split(/\r?\n/)) {
    if (line.startsWith('[out] ')) line = line.slice(6);
    try {
      const event = JSON.parse(line);
      if (event !== null && typeof event === 'object' && !Array.isArray(event)) events.push(event);
    } catch {}
  }
  return [finalResponse(events, env.MEDULLA_HARNESS), events];
}
