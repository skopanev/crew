// Only a single, proven pressure stop before review can continue under its original claim.
import fs from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual as equal} from 'node:util';
import {bytes, directory, exists, json, marker, need, policy, policyFor, sha} from './host-pressure.mjs';
import {sourceGapInstructions} from './source-gap.mjs';
import {descriptorStop} from './descriptor-stop.mjs';
import {hostWriterGone} from './host-cleanup.mjs';
import {pressureEvidence} from './pressure-invocation.mjs';
import {overtimeContexts} from './overtime-policy.mjs';
import {alive} from './runtime.mjs';
import {checkoutPath, laneGit} from './retained-checkout.mjs';
import {laneAssignee} from './claim-files.mjs';
import {executionId} from './joppa-common.mjs';
import {workflowDigest, workflowTreeDigest, supportsOvertimeRecovery} from './workflow-config.mjs';

export function pressureHistoryProof(run, record, manual, requeue) {
  const root = directory(run.runFolder), names = fs.readdirSync(root);
  need(root === path.join(directory(run.hostStartup.control), 'runs') && names.length === 1,
    'expected one native run');
  const folder = directory(path.join(root, names[0])), artifacts = directory(path.join(folder, 'artifacts'));
  const journal = bytes(path.join(folder, 'journal.jsonl')), outcome = bytes(path.join(folder, 'outcome.json'));
  const terminal = JSON.parse(outcome), origin = json(path.join(artifacts, 'origin.json'));
  const rows = journal.toString().trim().split('\n').map(line => JSON.parse(line));
  const route = [['prepare', 'READY'], ['create_worktree', 'READY'], ['implement_code', 'HOLD']];
  // A new claim can import a correction after one rejected review. Never continue the rejected workflow.
  const repair = requeue && run.repairDelivery;
  const rejected = requeue && rows.length === (repair ? 11 : 10);
  if (rejected) route.splice(2, 1, ['implement_code', 'OK'], ['prepare_review', 'SNAPSHOT'],
    ['expert_review', '__done__'], ['expert_review_synthesis', 'REJECT'], ['reject_gate', 'PANEL_REJECTED'],
    ['implement_code', 'OK'], ['prepare_review', 'HOLD']);
  else if (manual) route.splice(1, 2, ['create_worktree', 'HOLD']);
  else if (!repair && rows.length === 5) route.splice(2, 1, ['implement_code', 'OK'], ['prepare_review', 'HOLD']);
  if (repair) {
    route.splice(1, 1, ['create_worktree', 'DELIVERY_REPAIR'], ['delivery_repair', 'READY']);
    if (rows.length === 6) route.splice(3, 1, ['implement_code', 'OK'], ['prepare_review', 'HOLD']);
    need(!repair.group && repair.reason !== 'MERGE_CONFLICT' &&
      equal(json(path.join(artifacts, 'integration-repair-prepared.json')),
        {...repair, targetHead: requeue.base, conflicts: []}), 'expected one clean delivery repair');
  }
  const pool = i => rejected && i === (repair ? 5 : 4);
  route.push(['notify_failure', '__default__']);
  const steps = route.map(([node], i) => String(i + 1).padStart(3, '0') + '-' + node);
  const binding = record.stops[0].binding, index = route.length - 2;
  need(terminal.outcome === 'failed' && terminal.exit_code === run.result.code &&
    terminal.error?.code === 'SIGNAL_FAIL' && terminal.error.node === 'notify_failure' &&
    equal(rows.map(row => [row.node, row.signal]), route) &&
    rows.every((row, i) => row.step === i + 1 && (pool(i)
      ? row.kind === 'pool' && row.inputs_total === 2 && row.inputs_ok === 2 && row.min_success === 2
      : row.attempts === 1 && row.fallback === false && !row.inputs_total)) &&
    equal(fs.readdirSync(directory(path.join(folder, 'steps'))).sort(), steps) &&
    !binding.seat && binding.folder === folder && binding.step === index + 1 &&
    binding.attempt === String(index + 1).padStart(3, '0') + '.p1' && binding.node === route[index][0] &&
    origin.node === binding.node && origin.signal === 'HOLD' && !origin.previous &&
    !['landing.txt', 'tester-offer.json', 'verification.txt'].some(name => exists(path.join(artifacts, name))) &&
    record.snapshot.patch === path.join(artifacts, 'recovery.patch'), 'ambiguous history, retry or publication');
  if (requeue) {
    need(equal(json(path.join(artifacts, 'claim.json')), {...run.claim, run_dir: folder,
      joppa_url: run.config.joppa.url, excluded_tags: run.config.joppa.excludeTags ?? []}) &&
      rows.every((row, i) => row.next === (route[i + 1]?.[0] ?? '__exit_fail__') &&
        row.log_dir === 'steps/' + steps[i] && !row.timed_out &&
        (pool(i) || row.kind === 'decision' && (row.rc === 0 ||
          i === index && row.node === 'implement_code' && row.rc === 10))), 'unexpected requeue history');
    if (rejected) {
      const reviewed = bytes(path.join(artifacts, 'reviewed-tree.txt')).toString().split('\n')[0];
      need(/^[a-f0-9]{40}$/.test(reviewed) && reviewed !== record.snapshot.tree &&
        requeue.rejectedJournal === sha(journal), 'review the rejected attempt and pin its journal');
    } else need(requeue.rejectedJournal === undefined, 'unexpected rejected journal');
  }
  if (manual) need(terminal.run_id === binding.run && terminal.steps === rows.length &&
    rows.every((row, i) => row.kind === 'decision' && !row.timed_out && row.rc === 0 &&
      row.next === (route[i + 1]?.[0] ?? '__exit_fail__') && row.log_dir === 'steps/' + steps[i]) &&
    origin.message === rows[1].message, 'unexpected manual import history');
  return {journal: sha(journal), outcome: sha(outcome), origin: sha(JSON.stringify(origin))};
}

// Without pins.base the held source and the continuation share one target.
export const heldSource = pins => pins.base === undefined ? {base: pins.target, tree: pins.tree} : {base: pins.base, tree: pins.held};

function source(run, checkout, pins) {
  const held = heldSource(pins);
  const owner = run.discardCheckout, saved = run.hostCheckout, proof = json(saved.file);
  const stat = fs.lstatSync(directory(checkout)), dot = directory(path.join(checkout, '.git'));
  const gitStat = fs.lstatSync(dot);
  need(owner.path === checkoutPath(run) && !owner.removed && !owner.discardedPath &&
    saved.checkout === owner.path && saved.sha256 === sha(bytes(saved.file)) &&
    proof.checkout === owner.path && proof.executionId === run.executionId && proof.source === run.repository.path &&
    [owner, saved, proof].every(s => s.dev === stat.dev && s.ino === stat.ino) &&
    proof.git.dev === gitStat.dev && proof.git.ino === gitStat.ino, 'checkout identity changed');
  const env = {PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1'};
  const git = laneGit(checkout, {env});
  need(sha(git('remote', 'get-url', 'origin')) === proof.origin &&
    git('symbolic-ref', '-q', 'HEAD') === 'refs/heads/ticket-' + run.executionId &&
    git('rev-parse', '--verify', 'HEAD^{commit}') === pins.head &&
    git('rev-parse', '--verify', 'HEAD^{tree}') === held.tree &&
    bytes(path.join(dot, 'lane-base')).toString().trim() === held.base &&
    !git('status', '--porcelain', '--untracked-files=all', '--ignored') &&
    !git('ls-files', '-v').split('\n').some(row => /^[a-zS] /.test(row)) &&
    !git('for-each-ref', '--format=%(refname)', 'refs/stash', 'refs/replace'), 'branch, tree or checkout changed');
  git('merge-base', '--is-ancestor', held.base, pins.head);
  if (run.repairDelivery) git('merge-base', '--is-ancestor', run.repairDelivery.head, pins.head);
  if (pins.descriptor !== undefined) need(git('show', '-s', '--format=%P', pins.head) === pins.target,
    'unexpected correction parent');
  return {index: sha(bytes(path.join(dot, 'index'))), gitConfig: sha(bytes(path.join(dot, 'config'))), origin: proof.origin};
}

// One confirmed host stop: stopped writers, the original policy and one matching receipt.
function stoppedHost(run, reason, repair = false) {
  const {result, config} = run;
  need(result?.status === 'held' && result.reasonCode === reason && result.held === true &&
    result.released === false && result.blocked === false && result.completed === false &&
    result.code === 2 && Number.isFinite(Date.parse(result.finishedAt)) && !result.signal &&
    !result.publicationUncertain && !result.cleanupError && !result.handoffPending && !result.postLandWarning &&
    !run.pressureContinuation && (repair || !run.repairDelivery) && !run.retained && !run.resume && !run.finalizeOnly &&
    !run.recovery && !run.deferredOutcome && !run.interruptedRecovery && !run.outcomeRecovery &&
    !Object.keys(run).some(key => key !== 'claimRequest' && /Request$|Confirmed$/.test(key)) &&
    run.hostStartup.holdProtocol === 1 && !alive(run.worker.pid) && hostWriterGone(run) &&
    !marker(config.sharedLockDir), 'expected a stopped, confirmed host hold');
  need(equal(policy(run.hostStartup.control), policyFor(run)), 'original policy changed');
}

export function confirmedStop(run) {
  return verifyStop(run, false);
}

function verifyStop(run, repair) {
  stoppedHost(run, 'HOST_PRESSURE', repair);
  const {claim, pressureHold: hold, config} = run;
  need(!hold.error, 'invalid pressure evidence');
  const root = run.hostStartup.control, stops = pressureEvidence(root);
  need(stops.length === 1, 'stop or original policy changed');
  const episode = stops[0].source.episode;
  need(hold.receipt === path.join(config.stateDir, 'pressure-holds', claim.id, episode + '.json'), 'wrong hold receipt');
  const receipt = bytes(hold.receipt), record = JSON.parse(receipt);
  need(equal(record, {schema: 1, claim: policyFor(run), episode, stops, snapshot: hold.snapshot,
    contexts: overtimeContexts(claim.contexts), repository: run.repository.id}), 'hold receipt changed');
  return {record, receipt: sha(receipt)};
}

export function proveHold(run, dir, pins, checkout) {
  return prove(run, dir, pins, checkout, false);
}

export function proveRequeue(run, dir, pins, checkout) {
  need(pins.descriptor === undefined && run.claim.tasks.length === 1 && !run.pressureRequeue,
    'expected a single unreserved pressure claim');
  return prove(run, dir, pins, checkout, true);
}

function prove(run, dir, pins, checkout, requeue) {
  const {claim, workflow, pressureHold: hold, config} = run, ticket = claim.ticket, held = heldSource(pins);
  const manual = pins.descriptor !== undefined;
  if (manual) stoppedHost(run, 'HOLD_UNCONFIRMED');
  const repair = requeue && run.repairDelivery;
  const stop = manual ? descriptorStop(run, pins) : verifyStop(run, Boolean(repair));
  const expected = {...claim.tasks[0].ticket, bindingNodeLimit: ticket.bindingNodeLimit};
  if (repair) {
    need(pins.repairHead === repair.head && pins.repairBranch === repair.branch && repair.target === run.repository.targetBranch &&
      Number.isSafeInteger(pins.attempts) && pins.attempts >= 0 && !repair.group &&
      hold.snapshot.sha256 === pins.sha256 && bytes(hold.snapshot.patch).length > 0,
    'repair pins or saved changes missing');
    expected.integrationRepair = repair;
    if (ticket.sourceGap) expected.sourceGap = sourceGapInstructions;
    if (ticket.sources) {
      need(ticket.sources.every(s => claim.contexts.some(c => c.address === s.address && c.revision === s.revision)),
        'repair source revision changed');
      expected.sources = ticket.sources;
    }
  }
  need(claim.runId === pins.run && path.basename(dir) === pins.run && claim.assignee === laneAssignee(pins.run) &&
    claim.workspace === run.workspace && claim.actor === run.joppaWorker.actor && claim.status === 'in_progress' &&
    claim.address === pins.task && run.task === pins.task && claim.id === executionId(pins.task) &&
    run.executionId === claim.id && claim.revision === pins.revision && claim.tasks[0].revision === pins.revision &&
    ticket.address === pins.task && ticket.revision === pins.revision && equal(ticket, expected) &&
    !ticket.tasks && (repair || !ticket.integrationRepair) && !ticket.recovery && !ticket.readyBranch && !ticket.overtimeRecovery &&
    run.deliveryBranch === (repair ? repair.branch : 'ticket-' + claim.id + '-' + pins.run) && run.recoveryBase === held.base &&
    path.dirname(run.hostStartup.control) === dir && run.hostCheckout.file === path.join(dir, 'host-checkout.json'),
  'expected one original source claim');
  need(workflow.digest === workflowDigest(workflow.file) && (requeue || workflow.digest === workflowDigest(workflow.source)) &&
    workflow.treeDigest === workflowTreeDigest(workflow.root) && supportsOvertimeRecovery(workflow.file) &&
    config.workflow === workflow.file, 'pinned workflow changed');
  const historyProof = pressureHistoryProof(run, stop.record, manual, requeue && pins), patch = bytes(hold.snapshot.patch);
  need(hold.snapshot.base === held.base && hold.snapshot.tree === held.tree &&
    hold.snapshot.sha256 === pins.sha256 && pins.sha256 === sha(patch) &&
    (patch.length > 0 || !manual && pins.head === held.base &&
      (requeue ? !pins.rejectedJournal : pins.base === undefined)), 'different saved source');
  return {...historyProof, ...source(run, checkout, pins), ...(manual ? {manual: stop.manual} : {}), receipt: stop.receipt, size: patch.length};
}
