// A failed delivery can survive a later infrastructure stop only with its original Tester history.
import fs from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual as equal} from 'node:util';
import {contractDigest} from './joppa-common.mjs';
import {bytes, need, sha} from './host-pressure.mjs';

const key64 = key => /^[a-f0-9]{64}$/.test(key);
const tokenId = token => /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(token);
const json = file => JSON.parse(bytes(file));
const canonical = v => Array.isArray(v) ? v.map(canonical) : v && typeof v === 'object'
  ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canonical(v[k])])) : v;

function saved(receipt, workspace, address, index = 0) {
  const cmd = receipt.arguments.operations[index].command, row = receipt.result.results[index].object;
  need(receipt.result.results[index].command.op === 'save_object' && receipt.status === 'confirmed' && receipt.arguments.workspace === workspace &&
    receipt.arguments.operations.length === receipt.result.results.length && cmd.op === 'save_object' &&
    cmd.kind + ':' + cmd.id === address && row.address === address && Number.isSafeInteger(cmd.revision) &&
    cmd.revision > 0 && row.revision === cmd.revision + 1, 'different Tester receipt');
  return cmd;
}

function readJobs(root, last) {
  const jobs = [];
  let key = last.key;
  while (true) {
    need(key64(key) && jobs.length < last.attempt && !jobs.some(j => j.key === key), 'invalid Tester refresh');
    const dir = path.join(root, 'jobs', key), raw = bytes(path.join(dir, 'candidate.json'));
    const files = fs.readdirSync(dir), refresh = files.filter(f => f.startsWith('refresh-from-'));
    const name = refresh[0] ?? 'accept.json';
    need(refresh.length <= 1 && (!refresh.length || !files.includes('accept.json')), 'ambiguous Tester admission');
    jobs.unshift({key, dir, files, manifest: JSON.parse(raw), digest: sha(raw), entry: json(path.join(dir, name))});
    if (!refresh.length) return jobs;
    key = /^refresh-from-([a-f0-9]{64})(?:-[a-f0-9]{64})?\.json$/.exec(name)?.[1];
  }
}

function attempts(job, workspace, address, chain, revision) {
  const {key, digest, dir, files} = job;
  const receipt = name => saved(json(path.join(dir, name)), workspace, address);
  const claims = files.filter(n => n.startsWith('claim-')).map(name => ({
    token: name.slice(6, -5), cmd: receipt(name)})).sort((a, b) => a.cmd.revision - b.cmd.revision);
  need(claims.length && files.filter(n => n.startsWith('retry-')).length === claims.length, 'incomplete Tester retries');
  let state;
  for (const {token, cmd} of claims) {
    const attempt = chain.length + 1;
    need(tokenId(token) && !chain.some(c => c.token === token) && cmd.revision === revision, 'different Tester lease');
    const result = receipt('result-' + token + '.json'), retry = receipt('retry-' + token + '.json');
    const beats = files.filter(n => n.startsWith('heartbeat-' + token + '-'));
    need(result.revision === cmd.revision + 1 + beats.length, 'incomplete Tester heartbeats');
    for (let i = 1; i <= beats.length; i++) {
      const beat = receipt('heartbeat-' + token + '-' + i + '.json'), row = beat.data.tester;
      need(beat.revision === cmd.revision + i && row.key === key && row.attempt === attempt &&
        row.manifest_sha256 === digest && row.state === 'running' && row.lease.token === token &&
        row.lease.sequence === i && row.infra_failures === attempt - 1, 'different Tester heartbeat');
    }
    const raw = bytes(path.join(dir, 'stop-proof-' + token + '.json')), stop = JSON.parse(raw);
    const executor = path.join(dir, token, 'executor-stop.json'), body = bytes(executor), proof = JSON.parse(body);
    const start = cmd.data.tester, end = result.data.tester;
    state = retry.data.tester;
    need(start.state === 'running' && end.state === 'infra_hold' && start.lease.token === token &&
      end.lease.token === token && start.infra_failures === attempt - 1 && end.infra_failures === attempt - 1 &&
      result.revision > cmd.revision && retry.revision === result.revision + 1 &&
      [start, end, state].every(t => t.key === key && t.attempt === attempt && t.manifest_sha256 === digest) &&
      state.lease === null && state.infra_failures === attempt && key64(state.result_sha256) &&
      state.result_sha256 === end.result_sha256 && (state.state === 'queued' ||
        state.state === 'stuck' && state.reason === 'INFRA_RETRIES_EXHAUSTED' && state.stopped_token === token) &&
      stop.key === key && stop.token === token && stop.attempt === attempt && stop.termination_confirmed === true &&
      stop.external_builds_terminal === true && stop.evidence === executor &&
      proof.key === key && proof.token === token && proof.stopped === true, 'unconfirmed Tester stop');
    chain.push({key, token, stop_sha256: sha(raw), executor_sha256: sha(body)});
    revision = retry.revision + 1;
  }
  return {state, revision};
}

function confirmedReturn(root, config, node, source, chain, original, revision) {
  const {address, document: {data, parent}} = node, {tester, delivery} = data, policy = config.repairDelivery;
  const dir = path.join(root, 'returns', tester.key);
  const audit = json(path.join(dir, 'audit.json')), request = json(path.join(dir, 'request.json'));
  const evidence = audit.existing_repair, ops = request.arguments.operations;
  const task = saved(request, config.workspace, address), ac = saved(request, config.workspace, parent, 1);
  const note = {address, key: tester.key, original_key: original.key, head: delivery.head,
    candidate: source.commit, audit_sha256: sha(JSON.stringify(canonical(audit)))};
  need(ops.length === 4 && audit.address === address && audit.key === tester.key &&
    audit.parent === parent && audit.hold_location === 'ac' && audit.revision === revision &&
    equal(audit.previous_tester, tester) && equal(audit.source, source) && equal(evidence.original, original) &&
    equal(evidence.delivery, delivery) && equal(evidence.chain, chain.map(({key, token}) => ({key, token}))) &&
    evidence.after.length === chain.length && chain.every((row, i) =>
      Object.keys(row).every(k => evidence.after[i][k] === row[k])) &&
    evidence.hold_mode === 'migrated-ac' && evidence.receipt_revision === revision - 1 &&
    evidence.infra_failures === data.infra_failures && evidence.repair_attempt === data[policy.attemptField].count &&
    evidence.max_attempts === policy.maxAttempts && task.revision === revision && ac.revision === audit.parent_revision &&
    equal(task.data, {assignee: null, stage: config.joppa.filter.data.stage}) &&
    equal(ac.data, {tags: audit.parent_tags}) && !audit.parent_tags.includes(policy.exhaustedTag) &&
    [address, parent].every((target, i) => {
      const row = ops[i + 2].command;
      return equal(request.result.results[i + 2].command, {op: 'note', id: row.id, target}) &&
        row.op === 'note' && row.target === target && row.id === 'tester-return-repair-' + tester.key.slice(0, 16) &&
        equal(JSON.parse(row.text.split('\n').at(-1)), note);
    }), 'unconfirmed Tester return');
  return data.stage === task.data.stage && node.current_revision === revision + (data.assignee ? 2 : 1);
}

export function testerRepairReturn(config, node, original, evidence, reason, repository) {
  const {workspace, repairDelivery: policy} = config, {address, document: {data, parent}} = node;
  const {tester, delivery} = data, old = original.document.data, failed = old.tester, token = failed.lease?.token;
  const budget = data[policy.attemptField], root = path.dirname(path.dirname(path.dirname(evidence)));
  need(config.laneRuntime === 'host' && tokenId(token) && key64(failed.key) && failed.key !== tester.key &&
    delivery.run === 'tester-' + token && delivery.receipt === path.join(evidence, 'receipt.json') &&
    delivery.operator === undefined && tester.reason === 'INFRA_RETRIES_EXHAUSTED' &&
    Number.isSafeInteger(tester.attempt) && tester.attempt === tester.infra_failures && tester.attempt > 0 &&
    data.infra_failures === old.infra_failures && budget?.count === old[policy.attemptField]?.count + 1 &&
    budget.count < policy.maxAttempts && budget.head === delivery.head && budget.branch === delivery.branch,
  'different Tester repair or budget');
  const prior = path.join(root, 'jobs', failed.key);
  const failure = saved(json(path.join(prior, 'failure-' + token + '.json')), workspace, address);
  need(failure.revision === original.current_revision && equal(failure.data.tester, failed) &&
    equal(failure.data.delivery, delivery) && failure.data.commit === delivery.head &&
    sha(bytes(path.join(prior, 'candidate.json'))) === failed.manifest_sha256, 'different Tester failure');
  const jobs = readJobs(root, tester), first = jobs[0].manifest, claim = first.claim;
  const snapshot = claim.tasks[0], repair = claim.ticket.integrationRepair;
  const source = {branch: first.branch, commit: first.commit, tree: first.tree, base: first.base};
  const contract = contractDigest({...node, document: {...node.document, data: {...data, tester: failed}}});
  need(first.tasks.length === 1 && first.tasks[0].address === address && first.tasks[0].revision === snapshot.revision &&
    claim.workspace === workspace && claim.claimed === true && claim.tasks.length === 1 && snapshot.address === address && snapshot.parent.address === parent &&
    snapshot.digest === contract && snapshot.revision > failure.revision && source.branch === delivery.branch &&
    equal(repair, {branch: delivery.branch, head: delivery.head, target: delivery.target, reason, run: delivery.run, evidence}),
  'different Tester repair claim');
  const chain = [];
  let revision = snapshot.revision, state;
  for (const job of jobs) {
    const m = job.manifest, entry = saved(job.entry, workspace, address), queued = entry.data.tester;
    need(m.key === job.key && m.workspace === workspace && m.repository === repository && equal(m.claim, claim) &&
      equal(m.tasks, first.tasks) && Object.keys(source).every(k => m[k] === source[k]) &&
      entry.revision === revision && queued.key === job.key && queued.manifest_sha256 === job.digest &&
      queued.attempt === chain.length && queued.infra_failures === chain.length && queued.state === 'queued',
    'different Tester candidate or refresh');
    ({revision, state} = attempts(job, workspace, address, chain, revision + 1));
  }
  need(equal(state, tester), 'different final Tester stop');
  // The preview reads the held Task after the transfer. Dispatch needs the confirmed return as well.
  const heldStage = jobs[0].entry.arguments.operations[0].command.data.stage;
  if (heldStage && data.stage === heldStage && heldStage !== config.joppa.filter.data.stage)
    return !data.assignee && node.current_revision === revision + 1 &&
      !data.tags?.includes(config.infrastructureHoldTag || 'infra-hold');
  return confirmedReturn(root, config, node, source, chain, failed, revision + 1);
}
