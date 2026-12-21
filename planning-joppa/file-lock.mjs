import fs from 'node:fs';
import {setTimeout as sleep} from 'node:timers/promises';
import {joppaBudgetSignal} from '../lane-launcher/joppa-budget.mjs';

let library;
async function flock() {
  if (!library) {
    const {dlopen, FFIType} = await import('bun:ffi');
    library = dlopen(process.platform === 'darwin' ? '/usr/lib/libSystem.B.dylib' : 'libc.so.6', {
      flock: {args: [FFIType.i32, FFIType.i32], returns: FFIType.i32},
      openat: {args: [FFIType.i32, FFIType.ptr, FFIType.i32], returns: FFIType.i32},
    });
  }
  return library.symbols.flock;
}

const heldLocks = new WeakMap();
export function ownsFileLock(release, filename) {
  const held = heldLocks.get(release);
  if (!held || held.filename !== filename || fs.realpathSync(filename) !== filename) return false;
  const opened = fs.fstatSync(held.descriptor), current = fs.lstatSync(filename);
  return current.isFile() && current.nlink === 1 && current.dev === opened.dev && current.ino === opened.ino;
}

export async function acquireFileLock(filename, {create = true} = {}) {
  const lock = await flock();
  const descriptor = fs.openSync(filename, (create ? fs.constants.O_CREAT : 0) | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW, 0o600);
  if (lock(descriptor, 2 | 4) !== 0) {
    fs.closeSync(descriptor);
    throw new Error('Dispatcher OS lock unavailable: ' + filename + ' (exit 75)');
  }
  const release = () => {
    if (heldLocks.delete(release)) { lock(descriptor, 8); fs.closeSync(descriptor); }
  };
  heldLocks.set(release, {filename, descriptor});
  return release;
}

export async function readFileWithoutSymlinks(filename) {
  await flock();
  const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW;
  let descriptor = fs.openSync('/', flags | fs.constants.O_DIRECTORY);
  try {
    const parts = filename.split('/').filter(Boolean);
    for (const [index, part] of parts.entries()) {
      const next = library.symbols.openat(descriptor, Buffer.from(part + '\0'),
        flags | (index < parts.length - 1 ? fs.constants.O_DIRECTORY : 0));
      if (next < 0) {
        const error = new Error('The granted file changed or is unavailable during its read');
        if (!fs.existsSync(filename)) error.code = 'ENOENT';
        throw error;
      }
      fs.closeSync(descriptor);
      descriptor = next;
    }
    return fs.readFileSync(descriptor);
  } finally { fs.closeSync(descriptor); }
}

// Use the existing inode lock. The kernel releases it when a reader stops.
export async function withFileLock(filename, action, {timeoutMs = 30_000, localOnly = false} = {}) {
  const lock = await flock(), descriptor = fs.openSync(filename, 'r+');
  try {
    const deadline = timeoutMs === null ? undefined : AbortSignal.timeout(timeoutMs);
    const signal = localOnly ? deadline : joppaBudgetSignal(deadline);
    while (lock(descriptor, 2 | 4) !== 0) await sleep(25, undefined, {signal});
    return await action(descriptor);
  } finally { lock(descriptor, 8); fs.closeSync(descriptor); }
}
