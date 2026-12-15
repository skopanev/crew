// A legacy shell can remove a clean checkout before the host records its recovery outcome.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {overtimeRecoveryInput} from './overtime-recovery.mjs';
import {released} from './claim-guard.mjs';
import {OVERTIME_FIELD, overtimeState} from './overtime-policy.mjs';
const need = (ok, message) => { if (!ok) throw new Error('RECOVERY_CONFLICT: ' + message); };
const plain = file => {
  need(fs.lstatSync(file).isFile() && fs.realpathSync(file) === file, 'cleanup evidence is not a plain file');
  return fs.readFileSync(file, 'utf8');
};

export function confirmRecoveryCleanup(run, stateFile, artifacts, task, report, checkout) {
  const owner = run.discardCheckout, recovery = run.claim.ticket.overtimeRecovery;
  need(owner?.path === checkout && Number.isSafeInteger(owner.dev) && Number.isSafeInteger(owner.ino),
    'missing checkout has no recorded host owner');
  need(fs.realpathSync(path.dirname(checkout)) === path.dirname(checkout) &&
    !fs.lstatSync(checkout, {throwIfNoEntry: false}), 'checkout path changed');
  need(report.head && report.head === run.recoveryBase && report.status === 'error',
    'missing checkout was not a failed restore on the recorded target');
  need(isDeepStrictEqual(JSON.parse(plain(path.join(artifacts, 'overtime-restored.json'))), report) &&
    report.base === recovery.base, 'restore report differs from the saved evidence');
  let source = task;
  const replay = run.outcomeRecovery?.state === 'pending' && run.recoveryConflictRequest && released(task);
  if (replay) {
    const expected = run.recoveryConflictRequest.operations[0]?.command.data?.[OVERTIME_FIELD];
    const current = overtimeState(task);
    need(run.recoveryCleanup && current?.recovery === null && current.skippedRecovery?.sha256 === recovery.sha256 &&
      isDeepStrictEqual(current, expected), 'released Task does not match the saved recovery outcome');
    source = {...task, document: {...task.document, data: {...task.document.data,
      [OVERTIME_FIELD]: {...current, recovery: current.skippedRecovery, requeued: true}}}};
  }
  const verified = overtimeRecoveryInput(run.config, source, run.claim.contexts, run.repository);
  need(verified && ['task', 'base', 'sha256', 'bytes', 'sourcePatch'].every(key => verified[key] === recovery[key]),
    'original recovery patch differs from its manifest or claim');
  const journal = plain(path.join(path.dirname(artifacts), 'journal.jsonl'))
    .trim().split('\n').filter(Boolean).map(JSON.parse);
  need(journal.some(row => row.node === 'create_worktree') && journal.every(row => !row.harness &&
    !['implement_code', 'prepare_review', 'expert_review', 'git_fix', 'git_landing', 'cleanup'].includes(row.node)),
  'the missing checkout may contain later implementation or publication');
  const output = plain(path.join(path.dirname(stateFile), 'output.log'));
  need(output.split(/\r?\n/).includes('run.sh: removed unchanged worktree: ' + checkout),
    'the shell did not confirm unchanged checkout removal');
  need(!fs.lstatSync(checkout, {throwIfNoEntry: false}), 'checkout reappeared during recovery checks');
  const proof = {head: report.head, patch: verified.sourcePatch, sha256: verified.sha256,
    cleanupLog: createHash('sha256').update(output).digest('hex')};
  need(!replay || isDeepStrictEqual(proof, run.recoveryCleanup), 'cleanup proof changed after the saved write');
  return proof;
}
