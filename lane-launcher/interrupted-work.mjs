// A host receipt connects a confirmed interruption release to the next source restore.
import fs from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual as same} from 'node:util';
import {bytes, exists, once, sha} from './host-pressure.mjs';
import {laneAssignee} from './claim-files.mjs';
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
  if (!exists(file)) return null;
  const record = json(file);
  if (record.recovery?.admission) {
    need(!record.usedBy && !record.usedLaunch && !exists(path.join(path.dirname(record.recovery.patch), 'used.json')),
      'admission recovery already reserved');
  } else if (!available(record)) return null;
  return verifiedInput(config, object, contexts, repository, record);
}
function verifiedInput(config, object, contexts, repository, record) {
  need(record.state === 'released' && record.task === object.address, 'saved interruption is not released');
  const original = json(record.launch);
  if (record.recovery?.admission) {
    const {admission, sha256} = record.recovery, release = original.pressureRecovery;
    const dir = path.join(fs.realpathSync(config.stateDir), 'runs', original.claim.runId);
    const stop = bytes(path.join(dir, 'verified-stop.json')), data = object.document.data;
    need(config.laneRuntime === 'host' && record.launch === path.join(dir, 'launch.json') &&
      original.task === object.address && original.releaseConfirmed === true && !original.repairDelivery &&
      original.pressureHold.snapshot.sha256 === sha256 && original.result.held === true &&
      admission.receipt === sha(stop) && JSON.parse(stop).patch === sha256 &&
      release?.digest === admission.digest && release.revision === admission.revision &&
      same(release.recovery, record.recovery) && same(json(path.join(dir, 'pressure-released.json')), release) &&
      !data.commit && !data.delivery && !data.tester && !data.crew_overtime &&
      object.current_revision === admission.revision + (data.assignee ? 1 : 0),
    'admission release or Task changed');
  } else need(original.interruptedRecovery?.state === 'released' && original.releaseConfirmed === true &&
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
  if (!exists(file)) {
    need(!recovery.admission, 'admission reservation disappeared');
    return;
  }
  const record = json(file);
  if (recovery.admission || record.recovery?.admission) {
    const {claim} = run, revision = claim.tasks[0].revision;
    const {hostDirectory, sourcePatch, instruction, ...proof} = recovery;
    need(!record.usedBy && !record.usedLaunch && record.state === 'released' &&
      claim.tasks.length === 1 && claim.tasks[0].address === recovery.task && run.task === recovery.task &&
      claim.assignee === laneAssignee(claim.runId) && revision === recovery.admission?.revision + 1 &&
      same(proof, record.recovery) && sourcePatch === proof.patch && path.dirname(proof.patch) === hostDirectory &&
      !run.repairDelivery && !claim.ticket.readyBranch, 'admission adoption differs');
    once(path.join(hostDirectory, 'used.json'), {run: claim.runId, revision, receipt: recovery.admission.receipt});
  }
  if (record.recovery?.sha256 !== recovery.sha256) return;
  need(available(record) || record.usedBy === run.claim.assignee, 'saved interruption belongs to another execution');
  durable(file, {...record, usedBy: run.claim.assignee,
    usedLaunch: path.join(fs.realpathSync(run.config.stateDir), 'runs', run.claim.runId, 'launch.json')});
}
