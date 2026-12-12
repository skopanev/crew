import fs from 'node:fs';
import {setTimeout as sleep} from 'node:timers/promises';
import {joppaBudgetSignal} from '../lane-launcher/joppa-budget.mjs';

let library;
async function flock() {
  if (!library) {
    const {dlopen, FFIType} = await import('bun:ffi');
    library = dlopen(process.platform === 'darwin' ? '/usr/lib/libSystem.B.dylib' : 'libc.so.6', {
      flock: {args: [FFIType.i32, FFIType.i32], returns: FFIType.i32},
    });
  }
  return library.symbols.flock;
}

// Use the existing inode lock. The kernel releases it when a reader stops.
export async function withFileLock(filename, action) {
  const lock = await flock(), descriptor = fs.openSync(filename, 'r+');
  try {
    const deadline = AbortSignal.timeout(30_000);
    const signal = joppaBudgetSignal(deadline);
    while (lock(descriptor, 2 | 4) !== 0) await sleep(25, undefined, {signal});
    return await action(descriptor);
  } finally { lock(descriptor, 8); fs.closeSync(descriptor); }
}
