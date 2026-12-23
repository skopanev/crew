// Verify saved source without writing the original clone or its index.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {execFileSync, spawnSync} from 'node:child_process';
import {bytes, directory, exists, need, sha} from './host-pressure.mjs';
import {checkoutState} from './retained-checkout.mjs';
import {inspectStoppedCheckout} from './checkout-recovery.mjs';
import {readInitialSource} from './checkout-git.mjs';
import {withinTaskPaths} from './task-contract.mjs';
import {repositoryGit} from './publication-guard.mjs';

export async function pressureTarget(run) {
  const branch = 'ticket-' + run.executionId, target = 'refs/heads/' + run.repository.targetBranch;
  const repair = run.repairDelivery;
  need(run.deliveryBranch === (repair ? repair.branch : branch + '-' + run.claim.runId), 'unexpected publication branch');
  const output = await repositoryGit(run.config, run.repository, ['--no-optional-locks', '-c', 'core.hooksPath=/dev/null',
    'ls-remote', '--heads', 'origin', target, 'refs/heads/' + branch, 'refs/heads/' + branch + '-*',
    ...(repair ? ['refs/heads/' + repair.branch] : [])]);
  const [head, ref, ...other] = output.split(/\s+/);
  need(!other.length && ref === target && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(head),
    'publication branch exists or target is missing');
  return head;
}

function replay(source, checkout, target, snapshot, head, patch, roots, repair) {
  const scratch = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'crew-verify-'));
  const env = {PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0',
    GIT_INDEX_FILE: path.join(scratch, 'index'), GIT_ALTERNATE_OBJECT_DIRECTORIES: [source, checkout].map(root => {
      need(!root.includes(path.delimiter), 'ambiguous object path');
      return directory(path.join(root, '.git/objects'));
    }).join(path.delimiter)};
  const git = (args, input) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args],
    {cwd: scratch, env, input, encoding: 'utf8', timeout: 30000, stdio: ['pipe', 'pipe', 'pipe']}).trimEnd();
  try {
    git(['init', '-q', '--bare', '--template=', '.']);
    const {base, tree} = snapshot;
    need(git(['merge-base', head, target]) === base, 'target or saved ancestry changed');
    if (!patch.length) {
      need(head === base && git(['rev-parse', base + '^{tree}']) === tree, 'empty patch differs from base');
      return {changed: [], proposed: git(['rev-parse', target + '^{tree}'])};
    }
    const changed = git(['diff', '--no-renames', '--name-only', '-z', base, head]).split('\0').filter(Boolean);
    need(changed.length && changed.every(name => withinTaskPaths(name, roots)), 'changes outside the Task');
    if (repair) {
      // Tester may retain a hard link. Verify a private copy without borrowing checkout objects.
      const saved = path.join(directory(repair.evidence), 'source.bundle'), stat = fs.lstatSync(saved);
      need(stat.isFile() && stat.uid === process.getuid() && !(stat.mode & 0o022) &&
        fs.realpathSync(saved) === saved, 'invalid Tester bundle');
      const file = path.join(scratch, 'source.bundle');
      fs.copyFileSync(saved, file, fs.constants.COPYFILE_EXCL);
      const bundle = sha(bytes(file));
      need(head === repair.head && git(['bundle', 'list-heads', file]) === head + ' HEAD' &&
        git(['diff', '--binary', '--full-index', base, head]) === patch.toString().trimEnd(),
      'repair differs from retained delivery');
      delete env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
      git(['bundle', 'verify', file]);
      git(['bundle', 'unbundle', file]);
      need(git(['rev-parse', head + '^{tree}']) === tree && bundle === sha(fs.readFileSync(saved)),
        'repair bundle changed');
      return {changed, bundle, retained: head};
    }
    const apply = ref => {
      git(['read-tree', ref]);
      git(['apply', '--cached', '--binary', '-'], patch);
      return git(['write-tree']);
    };
    need(apply(base) === tree, 'patch differs from saved tree');
    const proposed = apply(target);
    need(git(['merge-tree', '--write-tree', target, head]) === proposed &&
      proposed !== git(['rev-parse', target + '^{tree}']), 'saved change conflicts or is already present');
    return {changed, proposed};
  } finally { fs.rmSync(scratch, {recursive: true}); }
}

function emptyCheckout(checkout, git, executionId) {
  const branch = git('symbolic-ref', '-q', 'HEAD'), head = git('rev-parse', '--verify', 'HEAD^{commit}');
  const tree = git('rev-parse', '--verify', 'HEAD^{tree}');
  need(branch === 'refs/heads/ticket-' + executionId &&
    bytes(path.join(checkout, '.git/lane-base')).toString() === head + '\n' &&
    !git('ls-files', '-v', '-z').split('\0').some(row => row && !row.startsWith('H ')),
  'expected an unchanged lane branch and index');
  return {checkout, branch, head, tree, base: head};
}

export function pressureSource(run, dir, artifacts, target, gate) {
  const {checkout, git, proof, source} = inspectStoppedCheckout(run, dir);
  const original = readInitialSource(source, proof.head, {PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1'}, true);
  need(sha(original.origin) === proof.origin, 'source origin changed');
  const snapshot = run.pressureHold.snapshot;
  const empty = !gate && (run.result.reasonCode === 'HOLD_UNCONFIRMED' ||
    run.result.reasonCode === 'HOST_PRESSURE' && run.pressureHold.receipt && snapshot.sha256 === sha(''));
  const state = empty ? emptyCheckout(checkout, git, run.executionId) : checkoutState(checkout, run.executionId);
  need(snapshot.patch === path.join(artifacts, 'recovery.patch') && snapshot.base === state.base &&
    state.base === proof.head && state.tree === snapshot.tree, 'source differs from receipt');
  if (gate) need(state.head === gate.head && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(gate.candidate) &&
    git('show', '-s', '--format=%P %T', gate.candidate) === state.head + ' ' + state.tree,
  'gate candidate differs from the stopped checkout');
  const patch = bytes(snapshot.patch);
  need((empty ? patch.length === 0 : patch.length > 0) && sha(patch) === snapshot.sha256, 'patch changed');
  const dot = directory(path.join(checkout, '.git'));
  need(!fs.readdirSync(dot, {recursive: true}).some(name => name.endsWith('.lock')) &&
    !git('status', '--porcelain', '--untracked-files=all'), 'checkout has local changes or locks');
  const ignored = git('ls-files', '-z', '--others', '--ignored', '--exclude-standard').split('\0').filter(Boolean)
    .map(name => [name, sha(bytes(path.join(checkout, name)))]);
  need(!empty || !ignored.length, 'unexpected ignored files');
  const verified = replay(source, checkout, target, snapshot, state.head, patch, run.claim.ticket.paths, run.repairDelivery);
  const open = spawnSync('lsof', ['-nP', '-F0fa', '+D', checkout], {encoding: 'utf8', timeout: 30000});
  // A read-only mount can keep read descriptors. Reject unknown access, writers and partial output.
  const readers = /^(?:p[0-9]+\0\n(?:f\*?[0-9]+\0ar\0\n)+)+$/;
  need(!open.error && !open.stderr && (open.status === 1 && !open.stdout ||
    [0, 1].includes(open.status) && readers.test(open.stdout)), 'checkout writer or uncertain access');
  const archive = path.join(directory(run.config.worktreeRoot), '.pressure-' + run.claim.runId);
  need(!exists(archive), 'archive already exists');
  return {...state, ...verified, target, archive, ignored, dev: proof.dev, ino: proof.ino, patch: snapshot.sha256,
    config: sha(bytes(path.join(dot, 'config'))), index: sha(bytes(path.join(dot, 'index'))), source: original.fingerprint};
}
