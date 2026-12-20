// Follow only confirmed image updates. The original job owns the retest audit.
import fs from 'node:fs';
import path from 'node:path';
import {verifyRetestRefresh} from './retest-refresh.mjs';
import {verifyRetry} from './retest-retry.mjs';
export {verifyRetestRefresh};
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
    data.tester.attempt === 0 && data.tester.infra_failures === 0 && data.tester.lease === null &&
    key64(data.tester.manifest_sha256) && equal(data[field] ?? null, restored) &&
    (audit.preserved_repair_attempt == null || equal(audit.preserved_repair_attempt, restored)),
  'Different retest queue or restored repair budget');
  return command;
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
  let sha = tester.manifest_sha256, limit = node.historical ? node.revision : node.current_revision, next;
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
      Number.isSafeInteger(limit) && command.revision + 1 <= (waiting ? limit : limit - 1),
    'Different retest queue receipt or revision');
    // An image update carries the entire queue state except the key and manifest digest.
    const expected = next ? {...next.queued, key, manifest_sha256: sha} : tester;
    if (waiting || next) verifyRetry({job, names, candidate, address, workspace, command, expected,
      limit: next ? limit - 1 : limit});
    if (next || !root) {
      const manifest = path.join(path.dirname(jobs), 'candidates', key, 'manifest.json');
      check(hash(plain(manifest)) === sha, 'Different retest manifest');
      const host = read(job, 'host-run.json'), source = fixed(candidate);
      check(!next || equal(host, next.host) && equal(source, next.source),
        'Image update changed the retest host or candidate');
      const crew = candidate.tooling.crew;
      if (next) verifyRetestRefresh(crew.members, next.crew.members, path.dirname(config.testerConfigFile),
        next.imports, {source: crew, nextSource: next.crew,
          requireComplete: next.key === tester.key && tester.state !== 'queued'});
      const recorded = !root && names.includes('refresh-imports.json');
      const imports = recorded ? read(job, 'refresh-imports.json') : null;
      check(!recorded || imports !== null, 'Empty retest import record');
      next = {host, source, queued, key, sha, crew, imports};
    }
    if (root) {
      check(!seen.has(audit.previous) && file === 'retest-from-' + audit.previous + '.json', 'Different retest origin');
      if (tester.state === 'queued' && audit.preserved_repair_attempt != null) {
        check(equal(node.document.data[config.repairDelivery.attemptField], audit.preserved_repair_attempt),
          'Different queued retest repair budget');
      }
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
