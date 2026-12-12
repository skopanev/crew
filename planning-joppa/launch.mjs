import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';
import {require} from './common.mjs';
import {launch} from './flow-launch.mjs';

export const HANDOFF_CHANGED = 75;
export async function main(argv = process.argv.slice(2)) {
  const options = {};
  for (let index = 0; index < argv.length; index++) {
    const name = argv[index];
    require(['--config', '--ac-id', '--item-id', '--dry-run'].includes(name) && !(name in options), 'Use --config and one of --ac-id or --item-id');
    if (name === '--dry-run') options[name] = true;
    else { require(argv[index + 1] && !argv[index + 1].startsWith('--'), name + ' needs a value'); options[name] = argv[++index]; }
  }
  require(options['--config'] && Boolean(options['--ac-id']) !== Boolean(options['--item-id']), 'Use --config and one of --ac-id or --item-id');
  const selectedFile = options['--config'];
  const filename = fs.realpathSync(selectedFile.startsWith('~/') ? path.join(os.homedir(), selectedFile.slice(2)) : path.resolve(selectedFile));
  const raw = fs.readFileSync(filename), handoff = process.env.PLANNING_JOPPA_HANDOFF_DIGEST;
  if (handoff !== undefined && createHash('sha256').update(raw).digest('hex') !== handoff) {
    console.error('planning-joppa: planner config changed after the dispatcher selected this pass; no claim was made, the next check reloads it');
    return HANDOFF_CHANGED;
  }
  require(JSON.parse(raw.toString()).workflow, 'config.workflow is required');
  return launch(filename, raw, options['--ac-id'] || options['--item-id'], Boolean(options['--dry-run']));
}

try { process.exitCode = await main(); }
catch (error) { console.error('planning-joppa: ' + error.message); process.exitCode = 2; }
