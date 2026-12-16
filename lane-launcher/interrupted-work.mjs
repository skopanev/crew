// A host receipt connects a confirmed interruption release to the next source restore.
import fs from 'node:fs';
import path from 'node:path';
import {executionId} from './joppa-common.mjs';
import {savedRecoveryInput} from './overtime-recovery.mjs';
import {durable, json, need} from './interrupted-proof.mjs';

export const inputFile = (config, address) => path.join(fs.realpathSync(config.stateDir),
  'interrupted-recovery', executionId(address), 'input.json');
function available(record) {
  if (!record.usedBy) return true;
  if (!record.usedLaunch || !fs.existsSync(record.usedLaunch)) return false;
  const run = json(record.usedLaunch);
  if (run.claim?.assignee !== record.usedBy || !run.result?.finishedAt || run.result.held ||
    run.result.completed || run.result.handoffPending || !run.releaseConfirmed) return false;
  // A startup refusal before source restore did not use the patch.
  for (const entry of fs.existsSync(run.runFolder) ? fs.readdirSync(run.runFolder, {withFileTypes: true}) : []) {
    if (!entry.isDirectory()) continue;
    const folder = path.join(run.runFolder, entry.name);
    if (fs.existsSync(path.join(folder, 'artifacts/overtime-restored.json'))) return false;
    const journal = path.join(folder, 'journal.jsonl');
    if (fs.existsSync(journal) && fs.readFileSync(journal, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
      .some(row => ['implement_code', 'prepare_review', 'expert_review', 'git_landing'].includes(row.node))) return false;
  }
  return true;
}
export function interruptedRecoveryInput(config, object, contexts, repository) {
  const file = inputFile(config, object.address);
  if (!fs.existsSync(file)) return null;
  const record = json(file);
  if (!available(record)) return null;
  return verifiedInput(config, object, contexts, repository, record);
}
function verifiedInput(config, object, contexts, repository, record) {
  need(record.state === 'released' && record.task === object.address, 'saved interruption is not released');
  const original = json(record.launch);
  need(original.interruptedRecovery?.state === 'released' && original.releaseConfirmed === true &&
    original.interruptedRecovery.recovery.sha256 === record.recovery.sha256, 'interruption release is not confirmed');
  return savedRecoveryInput(config, object, contexts, repository, record.recovery);
}
// A failed restore still belongs to the exact execution that adopted the host receipt.
export function claimedInterruptedInput(run, object) {
  const file = inputFile(run.config, object.address);
  if (!fs.existsSync(file)) return null;
  const record = json(file), recovery = run.claim?.ticket?.overtimeRecovery;
  if (record.recovery?.sha256 !== recovery?.sha256) return null;
  need(record.usedBy === run.claim.assignee && record.usedLaunch ===
    path.join(fs.realpathSync(run.config.stateDir), 'runs', run.claim.runId, 'launch.json'),
  'interrupted source belongs to another execution');
  const verified = verifiedInput(run.config, object, run.claim.contexts, run.repository, record);
  need(verified && ['task', 'base', 'sha256', 'bytes', 'sourcePatch'].every(key => verified[key] === recovery[key]),
    'interrupted source differs from the adopted claim');
  return verified;
}
export function adoptInterruptedWork(run) {
  const recovery = run.claim?.ticket?.overtimeRecovery;
  if (!recovery) return;
  const file = inputFile(run.config, recovery.task);
  if (!fs.existsSync(file)) return;
  const record = json(file);
  if (record.recovery?.sha256 !== recovery.sha256) return;
  need(available(record) || record.usedBy === run.claim.assignee, 'saved interruption belongs to another execution');
  durable(file, {...record, usedBy: run.claim.assignee,
    usedLaunch: path.join(fs.realpathSync(run.config.stateDir), 'runs', run.claim.runId, 'launch.json')});
}
