import fs from 'node:fs';
import {isolatedBranch} from './git.mjs';

// Let synchronous gate shutdown finish its process-group cleanup before this worker exits.
process.on('SIGTERM', () => { process.exitCode = 143; });
process.on('SIGINT', () => { process.exitCode = 130; });

try { process.stdout.write(JSON.stringify(isolatedBranch(JSON.parse(fs.readFileSync(0, 'utf8')))) + '\n'); }
catch (error) {
  process.stdout.write(JSON.stringify({passed: false, infrastructure: 'GATE_INTERRUPTED',
    error: error.message.slice(0, 1000)}) + '\n');
}
