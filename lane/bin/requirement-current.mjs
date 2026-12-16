#!/usr/bin/env node
// Recheck the claimed Tasks under the target lock. A read failure must prevent a push.
import fs from 'node:fs';
import path from 'node:path';
import {readJoppa} from '../../lane-launcher/joppa-api.mjs';
import {requireCurrentClaim} from '../../lane-launcher/requirement-current.mjs';

const require = (condition, message) => {
  if (!condition) throw new Error(message);
};
const text = value => typeof value === 'string' && Boolean(value.trim());

try {
  const args = process.argv.slice(2);
  require(args.length === 1 && args[0] === '--tasks', 'Use requirement-current.mjs --tasks');
  const claim = JSON.parse(fs.readFileSync(path.join(process.env.MEDULLA_RUN_DIR, 'artifacts/claim.json'), 'utf8'));
  const input = {workspace: claim.workspace, config: {joppa: {url: claim.joppa_url}}};
  const mcpCommand = process.env.JOPPA_READER_COMMAND_JSON ? JSON.parse(process.env.JOPPA_READER_COMMAND_JSON) : undefined;
  require(input.workspace && input.config.joppa.url && claim.source === 'joppa' &&
    (mcpCommand || process.env.REQUIREMENT_READER_FILE), 'Publication needs the captured Joppa claim and a live reader');
  input.config.joppa.excludeTags = claim.excluded_tags ?? [];

  const objectCache = new Map();
  const read = (tool, toolArgs) => {
    if (tool === 'joppa_objects' && text(toolArgs?.address) && !toolArgs.parent) {
      const key = JSON.stringify([toolArgs.workspace || input.workspace, toolArgs.address]);
      if (!objectCache.has(key)) {
        objectCache.set(key, readJoppa(input.config.joppa.url,
          process.env.REQUIREMENT_READER_FILE, tool, {workspace: input.workspace, ...toolArgs}, {mcpCommand}));
      }
      return objectCache.get(key);
    }
    return readJoppa(input.config.joppa.url,
      process.env.REQUIREMENT_READER_FILE, tool, {workspace: input.workspace, ...toolArgs}, {mcpCommand});
  };

  await requireCurrentClaim(claim, read);

  console.log('Task contracts and dependencies are current.');
} catch (error) {
  const unavailable = error.code === 'JOPPA_UNAVAILABLE';
  console.error(`${unavailable ? 'JOPPA_UNAVAILABLE' : 'REQUIREMENT_CHANGED'}: ${error.message}`);
  process.exitCode = unavailable ? 75 : 1;
}
