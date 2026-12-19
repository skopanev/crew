// Check the target and the clean merge with the target's size rule. Never import code from the delivery.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {isDeepStrictEqual as equal} from 'node:util';
import {sizeAttribution} from '../lander/file-refusals.mjs';
import {hash, need, plain} from './group-repair.mjs';

const lint = `
const {ESLint} = require('eslint');
const fs = require('node:fs');
(async () => {
  const engine = new ESLint({overrideConfigFile: 'eslint.max-lines.config.mjs'});
  const results = [];
  for (const {filePath, source, replay} of JSON.parse(fs.readFileSync(0, 'utf8'))) {
    const rows = await engine.lintText(source, {filePath, warnIgnored: false});
    if (rows.length !== 1) throw Error('Expected one checked file: ' + filePath);
    const {messages, errorCount, fatalErrorCount} = rows[0];
    const row = {filePath, messages, errorCount, fatalErrorCount};
    if (replay) {
      const rule = (await engine.calculateConfigForFile(filePath)).rules['max-lines'];
      if (rule?.[0] !== 2 || rows[0].suppressedMessages?.some(m => m.ruleId === 'max-lines')) {
        throw Error('Expected an active size rule for ' + filePath);
      }
      row.limit = rule[1]?.max ?? rule[1];
    }
    results.push(row);
  }
  console.log(JSON.stringify({version: ESLint.version, results}));
})().catch(error => { console.error(error.message); process.exitCode = 1; });
`;

export async function checkSize(repo, prior, base) {
  const {head} = prior.delivery, policy = repo.prepushFailure;
  const replay = base === prior.base;
  if (replay) need(prior.proof.base === base && prior.proof.heads.includes(head) && prior.sizeRefusal.length,
    'Missing original size diagnostics or head');
  need(policy?.version === 'max-lines-1' && policy.version === prior.proof.version && policy.exitCode === 2 &&
    policy.early?.phase === 'early-max-lines' && policy.early.marker === 'LANDER_EARLY_MAX_LINES_FAILED',
  'Expected the original early size policy');
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'size-check-')));
  const env = {PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1'};
  const options = {env, cwd, timeout: 60000, maxBuffer: 16 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe']};
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], options);
  const line = (...args) => git(...args).toString().trim();
  try {
    const objects = line('-C', repo.path, 'rev-parse', '--path-format=absolute', '--git-path', 'objects');
    need(!objects.includes(path.delimiter) && fs.realpathSync(objects) === objects &&
      line('-C', repo.path, 'rev-parse', '--is-shallow-repository') === 'false', 'Need a complete local repository');
    git('init', '--quiet', '--template=', '--object-format=' + (base.length === 64 ? 'sha256' : 'sha1'));
    env.GIT_ALTERNATE_OBJECT_DIRECTORIES = objects;
    git('merge-base', '--is-ancestor', prior.base, base);
    need(line('merge-base', head, base) !== head, 'The delivery has already landed');
    const tree = line('merge-tree', '--write-tree', base, head);
    const baseTree = line('rev-parse', base + '^{tree}');
    need(tree !== baseTree && /^[a-f0-9]+$/.test(tree), 'Empty or ambiguous merge');
    git('checkout', '--quiet', '--detach', base);
    const config = 'eslint.max-lines.config.mjs';
    const configHash = hash(plain(path.join(cwd, config)));
    fs.symlinkSync(fs.realpathSync(path.join(repo.path, 'node_modules')), path.join(cwd, 'node_modules'), 'dir');
    const names = git('diff', '--name-only', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', base, tree, '--')
      .toString().split('\0').filter(Boolean).sort();
    need(names.every(name => !/[\uFFFD\x00-\x1f\\]/.test(name) && !/(^|\/)(eslint[./]|package\.json$|node_modules\/)/.test(name)),
      'The delivery changes the size policy or has ambiguous paths');
    const files = [], inputs = [];
    for (const name of names.filter(name => /\.(?:[cm]?[jt]s|tsx)$/.test(name))) {
      const blob = ref => {
        const entry = line('ls-tree', ref, '--', ':(literal)' + name);
        if (!entry) return null;
        const id = /^100(?:644|755) blob ([a-f0-9]+)\t/.exec(entry)?.[1];
        need(id, 'Expected a regular script file');
        const source = git('cat-file', 'blob', id).toString();
        need(!source.includes('\uFFFD'), 'Ambiguous script encoding');
        inputs.push({filePath: name, source, replay});
        return id;
      };
      files.push({name, original: blob(base), merged: blob(tree)});
    }
    need(inputs.length > 0, 'No changed scripts');
    const log = execFileSync('node', ['-e', lint], {...options, input: JSON.stringify(inputs), env: {PATH: env.PATH}});
    const {version, results} = JSON.parse(log);
    need(version && results.length === inputs.length, 'Incomplete lint results');
    const proof = {version: policy.version, early: true, base, heads: [head], tree, logHash: hash(log)};
    const checkedTarget = replay ? {base, files: new Map()} : undefined;
    const match = sizeAttribution(repo, undefined, checkedTarget), sizeRefusal = [];
    const group = replay ? prior.proof : proof;
    for (const {name, original, merged} of files) {
      for (const [phase, id] of [['target', original], ['merge', merged]]) {
        if (!id) continue;
        const row = results.shift();
        need(row.filePath === name && row.fatalErrorCount === 0 && row.errorCount === row.messages.length &&
          (phase === 'merge' || row.errorCount === 0), 'Target failed or lint result is ambiguous');
        if (replay && phase === 'target') checkedTarget.files.set(name, {blob: id, limit: row.limit});
        for (const message of row.messages) {
          const values = /^File has too many lines \((\d+)\)\. Maximum allowed is (\d+)\.?$/.exec(message.message);
          need(message.ruleId === 'max-lines' && message.severity === 2 && values, 'Unexpected lint diagnostic');
          const count = Number(values[1]), limit = Number(values[2]);
          if (replay) need(row.limit === limit && (!original || checkedTarget.files.get(name)?.limit === limit) &&
            prior.sizeRefusal.some(item => equal(item, {name, count, limit})), 'The recorded size or limit changed');
          const result = await match(group, {name, count, limit}, base, group.heads);
          need(count > limit && limit > 0 && equal(result?.contributors, [head]) &&
            prior.sizeRefusal.some(item => item.name === name && item.limit === limit), 'Unconfirmed size contributor');
          sizeRefusal.push(result);
        }
      }
    }
    need(sizeRefusal.length && sizeRefusal.length === prior.sizeRefusal.length &&
      prior.sizeRefusal.every(row => sizeRefusal.some(item => item.name === row.name)), 'The same size refusal did not recur');
    return {log, proof, sizeRefusal, check: {baseTree, tree, files, config, configHash, version}};
  } finally { fs.rmSync(cwd, {force: true, recursive: true}); }
}
