import fs from 'node:fs';
import {activeParents, changedStop, guardParents} from './ac-stop.mjs';
import {addAcStops, stopFields} from '../lane-launcher/ac-stop.mjs';
import path from 'node:path';
import {digest, read, require, write} from './common.mjs';
import {objectRead} from './context-reads.mjs';
import * as claims from './planning-claims.mjs';
import {readAssignment} from './flow-context.mjs';
import {members} from './flow-batch-api.mjs';
import {savedRevision} from './publication.mjs';

export async function fail(api, config, target, reason, {refused = null, retry = true} = {}) {
  const held = await claims.currentOwned(api, config.workspace, target), resultFile = path.join(target, 'result.json');
  if (!Object.keys(held).length) {
    let prior;
    try { prior = read(resultFile); } catch { prior = {}; }
    if (!prior || typeof prior !== 'object' || Array.isArray(prior)) prior = {};
    const value = {...prior, status: prior.status ?? 'blocked', reason: prior.reason ?? reason,
      claim_released: true, needs_recovery: false, release_pending: false, acceptance_verified: false};
    if (refused) {
      const item = members(readAssignment(target, config)).find(item => item.address === refused);
      require(item, 'claim refusal lacks its selected object');
      Object.assign(value, {reason_code: 'CLAIM_REFUSED', claim_refused: refused,
        selected_revision: item.current_revision, item_revisions: {[refused]: item.current_revision}});
    }
    write(resultFile, value);
    return;
  }
  if (fs.existsSync(path.join(target, 'parent-hold.json'))) {
    const prior = fs.existsSync(resultFile) ? read(resultFile) : {};
    write(resultFile, {...prior, status: 'blocked', reason: prior.reason ?? reason,
      claim_released: false, needs_recovery: true, acceptance_verified: false});
    return;
  }
  const batch = [], stops = [], guards = new Map();
  for (const [address, value] of Object.entries(held)) {
    const policy = config.failure_escalation ?? {};
    let selected = value;
    if (policy.counter) {
      selected = await objectRead(api, config.workspace, address,
        {fields: ['revision', 'present', 'parent', 'blocked', 'data.assignee', 'data.tags', 'data.' + policy.counter]});
      require(claims.assigneeOf(selected) === claims.assigneeOf(value), 'The failure counter holder changed before release');
    }
    const command = claims.saveCommand(selected, null, 'Release the failed configured workflow claim.');
    const paused = policy.counter && selected.kind === 'task' &&
      (selected.blocked || !await activeParents(api, config, [selected], guards, held));
    if (policy.counter && !paused) {
      const previous = selected.document.data[policy.counter] ?? 0;
      require(Number.isSafeInteger(previous) && previous >= 0, 'The failure counter must be a nonnegative integer');
      const count = previous + 1;
      command.data[policy.counter] = count;
      if (count >= policy.after && selected.kind === 'task') {
        stops.push({task: selected, tag: policy.tag,
          condition: 'Workflow limit reached (' + policy.counter + ' ' + count + '/' + policy.after + ').',
          recovery: 'Verify the failed step in the saved run. Resume after that check passes.'});
      } else if (count >= policy.after) command.data.tags = [...new Set([...(selected.document.data.tags ?? []), policy.tag])];
      command.reason = Array.from(reason + ` Failure count: ${count}/${policy.after}.` +
        (count >= policy.after ? ` Resolve the cause before removing ${policy.tag}.` : '')).slice(0, 1000).join('');
    }
    batch.push({command});
    if (!paused && config.failure_notes !== false) batch.push({command: claims.note(address,
      {id: 'flow-' + claims.runId(target).slice(0, 40), text: Array.from(reason).slice(0, 1000).join('')})});
  }
  const commands = batch.map(row => row.command);
  await addAcStops(commands, stops, claims.runId(target), async address => {
    const parent = await objectRead(api, config.workspace, address, {fields: stopFields});
    if (Object.hasOwn(held, address)) {
      require(claims.assigneeOf(parent) === claims.assigneeOf(held[address]), 'The parent holder changed before release');
      // The batch already releases this exact parent at its read revision.
      return {...parent, document: {...parent.document, data: {...parent.document.data, assignee: null}}};
    }
    return parent;
  });
  batch.push(...commands.slice(batch.length).map(command => ({command})));
  guardParents(batch, guards);
  require(batch.length <= 100, 'failed release exceeds the native operation limit');
  const args = {workspace: config.workspace, operations: batch,
    request_id: 'crew-release-' + claims.runId(target).slice(0, 40) + '-' + digest(batch).slice(0, 32)};
  const record = {tool: 'joppa_batch', arguments: args, server: config.url};
  let result;
  try { result = await api.call('joppa_batch', args); }
  catch (error) {
    const failed = {...record, status: error.rejected ? 'rejected' : 'uncertain', error: error.message};
    write(path.join(target, 'release.json'), failed);
    if (!retry || !await changedStop(api, config, batch, error)) throw error;
    write(path.join(target, 'release-' + args.request_id + '.json'), failed);
    return fail(api, config, target, reason, {refused, retry: false});
  }
  write(path.join(target, 'release.json'), {...record, status: 'confirmed', result});
  require((result.results ?? []).length === batch.length, 'release response is incomplete');
  require(!Object.keys(await claims.currentOwned(api, config.workspace, target)).length, "Joppa still shows this run's claim after release");
  const revisions = Object.fromEntries(batch.flatMap(({command}, index) =>
    command.op === 'save_object' && Object.hasOwn(held, claims.addressOf(command))
      ? [[claims.addressOf(command), savedRevision(result, command, index)]] : []));
  write(resultFile, {status: 'blocked', reason, claim_released: true, needs_recovery: false,
    selected_revision: Object.values(revisions)[0], item_revisions: revisions, acceptance_verified: false, reason_code: 'FLOW_FAILED'});
}
