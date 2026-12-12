// Small file helpers for the Joppa planner dashboard.
import fs from 'node:fs';
import path from 'node:path';
import {acquireFileLock} from './file-lock.mjs';

// Read only the end of an existing log. Do not create a history store.
export function tail(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const buffer = Buffer.alloc(Math.min(size, 65536));
    const length = fs.readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    return buffer.subarray(0, length).toString('utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

// The helper releases its OS lock when this process closes the input pipe or dies.
export async function lock(stateDir, name = 'dispatch.lock') {
  fs.mkdirSync(stateDir, {recursive: true});
  return acquireFileLock(path.join(stateDir, name));
}
