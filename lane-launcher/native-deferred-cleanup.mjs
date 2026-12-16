// Capture the stopped native checkout before its trusted adapter confirms a durable transfer.
import fs from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {checkoutPath, laneGit, writerGone} from './retained-checkout.mjs';

const need = (ok, text) => { if (!ok) throw new Error(text); };
export function prepareNativeDeferredCleanup(run, stateFile, result, announce) {
  if (run.config.laneRuntime !== 'host') return true;
  try {
    const original = result.handoffPending ? run.deferredOriginalResult : result;
    need(original?.code === 0 && !original.signal && !original.cleanupError && !original.postLandWarning &&
      !original.publicationUncertain, 'native workflow did not confirm a clean success');
    const checkout = checkoutPath(run), birth = run.hostCheckout;
    const owner = run.discardCheckout ?? (birth && {path: birth.checkout, dev: birth.dev, ino: birth.ino});
    const current = fs.lstatSync(checkout), root = path.dirname(checkout), directory = path.dirname(stateFile);
    need(owner?.path === checkout && Number.isSafeInteger(owner.dev) && Number.isSafeInteger(owner.ino) &&
      path.resolve(run.config.worktreeRoot) === root && fs.realpathSync(root) === root &&
      current.isDirectory() && !current.isSymbolicLink() && current.uid === process.getuid() &&
      current.dev === owner.dev && current.ino === owner.ino, 'native checkout ownership changed');
    const control = fs.statSync(directory);
    need(fs.realpathSync(directory) === directory && control.isDirectory() && control.uid === process.getuid() &&
      (control.mode & 0o022) === 0 && directory !== checkout && !directory.startsWith(checkout + path.sep) &&
      (!run.laneTmp || directory !== run.laneTmp && !directory.startsWith(run.laneTmp + path.sep)),
      'cleanup receipt must stay in the trusted run directory');
    need(writerGone(run, checkout), 'native checkout writers are not confirmed stopped');
    const git = laneGit(checkout, {allowAlternates: true});
    const record = {dev: current.dev, ino: current.ino, head: git('rev-parse', '--verify', 'HEAD^{commit}')};
    need(!git('status', '--porcelain', '--untracked-files=all'), 'native checkout has uncommitted changes');
    const after = fs.lstatSync(checkout);
    need(after.dev === record.dev && after.ino === record.ino && writerGone(run, checkout),
      'native checkout identity or writers changed');
    const file = path.join(directory, 'deferred-cleanup.json');
    let fd;
    try { fd = fs.openSync(file, 'wx', 0o600); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const saved = fs.lstatSync(file);
      need(saved.isFile() && !saved.isSymbolicLink() && saved.uid === process.getuid() && saved.nlink === 1 &&
        (saved.mode & 0o077) === 0 && fs.realpathSync(file) === file &&
        isDeepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), record), 'native cleanup receipt differs');
      return true;
    }
    try { fs.writeFileSync(fd, JSON.stringify(record)); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    const parent = fs.openSync(directory, 'r');
    try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
    return true;
  } catch (error) {
    announce('[lane] HANDOFF_CLEANUP_UNAVAILABLE: ' + error.message);
    return false;
  }
}
