// Run isolated checks in waves sized by the existing tooling capacity probe.
import fs from 'node:fs';
import {execFile, spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {randomUUID} from 'node:crypto';

const job = JSON.parse(fs.readFileSync(0, 'utf8')), children = new Set(), groups = new Set();
const worker = fileURLToPath(new URL('./branch-check-worker.mjs', import.meta.url));
const abort = new AbortController();
let timedOut = false;
const stop = () => abort.abort(new Error('Parallel branch checks stopped'));
process.on('SIGTERM', stop); process.on('SIGINT', stop);
const timer = setTimeout(() => { timedOut = true; stop(); }, job.settings.seconds * 1000);
const capacity = () => new Promise((resolve, reject) => {
  execFile(job.settings.command[0], job.settings.command.slice(1), {cwd: job.state.checkout,
    env: {...process.env, LANDER_REPOSITORY: job.repo.path}, signal: abort.signal,
    timeout: 30000, maxBuffer: 1024 * 1024}, (error, stdout) => {
    if (error) { reject(new Error('Branch capacity probe failed')); return; }
    try {
      const {free} = JSON.parse(stdout);
      if (!Number.isSafeInteger(free) || free < 0) throw new Error('Branch capacity probe needs a nonnegative free count');
      resolve(free);
    } catch (error) { reject(error); }
  });
});
const workers = [];
const check = (unit, index, wave, size) => new Promise((resolve, reject) => {
  abort.signal.throwIfAborted();
  const start = Date.now();
  const child = spawn(process.execPath, [worker], {detached: true, stdio: ['pipe', 'pipe', 'pipe'],
    env: {...process.env, LANDER_BRANCH_CHECK_WAVE: wave, LANDER_BRANCH_CHECK_WAVE_SIZE: String(size)}});
  children.add(child); if (child.pid) groups.add(child.pid);
  let output = '', errors = '';
  child.stdout.on('data', data => {
    output += data;
    if (output.length > 2 * 1024 * 1024) stop();
  });
  child.stderr.on('data', data => { errors = (errors + data).slice(-2000); });
  child.stdin.on('error', () => {});
  child.stdin.end(JSON.stringify({...job, unit, index: job.offset + index}));
  child.once('error', reject);
  child.once('close', code => {
    children.delete(child);
    if (!child.pid || !kill(child.pid, 0)) groups.delete(child.pid);
    if (code !== 0) { reject(new Error('Branch worker failed: ' + errors)); return; }
    try {
      const row = JSON.parse(output);
      if (job.clock) workers.push({start, end: Date.now(), waits: row.infrastructure ? [] : row.workerWaits ?? []});
      delete row.workerWaits;
      resolve(row);
    } catch { reject(new Error('Branch worker returned invalid evidence')); }
  });
});
const kill = (pid, signal) => {
  try { process.kill(-pid, signal); return true; }
  catch (error) { if (error.code !== 'ESRCH') throw error; return false; }
};
async function shutdown() {
  const pending = [...groups];
  for (const pid of pending) kill(pid, 'SIGTERM');
  const deadline = Date.now() + 15000;
  while (pending.some(pid => kill(pid, 0)) && Date.now() < deadline) await delay(50);
  for (const pid of pending) kill(pid, 'SIGKILL');
  await Promise.all([...children].map(child => new Promise(resolve => child.once('close', resolve))));
}
let response;
try {
  const results = [];
  while (results.length < job.units.length) {
    abort.signal.throwIfAborted();
    const free = await capacity();
    if (!free) { await delay(job.settings.poll * 1000, undefined, {signal: abort.signal}); continue; }
    const units = job.units.slice(results.length, results.length + free), offset = results.length, wave = randomUUID();
    const pending = Promise.all(units.map((unit, index) => check(unit, offset + index, wave, units.length)));
    let onAbort;
    const interrupted = new Promise((_, reject) => {
      onAbort = () => reject(new Error('Parallel branch checks stopped'));
      abort.signal.addEventListener('abort', onAbort, {once: true});
      if (abort.signal.aborted) onAbort();
    });
    try { results.push(...await Promise.race([pending, interrupted])); }
    finally { abort.signal.removeEventListener('abort', onAbort); }
    // Let the parent verify a failed wave before starting more workers.
    if (job.failures && results.slice(offset).some(row => row.failedTests?.length || row.infrastructure)) break;
  }
  response = {results, workers};
} catch (error) { response = {error: abort.signal.aborted ? 'Parallel branch checks stopped' : error.message,
  infrastructure: timedOut ? 'GATE_TIMEOUT' : 'GATE_INTERRUPTED'}; }
finally { clearTimeout(timer); await shutdown(); }
process.stdout.write(JSON.stringify(response) + '\n');
