// Small file helpers for the Joppa planner dashboard.
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';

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
  const file = path.join(stateDir, name);
  const program = `import fcntl,os,signal,sys
signal.signal(signal.SIGINT,signal.SIG_IGN)
signal.signal(signal.SIGTERM,signal.SIG_IGN)
fd=os.open(sys.argv[1],os.O_CREAT|os.O_RDWR|os.O_NOFOLLOW,0o600)
try: fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
except BlockingIOError: sys.exit(75)
print('LOCKED',flush=True)
sys.stdin.buffer.read()
`;
  const child = spawn(process.env.PLANNING_PYTHON || 'python3', ['-u', '-c', program, file],
    {stdio:['pipe','pipe','inherit']});
  let held = false, released = false;
  child.stdin.on('error', () => {});
  await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.stdout.once('data', () => { held = true; resolve(); });
    child.once('exit', code => {
      if (!held) reject(new Error(`Dispatcher OS lock unavailable: ${file} (exit ${code})`));
      else if (!released) process.kill(process.pid, 'SIGTERM');
    });
  });
  return () => { released = true; child.stdin.end(); };
}
