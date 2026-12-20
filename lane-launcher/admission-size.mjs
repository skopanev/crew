// A failed size gate can authorize a different correction on the same target.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {execFileSync} from 'node:child_process';
import {isDeepStrictEqual as equal} from 'node:util';
import {hash, need, plain, groupFolder} from './group-repair.mjs';
import {contractDigest} from './joppa-common.mjs';
import {read} from './initial-evidence.mjs';
import {manifest} from './review-return.mjs';

function diffSize(repo, base, old, candidate, bundle, patch) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'admission-size-'));
  const env = {PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0'};
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args],
    {cwd: temp, env, timeout: 60000, maxBuffer: 16 << 20, stdio: ['ignore', 'pipe', 'pipe']});
  const text = (...args) => git(...args).toString().trim();
  try {
    const objects = text('-C', repo.path, 'rev-parse', '--path-format=absolute', '--git-path', 'objects');
    need(!objects.includes(path.delimiter) && fs.realpathSync(objects) === objects &&
      text('-C', repo.path, 'rev-parse', '--is-shallow-repository') === 'false', 'Need a complete repository');
    git('init', '--bare', '--template=', '.');
    env.GIT_ALTERNATE_OBJECT_DIRECTORIES = objects;
    const bytes = plain(bundle), copy = path.join(temp, 'fix.bundle');
    need(hash(bytes) === candidate.bundleHash, 'The replacement bundle changed');
    fs.writeFileSync(copy, bytes, {flag: 'wx', mode: 0o600});
    git('bundle', 'verify', copy);
    const ref = text('bundle', 'unbundle', copy);
    need(!ref.includes('\n') && ref.startsWith(candidate.fix + ' refs/heads/') &&
      text('show', '-s', '--format=%P', candidate.fix) === old.fix &&
      text('rev-parse', candidate.fix + '^{tree}') === candidate.tree &&
      text('rev-parse', old.fix + '^{tree}') === old.tree && old.tree !== candidate.tree &&
      hash(plain(bundle)) === candidate.bundleHash, 'Expected one new correction directly on the rejected fix');
    const diff = (fix, ...options) => git('diff', '--no-ext-diff', '--no-textconv', ...options, base, fix, '--');
    need(diff(old.fix).equals(patch), 'The rejected patch does not match the previous correction');
    git('diff', '--check', old.fix, candidate.fix, '--');
    const count = fix => diff(fix, '--numstat', '-z').toString().split('\0').filter(Boolean).reduce((sum, row) => {
      const match = /^(\d+)\t(\d+)\t/.exec(row);
      need(match, 'Expected a text diff with unambiguous line counts');
      return sum + Number(match[1]) + Number(match[2]);
    }, 0);
    return {before: count(old.fix), after: count(candidate.fix)};
  } finally { fs.rmSync(temp, {recursive: true, force: true}); }
}

function readGate(journal, log, outcome, name) {
  const rows = journal.trim().split('\n').map(line => JSON.parse(line));
  const route = [['prepare', 'READY'], ['create_worktree', 'DELIVERY_REPAIR'], ['delivery_repair', 'MANUAL_FIX'],
    ['prepare_review', 'GATE_FAIL'], ['reject_gate', 'PANEL_REJECTED'], ['implement_code', '__failed__'],
    ['notify_failure', '__default__']];
  need(rows.length === route.length && rows.every((row, i) => row.step === i + 1 && row.kind === 'decision' &&
    row.node === route[i][0] && row.signal === route[i][1] && !row.timed_out && !row.fallback && !row.harness &&
    row.attempts === (i === 5 ? 0 : 1) && row.rc === (i === 5 ? 1 : 0) &&
    row.next === (route[i + 1]?.[0] ?? '__exit_fail__')) &&
    rows[3].log_dir === 'steps/004-prepare_review' && rows[3].message === 'Candidate exceeds the diff limit.' &&
    outcome.outcome === 'failed' && outcome.exit_code === 2 && outcome.steps === rows.length &&
    name.endsWith('-' + outcome.run_id), 'Expected a terminal size rejection of the imported manual correction');
  const reports = log.split('\n').filter(line => line.startsWith('[out] diff-size:'));
  const match = /^\[out\] diff-size: (\d+) changed lines since ([a-f0-9]{7,64}) \(limit (\d+) lines\)$/.exec(reports[0]);
  need(reports.length === 1 && match && log.split('\n').includes('[out] <signal:GATE_FAIL>Candidate exceeds the diff limit.</signal:GATE_FAIL>'),
    'Missing size failure in the review step');
  return {basePrefix: match[2], lines: Number(match[1]), limit: Number(match[3])};
}

export function rejectedIdentity(config, repo, node, prior, repair, original, run, id) {
  const {base, task} = prior, {claim} = run, held = claim.tasks[0], revision = held.revision;
  const control = run.hostStartup.control, root = path.join(config.stateDir, 'runs', id);
  need(run.task === task && run.workspace === config.workspace && run.config.id === config.id &&
    run.config.joppa.url === config.joppa.url && run.config.stateDir === config.stateDir &&
    run.config.sourceRoot === config.sourceRoot && run.repository.path === repo.path && run.repository.id === repo.id &&
    run.deliveryBranch === repair.branch && run.recoveryBase === base && equal(run.repairDelivery, repair) &&
    equal(claim.ticket.integrationRepair, repair) && claim.claimed === true && claim.runId === id && claim.revision === revision &&
    claim.workspace === config.workspace && claim.tasks.length === 1 && held.address === task &&
    claim.address === task && run.executionId === claim.id && run.repositoryId === repo.id &&
    [claim.ticket, held.ticket].every(ticket => ticket.address === task && ticket.revision === revision &&
      ticket.repository === repo.id && ticket.parent === held.parent.address &&
      ticket.parentContext.address === held.parent.address && ticket.parentContext.revision === held.parent.revision) &&
    equal(claim.ticket.parentContext, held.ticket.parentContext) &&
    held.digest === contractDigest(original) && held.parent.address === node.document.parent &&
    revision > prior.revision && revision < node.current_revision && (revision - prior.revision) % 2 === 0 &&
    path.dirname(control) === root && path.basename(control).startsWith('host-control-') &&
    run.runFolder === path.join(control, 'runs'), 'The rejected import belongs to a different claim');
}

export function rejectedImport(config, repo, node, prior, repair, options, original = node) {
  const {id, reserved} = options, {base, admission: old, task} = prior;
  need(/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id) && config.laneRuntime === 'host',
    'Use the rejected host run UUID');
  const root = path.join(config.stateDir, 'runs', id), raw = read(path.join(root, 'launch.json'), 0o077);
  const run = JSON.parse(raw), {claim, result, repairFailureRequest: request} = run;
  const held = claim.tasks[0], revision = held.revision;
  rejectedIdentity(config, repo, node, prior, repair, original, run, id);
  const names = fs.readdirSync(run.runFolder), name = names[0];
  need(names.length === 1 && /^[\w-]+$/.test(name), 'Expected a single native run');
  const dir = path.join(run.runFolder, name), artifact = file => read(path.join(dir, 'artifacts', file));
  const {run_dir, joppa_url, excluded_tags, ...saved} = JSON.parse(artifact('claim.json'));
  const record = JSON.parse(artifact('manual-fix.json')), input = read(path.resolve(reserved));
  const prepared = JSON.parse(artifact('integration-repair-prepared.json')), exchange = JSON.parse(artifact('exchange.json'));
  need(run_dir === dir && joppa_url === config.joppa.url && equal(saved, claim) &&
    equal(JSON.parse(input), manifest(config, original, revision, base, old)) &&
    record.schema === 1 && record.run === name && record.task === task && record.manifest_sha256 === hash(input) &&
    record.reserved === task.replace(':', '-') + '.reserved-' + name + '.json' && record.source_head === repair.head &&
    record.base === base && record.target === base && record.target_branch === repair.target && record.fix === old.fix &&
    record.fix_tree === old.tree && record.expected_tree === old.tree && hash(artifact('manual-fix.bundle')) === old.bundleHash &&
    Array.isArray(prepared.conflicts) && equal(prepared, {...repair, targetHead: base, conflicts: prepared.conflicts}) &&
    equal(exchange.delivery_repair, prepared) && equal(exchange.tasks, [{address: task, revision}]),
  'The reservation or import does not match the previous plan');
  return {root, raw, run, result, request, held, revision, dir, name, artifact, record, input, prepared, exchange};
}

export function sizeRejection(config, repo, node, prior, repair, candidate, bundle, options) {
  const {id} = options, {base, admission: old, task} = prior;
  const {root, raw, run, result, request, held, revision, dir, name, artifact, record, input, prepared, exchange} =
    rejectedImport(config, repo, node, prior, repair, options);
  const folder = groupFolder(config, repair.group.receipt, true);
  const release = JSON.parse(plain(path.join(folder, 'infra-' + (revision + 1) + '.json')));
  const save = request.operations[0].command;
  need(request.workspace === config.workspace && request.operations.length === 1 &&
    save.op === 'save_object' && save.kind + ':' + save.id === task && save.revision === revision &&
    equal(save.data, {assignee: null, stage: node.document.data.stage, infra_failures: release.count}) &&
    release.request === request.request_id && release.claim === revision && release.contract === held.digest &&
    run.repairFailureInfrastructure === true && run.releaseConfirmed && result.released && result.repairPending &&
    result.status === 'failed' && result.code === 2 && result.finishedAt && !result.held && !result.blocked &&
    !result.publicationUncertain && !result.cleanupError && result.infrastructureFailure && !result.infrastructureHeld &&
    equal(result.tasks, [{address: task, revision: revision + 1, status: 'pending'}]),
  'The rejected run has no matching confirmed infrastructure release');
  need(!prepared.conflicts.length && exchange.gate_repairs === 1 &&
    equal(exchange.feedback, {node: 'prepare_review', signal: 'GATE_FAIL', message: 'Candidate exceeds the diff limit.'}),
  'The reservation, import or gate feedback does not match the previous plan');
  const journal = read(path.join(dir, 'journal.jsonl')).toString(), outcome = JSON.parse(read(path.join(dir, 'outcome.json')));
  const log = read(path.join(dir, 'steps/004-prepare_review/attempt-1-shell.txt')).toString();
  const gate = readGate(journal, log, outcome, name), patch = artifact('diff.patch');
  const counts = diffSize(repo, base, old, candidate, bundle, patch);
  need(base.startsWith(gate.basePrefix) && gate.lines === counts.before && counts.before > gate.limit &&
    counts.after > 0 && counts.after <= gate.limit && read(path.join(root, 'launch.json'), 0o077).equals(raw),
  'The size rejection or replacement does not match the recorded limit');
  return {id, revision, release, manifest: input.toString(), record, journal, log, outcome, launchHash: hash(raw),
    patchHash: hash(patch), exchangeHash: hash(artifact('exchange.json')), ...counts, limit: gate.limit};
}

// Replay the archived proof without depending on the lifetime of the old worker directory.
export function checkSizeRejection(plan, prior, node, proof) {
  const {admission: next} = plan, old = prior.admission;
  const {record, revision, release, manifest: raw} = proof;
  const gate = readGate(proof.journal, proof.log, proof.outcome, record.run);
  const input = JSON.parse(raw);
  need(next.sizeRejection === hash(JSON.stringify(proof)) && !next.transition && plan.base === prior.base &&
    plan.target === prior.target && equal(plan.delivery, prior.delivery) && plan.repairContract === prior.repairContract &&
    next.limit === old.limit && next.used === old.used && next.priority === old.priority &&
    next.fix !== old.fix && next.tree !== old.tree && next.bundleHash !== old.bundleHash &&
    input.task === plan.task && input.workspace === plan.workspace && input.claim_revision === revision &&
    input.contract_digest === contractDigest(node) && input.base === plan.base && input.source_head === plan.delivery.head &&
    input.branch === plan.delivery.branch && input.target === plan.target && input.fix === old.fix &&
    input.tree === old.tree && input.bundle_sha256 === old.bundleHash && record.manifest_sha256 === hash(raw) &&
    record.task === plan.task && record.fix === old.fix && record.expected_tree === old.tree &&
    release.task === plan.task && release.digest === next.previous.digest && release.claim === revision &&
    release.released === revision + 1 && release.contract === input.contract_digest &&
    prior.revision < revision && revision < plan.revision && plan.base.startsWith(gate.basePrefix) &&
    proof.limit === gate.limit && proof.before === gate.lines && proof.before > gate.limit &&
    Number.isSafeInteger(proof.after) && proof.after > 0 && proof.after <= gate.limit,
  'The archived size rejection or admission replacement changed');
}
