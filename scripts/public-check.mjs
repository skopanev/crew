#!/usr/bin/env node
// Scan published trees and Git identities. Private terms stay in the local Git directory.
import fs from 'node:fs';
import {execFileSync} from 'node:child_process';
const git = (...args) => execFileSync('git', args, {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 32 * 1024 * 1024});
const termsFile = git('rev-parse', '--git-path', 'privacy-terms').trim();
if (!fs.existsSync(termsFile)) {
  console.error('Public check: configure the Git-local privacy-terms file before publishing.');
  process.exit(1);
}
const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const terms = fs.readFileSync(termsFile, 'utf8').split(/\r?\n/).map(line => line.trim())
  .filter(line => line && !line.startsWith('#')).map(term => new RegExp(`(?<![a-z0-9])${escape(term)}(?![a-z0-9])`, 'i'));
const failures = [], trees = new Set(), commits = new Set();
const syntheticHash = value => /^([0-9a-f])\1{39}$/i.test(value) || /^0{24}[0-9a-f]{16}$/i.test(value);
function inspect(label, content, source = true) {
  const checks = [
    ['private term', value => terms.some(term => term.test(value))],
    ['machine path', value => /\/(?:Users|Volumes)\//.test(value) || /\/home\/(?!medulla(?:\/|\b))[^\s/]+\//.test(value)],
    ['local hostname', value => /\b[a-z0-9][a-z0-9-]*\.local\b/i.test(value)],
    ['local email', value => /[^\s<>]+@[^\s<>]+\.local\b/i.test(value)],
    ...(source ? [['source commit hash', value => [...value.matchAll(/\b[a-f0-9]{40}\b/gi)].some(match => !syntheticHash(match[0]))]] : []),
  ];
  for (const [index, line] of content.split('\n').entries()) {
    for (const [reason, matches] of checks) if (matches(line)) failures.push(`${label}:${index + 1}: ${reason}`);
  }
}
function scanTree(revision) {
  const tree = git('rev-parse', `${revision}^{tree}`).trim();
  if (trees.has(tree)) return;
  trees.add(tree);
  for (const file of git('ls-tree', '-r', '-z', '--name-only', tree).split('\0').filter(Boolean)) {
    inspect('filename', file, false);
    const bytes = execFileSync('git', ['show', `${tree}:${file}`], {maxBuffer: 32 * 1024 * 1024});
    if (!bytes.includes(0)) inspect(file, bytes.toString('utf8'));
  }
}
function scanCommit(commit) {
  if (commits.has(commit)) return;
  commits.add(commit);
  if (git('show', '-s', '--format=%ae%n%ce', commit).trim().split('\n')
    .some(email => !/^[^@\s]+@users\.noreply\.github\.com$/.test(email)))
    failures.push('Git metadata: use a GitHub noreply email for both identities');
  const identity = git('show', '-s', '--format=%an <%ae>%n%cn <%ce>%n%B', commit);
  inspect('Git metadata', identity);
  scanTree(commit);
}
const mode = process.argv[2];
if (mode === '--tree') scanCommit(process.argv[3] || 'HEAD');
else if (mode === '--pre-push') {
  for (const line of fs.readFileSync(0, 'utf8').trim().split('\n').filter(Boolean)) {
    const [, local, , remote] = line.trim().split(/\s+/);
    if (/^0+$/.test(local)) continue;
    const tip = git('rev-parse', `${local}^{commit}`).trim();
    const object = git('cat-file', '-p', local);
    // Annotated release tags also carry a public identity and a message.
    if (/^object /.test(object)) {
      inspect('Git tag metadata', object.split('\n').filter(row => !/^object /.test(row)).join('\n'));
      if (!/^tagger [^\n]*<[^@\s]+@users\.noreply\.github\.com>/m.test(object))
        failures.push('Git tag metadata: use a GitHub noreply email');
    }
    let base = [];
    if (remote && !/^0+$/.test(remote)) {
      try { git('cat-file', '-e', `${remote}^{commit}`); base = ['--not', remote]; } catch {}
    }
    for (const commit of git('rev-list', tip, ...base).trim().split('\n').filter(Boolean)) scanCommit(commit);
  }
} else throw new Error('Usage: public-check.mjs --tree [REV] | --pre-push');
if (failures.length) {
  console.error('Public check refused publication:\n' + [...new Set(failures)].join('\n'));
  process.exitCode = 1;
} else console.log(`Public check: ${trees.size} trees and ${commits.size} Git identities passed.`);
