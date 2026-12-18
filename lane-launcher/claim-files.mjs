import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';

const require = (condition, message) => { if (!condition) throw Object.assign(new Error(message), {claimValidation:true}); };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// A resumed Medulla run keeps its original claim file as evidence.
export function writeLaunchClaim(run, dir) {
  const file = path.join(fs.realpathSync(run.runFolder), run.resume ? `launch-claim-${path.basename(dir)}.json` : 'launch-claim.json');
  const claim = run.claim;
  fs.writeFileSync(file, JSON.stringify({...claim, joppa_url: run.config.joppa.url, excluded_tags: run.config.joppa.excludeTags ?? [],
    }) + '\n', {mode: 0o600});
  return file;
}

export function prepareClaimReader(run) {
  if (!run.config.joppa.readerTokenFile) return '';
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-joppa-reader-')));
  fs.copyFileSync(run.config.joppa.readerTokenFile, path.join(dir, 'token'));
  fs.chmodSync(path.join(dir, 'token'), 0o600);
  return dir;
}

export const laneAssignee = runId => {
  require(uuid.test(runId || ''), 'Task claim needs the launch UUID');
  return `crew-lane:${os.hostname()}:${runId}`;
};
