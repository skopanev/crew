import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';

// Medulla keeps a few run folders. The repair of a red pending Task needs this evidence until the Task is no longer red.
// The gate logs under checks/ are evidence too. The setup-* folders hold checkouts and stay out.
const EVIDENCE_FILES = ['input.json', 'lander.json'];
export function copyEvidence(from, to) {
  fs.mkdirSync(to, {recursive: true, mode: 0o700});
  for (const entry of fs.readdirSync(from, {withFileTypes: true})) {
    if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
    const source = path.join(from, entry.name), target = path.join(to, entry.name);
    if (entry.isDirectory()) { if (!entry.name.startsWith('setup-')) copyEvidence(source, target); }
    else if (entry.isFile()) fs.copyFileSync(source, target);
  }
}
export function retainEvidence(value, state, items, artifactsRoot, run = process.env.MEDULLA_RUN_ID) {
  const red = item => state.failed[item.address] && !['BRANCH_MOVED', 'BRANCH_UNAVAILABLE', 'MISSING_TASK_IMPLEMENTS'].includes(state.failed[item.address]);
  const pending = state.pending === 'BATCH_INTERACTION' && state.batchInteraction?.status === 'REPRODUCED_ON_COMBINED';
  if (!value.retained_runs_folder || !value.retain_failed_delivery || !(pending || items.some(red))) return null;
  const kept = path.join(value.retained_runs_folder, run);
  if (fs.existsSync(kept)) return kept;
  return stageEvidence(kept, staging => {
    fs.writeFileSync(path.join(staging, 'owner.json'), JSON.stringify({run: process.env.MEDULLA_RUN_DIR}), {mode: 0o600});
    for (const name of EVIDENCE_FILES) fs.copyFileSync(path.join(artifactsRoot, name), path.join(staging, 'artifacts', name));
    if (fs.existsSync(path.join(artifactsRoot, 'checks')))
      copyEvidence(path.join(artifactsRoot, 'checks'), path.join(staging, 'artifacts', 'checks'));
  });
}

// Keep incomplete copies outside the repair reader's directory scan.
export function stageEvidence(kept, populate) {
  const staging = path.join(path.dirname(kept), '.' + path.basename(kept) + '.' + randomUUID());
  try {
    fs.mkdirSync(path.join(staging, 'artifacts'), {recursive: true, mode: 0o700});
    populate(staging);
    fs.renameSync(staging, kept);
  } finally { fs.rmSync(staging, {recursive: true, force: true}); }
  return kept;
}
// A landed Task is no longer red: its entry goes. The evidence of the other red Tasks of the same run stays.
export function releaseEvidence(folder, address) {
  if (!folder || !fs.existsSync(folder)) return;
  for (const entry of fs.readdirSync(folder, {withFileTypes: true})) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith('.')) continue;
    const run = path.join(folder, entry.name), stateFile = path.join(run, 'artifacts', 'lander.json');
    let state;
    try { state = JSON.parse(fs.readFileSync(stateFile, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    const group = state.batchInteraction;
    const reproduced = group?.status === 'REPRODUCED_ON_COMBINED';
    const waiting = reproduced ? group.outstanding ?? group.tasks : [];
    if (!Array.isArray(waiting) || !state.failed?.[address] && !waiting.includes(address)) continue;
    if (reproduced) group.outstanding = waiting.filter(task => task !== address);
    if (state.failed) delete state.failed[address];
    try {
      // A separate conflict can clear while the combined failure still needs its evidence.
      if (reproduced || Object.keys(state.failed).length) {
        const temporary = stateFile + '.' + randomUUID() + '.tmp';
        try { fs.writeFileSync(temporary, JSON.stringify(state)); fs.renameSync(temporary, stateFile); }
        finally { fs.rmSync(temporary, {force: true}); }
      }
      else fs.rmSync(run, {recursive: true, force: true});
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}
