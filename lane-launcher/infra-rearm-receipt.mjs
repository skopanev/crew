// Keep the rearm request separate from the original failure evidence.
import fs from 'node:fs';
import path from 'node:path';
import {save} from './runtime.mjs';

const sync = file => {
  const fd = fs.openSync(file, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
};
export async function writeRearmReceipt(inspected, request, apply) {
  const root = path.join(fs.realpathSync(inspected.run.config.stateDir), 'infra-rearm');
  fs.mkdirSync(root, {recursive: true, mode: 0o700});
  if (fs.realpathSync(root) !== root) throw new Error('INFRA_REARM: Audit root has a symlink');
  sync(path.dirname(root));
  const file = path.join(root, inspected.planDigest + '.json'), lock = path.join(root, '.lock');
  fs.mkdirSync(lock, {mode: 0o700});
  try {
    if (fs.existsSync(file)) throw new Error('INFRA_REARM: Saved rearm needs receipt reconciliation before another apply');
    const receipt = {status: 'pending', plan: inspected.plan, planDigest: inspected.planDigest, request};
    save(file, receipt); sync(file); sync(root);
    await apply();
    receipt.status = 'confirmed'; receipt.confirmedAt = new Date().toISOString();
    save(file, receipt); sync(file); sync(root);
    return {dryRun: false, confirmed: true, task: inspected.task.address, receipt: file,
      infra_failures: inspected.plan.infra_failures, stage: inspected.plan.stage};
  } finally { fs.rmdirSync(lock); }
}
