import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {digest, read, require, signal, write} from './common.mjs';
import {loadContract} from './contracts.mjs';
import {bodyResult} from './responses.mjs';
import {Joppa} from './mcp.mjs';
import {configuration} from './flow-config.mjs';
import * as context from './flow-context.mjs';
import * as batch from './flow-batch-api.mjs';
import * as claims from './planning-claims.mjs';
import * as publication from './flow-publication.mjs';
import {emit} from './flow-signals.mjs';

export {emit};
export function artifacts() {
  const target = path.join(process.env.MEDULLA_RUN_DIR, 'artifacts');
  fs.mkdirSync(target, {recursive: true});
  return target;
}

export function settings() {
  const config = configuration(process.env.PLANNING_JOPPA_CONFIG);
  require(digest(config) === process.env.PLANNING_JOPPA_CONFIG_DIGEST, 'flow config changed during the run');
  return config;
}

export const client = config => new Joppa(config.url, config.token_file, config.mcp_command);

export function releaseSettings() {
  const snapshot = process.env.PLANNING_JOPPA_CONFIG_SNAPSHOT;
  if (!snapshot) return settings();
  const config = read(snapshot);
  require(digest(config) === process.env.PLANNING_JOPPA_CONFIG_DIGEST, 'flow release config digest differs');
  return config;
}

export async function prepare() {
  const inline = process.env.FLOW_ASSIGNMENT_INLINE ?? 'true';
  require(['true', 'false'].includes(inline), 'FLOW_ASSIGNMENT_INLINE must be true or false');
  const target = artifacts(), config = settings(), api = client(config);
  const assignment = await context.load(api, config, process.env.PLANNING_JOPPA_ITEM), selected = assignment.selected;
  write(path.join(target, 'run-subject.json'), {selected: {address: selected.address,
    current_revision: selected.current_revision, document: {data: {title: selected.document.data.title ?? null}}}});
  if (assignment.skip_reason) {
    if (config.slot) assignment.slot = config.slot;
    context.writeAssignment(target, config, assignment);
    write(path.join(target, 'result.json'), {status: 'skipped', reason_code: 'ADMISSION_SKIP', reason: assignment.skip_reason,
      selected_revision: selected.current_revision});
    signal('SKIPPED', assignment.skip_reason);
    return;
  }
  const contracts = {};
  for (const role of Object.keys(config.context?.roles ?? {})) {
    require(/^[A-Za-z_][A-Za-z0-9_]*$/.test(role), 'invalid context role key');
    contracts[role] = await loadContract(role, config.workspace);
  }
  context.writeAssignment(target, config, assignment); context.writeSnapshot(target, config, assignment);
  const items = batch.members(assignment), grouping = batch.settings(config), urgentParents = new Set(assignment.urgent_parents ?? []);
  require(!grouping || assignment.continuation || batch.ready(grouping, items, config.urgent_tag, urgentParents), 'batch waits for its configured minimum, age or idle producer');
  const claim = await claims.acquire(api, config, target, items);
  if (config.related) {
    assignment.context = await context.relatedContext(api, config, selected, assignment.schema);
    context.writeSnapshot(target, config, assignment);
  }
  if (await context.verify(api, config, assignment, claim)) context.writeSnapshot(target, config, assignment);
  assignment.claim_revision = claims.claimedRevisions(claim)[selected.address];
  assignment.claim_revisions = claims.claimedRevisions(claim);
  context.writeAssignment(target, config, assignment);
  for (const [role, contract] of Object.entries(contracts)) emit(role + '_contract', contract.content);
  if (context.savesContextFiles(config)) write(path.join(target, 'contracts.json'), contracts);
  if (inline === 'true') emit('assignment', assignment);
  if (grouping?.manual_start_file && !assignment.continuation) require(batch.ready(grouping, items, config.urgent_tag, urgentParents, {consume: true}),
    'manual batch request is no longer present');
  signal('PREPARED', 'Selected object, configured context and execution claim are ready');
}

export function capture(name) {
  require(/^[A-Za-z_][A-Za-z0-9_-]*$/.test(name), 'invalid capture name');
  const reserved = ['input', 'claim', 'publication', 'release', 'result', 'contracts', 'joppa-snapshot'];
  require(!reserved.includes(name) && name + '.json' !== settings().publication.file, 'reserved capture name');
  const [result] = bodyResult();
  require(result !== null && typeof result === 'object' && !Array.isArray(result), 'agent response must be a JSON object');
  write(path.join(artifacts(), name + '.json'), result); emit(name.replaceAll('-', '_'), result);
  signal('CAPTURED', 'Agent response captured: ' + name);
}

export async function failure(error = null) {
  const target = artifacts(), config = releaseSettings(), detail = path.join(target, 'failure.txt');
  const refused = error instanceof claims.ClaimRefused ? error.address : null;
  const reason = error?.message || (error ? String(error) : '') || (fs.existsSync(detail) ? fs.readFileSync(detail, 'utf8').trim() : '') ||
    process.env.MEDULLA_LAST_MESSAGE || 'Configured workflow stopped before publication';
  await publication.fail(client(config), config, target, reason, {refused});
  signal('BLOCKED', reason);
}

export async function main(command = process.argv[2]) {
  if (command === 'prepare' && !['true', 'false'].includes(process.env.FLOW_ASSIGNMENT_INLINE ?? 'true')) {
    console.error('planning-joppa/flow/prepare: FLOW_ASSIGNMENT_INLINE must be true or false'); return 1;
  }
  try {
    if (command === 'prepare') await prepare();
    else if (command === 'capture') capture(process.argv[3]);
    else if (command === 'publish') {
      const config = settings();
      await publication.publish(client(config), config, artifacts());
      const result = read(path.join(artifacts(), 'result.json'));
      signal(result.status === 'published' ? 'READY' : 'BLOCKED', result.reason || 'Configured workflow output published');
    } else if (command === 'verify') {
      const config = settings(), assignment = context.readAssignment(artifacts(), config);
      if (await context.verify(client(config), config, assignment, read(path.join(artifacts(), 'claim.json')))) {
        context.writeAssignment(artifacts(), config, assignment); context.writeSnapshot(artifacts(), config, assignment);
      }
      signal('VERIFIED', 'Claimed inputs remain current');
    } else if (command === 'fail') await failure();
    else if (command === 'prepare_critic') {
      const {prepareCritic} = await import('./critic-tools.mjs'); await prepareCritic();
    } else throw new Error('unknown configured flow stage: ' + command);
    return 0;
  } catch (error) {
    console.error('planning-joppa/flow/' + command + ': ' + error.message);
    if (!['fail', 'capture'].includes(command)) {
      try { await failure(error); }
      catch (release) {
        write(path.join(artifacts(), 'result.json'), {status: 'blocked', reason: error.message,
          release_error: release.message, needs_recovery: true, acceptance_verified: false});
        console.error('flow claim needs recovery: ' + release.message);
      }
    }
    return 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) process.exitCode = await main();
