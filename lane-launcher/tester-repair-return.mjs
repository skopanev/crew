// A failed delivery can survive a later infrastructure stop only with its original Tester history.
import fs from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual as equal} from 'node:util';
import {contractDigest} from './joppa-common.mjs';
import {bytes, need, sha} from './host-pressure.mjs';
import {canonical, confirmed, key64, saved, tokenId} from './tester-receipt.mjs';
import {migratedReturn} from './tester-migrated-return.mjs';
const json = file => JSON.parse(bytes(file));

function readJobs(root, last) {
  const jobs = [];
  let key = last.key;
  while (true) {
    need(key64(key) && jobs.length < last.attempt && !jobs.some(j => j.key === key), 'invalid Tester refresh');
    const dir = path.join(root, 'jobs', key), raw = bytes(path.join(dir, 'candidate.json'));
    const files = fs.readdirSync(dir), refresh = files.filter(f => f.startsWith('refresh-from-'));
    const name = refresh[0] ?? 'accept.json';
    need(refresh.length <= 1 && (!refresh.length || !files.includes('accept.json')), 'ambiguous Tester admission');
    jobs.unshift({key, dir, files, name, manifest: JSON.parse(raw), digest: sha(raw), entry: json(path.join(dir, name))});
    if (!refresh.length) return jobs;
    key = /^refresh-from-([a-f0-9]{64})(?:-[a-f0-9]{64})?\.json$/.exec(name)?.[1];
  }
}

function directStop(job, attempt, start, end, stop, proof) {
  const {key, dir, digest} = job, {token, machine, route, host_app} = start.lease;
  const folder = path.join(dir, token), details = {attempt, machine};
  need(!stop.assumed_not_created?.length && !proof.before_docker, 'unconfirmed executor');
  if (attempt !== 2) {
    const build = stop.builds[0], exit = json(path.join(folder, 'connector-exit.json'));
    need(route === 'cloud' && proof.recovered === true && proof.cloud_native && proof.before_docker === false &&
      proof.result_sha256 === undefined && stop.builds.length === 1 && build.tag === 'tester-' + token &&
      build.id && build.status === 'FAILURE' && build.host === host_app && (attempt === 1 ? host_app : host_app === undefined) &&
      equal(json(path.join(folder, build.tag + '.ids.json')), [build.id]) && exit.code === 1 && exit.signal === null,
    'unconfirmed recovered connector');
    return {...details, kind: 'hold', build_id: build.id};
  }
  const raw = bytes(path.join(dir, 'agent-result-' + token + '.json')), result = JSON.parse(raw);
  need(route === 'remote' && !host_app && proof.broker && proof.attempt === attempt && result.key === key &&
    result.token === token && result.machine === machine && result.manifest_sha256 === digest &&
    result.status === 'infra' && result.route === 'local' && result.attempt === attempt && sha(raw) === end.result_sha256 &&
    result.receipt.startsWith(folder + path.sep) && path.basename(result.receipt) === 'receipt.json', 'different remote result');
  const body = bytes(result.receipt), gate = JSON.parse(body), check = gate.checks[0];
  const log = path.join(path.dirname(result.receipt), '1.log');
  need(sha(body) === result.receipt_sha256 && gate.tree === job.manifest.tree && gate.checks.length === 1 &&
    check.command === job.manifest.commands[0] && check.log === log && sha(bytes(log)) === check.sha256,
  'different remote gate');
  return {...details, kind: 'result', receipt_sha256: sha(body), log_sha256: check.sha256};
}

function parentStop(job, retry, workspace, address, direct, token) {
  const {parent, tags, tag} = direct, ac = saved(retry, workspace, parent.address, 2);
  need(retry.arguments.operations.length === 4 && ac.revision === parent.revision && !tags.includes(tag) &&
    equal(ac.data, {tags: [...tags, tag]}) && [address, parent.address].every((target, i) => {
      const index = i * 2 + 1, note = retry.arguments.operations[index].command;
      return note.op === 'note' && note.target === target && note.id.startsWith((i ? 'ac-stop-infra-' : 'infra-') + token + '-') &&
        note.text.includes(path.join(job.dir, 'stop-proof-' + token + '.json')) &&
        equal(retry.result.results[index].command, {op: 'note', id: note.id, target});
    }), 'different direct parent stop');
}

function attempts(job, workspace, address, chain, revision, direct, migration) {
  const strict = direct || migration;
  const {key, digest, dir, files} = job;
  const pending = new Set(files.filter(f => /^(claim|heartbeat|retry|hold|result|agent-result|stop-proof)-/.test(f)));
  const receipt = (name, row = json(path.join(dir, name))) => {
    const last = strict && name === 'retry-' + strict.token + '.json';
    const count = last ? (migration ? 2 : 4) : 1;
    const cmd = migration ? confirmed(row, workspace, address, count) : saved(row, workspace, address);
    if (strict) {
      const fields = /^(claim|retry)-/.test(name) ? ['assignee', 'tester'] : ['tester'];
      if (migration && last) fields.splice(1, 0, 'tags');
      need(pending.delete(name) && equal(Object.keys(cmd.data).sort(), fields) &&
        row.arguments.operations.length === count, 'different stop receipt');
      strict.requests.push(row.arguments.request_id);
    }
    return cmd;
  };
  const claims = files.filter(n => n.startsWith('claim-')).map(name => ({
    token: name.slice(6, -5), name, row: json(path.join(dir, name))})).sort((a, b) =>
    a.row.arguments.operations[0].command.revision - b.row.arguments.operations[0].command.revision);
  need(claims.length && files.filter(n => n.startsWith('retry-')).length === claims.length, 'incomplete Tester retries');
  let state = job.entry.arguments.operations[0].command.data.tester;
  for (const {token, name, row} of claims) {
    const cmd = receipt(name, row);
    const attempt = chain.length + 1;
    need(tokenId(token) && !chain.some(c => c.token === token) && cmd.revision === revision, 'different Tester lease');
    const hold = direct && attempt !== 2, kind = hold ? 'hold-' : 'result-';
    const start = cmd.data.tester;
    let running = start;
    if (strict) {
      const {retry_machine, ...queued} = state;
      need(state.state === 'queued' && start.lease.sequence === 0 &&
        cmd.data.assignee === 'crew-tester:' + key.slice(0, 16) + ':' + token &&
        equal(start, {...queued, state: 'running', attempt, lease: start.lease}), 'different direct claim');
    }
    const beats = files.filter(n => n.startsWith('heartbeat-' + token + '-'));
    for (let i = 1; i <= beats.length; i++) {
      const beat = receipt('heartbeat-' + token + '-' + i + '.json'), row = beat.data.tester;
      need(beat.revision === cmd.revision + i && row.key === key && row.attempt === attempt &&
        row.manifest_sha256 === digest && row.state === 'running' && row.lease.token === token &&
        row.lease.sequence === i && row.infra_failures === attempt - 1, 'different Tester heartbeat');
      if (strict) need(equal(row, {...start, lease: {...start.lease, sequence: i, expires_at: row.lease.expires_at}}) &&
        Date.parse(row.lease.expires_at) > Date.parse(running.lease.expires_at), 'different direct heartbeat');
      running = row;
    }
    const result = receipt(kind + token + '.json'), retryName = 'retry-' + token + '.json';
    const batch = json(path.join(dir, retryName)), retry = receipt(retryName, batch);
    need(result.revision === cmd.revision + 1 + beats.length, 'incomplete Tester heartbeats');
    const raw = bytes(path.join(dir, 'stop-proof-' + token + '.json')), stop = JSON.parse(raw);
    const executor = path.join(dir, token, 'executor-stop.json'), body = bytes(executor), proof = JSON.parse(body);
    const end = result.data.tester;
    state = retry.data.tester;
    need(start.state === 'running' && end.state === 'infra_hold' && start.lease.token === token &&
      end.lease.token === token && start.infra_failures === attempt - 1 && end.infra_failures === attempt - 1 &&
      result.revision > cmd.revision && retry.revision === result.revision + 1 &&
      [start, end, state].every(t => t.key === key && t.attempt === attempt && t.manifest_sha256 === digest) &&
      state.lease === null && state.infra_failures === attempt && (hold || key64(state.result_sha256)) &&
      state.result_sha256 === end.result_sha256 && (state.state === 'queued' ||
        state.state === 'stuck' && state.reason === 'INFRA_RETRIES_EXHAUSTED' && state.stopped_token === token) &&
      stop.key === key && stop.token === token && stop.attempt === attempt && stop.termination_confirmed === true &&
      stop.external_builds_terminal === true && stop.evidence === executor &&
      proof.key === key && proof.token === token && proof.stopped === true, 'unconfirmed Tester stop');
    const item = {key, token, stop_sha256: sha(raw), executor_sha256: sha(body)};
    if (migration) {
      migration.verify({start, running, end, stop, proof, batch, retry, item, attempt});
      pending.delete('stop-proof-' + token + '.json');
      pending.delete('agent-result-' + token + '.json');
    } else if (direct) {
      const change = hold ? {reason: 'CONNECTOR_EXIT'} : {result_sha256: end.result_sha256};
      const final = attempt === 3 ? {state: 'stuck', cause: 'CONNECTOR_EXIT', stopped_token: token, reason: 'INFRA_RETRIES_EXHAUSTED'} :
        {state: 'queued', retry_machine: start.lease.machine, reason: null};
      need(equal(end, {...running, state: 'infra_hold', ...change}) && retry.data.assignee === null &&
        equal(state, {...end, ...final, lease: null, infra_failures: attempt}), 'different direct retry');
      if (attempt === 3) parentStop(job, batch, workspace, address, direct, token);
      pending.delete('stop-proof-' + token + '.json');
      if (!hold) pending.delete('agent-result-' + token + '.json');
      Object.assign(item, {revision: retry.revision + 1}, directStop(job, attempt, start, end, stop, proof));
    }
    chain.push(item);
    revision = retry.revision + 1;
  }
  if (strict) need(!pending.size && strict.requests.every(Boolean) &&
    new Set(strict.requests).size === strict.requests.length, 'extra or ambiguous Tester evidence');
  return {state, revision};
}

function confirmedReturn(root, config, node, source, chain, original, revision, direct) {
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
    (direct ? evidence.hold_mode === 'direct-ac' && evidence.receipt_revision === revision &&
      audit.parent_revision === direct.parent.revision + 1 && equal(audit.parent_tags, direct.tags) &&
      equal(evidence.after, chain) && evidence.history_sha256 === sha(JSON.stringify(canonical({requests: direct.requests, attempts: chain}))) :
      evidence.hold_mode === 'migrated-ac' && evidence.receipt_revision === revision - 1) &&
    evidence.infra_failures === (direct ? null : data.infra_failures) && evidence.repair_attempt === data[policy.attemptField].count &&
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

export function testerRepairReturn(config, node, original, evidence, reason, repository, liveParent) {
  const {workspace, repairDelivery: policy} = config, {address, document: {data, parent}} = node;
  const {tester, delivery} = data, old = original.document.data, failed = old.tester, token = failed.lease?.token;
  const budget = data[policy.attemptField], root = path.dirname(path.dirname(path.dirname(evidence)));
  const unused = budget?.count === 0;
  const migrated = tester.cause === 'GATE_INFRA exit 1' && [0, 1].includes(budget?.count) && equal(budget, old[policy.attemptField]);
  need(config.laneRuntime === 'host' && tokenId(token) && key64(failed.key) && failed.key !== tester.key &&
    delivery.run === 'tester-' + token && delivery.receipt === path.join(evidence, 'receipt.json') &&
    delivery.operator === undefined && tester.reason === 'INFRA_RETRIES_EXHAUSTED' &&
    Number.isSafeInteger(tester.attempt) && tester.attempt === tester.infra_failures && tester.attempt > 0 &&
    data.infra_failures === old.infra_failures && (migrated ? policy.maxAttempts === 2 && tester.attempt === 3 : unused ?
      policy.maxAttempts === 2 && data.infra_failures === undefined && tester.attempt === 3 &&
      equal(data.tags, [policy.redTag]) && equal(old.tags, data.tags) && equal(budget, old[policy.attemptField]) &&
      equal(budget, {branch: delivery.branch, head: delivery.head, count: 0}) :
      budget?.count === old[policy.attemptField]?.count + 1) &&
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
  if (migrated) return migratedReturn({config, node, original, failure, jobs, prior, source, root, attempts, liveParent, repository});
  const direct = unused && {parent: snapshot.parent, tags: claim.ticket.parentContext.data.tags ?? [],
    token: tester.stopped_token, tag: policy.exhaustedTag, requests: [jobs[0].entry.arguments.request_id]};
  if (direct) need(jobs.length === 1 && snapshot.revision === failure.revision + 2 &&
    equal(failure.data[policy.attemptField], budget) && equal(failure.data.tags, data.tags) &&
    first.commands.length === 1 && first.commands[0].endsWith(' task-check') &&
    claim.ticket.parentContext.address === parent && claim.ticket.parentContext.revision === snapshot.parent.revision,
  'different direct repair source');
  const chain = [];
  let revision = snapshot.revision, state;
  for (const job of jobs) {
    const m = job.manifest, entry = saved(job.entry, workspace, address), queued = entry.data.tester;
    if (direct) need(job.entry.arguments.operations.length === 1 && entry.data.assignee === null &&
      equal(Object.keys(entry.data).sort(), ['assignee', 'stage', 'tester']) && queued.lease === null, 'different direct admission');
    need(m.key === job.key && m.workspace === workspace && m.repository === repository && equal(m.claim, claim) &&
      equal(m.tasks, first.tasks) && Object.keys(source).every(k => m[k] === source[k]) &&
      entry.revision === revision && queued.key === job.key && queued.manifest_sha256 === job.digest &&
      queued.attempt === chain.length && queued.infra_failures === chain.length && queued.state === 'queued',
    'different Tester candidate or refresh');
    ({revision, state} = attempts(job, workspace, address, chain, revision + 1, direct));
  }
  need(equal(state, tester), 'different final Tester stop');
  // The preview reads the held Task after the transfer. Dispatch needs the confirmed return as well.
  if (!direct) revision++;
  const heldStage = jobs[0].entry.arguments.operations[0].command.data.stage;
  if (heldStage && data.stage === heldStage && heldStage !== config.joppa.filter.data.stage)
    return !data.assignee && node.current_revision === revision &&
      !data.tags?.includes(config.infrastructureHoldTag || 'infra-hold');
  return confirmedReturn(root, config, node, source, chain, failed, revision, direct);
}
