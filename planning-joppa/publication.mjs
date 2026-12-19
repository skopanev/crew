import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {require, write} from './common.mjs';
import {Rejected} from './mcp.mjs';

export async function mutate(api, target, name, arguments_, {retainClaim = false, rejected = null} = {}) {
  if (rejected) require(rejected.status === 'rejected' && rejected.tool === name &&
    JSON.stringify(rejected) === JSON.stringify(JSON.parse(fs.readFileSync(target, 'utf8'))), 'The refused request changed');
  else require(!fs.existsSync(target), `mutation already attempted: inspect ${path.basename(target)}; no automatic retry`);
  const args = {...structuredClone(arguments_), request_id: 'crew-planning-' + randomUUID()};
  const record = {tool: name, arguments: args, status: 'pending', server: api.url ?? null,
    ...(retainClaim ? {retain_claim: true} : {})};
  // Reserve the receipt before the first send. Concurrent callers cannot send another mutation.
  fs.mkdirSync(path.dirname(target), {recursive: true});
  if (rejected) {
    fs.writeFileSync(target + '.rejected', JSON.stringify(rejected), {flag: 'wx', mode: 0o600});
    write(target, record);
  } else fs.writeFileSync(target, JSON.stringify(record, null, 2) + '\n', {flag: 'wx', mode: 0o600});
  let result;
  try { result = await api.call(name, args); }
  catch (error) {
    write(target, {...record, status: error instanceof Rejected || error.rejected ? 'rejected' : 'uncertain', error: error.message});
    throw error;
  }
  write(target, {...record, status: 'confirmed', result});
  return result;
}

export function savedRevision(result, command, index = 0) {
  return (result.results ?? [result])[index].object?.revision ?? command.revision + 1;
}
