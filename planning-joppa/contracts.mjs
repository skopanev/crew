import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {read, require, text} from './common.mjs';

export const config = () => read(process.env.LANE_MEMORY_CONFIG);
export const fields = mode => config()[mode].fields ?? [];

export async function memory(mode, role, project, query = null, processName = null) {
  require(['session', 'stop', 'query'].includes(mode), 'unknown memory mode: ' + mode);
  const settings = config(), block = settings[mode];
  require(block && block.kind, 'config ' + mode + ' is missing');
  const env = {...process.env, LANE_MEMORY_PROJECT: project};
  delete env.LANE_MEMORY_ROLE; delete env.LANE_MEMORY_PROCESS;
  if (role) { env.LANE_MEMORY_ROLE = role; env.LANE_MEMORY_PROCESS = processName || role; }
  const filter = {...block.filter};
  for (const [key, name] of Object.entries(block.filter_env ?? settings.filter_env ?? {})) {
    text(env[name], 'filter variable ' + name); filter[key] = env[name];
  }
  const body = {kind: block.kind, filter};
  for (const name of ['workspace', 'root']) if (Object.hasOwn(settings, name)) body[name] = text(settings[name], 'config ' + name);
  if (mode === 'stop') body.fields = [text(block.field, 'stop field')];
  else if (block.fields) body.fields = block.fields;
  if (block.max_chars) body.max_chars = block.max_chars;
  if (mode === 'query') {
    text(query, 'query');
    require(block.limit !== undefined, 'config query.limit is missing');
    body.query = Array.from(query).slice(0, 2000).join(''); body.limit = block.limit;
  }
  const token = fs.readFileSync(settings.token_file, 'utf8').split(/\r?\n/, 1)[0];
  require(/^jpr_[0-9a-f]{64}$/.test(token), 'token_file does not hold one Joppa read key');
  const response = await fetch(settings.url, {method: 'POST', redirect: 'manual',
    headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + token}, body: JSON.stringify(body),
    signal: AbortSignal.timeout(Number(process.env.LANE_MEMORY_TIMEOUT ?? 30) * 1000)});
  if (!response.ok) { await response.body?.cancel(); throw new Error('Memory HTTP ' + response.status); }
  const reply = await response.json();
  require(Array.isArray(reply.items), `Joppa ${mode} reply has no items`);
  return reply;
}

export function render(reply, mode) {
  const show = value => typeof value === 'string' ? value : Array.isArray(value)
    ? value.map(item => typeof item === 'string' ? item : JSON.stringify(item)).join(', ') : JSON.stringify(value);
  return reply.items.map(item => ['## ' + (item.title ?? item.address), ...(item.body ? [item.body] : []),
    ...fields(mode).filter(key => !['title', 'body', 'address', 'kind', 'revision'].includes(key) && item[key] != null)
      .map(key => key + ': ' + show(item[key]))].join('\n')).join('\n\n') + '\n';
}

export async function loadContract(role, project) {
  const settings = config(), binding = settings.roles?.[role];
  const typed = binding && typeof binding === 'object' && !Array.isArray(binding);
  const name = typed ? binding.role : binding, processName = typed ? binding.process : name, kind = typed ? binding.kind : null;
  require(typeof name === 'string' && name && typeof processName === 'string' && processName, `config.context.roles.${role} is missing role or process`);
  require(!typed || Object.keys(binding).every(key => ['role', 'process', 'kind'].includes(key)), 'unknown role binding key');
  require(kind == null || typeof kind === 'string' && kind, 'role binding kind must be a nonempty string');
  require(kind == null || Object.values(settings.session.filter_env ?? settings.filter_env ?? {}).includes('LANE_MEMORY_PROCESS'),
    'a typed role binding requires a process filter in session.filter_env');
  const reply = await memory('session', name, project, null, processName);
  require(reply.items.length > 0, 'Joppa contract empty: ' + name);
  require(kind == null || reply.items.some(item => item.kind === kind), `Joppa process contract missing: ${processName}; common rules alone are insufficient`);
  const content = text(render(reply, 'session'), `Joppa ${name} content`), shown = ['body', ...fields('session').filter(key =>
    !['title', 'address', 'kind', 'revision'].includes(key))];
  const ids = reply.items.map(item => {
    require(typeof item.address === 'string' && Number.isSafeInteger(item.revision), `Joppa contract item without address or revision: ${name}`);
    require(shown.some(key => item[key] != null && item[key] !== '' && (typeof item[key] !== 'object' || Object.keys(item[key]).length)),
      'Joppa contract item without text: ' + item.address);
    return item.address + '@' + item.revision;
  });
  return {role: name, content, record_ids: ids, bundle_digest: createHash('sha256').update(content).digest('hex')};
}

export async function loadKnowledge(project, query) {
  const reply = await memory('query', null, project, query);
  return [reply, reply.items.length ? render(reply, 'query') : ''];
}
