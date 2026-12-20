// Confirm a final review rejection of an ordinary repair. No retired manual kit exists on this route.
import fs from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual as equal} from 'node:util';
import {hash, need} from './group-repair.mjs';
import {read} from './initial-evidence.mjs';

export function checkNativeRepair(config, run, repair, dir, claim, prepared) {
  const {run_dir, joppa_url, excluded_tags, ...held} = claim;
  need(equal(held, run.claim) && run_dir === dir && joppa_url === config.joppa.url &&
    equal(excluded_tags, run.config.joppa.excludeTags ?? []) && equal(held.ticket.integrationRepair, repair) &&
    Array.isArray(prepared.conflicts) && equal(prepared, {...repair, targetHead: run.recoveryBase, conflicts: prepared.conflicts}),
  'Different native claim or prepared repair');
}

// Follow only the repair and review transitions that can lead to this terminal rejection.
const transitions = {
  implement_code: {OK: 'prepare_review', CODEX_WAIT: 'codex_wait'},
  codex_wait: {READY: 'implement_code'},
  prepare_review: {SNAPSHOT: 'expert_review', GATE_FAIL: 'reject_gate', CONFLICT: 'git_fix', COMMIT_REJECTED: 'commit_fix'},
  git_fix: {OK: 'prepare_review'},
  commit_fix: {OK: 'prepare_review', GATE_FAIL: 'reject_gate'},
  expert_review: {__done__: 'expert_review_synthesis'},
  expert_review_synthesis: {REJECT: 'reject_gate'},
  reject_gate: {PANEL_REJECTED: 'implement_code'}
};

function retry(row) {
  const edges = Object.hasOwn(transitions, row.node) && transitions[row.node];
  return edges && Object.hasOwn(edges, row.signal) && edges[row.signal] === row.next;
}

function terminalReview(journal, outcome, name, origin, feedback, text) {
  const rows = journal.trim().split('\n').map(line => JSON.parse(line));
  const tail = [['prepare_review', 'SNAPSHOT'], ['expert_review', '__done__'], ['expert_review_synthesis', 'REJECT'],
    ['reject_gate', 'REVIEW_LOOP'], ['notify_failure', '__default__']];
  const last = rows.slice(-tail.length), closing = last[3];
  need(rows.length >= 9 && rows[0].node === 'prepare' && rows[0].signal === 'READY' &&
    rows[1].node === 'create_worktree' && rows[1].signal === 'DELIVERY_REPAIR' &&
    rows[2].node === 'delivery_repair' && rows[2].signal === 'READY' && rows[2].next === 'implement_code' &&
    rows.every((row, i) => row.step === i + 1 && row.next === (rows[i + 1]?.node ?? '__exit_fail__') &&
      !row.timed_out && !row.fallback && (['implement_code', 'git_fix', 'commit_fix'].includes(row.node) || !row.harness)) &&
    rows.slice(3, -tail.length).every(retry) &&
    rows.filter(row => row.node === 'expert_review_synthesis' && row.signal === 'REJECT').length === 3 &&
    rows.filter(row => row.signal === 'GATE_FAIL').length <= 2 &&
    tail.every(([node, signal], i) => last[i].node === node && last[i].signal === signal &&
      (i === 1 ? last[i].kind === 'pool' : last[i].kind === 'decision' && last[i].rc === 0 && last[i].attempts === 1)) &&
    typeof feedback.message === 'string' && feedback.node === last[2].node && feedback.signal === 'REJECT' && feedback.message === last[2].message &&
    origin.node === closing.node && origin.signal === closing.signal && outcome.outcome === 'failed' &&
    outcome.exit_code === 2 && outcome.steps === rows.length && outcome.run_id && name.endsWith('-' + outcome.run_id) &&
    closing.log_dir === 'steps/' + String(closing.step).padStart(3, '0') + '-reject_gate',
  'Expected a terminal review loop after an ordinary repair');
  const log = text(closing.log_dir + '/attempt-1-shell.txt');
  need(log.includes('<signal:REVIEW_LOOP>' + closing.message + '</signal:REVIEW_LOOP>'), 'Different terminal review log');
  return last[0].step;
}

export function reviewLoop(config, run, reportHash, gateHash) {
  const names = fs.readdirSync(run.runFolder), name = names[0];
  need(names.length === 1 && /^[\w-]+$/.test(name) && !run.repairDelivery.group &&
    !run.repairPlanReturn && !run.repairGate && !run.overtimeRecord && !run.overtimeAttempt &&
    !run.claim.ticket.overtimeRecovery && !run.overtimeRequest, 'Expected one ordinary rejected repair');
  const dir = path.join(run.runFolder, name), artifacts = path.join(dir, 'artifacts');
  need(!fs.readdirSync(artifacts).some(file => file.startsWith('manual-fix')), 'Unexpected manual import');
  const packet = {};
  const bytes = file => {
    const raw = read(path.join(dir, file));
    packet[file] = file === 'artifacts/claim.json' ? hash(raw) : raw.toString('base64');
    return raw;
  };
  const text = file => bytes(file).toString(), json = file => JSON.parse(bytes('artifacts/' + file + '.json'));
  checkNativeRepair(config, run, run.repairDelivery, dir, json('claim'), json('integration-repair-prepared'));
  const exchange = bytes('artifacts/exchange.json'), {candidate, reviews, feedback} = JSON.parse(exchange);
  need(hash(exchange) === reportHash && [candidate.head, candidate.tree].every(id => /^[a-f0-9]{40}$/.test(id)) &&
    equal(text('artifacts/reviewed-tree.txt').trim().split(/\s+/), [candidate.tree, candidate.head]) &&
    Object.values(reviews).some(row => row.verdict === 'REJECT' && row.tree === candidate.tree),
  'No rejection for the exact reviewed candidate');
  const step = terminalReview(text('journal.jsonl'), JSON.parse(text('outcome.json')), name, json('origin'), feedback, text);
  const pointer = json('fast-gate-current'), gateDir = path.dirname(pointer.receipt);
  need(path.dirname(gateDir) === path.join(artifacts, 'gates') && /^[a-f0-9]{32}$/.test(path.basename(gateDir)) && path.basename(pointer.receipt) === 'receipt.json' &&
    equal(pointer, json('gates/current')) && pointer.sha256 === gateHash, 'Different final gate pointer');
  const receipt = bytes(path.relative(dir, pointer.receipt)), gate = JSON.parse(receipt);
  need(hash(receipt) === gateHash && gate.run === dir && run.executionId && gate.task === run.executionId &&
    gate.repository === run.repository.path && gate.cwd === run.hostCheckout.checkout && gate.workflow_step === step &&
    gate.base === candidate.head && gate.tree === candidate.tree && gate.passed === true &&
    gate.execution_finished === true && gate.unchanged === true && !gate.interrupted,
  'The final gate does not confirm the reviewed tree');
  const patch = bytes('artifacts/diff.patch');
  need(patch.length > 0, 'Missing the rejected patch');
  const report = Buffer.from(JSON.stringify(packet));
  return {report, patch, rejected: {kind: 'review_loop', name, reportHash, gateHash, reviewHash: hash(report),
    rejectedTree: candidate.tree, rejectedHead: candidate.head, patchHash: hash(patch), previousBase: run.recoveryBase}};
}

export function confirmLoop(config, task, tester) {
  need(/^[a-f0-9-]{36}$/.test(tester.run), 'Invalid previous launch ID');
  const raw = read(path.join(config.stateDir, 'runs', tester.run, 'launch.json'), 0o077), run = JSON.parse(raw);
  need(hash(raw) === tester.launchHash && run.task === task && run.claim.runId === tester.run, 'Different review launch');
  const {rejected} = reviewLoop(config, run, tester.reportHash, tester.gateHash);
  need(equal(tester, {...tester, ...rejected}), 'The original review evidence changed');
}

// Work only in the temporary bare repository. Rebuild the old tree before moving it to the new target.
export function loopTree(git, tmp, {tester, patch}, target, hasScopedChange) {
  const {previousBase, rejectedTree, patchHash} = tester;
  need(hash(patch) === patchHash, 'Different rejected patch');
  git('merge-base', '--is-ancestor', previousBase, target);
  fs.writeFileSync(path.join(tmp, 'rejected.patch'), patch, {flag: 'wx', mode: 0o600});
  git('read-tree', previousBase);
  git('apply', '--cached', '--binary', '--whitespace=nowarn', 'rejected.patch');
  need(git('write-tree') === rejectedTree, 'Cannot reproduce the rejected tree');
  const base = '--merge-base=' + previousBase;
  const result = git('merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', base, rejectedTree, target);
  if (result.length > 1) {
    const unchanged = git('merge-tree', '--write-tree', '--no-messages', base, '-Xours', rejectedTree, target);
    need(hasScopedChange(unchanged), 'The resolution repeats the rejected changes');
  }
  return result;
}
