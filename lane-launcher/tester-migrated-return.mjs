// A migrated stop preserves the original repair budget. Only the client can release the owning AC.
import path from 'node:path';
import {isDeepStrictEqual as equal} from 'node:util';
import {contractDigest} from './joppa-common.mjs';
import {bytes, json, need, sha} from './host-pressure.mjs';
import {checkedNote, confirmed, digest} from './tester-receipt.mjs';
import {migrationChecks} from './tester-migration-gate.mjs';

function originalFailure({node, original, failure, prior, config, jobs}) {
  const {workspace, repairDelivery: policy} = config, {address, document: {data}} = node;
  const {delivery, tags} = data, budget = data[policy.attemptField], old = original.document.data;
  const failed = old.tester, token = failed.lease.token, dir = path.dirname(delivery.receipt);
  const manifest = json(path.join(prior, 'candidate.json')), claim = jobs[0].manifest.claim;
  const request = json(path.join(prior, 'failure-' + token + '.json'));
  const input = json(path.join(dir, 'input.json')), state = json(path.join(dir, 'lander.json'));
  need(input.items.length === 1 && equal(input.items[0], original) && !Object.hasOwn(input, 'operator') &&
    equal(state.pins, [{address, head: delivery.head, branch: delivery.branch}]) &&
    equal(state.failed, {[address]: claim.ticket.integrationRepair.reason}), 'Different repair index');
  const receipt = bytes(delivery.receipt), gate = JSON.parse(receipt), last = gate.checks.at(-1);
  const result = bytes(path.join(prior, 'agent-result-' + token + '.json')), saved = JSON.parse(result);
  const raw = bytes(path.join(prior, 'stop-proof-' + token + '.json')), stop = JSON.parse(raw);
  need(policy.maxAttempts === 2 && [0, 1].includes(budget.count) && data.infra_failures == null &&
    equal(budget, {branch: delivery.branch, head: delivery.head, count: budget.count}) &&
    equal(old[policy.attemptField], budget) && equal(failure.data[policy.attemptField], budget) &&
    equal(tags, [policy.redTag]) && equal(old.tags, tags) && equal(failure.data.tags, tags) &&
    delivery.branch === 'ticket-' + delivery.run && !Object.hasOwn(delivery, 'group_return') &&
    !Object.hasOwn(delivery, 'admission_return') && !tags.includes(policy.exhaustedTag) &&
    equal(confirmed(request, workspace, address, 2), failure) && failure.revision + 2 === claim.tasks[0].revision &&
    checkedNote(request, 1, address, delivery.run + '-' + digest(address).slice(0, 12)) === claim.ticket.integrationRepair.reason,
  'Different original failure or unchanged repair budget');
  need(manifest.workspace === workspace && manifest.key === failed.key && manifest.tasks.length === 1 &&
    manifest.tasks[0].address === address && manifest.repository === jobs[0].manifest.repository &&
    manifest.commit === delivery.head && manifest.branch === delivery.original_branch &&
    gate.base === delivery.head && gate.tree === manifest.tree && last.command === delivery.command &&
    last.exit_code === delivery.exit_code && delivery.log === path.join(dir, 'gate.log') && sha(bytes(delivery.log)) === last.sha256 &&
    saved.key === failed.key && saved.token === token && saved.attempt === failed.attempt &&
    saved.manifest_sha256 === failed.manifest_sha256 && saved.status === 'completed' && saved.passed === false &&
    sha(result) === failed.result_sha256 && sha(receipt) === saved.receipt_sha256 &&
    stop.key === failed.key && stop.token === token && stop.attempt === failed.attempt &&
    stop.termination_confirmed === true && stop.external_builds_terminal === true &&
    stop.evidence === path.join(prior, token, 'executor-stop.json'), 'Different failed delivery evidence');
  return [{token, receipt: sha(receipt), revision: failure.revision, stop: sha(raw)}];
}

function admission({jobs, config, node, original, repository}) {
  const {workspace, repairDelivery: policy} = config, {address, document: {data, parent}} = node;
  const [first] = jobs, active = jobs.at(-1), m = active.manifest, claim = m.claim, snapshot = claim.tasks[0];
  const {run_dir, joppa_url, excluded_tags, ...held} = claim, host = json(path.join(active.dir, 'host-run.json')).run;
  const context = claim.ticket.parentContext, entry = confirmed(first.entry, workspace, address, 1);
  const admitted = entry.data.tester, queued_at = admitted.queued_at;
  need(m.workspace === workspace && m.repository === repository && claim.ticket.address === address &&
    claim.ticket.revision === snapshot.revision && snapshot.revision === claim.revision &&
    claim.digest === snapshot.digest && jobs.length <= 2 && first.name === 'accept.json' && active.key === data.tester.key &&
    active.digest === data.tester.manifest_sha256 && active.files.every(name => !name.startsWith('retest-from-')) &&
    jobs.every(job => job.manifest.key === job.key && job.key !== original.document.data.tester.key) &&
    context.address === parent && context.revision === snapshot.parent.revision && snapshot.parent.criterion === true &&
    m.contexts.some(row => equal(row, snapshot.parent)) && m.commands.length === 1 && m.commands[0].endsWith(' task-check') &&
    host.deliveryBranch === m.branch && host.recoveryBase === m.base && equal(host.claim, held) &&
    equal(host.repairDelivery, claim.ticket.integrationRepair) && entry.revision === snapshot.revision &&
    typeof queued_at === 'string' && Number.isFinite(Date.parse(queued_at)), 'Different repair admission or host claim');
  const initial = {key: first.key, state: 'queued', queued_at, attempt: 0, infra_failures: 0,
    manifest_sha256: first.digest, lease: null};
  const fields = {stage: 'to_test', assignee: null, tester: initial};
  if (jobs.length === 1) {
    need(equal(entry.data, fields) && !active.files.includes('live-e2e-audit.json'), 'Expected one queued admission');
    return null;
  }

  // A refresh can replace an unsupported admission only before its first lease.
  const prior = first.manifest, row = confirmed(active.entry, workspace, address, 2);
  const audit = json(path.join(active.dir, 'live-e2e-audit.json'));
  const note = checkedNote(active.entry, 1, address, 'live-e2e-' + first.key.slice(0, 16));
  const admissionHash = sha(bytes(path.join(first.dir, first.name)));
  const kept = value => ({...value, key: null, tooling: {...value.tooling, crew: null},
    environment: {...value.environment, image: null, crew_digest: null, crew_sha: null}});
  need(equal(first.files.slice().sort(), ['accept.json', 'candidate.json', 'host-run.json']) &&
    active.name === 'refresh-from-' + first.key + '.json' && equal(kept(prior), kept(m)) &&
    equal(json(path.join(first.dir, 'host-run.json')), json(path.join(active.dir, 'host-run.json'))) &&
    equal(entry.data, {...fields, tags: [...data.tags, policy.exhaustedTag],
      tester: {...initial, state: 'stuck', reason: 'APP_LIVE_E2E_UNSUPPORTED', cause: admitted.cause}}) &&
    typeof admitted.cause === 'string' && admitted.cause.length && row.revision === entry.revision + 1 &&
    equal(row.data, {tags: data.tags, tester: {...initial, key: active.key, reason: null, manifest_sha256: active.digest}}) &&
    audit.address === address && audit.revision === row.revision && equal(audit.previous, admitted) &&
    audit.replacement === active.key && audit.commit === m.commit && audit.tree === m.tree && audit.branch === m.branch &&
    audit.source_sha256 === m.source_sha256 && audit.claim_sha256 === m.artifacts['claim.json'] &&
    audit.shared_types_sha === m.shared_types_sha && equal(audit.repair, host.repairDelivery) && equal(audit.tags, data.tags) &&
    audit.admission_sha256 === admissionHash && equal(JSON.parse(note.split('\n').at(-1)), audit),
  'Unconfirmed runner refresh');
  return {old_key: first.key, admission_revision: entry.revision + 1, refresh_revision: row.revision + 1,
    admission_sha256: admissionHash, refresh_sha256: sha(bytes(path.join(active.dir, active.name))), audit_sha256: digest(audit)};
}

function dispatch({node, config, root, source, jobs, liveParent}, expected, gates, revision) {
  const {address, document: {data, parent}} = node, {tester, delivery} = data;
  const dir = path.join(root, 'returns', tester.key);
  const audit = json(path.join(dir, 'audit.json')), request = json(path.join(dir, 'request.json'));
  const task = confirmed(request, config.workspace, address, 4), ac = confirmed(request, config.workspace, parent, 4, 1);
  const claim = jobs[0].manifest.claim, held = claim.tasks[0].parent, tags = claim.ticket.parentContext.data.tags ?? [];
  const {bug, text} = audit.existing_repair.cause, m = jobs.at(-1).manifest;
  const cause = {bug, text, failures: gates.map(gate => gate.failure)};
  need(typeof bug === 'string' && bug.trim() && text === audit.cause && text.startsWith('TESTER_MIGRATION_FAIL at ' + source.commit) &&
    text.includes(gates[0].selection.guard) && text.includes(m.selection.appLiveE2e[0]) &&
    text.includes(m.shared_types_sha) && text.includes(m.commands[0]) &&
    text.endsWith(expected.repair_attempt + '/' + expected.max_attempts + '.') &&
    gates.every(gate => text.includes(gate.log) && text.includes(gate.failure.token.slice(0, 8) + ' ' + gate.failure.route)) &&
    text.includes(gates.at(-1).receipt) && equal(audit.existing_repair, {...expected, cause}) &&
    Array.isArray(audit.parent_notes) && audit.parent_notes.every(id => typeof id === 'string' && id) &&
    equal(audit.parent_notes, [...new Set(audit.parent_notes)].sort()) &&
    audit.address === address && audit.key === tester.key && audit.revision === revision &&
    audit.hold_location === 'ac' && audit.parent === parent && audit.parent_revision === held.revision + 1 &&
    equal(audit.previous_tester, tester) && equal(audit.source, source) && equal(audit.tags, data.tags) &&
    equal(audit.parent_tags, tags) && !tags.includes(config.repairDelivery.exhaustedTag) &&
    task.revision === revision && equal(task.data, {assignee: null, stage: config.joppa.filter.data.stage}) &&
    ac.revision === audit.parent_revision && equal(ac.data, {tags}), 'Different migration return audit or saves');
  const id = 'tester-return-repair-' + tester.key.slice(0, 16);
  const note = checkedNote(request, 2, address, id);
  need(note === checkedNote(request, 3, parent, id) && equal(JSON.parse(note.split('\n').at(-1)),
    {address, key: tester.key, original_key: expected.original.key, head: delivery.head, candidate: source.commit,
      audit_sha256: digest(audit), cause: text}), 'Different migration return notes');
  if (liveParent) need(liveParent.address === parent && liveParent.current_revision === ac.revision + 1 &&
    contractDigest(liveParent) === held.digest && equal(liveParent.document.data.tags ?? [], tags),
  'The released parent changed');
  return data.stage === task.data.stage && node.current_revision === revision + (data.assignee ? 2 : 1);
}

export function migratedReturn(context) {
  const {config, jobs, node, original, attempts} = context, {tester, delivery, stage, assignee} = node.document.data;
  const policy = config.repairDelivery, job = jobs.at(-1);
  const before = originalFailure(context), refresh = admission(context);
  const check = migrationChecks(job, node, policy, jobs.map(row => row.entry.arguments.request_id));
  const {state, revision} = attempts(job, config.workspace, node.address, [],
    job.entry.arguments.operations[0].command.revision + 1, null, check);
  need(check.after.length === 3 && equal(state, tester), 'Incomplete migration stop');
  // The Task lost only its hold tag in the revision immediately after its last retry.
  if (stage === 'to_test' && stage !== config.joppa.filter.data.stage)
    return !context.liveParent && !assignee && node.current_revision === revision + 1;
  return dispatch(context, {delivery, original: original.document.data.tester, before, after: check.after,
    refresh, hold_mode: 'migrated-ac', receipt_revision: revision,
    repair_attempt: node.document.data[policy.attemptField].count, max_attempts: policy.maxAttempts},
  check.gates, revision + 1);
}
