import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {exists, need} from './host-pressure.mjs';
import {closeJoppaClients} from './joppa-api.mjs';
import {inspectPressure} from './pressure-inspect.mjs';

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [launch, file, pins, option, digest, ...rest] = process.argv.slice(2);
    need([launch, file, pins].every(p => p && path.isAbsolute(p)) && !rest.length &&
      (option === '--dry-run' && !digest || option === '--continue' && /^[a-f0-9]{64}$/.test(digest)),
    'use absolute LAUNCH CONFIG PINS --dry-run or --continue DIGEST');
    if (option === '--dry-run') {
      need(!exists(path.join(path.dirname(launch), 'worker.lock')), 'worker lock exists');
      const {plan, digest} = await inspectPressure(launch, file, pins);
      console.log(JSON.stringify({decision: 'HOLD', plan, digest}));
    } else await import('./worker.mjs');
  } catch (error) {
    console.error('HOLD', error.message);
    process.exitCode = 2;
  } finally { await closeJoppaClients(); }
}
