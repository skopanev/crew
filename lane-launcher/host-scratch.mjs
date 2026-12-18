// Inspect one trusted host launch. A separate, digest-bound invocation can remove its scratch only.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {need, scratchProof, stat} from './scratch-proof.mjs';
import {verifiedScratch} from './host-cleanup.mjs';
import {alive} from './runtime.mjs';

function idle(root) {
  const result = spawnSync('lsof', ['-nP', '-Fn'], {encoding: 'utf8', timeout: 15000, maxBuffer: 64 << 20});
  need(!result.error && result.status === 0 && !result.stderr && result.stdout.includes('\nn/') &&
    !result.stdout.includes(root), 'Cannot exclude an open scratch file or working directory');
}

function inventory(root, policy, hash) {
  const entries = [], device = fs.lstatSync(root).dev;
  need(Array.isArray(policy.entries) && policy.entries.length && policy.entries.every(name =>
    typeof name === 'string' && !['.', '..'].includes(name) && path.basename(name) === name), 'Invalid scratch entry policy');
  const visit = file => {
    const s = fs.lstatSync(file), directory = s.isDirectory(), link = s.isSymbolicLink();
    need(s.dev === device && s.uid === process.getuid() &&
      (directory || (s.isFile() || link) && s.nlink === 1), 'Foreign, shared or special scratch entry');
    const name = path.basename(file);
    if (file !== root) {
      need(!/^(artifacts|\.git|recovery\.patch|launch\.json|outcome\.json|result\.json|journal\.jsonl)$/i.test(name) &&
        !/diagnostic|\.(patch|log|bundle)$/i.test(name), 'Scratch contains evidence');
      if (path.dirname(file) === root) need(policy.entries.includes(name), 'Unlisted scratch entry: ' + name);
    }
    const identity = [s.dev, s.ino, s.mode, s.size, s.ctimeMs, s.mtimeMs];
    hash.update(JSON.stringify([file, ...identity, link ? fs.readlinkSync(file) : null]));
    if (directory) {
      need(fs.realpathSync(file) === file, 'Scratch path changed');
      for (const child of fs.readdirSync(file).sort()) visit(path.join(file, child));
    }
    entries.push({file, directory, identity, bytes: s.blocks * 512});
  };
  visit(root);
  return entries;
}

function inspect(file, policy) {
  const hash = createHash('sha256').update(JSON.stringify(policy));
  const {run, root} = scratchProof(file, policy, hash);
  const entries = inventory(root, policy, hash);
  idle(root);
  need(verifiedScratch(run) === root && !alive(run.worker.pid) && !stat(path.join(path.dirname(file), 'worker.lock')),
    'The worker or scratch owner changed');
  const plan = {file, root, count: entries.length, bytes: entries.reduce((sum, e) => sum + e.bytes, 0),
    names: fs.readdirSync(root).sort(), digest: hash.digest('hex')};
  return {plan, entries, run};
}

function receipt(file, value) {
  const fd = fs.openSync(file, 'wx', 0o600);
  try { fs.writeFileSync(fd, JSON.stringify(value) + '\n'); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
  const parent = fs.openSync(path.dirname(file), 'r');
  try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
}

export function previewScratch(file, policy) {
  return inspect(file, policy).plan;
}

function apply(file, policy, digest) {
  need(/^[a-f0-9]{64}$/.test(digest) && previewScratch(file, policy).digest === digest, 'Preview changed');
  const folder = path.dirname(file), lock = path.join(folder, 'worker.lock');
  const intent = path.join(folder, 'scratch-removal.json'), done = path.join(folder, 'scratch-removed.json');
  need(!stat(intent) && !stat(done), 'Inspect the existing removal receipt');
  const {plan, entries, run} = inspect(file, policy);
  need(plan.digest === digest, 'Preview changed before removal');
  fs.mkdirSync(lock, {mode: 0o700});
  try {
    need(!stat(path.join(path.dirname(folder), '.retention.lock')) && !alive(run.worker.pid) &&
      verifiedScratch(run) === plan.root && JSON.stringify(JSON.parse(fs.readFileSync(file, 'utf8'))) === JSON.stringify(run),
      'Run changed before removal');
    receipt(intent, {...plan, startedAt: new Date().toISOString()});
    // Never use recursive removal. New entries must survive and prevent removal of their parent.
    for (const {file: entry, directory, identity} of entries) {
      const current = fs.lstatSync(entry);
      const [dev, ino, mode, size, ctime, mtime] = identity;
      need(fs.realpathSync(path.dirname(entry)) === path.dirname(entry) && current.dev === dev && current.ino === ino &&
        current.mode === mode && current.uid === process.getuid() && (directory ||
        current.nlink === 1 && current.size === size && current.ctimeMs === ctime && current.mtimeMs === mtime),
        'Scratch changed during removal');
      if (directory) fs.rmdirSync(entry);
      else fs.unlinkSync(entry);
    }
    const result = {...plan, removedAt: new Date().toISOString()};
    receipt(done, result);
    return result;
  } finally { fs.rmdirSync(lock); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [file, policyFile, mode, digest] = process.argv.slice(2);
    need(mode === '--dry-run' && process.argv.length === 5 || mode === '--apply' && process.argv.length === 6,
      'Use host:scratch LAUNCH.json POLICY.json --dry-run or --apply DIGEST');
    need(path.isAbsolute(policyFile) && fs.realpathSync(policyFile) === policyFile, 'Use an absolute policy file');
    const policy = JSON.parse(fs.readFileSync(policyFile, 'utf8'));
    need(!policyFile.startsWith(JSON.parse(fs.readFileSync(file, 'utf8')).laneTmp + path.sep), 'Policy inside scratch');
    const result = mode === '--dry-run' ? previewScratch(file, policy) : apply(file, policy, digest);
    console.log(JSON.stringify(result, null, 2));
  } catch (error) { console.error('HOST_SCRATCH: ' + error.message); process.exitCode = 2; }
}
