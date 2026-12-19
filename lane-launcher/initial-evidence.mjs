// Confirm a host timeout before any Task branch or worktree content existed.
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {isDeepStrictEqual as equal} from 'node:util';
import {createHash} from 'node:crypto';
import {inspectInitialCheckout} from './checkout-recovery.mjs';

export const need = (ok, reason) => { if (!ok) throw new Error('INITIAL_TIMEOUT: ' + reason); };
export const hash = data => createHash('sha256').update(data).digest('hex');
function owned(file, directory = false, mask = 0o022) {
  const s = fs.lstatSync(file);
  need(fs.realpathSync(file) === file && s.uid === process.getuid() && !(s.mode & mask) &&
    (directory ? s.isDirectory() : s.isFile() && s.nlink === 1), 'Unexpected owner, mode or path');
  return s;
}
export function read(file, mask) {
  owned(file, false, mask);
  return fs.readFileSync(file);
}

export function inventory(checkout) {
  const entries = [];
  for (const name of fs.readdirSync(checkout, {recursive: true}).sort()) {
    const file = path.join(checkout, name);
    const dir = fs.lstatSync(file).isDirectory(), s = owned(file, dir);
    entries.push([name, s.dev, s.ino, s.mode, s.ctimeMs, dir ? null : hash(read(file))]);
  }
  const open = spawnSync('lsof', ['-nP', '-t', '+D', checkout], {encoding: 'utf8', timeout: 15000});
  need(!open.error && open.status === 1 && !open.stdout && !open.stderr, 'Cannot rule out open checkout files');
  return hash(JSON.stringify(entries));
}

function terminal(run) {
  const r = run.result, err = r?.outcomeError;
  need(r?.status === 'failed' && r.code === 2 && r.held === true && !r.signal && r.blocked === false &&
    r.reasonCode === 'OUTCOME_UNCONFIRMED' && err?.message?.startsWith('Missing or unsafe lane-base.') &&
    r.error === 'JOPPA_OUTCOME_UNCONFIRMED: ' + err.message && equal(err.requests, []) && !err.rpcError && !err.toolError &&
    !r.tasks && !r.released && !r.publicationUncertain && !r.handoffPending && !r.cleanupError && !r.postLandWarning &&
    !run.releaseConfirmed && !run.recovery && !run.retained && !run.deferredCheckout && !run.deferredOutcome &&
    !run.interruptedRecovery && !run.outcomeRecovery && !run.initialTimeout && !run.resume && !run.finalizeOnly &&
    !run.overtimeRecord && !run.claim?.ticket?.overtimeRecovery, 'Expected one held failure before publication');
  const claims = run.claim.tasks, capture = run.claimRequest?.operations, notes = run.failureRequest?.operations;
  const claim = claims[0], save = capture?.[0]?.command, note = notes?.[0]?.command;
  need(claims.length === 1 && claim.address === run.task && claim.revision === run.claim.revision &&
    run.taskRevision + 1 === claim.revision && run.claim.status === 'in_progress' &&
    capture?.length === 1 && save.op === 'save_object' && save.kind + ':' + save.id === run.task &&
    save.revision === run.taskRevision && equal(save.data, {assignee: run.claim.assignee}) &&
    notes?.length === 1 && note.op === 'note' && note.target === run.task &&
    Object.keys(run).filter(k => k.endsWith('Request')).length === 2, 'Claim or durable request differs');
}

function native(run, dir) {
  const hashes = {};
  const bytes = file => {
    const data = read(file);
    hashes[path.relative(dir, file)] = hash(data);
    return data.toString();
  };
  const json = file => JSON.parse(bytes(file));
  need(equal(json(path.join(dir, 'outcome-error.json')), run.result.outcomeError), 'Outcome error changed');
  owned(run.runFolder, true);
  const names = fs.readdirSync(run.runFolder);
  need(names.length === 1, 'Expected one native run');
  const folder = path.join(run.runFolder, names[0]), artifacts = path.join(folder, 'artifacts');
  owned(folder, true);
  owned(artifacts, true);
  const outcomeFile = path.join(folder, 'outcome.json'), outcome = json(outcomeFile);
  const mtime = fs.statSync(outcomeFile).mtimeMs;
  need(outcome.outcome === 'failed' && outcome.exit_code === 2 && outcome.steps === 3 &&
    outcome.error?.node === 'notify_failure' && outcome.error.signal === '__failed__' &&
    outcome.run_id && names[0].endsWith('-' + outcome.run_id) &&
    mtime >= Date.parse(run.worker.startedAt) && mtime <= Date.parse(run.result.finishedAt) + 1,
  'Native outcome differs');
  const journal = bytes(path.join(folder, 'journal.jsonl')).trim().split('\n').map(JSON.parse);
  const transitions = journal.map(r => [r.step, r.node, r.signal, r.next, r.rc, r.timed_out]);
  need(journal.every(r => r.kind === 'decision' && r.attempts === 1 && r.fallback === false) &&
    equal(transitions, [[1, 'prepare', 'READY', 'create_worktree', 0, false],
      [2, 'create_worktree', '__timeout__', 'notify_failure', 124, true],
      [3, 'notify_failure', '__failed__', '__exit_fail__', 1, false]]), 'Unexpected native history');
  const files = ['claim.json', 'brief-snapshot.json', 'prompt-rules', 'origin.json', 'failure.txt'];
  need(fs.readdirSync(artifacts).every(name => files.includes(name)), 'Unexpected output or handoff evidence');
  const origin = json(path.join(artifacts, 'origin.json'));
  const message = 'lane stopped on create_worktree (__timeout__) for ' + run.executionId + '.';
  need(origin.signal === 'OVER_TIME' && origin.node === 'create_worktree' && origin.message.trim() === message &&
    bytes(path.join(artifacts, 'failure.txt')).trim() === 'OVER_TIME: ' + message, 'Timeout report differs');
  for (const file of [path.join(artifacts, 'claim.json'), path.join(dir, 'lane', 'launch-claim.json')]) {
    const claim = json(file);
    need(Object.keys(run.claim).every(key => equal(claim[key], run.claim[key])), 'Saved claim differs');
  }
  return hashes;
}

export function evidence(file, lock) {
  const dir = path.dirname(file);
  need(path.basename(file) === 'launch.json', 'Select one launch.json');
  owned(dir, true, 0o077);
  const bytes = read(file, 0o077), run = JSON.parse(bytes);
  terminal(run);
  const {checkout, sourceConfig} = inspectInitialCheckout(run, dir, lock);
  const proof = {launch: hash(bytes), clone: run.hostCheckout.sha256, sourceConfig,
    native: native(run, dir), inventory: inventory(checkout)};
  need(read(file, 0o077).equals(bytes), 'Launch changed during inspection');
  return {run, bytes, proof};
}
