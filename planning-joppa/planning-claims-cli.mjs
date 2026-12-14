import fs from 'node:fs';
import path from 'node:path';
import {configuration} from './flow-config.mjs';
import {read, require} from './common.mjs';
import {release} from './flow-runtime.mjs';
import {Joppa} from './mcp.mjs';
import {members} from './flow-batch-api.mjs';
import {load} from './flow-context.mjs';
import {acquire} from './planning-claims.mjs';
import {closeJoppaClients} from '../lane-launcher/joppa-api.mjs';

const [mode, filename, directory, address, revisionText = '0'] = process.argv.slice(2);
let config, folder;
try {
  folder = path.resolve(directory);
  config = configuration(filename, null, Number(process.env.PLANNING_JOPPA_INPUT ?? 0));
  if (mode === 'release') {
    const timedOut = process.env.PLANNING_JOPPA_TIMEOUT_RELEASE === path.join(directory, 'artifacts/claim.json');
    // A claim timeout must not count as a workflow failure, even if the release needs a retry.
    if (timedOut) config = {...config, failure_escalation: undefined, failure_notes: false};
    await release(config, folder, timedOut ? 'Selection claim timed out' : 'Selected worker did not start', true);
    require(!read(path.join(folder, 'artifacts/result.json')).needs_recovery, 'Selection claim needs recovery');
  } else {
    require(mode === 'acquire', 'Use acquire or release');
    const api = new Joppa(config.url, config.token_file, config.mcp_command);
    const lean = Object.fromEntries(Object.entries(config).filter(([key]) => !['context', 'references', 'children', 'related'].includes(key)));
    const assignment = await load(api, lean, address);
    require(!assignment.skip_reason, assignment.skip_reason || 'Selection refused');
    const revision = Number(revisionText);
    require(Number.isSafeInteger(revision) && revision >= 0, 'Invalid selection revision');
    require(!revision || assignment.selected.current_revision === revision, 'Selected revision changed before claim');
    const target = path.join(folder, 'artifacts'); fs.mkdirSync(target, {recursive: true});
    await acquire(api, config, target, members(assignment));
  }
} catch (error) {
  if (config && fs.existsSync(path.join(folder, 'artifacts/claim.json'))) await release(config, folder, 'Selection claim failed: ' + error.message, true);
  console.error('planning-joppa: ' + error.message); process.exitCode = 2;
} finally {
  closeJoppaClients();
}
