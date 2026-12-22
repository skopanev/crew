// Bind the stopped candidate to one direct admission and one pending repair.
import fs from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual as same} from 'node:util';
import {bytes, need, sha} from './host-pressure.mjs';
import {checkedNote, confirmed, digest, saved, tokenId} from './tester-receipt.mjs';
import {repairEvidence} from './repair-delivery.mjs';

export function historyReader(sums) {
  return (dir, name) => {
    const file = path.join(dir, name), raw = bytes(file);
    sums[file] = sha(raw);
    return JSON.parse(raw);
  };
}

export function originalRepair(rt, read, task, claimed, manifest) {
  const {dolber: config} = rt, {workspace, repairDelivery: policy} = config;
  const {address, document: {data, parent}} = task, {delivery, tester} = data;
  const {claim, key, repository} = manifest, snapshot = claim.tasks[0], repair = claim.ticket.integrationRepair;
  const dir = path.join(rt.config.state_dir, 'jobs', key);
  const host = read(dir, 'host-run.json').run, request = host.claimRequest.operations;
  const cmd = request[0].command;
  need(claim.claimed === true && claim.workspace === workspace && claim.joppa_url === config.joppa.url &&
    manifest.workspace === workspace && manifest.branch === delivery.branch && repository === data.repository &&
    claim.tasks.length === 1 && snapshot.address === address && snapshot.parent.address === parent &&
    manifest.tasks.length === 1 && manifest.tasks[0].address === address && manifest.tasks[0].revision === snapshot.revision &&
    claimed.address === address && claimed.document.revision === snapshot.revision && claimed.document.present &&
    rt.common.contractDigest(claimed) === snapshot.digest && rt.contractDigest(claimed) === manifest.tasks[0].digest &&
    claimed.document.data.assignee === claim.assignee && claim.assignee && same(host.claim.tasks, claim.tasks) &&
    host.claim.assignee === claim.assignee && same(host.repairDelivery, repair) && host.deliveryBranch === delivery.branch &&
    request.length === 1 && cmd.op === 'save_object' && cmd.kind + ':' + cmd.id === address &&
    cmd.revision + 1 === snapshot.revision && same(cmd.data, {assignee: claim.assignee}), 'Wrong repair claim');
  const {assignee, ...prior} = claimed.document.data;
  need(same({...prior, stage: 'to_test', tester}, data) && prior.stage === config.joppa.filter.data.stage &&
    prior.tester?.state === 'passed' && prior.tester.key !== key && ['pending', 'repair'].includes(delivery.state) &&
    delivery.head === data.commit && delivery.target === repair.target && delivery.branch === repair.branch &&
    delivery.head === repair.head && repair.reason === 'MERGE_CONFLICT' && /^[a-zA-Z0-9_-]+$/.test(repair.run) &&
    repair.evidence === path.join(policy.runsFolder, repair.run, 'artifacts'), 'Different pending repair');
  const folder = repair.evidence, input = read(folder, 'input.json'), state = read(folder, 'lander.json');
  const result = read(folder, 'result.json'), receipt = read(folder, 'publication.json');
  const items = input.items.filter(item => item.address === address), original = items[0];
  const index = receipt.arguments.operations.findIndex(({command}) => command.kind + ':' + command.id === address);
  const save = saved(receipt, workspace, address, index);
  const pin = {address, branch: delivery.branch, head: delivery.head};
  need(input.workspace === workspace && items.length === 1 && state.repository === repository &&
    state.target === delivery.target && same(state.pins.filter(p => p.address === address), [pin]) &&
    state.failed[address] === repair.reason && receipt.server === config.joppa.url && receipt.tool === 'joppa_batch' &&
    result.status === 'blocked' && result.claim_released === true && result.item_revisions[address] === cmd.revision &&
    save.revision === original.current_revision && save.revision + 1 === cmd.revision &&
    same(save.data, delivery.state === 'repair' ? {delivery, stage: prior.stage, assignee: null} :
      {...policy.redData, tags: [...(original.document.data.tags ?? []), policy.redTag],
      stage: prior.stage, assignee: null}) &&
    same({...original.document.data, ...save.data, assignee}, claimed.document.data) &&
    same(repairEvidence(config, claimed), repair), 'Different Lander refusal');
  return {pin, repair};
}

export function stoppedHistory(rt, read, job, manifest, task, parent, tags, stopProof) {
  const {key, claim} = manifest, {address, document: {data: {tester}}} = task;
  const {workspace, repairDelivery: policy} = rt.dolber;
  const files = fs.readdirSync(job);
  const pending = new Set(files.filter(f => /^(claim|retry|hold|result|heartbeat|refresh|agent-result|stop-proof|failure)-/.test(f)));
  const admission = read(job, 'accept.json');
  const entry = confirmed(admission, workspace, address, 1);
  let queued = entry.data.tester, revision = entry.revision + 1;
  need(entry.revision === claim.tasks[0].revision && same(entry.data, {stage: 'to_test', tester: queued, assignee: null}) &&
    same(queued, {key, state: 'queued', attempt: 0, infra_failures: 0, lease: null,
      manifest_sha256: tester.manifest_sha256, queued_at: queued.queued_at}), 'Different admission');
  const claims = files.filter(f => f.startsWith('claim-')).map(name => ({
    name, cmd: confirmed(read(job, name), workspace, address, 1)
  })).sort((a, b) => a.cmd.revision - b.cmd.revision);
  need(claims.length === tester.attempt && tester.attempt === rt.config.infra_retries + 1, 'Wrong attempt count');
  for (const [i, {cmd, name}] of claims.entries()) {
    const start = cmd.data.tester, {token, sequence} = start.lease, attempt = i + 1;
    const last = attempt === claims.length;
    need(tokenId(token) && sequence === 0 && name === 'claim-' + token + '.json' && pending.delete(name) &&
      cmd.revision === revision++ && same(cmd.data, {assignee: 'crew-tester:' + key.slice(0, 16) + ':' + token,
        tester: {...queued, state: 'running', attempt, lease: start.lease}}), 'Different claim or lease');
    const next = kind => {
      const file = kind + '-' + token + '.json';
      need(pending.delete(file), 'Missing ' + kind);
      return read(job, file);
    };
    const hold = confirmed(next('hold'), workspace, address, 1), batch = next('retry');
    const retry = confirmed(batch, workspace, address, last ? 4 : 1);
    const held = {...start, state: 'infra_hold', reason: 'CONNECTOR_EXIT'};
    const end = last ? {state: 'stuck', stopped_token: token, cause: held.reason, reason: 'INFRA_RETRIES_EXHAUSTED'} :
      {state: 'queued', reason: null};
    queued = {...held, ...end, lease: null, infra_failures: attempt};
    need(hold.revision === revision++ && same(hold.data, {tester: held}) && retry.revision === revision++ &&
      same(retry.data, {assignee: null, tester: queued}), 'Different hold or retry');
    const stop = next('stop-proof'), executor = read(job, token + '/executor-stop.json');
    need(!stop.assumed_not_created?.length && executor.stopped === true && executor.token === token &&
      executor.key === key && stopProof(rt, key, start, stop), 'Missing executor stop');
    if (!last) continue;
    const ac = confirmed(batch, workspace, parent.address, 4, 2);
    need(ac.revision === claim.tasks[0].parent.revision && ac.revision + 1 === parent.current_revision &&
      !tags.includes(policy.exhaustedTag) && same(ac.data, {tags: [...tags, policy.exhaustedTag]}) &&
      same(parent.document.data.tags, ac.data.tags), 'Different parent hold');
    checkedNote(batch, 1, address, 'infra-' + token + '-' + digest(address).slice(0, 12));
    checkedNote(batch, 3, parent.address, 'ac-stop-infra-' + token + '-' + digest(parent.address).slice(0, 12));
  }
  need(!pending.size && same(queued, tester) && revision === task.current_revision, 'Ambiguous stop history');
}
