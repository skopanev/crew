// Only the prepared candidate can supply the frozen runner and the merged test inputs.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual as equal} from 'node:util';

const codes = new Set(['GATE_IMAGE_MISMATCH', 'TEST_START_FAILED']);
const hash = data => createHash('sha256').update(data).digest('hex');
const digest = value => hash(JSON.stringify(value));
const oid = value => typeof value === 'string' && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(value);
const relative = name => typeof name === 'string' && /^[\w.@+-]+(?:\/[\w.@+-]+)*$/.test(name) &&
  name.split('/').every(part => part !== '.' && part !== '..');
function regular(file) {
  if (fs.realpathSync(file) !== file || !fs.lstatSync(file).isFile()) throw new Error('Invalid gate input');
  return fs.readFileSync(file);
}

const pinnedImage = value => /^(?:[a-f0-9]{64} )?(sha256:[a-f0-9]{64})$/.exec(value)?.[1];

function inputs(state, repo, commit, git) {
  const {versionFile, imageFile, stopFile, testInputs} = repo.interruptedGateGuard.cause;
  const dir = git(state.checkout, 'rev-parse', '--absolute-git-dir');
  if (!path.isAbsolute(dir) || !relative(versionFile) || !oid(state.base) || !oid(commit)) return;
  const frozen = file => regular(path.join(dir, file)).toString().trim();
  const version = frozen(versionFile);
  if (!oid(version)) return;
  if (relative(imageFile) && stopFile === undefined && testInputs === undefined) {
    const image = pinnedImage(frozen(imageFile));
    if (image) return {version, image};
  } else if (imageFile === undefined && relative(stopFile) && Array.isArray(testInputs) &&
      testInputs.length && testInputs.every(relative)) {
    const entries = git(state.checkout, '--literal-pathspecs', 'ls-tree', '-z', commit, '--', ...testInputs);
    const rows = entries.split('\0').filter(Boolean);
    if (rows.length === testInputs.length && testInputs.every(name => rows.some(row =>
      /^(?:100(?:644|755) blob|040000 tree) /.test(row) && row.endsWith('\t' + name))))
      return {version, entries, stopFile};
  }
}

function mismatch(read, log, ctx, receipt) {
  const verdict = read('verdict.json'), plan = read('cloud/list-plan.json');
  if (verdict.mode !== 'list-full' || verdict.rc !== 2 || verdict.complete !== false ||
      !equal(verdict.failures, []) || !Array.isArray(verdict.reasons) || !verdict.reasons.length ||
      !Array.isArray(verdict.builds) || !Array.isArray(plan.shards) ||
      !/^[a-f0-9]{64}$/.test(plan.all_files_sha256) || plan.all_files_sha256 !== verdict.all_files_sha256 ||
      plan.base !== ctx.base || plan.candidate !== receipt.base || plan.tree !== receipt.tree ||
      !plan.image.endsWith('@' + ctx.source.image)) return;
  const missing = new Set();
  for (const reason of verdict.reasons) {
    const shard = Number(/^shard ([1-9]\d*) image mismatch$/.exec(reason)?.[1]);
    if (!shard || !plan.shards.some(row => row.shard === shard) ||
        !log.split(/\r?\n/).some(line => line.endsWith('incomplete: ' + reason))) return;
    missing.add(shard);
  }
  let runner;
  const cloud = path.join(ctx.report, 'cloud');
  for (const folder of fs.readdirSync(cloud).sort()) {
    if (!/^cloud-builds-[\w-]+$/.test(folder)) continue;
    for (const file of fs.readdirSync(path.join(cloud, folder)).sort()) {
      if (!file.endsWith('.json')) continue;
      const {id, identity, manifest} = read(path.join('cloud', folder, file));
      if (!id || !verdict.builds.includes(id)) continue;
      if (identity.crew !== ctx.source.version || manifest.crew !== identity.crew ||
          manifest.crewSourceKind !== 'frozen' || manifest.candidate !== receipt.base ||
          manifest.base !== ctx.base || manifest.tree !== receipt.tree || identity.tree !== receipt.tree ||
          !/^[a-f0-9]{64}$/.test(identity.runner) || runner && runner !== identity.runner ||
          identity.selection.listShard !== true || manifest.selection.listShard !== true ||
          identity.selection.shard !== manifest.selection.shard) return;
      runner = identity.runner;
      missing.delete(identity.selection.shard);
    }
  }
  if (!missing.size) return 'GATE_IMAGE_MISMATCH';
}

function startup(read, log, ctx, receipt) {
  const stop = read(ctx.source.stopFile);
  if (stop.code !== 125 || typeof stop.reason !== 'string' || !log.includes(stop.reason)) return;
  const build = /^Cloud build ([\w-]+) ended with gate code 125: /.exec(stop.reason)?.[1];
  if (!build || !Array.isArray(stop.builds?.liveIds) || !stop.builds.liveIds.includes(build)) return;
  const match = /\bspec=(\S+) reports=0 \(status=failed duration_ms=\d+ stage=before-dev-build class=AssertionError in_spec=false\)$/.exec(stop.reason);
  const spec = match?.[1];
  if (!relative(spec) || !ctx.source.entries.split('\0').some(row =>
    row.startsWith('040000 tree ') && spec.startsWith(row.split('\t')[1] + '/'))) return;
  const entry = ctx.git(ctx.checkout, '--literal-pathspecs', 'ls-tree', receipt.base, '--', spec);
  if (/^100(?:644|755) blob /.test(entry) && entry.endsWith('\t' + spec)) return 'TEST_START_FAILED';
}

function evidence(ctx, result) {
  const {attempt, receipt, commit, tree} = result;
  const folder = path.dirname(receipt);
  if (path.dirname(folder) !== path.join(attempt, 'artifacts/gates') || path.basename(receipt) !== 'receipt.json') return;
  const files = [];
  const load = file => {
    const data = regular(file);
    files.push([file, hash(data)]);
    return data.toString();
  };
  const r = JSON.parse(load(receipt)), check = r.checks?.[0];
  if (r.schema !== 1 || r.passed !== false || r.execution_finished !== false || r.interrupted ||
      r.unchanged !== true || r.task !== 'lander-' + process.env.MEDULLA_RUN_ID ||
      r.run !== attempt || r.cwd !== ctx.checkout || r.repository !== ctx.repo.path ||
      r.base !== commit || r.tree !== tree || !equal(r.commands, ctx.repo.gateCommands) ||
      r.checks.length !== 1 || check.command !== r.commands[0] || check.cwd !== r.cwd ||
      check.timed_out !== false || check.stdout_matches !== true || check.log !== path.join(folder, '1.log')) return;
  const log = load(check.log);
  if (files[1][1] !== check.sha256) return;
  const report = path.join(folder, 'test-report');
  const read = name => JSON.parse(load(path.join(report, name)));
  const code = ctx.source.image && check.exit_code === 2 ? mismatch(read, log, {...ctx, report}, r) :
    ctx.source.entries && check.exit_code === 125 ? startup(read, log, ctx, r) : null;
  if (code) return {files, code};
}

// Bind each record to its contents. A missing or changed report cannot hold a different batch.
function* verifiedCauses(ctx) {
  for (const name of fs.readdirSync(ctx.folder)) {
    if (!name.startsWith(ctx.prefix) || !name.endsWith('.cause')) continue;
    try {
      const row = JSON.parse(regular(path.join(ctx.folder, name)));
      if (name !== ctx.prefix + digest(row) + '.cause' || !codes.has(row.code) ||
          !Array.isArray(row.heads) || !row.heads.every(oid) || !row.heads.length ||
          !Array.isArray(row.files) || row.files.length < 3 ||
          !row.files.every(([file, sha]) => hash(regular(file)) === sha)) continue;
      yield row;
    } catch { /* The original proof is unavailable. Check other batches. */ }
  }
}

function scopePrefix(repo, base, source, holdFile) {
  // The runner location is only a way to read its identity before preparation.
  const {runnerRoot, ...settings} = repo.interruptedGateGuard.cause;
  const scope = digest([base, repo.path, repo.gateCommands, repo.preflight, settings, source]);
  return path.basename(holdFile(repo, [scope])) + '.';
}

// A frozen snapshot contains the image file at the same path as the source commit.
export function imageHolds(repo, base, git, holdFile) {
  const held = new Map(), guard = repo?.interruptedGateGuard;
  if (!guard?.cause?.runnerRoot || !oid(base)) return held;
  const {runnerRoot, versionFile, imageFile, stopFile, testInputs} = guard.cause;
  try {
    if (!path.isAbsolute(runnerRoot) || !relative(versionFile) || !relative(imageFile) ||
        stopFile !== undefined || testInputs !== undefined) return held;
    const [snapshot, ...parts] = imageFile.split('/');
    if (!parts.length || !versionFile.startsWith(snapshot + '/')) return held;
    const [root, version] = git(runnerRoot, 'rev-parse', '--show-toplevel', 'HEAD^{commit}').split('\n');
    if (!oid(version) || root !== fs.realpathSync(runnerRoot)) return held;
    const image = pinnedImage(git(runnerRoot, 'show', version + ':' + parts.join('/')));
    if (!image) return held;
    git(repo.path, 'cat-file', '-e', base + '^{commit}');
    const prefix = scopePrefix(repo, base, {version, image}, holdFile);
    for (const row of verifiedCauses({folder: guard.folder, prefix})) {
      if (row.code !== 'GATE_IMAGE_MISMATCH') continue;
      for (const head of row.heads) held.set(head, row.code + ' ' + row.run_id);
    }
  } catch { /* Missing inputs cannot prove a repeat. The prepared gate still checks its snapshot. */ }
  return held;
}

export function guardedFullGate(state, repo, heads, candidate, git, holdFile, run) {
  const guard = repo.interruptedGateGuard;
  let ctx;
  if (guard?.cause && heads.length && heads.every(item => oid(item.head)) && !state.resumeReceipt) {
    try {
      const source = inputs(state, repo, candidate.commit, git);
      if (source) {
        const prefix = scopePrefix(repo, state.base, source, holdFile);
        ctx = {source, repo, git, checkout: state.checkout, base: state.base, folder: guard.folder, prefix,
          heads: [...new Set(heads.map(item => item.head))].sort()};
        for (const row of verifiedCauses(ctx)) {
          if (row.heads.some(head => ctx.heads.includes(head)))
            return {passed: false, infrastructure: row.code, skipped: row.code + ' ' + row.run_id};
        }
      }
    } catch { ctx = undefined; }
  }
  state.fullCheckCount = (state.fullCheckCount || 0) + 1;
  const result = run();
  if (!ctx || result.infrastructure !== 'GATE_INTERRUPTED' || result.passed !== false || result.skipped ||
      result.compilerFailure || result.preflight || result.prepushFailure || !result.receipt) return result;
  try {
    const proof = evidence(ctx, {...result, ...candidate});
    if (!proof || !equal(ctx.source, inputs(state, repo, candidate.commit, git))) return result;
    const run_id = path.basename(process.env.MEDULLA_RUN_DIR || '');
    if (!/^[\w-]+$/.test(run_id) || !run_id.endsWith(process.env.MEDULLA_RUN_ID) ||
        path.dirname(candidate.attempt) !== path.join(process.env.MEDULLA_RUN_DIR, 'artifacts/checks')) return result;
    const row = {...proof, heads: ctx.heads, run_id};
    const file = path.join(ctx.folder, ctx.prefix + digest(row) + '.cause');
    fs.writeFileSync(file, JSON.stringify(row) + '\n', {flag: 'wx', mode: 0o600, flush: true});
    return {...result, infrastructure: proof.code};
  } catch { return result; }
}
