import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
const need = (ok, message) => { if (!ok) throw new Error(message); };
const env = process.env, root = fs.realpathSync(env.HOST_CHECK_ROOT);
const expected = name => path.join(root, name);
need(fs.realpathSync(process.cwd()) === expected('checkout'), 'host cwd differs');
for (const [key, name] of [['HOME', 'home'], ['TMPDIR', 'tmp'], ['CODEX_HOME', 'codex-home'],
  ['CLAUDE_CONFIG_DIR', 'claude-home'], ['AGY_PROFILE_HOME', 'agy-home']]) {
  need(env[key] === expected(name) && fs.realpathSync(env[key]) === env[key], key + ' differs');
}
need(env.MEDULLA_DOCKER !== '1', 'check entered Docker');
need(!Object.keys(env).some(key => /^(AWS_|GOOGLE_|GITHUB_|JOPPA_|CBM_|BROKER_|DOCKER_|CLAUDE_CODE_OAUTH_TOKEN$|ANTHROPIC_API_KEY$|OPENAI_API_KEY$|GIT_SSH|BASH_ENV$|ENV$)/.test(key)),
  'an inherited credential or connector variable entered the shell');
const limits = spawnSync('/bin/sh', ['-c', 'ulimit -Sn'], {encoding: 'utf8'});
const nofile = Number(limits.stdout?.trim());
need(limits.status === 0 && Number.isSafeInteger(nofile) && nofile >= Number(env.HOST_CHECK_NOFILE), 'child nofile differs');
const hard = spawnSync('/bin/sh', ['-c', 'ulimit -Hn'], {encoding: 'utf8'});
const nofileHard = Number(hard.stdout?.trim());
need(hard.status === 0 && nofileHard === Number(env.HOST_CHECK_NOFILE), 'child hard nofile differs');
const nonce = env.HOST_CHECK_NONCE;
need(/^[a-f0-9]{32}$/.test(nonce), 'invalid preparation nonce');
const fixture = path.join(process.cwd(), 'synthetic.txt');
fs.writeFileSync(fixture, nonce + '\n', {flag: 'wx', mode: 0o600});
need(fs.readFileSync(fixture, 'utf8') === nonce + '\n', 'scratch write differs');
const report = {nonce, cwd: process.cwd(), home: env.HOME, tmp: env.TMPDIR, nofile, nofileHard,
  claims: 0, agents: 0, inheritedCredentials: false, docker: false,
  filesystemIsolationVerified: false, resourceCapsVerified: false, localMcpDenialVerified: false};
const artifacts = path.join(env.MEDULLA_RUN_DIR, 'artifacts');
fs.mkdirSync(artifacts, {recursive: true, mode: 0o700});
fs.writeFileSync(path.join(artifacts, 'host-check.json'), JSON.stringify(report) + '\n', {mode: 0o600});
console.log('<signal:CHECKED>Native shell preparation completed. Real work remains blocked.</signal:CHECKED>');
