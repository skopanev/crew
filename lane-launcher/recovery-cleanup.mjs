// A legacy shell can remove a clean checkout before the host records its recovery outcome.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {overtimeRecoveryInput} from './overtime-recovery.mjs';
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
  need(!run.outcomeRecovery, 'Archived outcomes cannot repeat cleanup');
  const verified = overtimeRecoveryInput(run.config, task, run.claim.contexts, run.repository);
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
  return {head: report.head, patch: verified.sourcePatch, sha256: verified.sha256,
    cleanupLog: createHash('sha256').update(output).digest('hex')};
}
