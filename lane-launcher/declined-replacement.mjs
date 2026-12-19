// Prove one declined host offer against the released Task and its original claim. No writes or new claim.
import fs from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual as equal} from 'node:util';
import {hash, need} from './group-repair.mjs';
import {contractDigest, executionId} from './joppa-common.mjs';
import {CONTRACT_FIELDS} from './joppa-detail.mjs';
import {excludedNodeTag, nodeAssignee} from './joppa-nodes.mjs';
import {laneRunFolder} from './scope.mjs';
import {laneAssignee} from './claim-files.mjs';
import {alive, liveRunDirectories} from './runtime.mjs';
import {hostWriterGone} from './host-cleanup.mjs';
import {read} from './initial-evidence.mjs';
import {exists, laneGit} from './checkout-git.mjs';

const json = file => JSON.parse(read(file));
const canonical = value => Array.isArray(value) ? value.map(canonical) :
  value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])])) : value;
const digest = value => hash(JSON.stringify(canonical(value)));
const oid = value => /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(value);

function stopped(config, run, artifacts, checkout) {
  const {claim, task, result, deferredOutcome: outcome, discardCheckout: discard} = run;
  const state = laneRunFolder(config.stateDir, config.id), root = path.join(state, 'runs', claim.runId);
  const control = run.hostStartup.control, native = path.dirname(artifacts);
  need(claim.assignee === laneAssignee(claim.runId) && claim.tasks.length === 1 && claim.tasks[0].address === task &&
    run.executionId === executionId(task) && run.config.stateDir === state && run.config.sourceRoot === config.sourceRoot &&
    run.workspace === config.workspace && run.config.id === config.id && run.config.joppa.url === config.joppa.url &&
    equal(JSON.parse(read(path.join(root, 'launch.json'), 0o077)), run) &&
    path.dirname(control) === root && path.basename(control).startsWith('host-control-') &&
    run.runFolder === path.join(control, 'runs') && path.dirname(native) === run.runFolder &&
    artifacts === path.join(native, 'artifacts') && fs.realpathSync(artifacts) === artifacts &&
    run.repairDelivery?.group?.last?.rejection, 'Different declined launch');
  need(result.status === 'failed' && result.code === 2 && result.finishedAt && result.released === true &&
    result.infrastructureHeld === true && !result.held && !result.blocked && !result.pendingDelivery &&
    !result.handoffPending && !result.handedOff && !result.publicationUncertain && !result.cleanupError &&
    result.reasonCode === 'TESTER_OFFER_DECLINED' && outcome.state === 'declined' && outcome.reasonCode === result.reasonCode &&
    run.releaseConfirmed === true && equal(Object.keys(run).filter(k => k.endsWith('Request')), ['claimRequest']) &&
    run.declinedOriginalResult?.code === 0 && run.declinedOriginalResult.status === 'exited',
  'Expected a confirmed decline before admission');
  need(discard.removed === true && discard.path === checkout && checkout === run.hostCheckout.checkout &&
    run.config.worktreeRoot === config.worktreeRoot && checkout === path.join(config.worktreeRoot, run.executionId) &&
    !alive(run.worker?.pid) && !exists(path.join(root, 'worker.lock')) && hostWriterGone(run), 'Worker or checkout changed');
  for (const dir of liveRunDirectories(state)) {
    const file = path.join(dir, 'launch.json');
    if (dir === root || !exists(file)) continue;
    const entry = json(file);
    if (entry.task === task || entry.claim?.address === task ||
        [entry.tasks, entry.claim?.tasks].some(list => list?.some(t => t === task || t.address === task)))
      need(!alive(entry.worker?.pid) && entry.result?.finishedAt && !entry.result.held && !entry.result.publicationUncertain &&
        !exists(path.join(dir, 'worker.lock')), 'Competing launch');
  }
}

// Bind the original claim, the AC stop and its exact reversal before a replacement can proceed.
async function releaseParent(query, config, held, tag, native, note) {
  const {address, revision, digest} = held.parent;
  need(address.startsWith('ac:') && Number.isSafeInteger(revision) && revision > 0, 'Missing parent claim');
  const at = r => query('joppa_objects', {address, revision: r, fields: [...CONTRACT_FIELDS, 'current_revision']});
  const current = await query('joppa_objects', {address, fields: [...CONTRACT_FIELDS, 'comments']});
  const valid = parent => parent.address === address && parent.kind === 'ac' && parent.document.present &&
    !nodeAssignee(parent) && contractDigest(parent) === digest;
  need(valid(current) && current.historical === false && !excludedNodeTag(current, config.joppa.excludeTags) &&
    current.current_revision === revision + (native ? 2 : 0), 'The owning AC is held or changed');
  if (!native) return;
  const before = await at(revision), stopped = await at(revision + 1);
  const tags = before.document.data.tags ?? [], comment = current.annotations?.comments?.[note.id];
  need([before, stopped].every(parent => valid(parent) && parent.historical === true &&
    parent.current_revision === current.current_revision) && before.document.revision === revision &&
    stopped.document.revision === revision + 1 && Array.isArray(tags) && !tags.includes(tag) &&
    comment?.text === note.text && !comment.withdrawn, 'Missing declined parent stop');
  const next = [...new Set([...tags, tag])];
  need(equal(stopped.document.data, {...before.document.data, tags: next}) &&
    equal({...current.document.data, tags: current.document.data.tags ?? []}, {...before.document.data, tags}),
  'Unexpected changes during the parent stop');
  return {op: 'save_object', kind: 'ac', id: address.slice(3), revision, data: {tags: next}, reason: note.text};
}

async function released(config, run, node, at, nonce, query) {
  const {task, claim, result, deferredOutcome: {receipt, receiptSha256}} = run;
  const held = claim.tasks[0], revision = held.revision + 1, tag = config.infrastructureHoldTag;
  const save = run.claimRequest.operations[0].command;
  need(tag && tag === run.config.infrastructureHoldTag && config.joppa.excludeTags.includes(tag) &&
    Number.isSafeInteger(held.revision) && run.taskRevision + 1 === held.revision && run.claimRequest.operations.length === 1 &&
    save.op === 'save_object' && save.kind + ':' + save.id === task && save.revision === run.taskRevision &&
    equal(save.data, {assignee: claim.assignee}) && at.address === task && at.historical === true &&
    at.current_revision === revision && at.revision === held.revision && at.document.revision === held.revision &&
    at.document.present === true && nodeAssignee(at) === claim.assignee && contractDigest(at) === held.digest &&
    at.document.parent === held.parent.address && !(at.document.data.tags ?? []).includes(tag), 'Missing original held revision');
  const file = digest({claim, execution: run.executionId, nonce}) + '.release.json';
  need(receipt.startsWith(config.sourceRoot + path.sep) && path.basename(path.dirname(receipt)) === 'declined-holds' &&
    path.basename(receipt) === file, 'Different decline receipt');
  const raw = read(receipt, 0o077), {status, arguments: args, result: reply} = JSON.parse(raw);
  const {workspace, alias, operations} = args, text = result.error;
  need(typeof text === 'string' && text.trim() && Array.isArray(operations) && [2, 3].includes(operations.length) &&
    equal(Object.keys(args).sort(), ['alias', 'operations', 'request_id', 'workspace']), 'Invalid decline arguments');
  const native = operations.length === 3, target = native ? held.parent.address : task;
  const note = {op: 'note', target, id: 'tester-declined-' + digest([receipt, target]).slice(0, 32), text};
  const parent = await releaseParent(query, config, held, tag, native, note);
  const changes = native ? {assignee: null} : {assignee: null, tags: [...(at.document.data.tags ?? []), tag]};
  const command = {op: 'save_object', kind: 'task', id: task.slice(5), revision: held.revision, data: changes, reason: text};
  const data = {...at.document.data, ...changes};
  delete data.assignee;
  need(node.address === task && node.kind === 'task' && node.historical === false && !nodeAssignee(node) &&
    node.current_revision === revision && node.revision === revision && !node.blocked && !node.parent_changed &&
    equal(node.document, {...at.document, revision, data}) && contractDigest(node) === held.digest &&
    equal(result.tasks, [{address: task, revision, status: 'infra_hold'}]), 'The released Task changed');
  const expected = native ? [command, parent, note] : [command, note];
  const saved = reply.results[0], recorded = reply.results.at(-1), stopped = reply.results[1];
  need(hash(raw) === receiptSha256 && status === 'confirmed' && workspace === config.workspace && alias === 'crew/tester' &&
    args.request_id === 'tester-' + digest({workspace, alias, operations}) && equal(operations, expected.map(command => ({command}))) &&
    reply.results.length === expected.length && saved.command.op === 'save_object' && saved.object.address === task &&
    saved.object.revision === revision && saved.object.parent_revision === held.parent.revision &&
    (!native || stopped.command.op === 'save_object' && stopped.object.address === target &&
      stopped.object.revision === held.parent.revision + 1) &&
    recorded.command.op === 'note' && recorded.command.target === target && recorded.command.id === note.id,
  'Unconfirmed release or different release operations');
  return {address: held.parent.address, revision: held.parent.revision + (native ? 2 : 0)};
}

function reviewed(run, artifacts, checkout) {
  const native = path.dirname(artifacts), file = name => path.join(artifacts, name);
  const {nonce, folder, schema} = json(file('tester-offer.json'));
  need(schema === 1 && /^[a-f0-9-]{36}$/.test(nonce) && folder === file('tester-offers/' + nonce) &&
    equal(fs.readdirSync(file('tester-offers')), [nonce]) && !exists(path.join(folder, 'prepared.json')) &&
    equal(json(path.join(folder, 'decision.json')), {nonce, state: 'declined',
      reason: 'GROUP_RETURN: Expected the reviewed replacement for this claim'}), 'Different or competing offer');
  const offer = json(path.join(folder, 'request.json')), {commit, tree, base} = offer;
  const repair = run.repairDelivery, correction = repair.group.last.correction;
  need(offer.schema === 1 && offer.nonce === nonce && offer.run_dir === native && offer.artifacts === artifacts &&
    offer.paths.crew === run.workflow.root && offer.paths.engine === run.config.engine &&
    offer.repository === run.repository.id && base === repair.group.base && tree === correction.merged && oid(commit) &&
    path.dirname(path.dirname(offer.review_manifest)) === path.join(native, 'steps') &&
    path.basename(offer.review_manifest) === 'manifest.jsonl',
  'The declined request changed');
  const {candidate, reviews} = json(file('exchange.json'));
  const rows = read(offer.review_manifest).toString().trim().split(/\r?\n/).map(line => JSON.parse(line));
  need(equal(rows.map(row => row.slug).sort(), Object.keys(reviews).sort()) &&
    rows.every(row => row.ok === true && row.rc === 0 && row.timed_out === false && row.signal === 'CLEAR') &&
    candidate.head === commit && candidate.tree === tree &&
    equal(read(file('reviewed-tree.txt')).toString().trim().split(/\s+/), [tree, commit]) &&
    Object.keys(reviews).length && Object.values(reviews).every(row => row.verdict === 'CLEAR' && row.tree === tree),
  'Missing clear review for the exact commit');
  const pointer = json(file('fast-gate-current.json')), dir = path.dirname(pointer.receipt);
  need(path.dirname(dir) === file('gates') && path.basename(pointer.receipt) === 'receipt.json', 'Different gate path');
  const raw = read(pointer.receipt), gate = JSON.parse(raw);
  need(hash(raw) === pointer.sha256 && gate.run === native && gate.task === run.executionId && gate.cwd === checkout &&
    gate.repository === run.repository.path && gate.base === commit && gate.tree === tree &&
    gate.passed === true && gate.execution_finished === true && gate.unchanged === true &&
    equal(gate.commands, json(file('fast-gate-plan.json'))) && gate.commands.length &&
    gate.checks.length === gate.commands.length && gate.checks.every((check, i) =>
      check.command === gate.commands[i] && check.cwd === checkout && check.exit_code === 0 &&
      check.timed_out === false && check.stdout_matches === true && check.log === path.join(dir, (i + 1) + '.log') &&
      hash(read(check.log)) === check.sha256), 'Fast gate changed');
  return {nonce, commit, tree, base, branch: repair.branch, receiptSha256: run.deferredOutcome.receiptSha256};
}

function restored(run, artifacts, checkout, {commit, tree, base}) {
  const alt = path.join(checkout, '.git/objects/info/alternates'), recovery = run.deferredOutcome.recovery;
  need(!exists(alt) || read(alt).toString().trim() === path.join(run.repository.path, '.git/objects'), 'Different object source');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  Object.assign(env, {GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_NO_REPLACE_OBJECTS: '1'});
  const git = laneGit(checkout, {allowAlternates: true, env});
  const parent = json(path.join(artifacts, 'manual-fix.json')).repair_head, repair = run.repairDelivery;
  need(oid(parent) && git('rev-parse', '--verify', 'HEAD^{commit}') === commit &&
    git('rev-parse', '--verify', 'HEAD^{tree}') === tree && git('show', '-s', '--format=%P', commit) === parent &&
    git('show', '-s', '--format=%P', parent) === repair.head + ' ' + base &&
    git('rev-parse', '--verify', parent + '^{tree}') === repair.group.last.correction.before &&
    !git('status', '--porcelain', '--untracked-files=all'), 'Different reviewed checkout or merge parents');
  const diff = laneGit(checkout, {allowAlternates: true, env, encoding: 'buffer'});
  need(recovery.base === base && recovery.tree === tree && recovery.patch === path.join(run.runFolder, 'artifacts/recovery.patch') &&
    hash(read(recovery.patch)) === recovery.sha256 &&
    hash(diff('diff', '--binary', '--full-index', base, commit)) === recovery.sha256 &&
    diff('diff', '--binary', '--abbrev=8', base + '...' + commit).equals(read(path.join(artifacts, 'diff.patch'))),
  'The restored commit differs from the recovery patch');
}

export async function declinedProof(config, node, query, run, artifacts, checkout) {
  stopped(config, run, artifacts, checkout);
  const proof = reviewed(run, artifacts, checkout);
  const address = run.task, claimRevision = run.claim.tasks[0].revision;
  const at = await query('joppa_objects', {address, revision: claimRevision});
  const parent = await released(config, run, node, at, proof.nonce, query);
  restored(run, artifacts, checkout, proof);
  const current = await query('joppa_objects', {address});
  need(equal(current.document, node.document) && current.historical === false && current.address === address &&
    current.current_revision === node.current_revision && !nodeAssignee(current), 'The release is stale');
  const ac = await query('joppa_objects', {address: parent.address, fields: ['revision', 'present', 'data.tags']});
  need(ac.address === parent.address && ac.historical === false && ac.document.present &&
    ac.current_revision === parent.revision, 'The parent changed during recovery');
  return {claimed: {...at, historical: false, current_revision: claimRevision},
    proof: {revision: node.current_revision, claimRevision, parent, ...proof}};
}
