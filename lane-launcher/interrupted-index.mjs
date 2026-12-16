// Preserve one stale empty Git lock after the original execution has stopped.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {spawnSync} from 'node:child_process';
import {need, plain, hash, durable} from './interrupted-proof.mjs';

export function indexLock(checkout) {
  const file = path.join(checkout, '.git/index.lock'), stat = fs.lstatSync(file, {throwIfNoEntry: false});
  if (!stat) return null;
  need(stat.isFile() && !stat.isSymbolicLink() && stat.size === 0 &&
    stat.mtimeMs < Date.now() - os.uptime() * 1000 - 5000, 'Git index lock is not an empty pre-boot file');
  return {dev: stat.dev, ino: stat.ino, mtimeMs: stat.mtimeMs, sha256: hash(plain(file))};
}
export function quarantineIndex(run, file, checkout) {
  const before = indexLock(checkout);
  if (!before) return;
  const source = path.join(checkout, '.git/index.lock'), target = path.join(path.dirname(file), 'interrupted-index.lock');
  need(!fs.existsSync(target), 'saved Git index lock already exists');
  const owners = spawnSync('lsof', ['-F', 'pn', '--', source], {encoding: 'utf8', timeout: 30_000});
  need(!owners.error && owners.status === 1 && !owners.stdout && !owners.stderr,
    'cannot prove that this Git index lock has no open descriptor');
  need(JSON.stringify(indexLock(checkout)) === JSON.stringify(before), 'Git index lock changed');
  run.interruptedIndexLock = {source, target, ...before};
  durable(file, run);
  fs.renameSync(source, target);
  need(hash(plain(target)) === before.sha256, 'saved Git index lock differs');
}
