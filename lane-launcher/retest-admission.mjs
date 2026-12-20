// Follow only confirmed image updates. The original job owns the retest audit.
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual as equal} from 'node:util';
import {hash, plain} from './group-repair.mjs';
import {checkedNote, confirmed, digest, key64} from './tester-receipt.mjs';

const check = (ok, message) => { if (!ok) throw new Error(message); };
const read = (dir, name) => JSON.parse(plain(path.join(dir, name)));
const refresh = /^refresh-from-([a-f0-9]{64})-([a-f0-9]{64})\.json$/;

function verifyAuditNote(receipt, address, audit) {
  const {operations} = receipt.arguments, last = operations.length - 1;
  check(!operations.slice(0, last).some(({command}) => command.op === 'note' && command.target === address),
    'Ambiguous retest Task note');
  const {id} = operations[last].command;
  const text = checkedNote(receipt, last, address, id);
  check(equal(JSON.parse(text.split('\n').at(-1)), audit), 'Retest audit differs from the confirmed Task note');

  // Older retests could name the note after the previous key. Only the confirmed audit can select that format.
  const legacy = !['preserved_repair_attempt', 'intervening_repairs', 'prior_repair_delivery']
    .some(field => Object.hasOwn(audit, field));
  check(id === 'retest-' + audit.replacement.slice(0, 16) ||
    legacy && id === 'retest-' + audit.previous.slice(0, 16), 'Different retest note ID');
}

// Verify the same admission before dispatch and before either publication outcome.
export function verifyRetestReceipt(receipt, audit, workspace, address, key, field) {
  const {operations} = receipt.arguments;
  const command = confirmed(receipt, workspace, address, operations.length);
  check(operations.filter(({command: c}) => c.op === 'save_object' && c.kind === 'task').length === 1 &&
    audit.address === address && audit.revision === command.revision && audit.replacement === key &&
    key64(key) && key64(audit.previous) && audit.previous !== key, 'Different retest admission');
  verifyAuditNote(receipt, address, audit);
  const {data} = command, restored = audit.restore?.[field] ?? null;
  check(data.stage === 'to_test' && data.tester?.state === 'queued' && data.tester.key === key &&
    data.tester.lease === null && key64(data.tester.manifest_sha256) && equal(data[field] ?? null, restored) &&
    (audit.preserved_repair_attempt == null || equal(audit.preserved_repair_attempt, restored)),
  'Different retest queue or restored repair budget');
  return command;
}

// Use one installed tree for both the runner files and the import policy.
const platform = 'tester/cloud-platform.mjs';
const replace = [platform, 'tester/shard-host-head.mjs'];
const dependencies = ['tester/backend-full-files.mjs', 'tester/host-consumer-shard.mjs'];
const policy = 'tester/crew-imports.mjs';

function installedRefresh(previousMembers, crewRoot, withPolicy) {
  const members = new Map(previousMembers.map(row => [row.name, row]));
  check(members.size === previousMembers.length && replace.every(name => members.has(name)) &&
    path.isAbsolute(crewRoot), 'Missing or duplicate retest runner member');
  const files = [...replace, ...dependencies, ...(withPolicy ? [policy] : [])].sort();
  const replaced = {}, added = {};
  let reason;
  const tree = execFileSync('git', ['ls-tree', '-z', 'HEAD', '--', ...files], {
    cwd: crewRoot, encoding: 'utf8', timeout: 5000,
    env: {PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
      GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0'},
  }).split('\0');
  for (const [index, name] of files.entries()) {
    const file = path.join(crewRoot, name), bytes = plain(file);
    const oid = createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex');
    check(tree[index] === '100644 blob ' + oid + '\t' + name && !(fs.statSync(file).mode & 0o111),
      'Retest runner file differs from the installed commit');
    if (name === policy) {
      // Read the literal declaration without executing the coordinator module.
      const matches = [...bytes.toString().matchAll(/^export const IMPORTS_REASON = '([^'\\\r\n]+)';$/gm)];
      check(matches.length === 1, 'Expected one installed import reason');
      reason = matches[0][1];
      continue;
    }
    const before = members.get(name), after = {name, mode: 0o644, sha256: hash(bytes)};
    if (before) check(before.mode === after.mode && (replace.includes(name) || equal(before, after)),
      'A frozen retest dependency changed');
    if (!before) added[name] = after.sha256;
    else if (name !== platform && before.sha256 !== after.sha256) {
      replaced[name] = {before: before.sha256, after: after.sha256};
    }
    members.set(name, after);
  }
  const imports = Object.keys(replaced).length || Object.keys(added).length ? {reason, replaced, added} : null;
  return {members: [...members.keys()].sort().map(name => members.get(name)), imports};
}

export function retestRefreshMembers(previousMembers, crewRoot) {
  return installedRefresh(previousMembers, crewRoot, false).members;
}

// The record describes the exact dependency changes. It cannot authorize another file.
export function verifyRetestRefresh(previousMembers, nextMembers, crewRoot, imports) {
  const expected = installedRefresh(previousMembers, crewRoot, imports !== null);
  check(equal(expected.members, nextMembers), 'Different retest runner files or digests');
  check(equal(expected.imports, imports), 'Different retest import record');
  return true;
}

function fixed(candidate) {
  const {tooling, environment} = candidate, {crew} = tooling;
  check(digest(crew.members) === crew.identity && crew.identity === environment.crew_digest &&
    crew.commit === environment.crew_sha, 'Different retest tooling');
  // The coordinator checks image compatibility against its private list.
  return {...candidate, key: null, tooling: {...tooling, crew: null},
    environment: {...environment, image: null, crew_digest: null, crew_sha: null}};
}

export function retestAdmission({job, candidate}, node, workspace, config) {
  const {address, document: {data: {tester}}} = node;
  const seen = new Set(), jobs = path.dirname(job);
  check(candidate.key === tester.key && path.basename(job) === tester.key &&
    candidate.tasks.length === 1 && candidate.tasks[0].address === address, 'Different active retest');
  const current = plain(path.join(job, 'candidate.json'));
  check(hash(current) === tester.manifest_sha256 && equal(JSON.parse(current), candidate),
    'Different active retest manifest');
  let sha = tester.manifest_sha256, limit = node.current_revision, next;
  for (;;) {
    const key = candidate.key;
    check(key64(key) && !seen.has(key), 'Invalid or cyclic retest update');
    seen.add(key);
    const names = fs.readdirSync(job);
    const links = names.filter(name => name === 'accept.json' || /^(refresh|retest)-from-/.test(name));
    check(links.length === 1 && candidate.workspace === workspace, 'Ambiguous retest admission or workspace');
    const [file] = links, match = refresh.exec(file), root = names.includes('retest-audit.json');
    check(root ? /^retest-from-[a-f0-9]{64}\.json$/.test(file) : match, 'Missing retest audit or image update');
    const receipt = read(job, file), operations = receipt.arguments.operations;
    const audit = root && read(job, 'retest-audit.json');
    const command = root
      ? verifyRetestReceipt(receipt, audit, workspace, address, key, config.repairDelivery?.attemptField)
      : confirmed(receipt, workspace, address, 1);
    const queued = command.data.tester;
    // A dispatch can read the queue at its admission revision. A result always needs a later revision.
    const waiting = !next && tester.state === 'queued';
    check(queued.key === key && queued.manifest_sha256 === sha && queued.state === 'queued' &&
      (waiting ? equal(tester, queued) && command.revision + 1 <= limit : command.revision + 1 < limit),
    'Different retest queue receipt or revision');
    if (next || !root) {
      const manifest = path.join(path.dirname(jobs), 'candidates', key, 'manifest.json');
      check(hash(plain(manifest)) === sha, 'Different retest manifest');
      const host = read(job, 'host-run.json'), source = fixed(candidate);
      check(!next || equal(host, next.host) && equal(source, next.source) &&
        equal({...queued, key: next.key, manifest_sha256: next.sha}, next.queued),
      'Image update changed the retest host, candidate or queue');
      const {members} = candidate.tooling.crew;
      if (next) verifyRetestRefresh(members, next.members, path.dirname(config.testerConfigFile), next.imports);
      const recorded = !root && names.includes('refresh-imports.json');
      const imports = recorded ? read(job, 'refresh-imports.json') : null;
      check(!recorded || imports !== null, 'Empty retest import record');
      next = {host, source, queued, key, sha, members, imports};
    }
    if (root) {
      check(!seen.has(audit.previous) && file === 'retest-from-' + audit.previous + '.json', 'Different retest origin');
      return {audit, command};
    }
    check(queued.lease === null && equal(command.data, {tester: queued}) && digest(operations) === match[2],
      'Different retest image update');
    limit = command.revision + 1;
    job = path.join(jobs, match[1]);
    const raw = plain(path.join(job, 'candidate.json'));
    candidate = JSON.parse(raw);
    sha = hash(raw);
    check(candidate.key === match[1], 'Different prior retest key');
  }
}
