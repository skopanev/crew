import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomBytes} from 'node:crypto';
import {spawn} from 'node:child_process';
import {hostSettings, hostLayout, hostCommand} from './host-runtime.mjs';

export async function checkHost(config) {
  const host = hostSettings(config), base = fs.realpathSync(host.checkRoot ?? os.tmpdir());
  const root = fs.mkdtempSync(path.join(base, 'crew-host-check-'));
  fs.chmodSync(root, 0o700);
  const layout = hostLayout(root), nonce = randomBytes(16).toString('hex');
  const workflow = fileURLToPath(new URL('../lane/host-check/workflow.yaml', import.meta.url));
  const program = fileURLToPath(new URL('../lane/host-check/check.mjs', import.meta.url));
  const launch = hostCommand(config, layout, workflow, {HOST_CHECK_BUN: process.execPath,
    HOST_CHECK_PROGRAM: program, HOST_CHECK_ROOT: root, HOST_CHECK_NONCE: nonce, HOST_CHECK_NOFILE: String(host.nofile)});
  const log = path.join(root, 'output.log'), descriptor = fs.openSync(log, 'wx', 0o600);
  let child, timer, failure;
  const stop = () => {
    if (child?.pid) try { process.kill(-child.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  };
  try {
    const code = await new Promise((resolve, reject) => {
      child = spawn(launch.command, launch.args, {cwd: launch.cwd, env: launch.env,
        detached: true, stdio: ['ignore', descriptor, descriptor]});
      timer = setTimeout(() => { failure = new Error('Host preparation exceeded its configured deadline'); stop(); }, host.timeoutSeconds * 1000);
      child.once('error', reject);
      child.once('close', (code, signal) => failure ? reject(failure) : resolve(code ?? signal));
    });
    if (code !== 0) throw new Error('Host preparation failed: ' + code + '; inspect ' + log);
    const names = fs.readdirSync(layout.runs).filter(name => fs.statSync(path.join(layout.runs, name)).isDirectory());
    if (names.length !== 1) throw new Error('Expected one native preparation run');
    const native = path.join(layout.runs, names[0]);
    const report = JSON.parse(fs.readFileSync(path.join(native, 'artifacts/host-check.json'), 'utf8'));
    const outcome = JSON.parse(fs.readFileSync(path.join(native, 'outcome.json'), 'utf8'));
    const journal = fs.readFileSync(path.join(native, 'journal.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
    if (report.nonce !== nonce || report.claims !== 0 || report.agents !== 0 || outcome.exit_code !== 0 ||
        !journal.some(row => row.node === 'check') || journal.some(row => row.harness && row.harness !== 'shell')) {
      throw new Error('Native preparation evidence differs');
    }
    const result = {status: 'HOST_PREPARED', productionReady: false, root, native, log,
      report, required: ['OS filesystem and secret isolation', 'Docker API and unrelated local MCP denial',
        'Whole-process-tree resource control and shutdown']};
    fs.writeFileSync(path.join(root, 'receipt.json'), JSON.stringify(result, null, 2) + '\n', {mode: 0o600});
    return result;
  } finally { clearTimeout(timer); fs.closeSync(descriptor); }
}
if (import.meta.main) {
  try {
    if (process.argv.length !== 3) throw new Error('Use bun run host:check CONFIG.json');
    console.log(JSON.stringify(await checkHost(JSON.parse(fs.readFileSync(process.argv[2], 'utf8'))), null, 2));
  } catch (error) { console.error(error.message); process.exitCode = 2; }
}
