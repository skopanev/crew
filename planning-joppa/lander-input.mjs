// Read a Lander exchange or the assignment of an older run.
import fs from 'node:fs';
import path from 'node:path';

export function readLanderInput(directory, typed = false) {
  for (const name of typed ? ['exchange.json'] : ['exchange.json', 'input.json']) {
    const file = path.join(directory, name);
    let fd;
    try {
      fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      if (!fs.fstatSync(fd).isFile()) continue;
      const raw = fs.readFileSync(fd), value = JSON.parse(raw);
      if (name === 'input.json') return {file, raw, assignment: value};
      if (value?.kind === 'lander_batch' && value.version === 1 && value.assignment?.selected)
        return {file, raw, assignment: value.assignment, exchange: value};
    } catch (error) {
      if (!(error instanceof SyntaxError) && !['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) throw error;
    } finally { if (fd !== undefined) fs.closeSync(fd); }
  }
  return null;
}
