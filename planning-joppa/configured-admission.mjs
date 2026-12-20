// Operator modules decide eligibility. The supplied reader permits workspace reads only.
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
import {candidateRefused} from '../lane-launcher/joppa-errors.mjs';
import {api} from '../lane-launcher/joppa.mjs';
import {dependencySelection} from './dependency-selection.mjs';
import {normalizeSlots} from './slots.mjs';

const need = (ok, message) => { if (!ok) throw new Error('Configured admission: ' + message); };
const tools = new Set(['joppa_objects', 'joppa_tree', 'joppa_search', 'joppa_help']);
const readers = new WeakMap();
function scopedReader(read, workspace) {
  if (!readers.has(read)) readers.set(read, new Map());
  const scopes = readers.get(read);
  if (!scopes.has(workspace)) scopes.set(workspace, (tool, args = {}) => {
    need(tools.has(tool), 'reader does not permit ' + tool);
    return read(tool, {...args, workspace});
  });
  return scopes.get(workspace);
}

export function admissionSettings(config) {
  const file = config.admission_module;
  if (file === undefined) return;
  need(typeof file === 'string' && path.isAbsolute(file) && fs.statSync(file, {throwIfNoEntry: false})?.isFile(),
    'admission_module must name an existing absolute module file');
  need(!/[?#%]/.test(file), 'admission_module path must not contain ?, # or %');
  return file;
}

export async function admissionAllowed(row, profile, read, detail = {}) {
  if (profile.urgent_tag !== undefined) profile = {...profile, urgent:
    (row.document?.data?.tags ?? row['data.tags'] ?? row.data?.tags ?? []).includes(profile.urgent_tag)};
  const file = admissionSettings(profile);
  if (!file) return true;
  // A long process caches each import. The content digest gives changed bytes a new module.
  const digest = () => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const sha256 = digest();
  const {admission} = await import(file + '?sha256=' + sha256);
  need(digest() === sha256, 'admission_module changed during import');
  need(typeof admission === 'function', 'module must export admission');
  const readonly = scopedReader(read, profile.workspace);
  let decision;
  try { decision = await admission(structuredClone(row), structuredClone(profile), readonly); }
  catch (error) {
    if (!candidateRefused(error)) throw error;
    decision = {allowed: false, reason_code: error.code};
  }
  need(digest() === sha256, 'admission_module changed during decision');
  if (typeof decision === 'boolean') return decision;
  need(decision && typeof decision === 'object' && !Array.isArray(decision) &&
    Object.keys(decision).every(key => ['allowed', 'reason_code', 'reason_current', 'reason_limit'].includes(key)) &&
    typeof decision.allowed === 'boolean' && (decision.reason_code === undefined ||
      typeof decision.reason_code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(decision.reason_code)),
    'admission must return a boolean or {allowed, reason_code, reason_current?, reason_limit?}');
  need(decision.reason_current === undefined && decision.reason_limit === undefined ||
    [decision.reason_current, decision.reason_limit].every(value => Number.isSafeInteger(value) && value >= 0),
    'admission reason_current and reason_limit must be nonnegative integer counts');
  detail.reasonCode = decision.reason_code;
  if (decision.reason_limit !== undefined) detail.threshold = {current: decision.reason_current, limit: decision.reason_limit};
  return decision.allowed;
}

function reader(config, tokenFile, signal) {
  const service = {joppa: {url: config.url, mcpCommand: config.mcp_command}};
  return (tool, args) => api(service, {tokenFile}, tool, {...args, workspace: config.workspace}, {signal});
}

export async function admissionForItem(config, tokenFile, address, index = 0, signal, revision) {
  config = normalizeSlots(config);
  if (config.inputs) {
    need(Number.isSafeInteger(index) && index >= 0 && index < config.inputs.length, 'invalid input index');
    config = {...config, ...config.inputs[index], inputs: undefined, input: index};
  }
  if (!admissionSettings(config)) return true;
  const read = reader(config, tokenFile, signal);
  const item = await read('joppa_objects', {address});
  need(item?.address === address && item.historical === false && item.document?.present === true &&
    Number.isSafeInteger(item.current_revision), 'selected object is not current');
  if (revision !== undefined && item.current_revision !== revision) return false;
  return admissionAllowed({...item, address, revision: item.current_revision, kind: item.kind,
    parent: item.document.parent, title: item.document.data?.title || address}, config, read);
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  try {
    const {config, rows, full = false} = JSON.parse(fs.readFileSync(0, 'utf8'));
    const read = reader(config, config.token_file), admitted = [];
    const dependencies = config.wait_for_dependencies ? dependencySelection(read, config) : null;
    for (const row of rows) {
      if (dependencies && !await dependencies(row.address)) continue;
      if (full ? await admissionForItem(config, config.token_file, row.address) : await admissionAllowed(row, config, read)) {
        admitted.push(row.address);
      }
    }
    process.stdout.write(JSON.stringify(admitted));
  } catch (error) { console.error('Configured admission: ' + error.message); process.exitCode = 1; }
}
