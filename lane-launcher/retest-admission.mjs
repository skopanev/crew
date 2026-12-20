// Follow only confirmed image updates. The original job owns the retest audit.
import fs from 'node:fs';
import path from 'node:path';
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

function fixed(candidate) {
  const {tooling, environment} = candidate, {crew} = tooling;
  check(digest(crew.members) === crew.identity && crew.identity === environment.crew_digest &&
    crew.commit === environment.crew_sha, 'Different retest tooling');
  // The coordinator checks image compatibility against its private list.
  return {...candidate, key: null, tooling: {...tooling,
    crew: crew.members.filter(member => member.name !== 'tester/cloud-platform.mjs')},
    environment: {...environment, image: null, crew_digest: null, crew_sha: null}};
}

export function retestAdmission({job, candidate}, node, workspace) {
  const {address, document: {data: {tester}}} = node;
  const seen = new Set(), jobs = path.dirname(job);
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
    const command = confirmed(receipt, workspace, address, root ? operations.length : 1);
    const queued = command.data.tester;
    check(queued.key === key && queued.manifest_sha256 === sha && queued.state === 'queued' &&
      command.revision + 1 < limit, 'Different retest queue receipt or revision');
    if (next || !root) {
      const manifest = path.join(path.dirname(jobs), 'candidates', key, 'manifest.json');
      check(hash(plain(manifest)) === sha, 'Different retest manifest');
      const host = read(job, 'host-run.json'), source = fixed(candidate);
      check(!next || equal(host, next.host) && equal(source, next.source) &&
        equal({...queued, key: next.key, manifest_sha256: next.sha}, next.queued),
      'Image update changed the retest host, candidate or queue');
      next = {host, source, queued, key, sha};
    }
    if (root) {
      const audit = read(job, 'retest-audit.json');
      check(audit.replacement === key && key64(audit.previous) && !seen.has(audit.previous) &&
        file === 'retest-from-' + audit.previous + '.json', 'Different retest origin');
      verifyAuditNote(receipt, address, audit);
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
