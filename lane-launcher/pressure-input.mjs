// A staged patch may contain the only copy of unfinished work.
import path from 'node:path';
import {exists} from './host-pressure.mjs';
import {executionId} from './joppa-common.mjs';

export function pressureInput(run, objects, persist) {
  const {stateDir} = run.config;
  if (!stateDir) return;
  try {
    for (const task of objects) {
      if (exists(path.join(stateDir, 'pressure-import', executionId(task.address))))
        throw new Error('PRESSURE_IMPORT_HELD: Inspect the saved patch for ' + task.address);
    }
  } catch (error) {
    if (persist) {
      run.startupPressure = {error: error.message, import: true};
      persist();
    } else error.rejected = true;
    throw error;
  }
}
