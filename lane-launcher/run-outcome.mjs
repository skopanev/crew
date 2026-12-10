// Cleanup requires one current, terminal Medulla outcome. Other outcomes can resume.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

export function terminalRun(root, started = 0) {
  try {
    if (!Number.isFinite(started) || started < 0) return null;
    root = path.resolve(root);
    const folders = [root, ...fs.readdirSync(root, {withFileTypes: true})
      .filter(entry => entry.isDirectory() && !entry.isSymbolicLink()).map(entry => path.join(root, entry.name))];
    const candidates = folders.filter(folder => fs.existsSync(path.join(folder, 'config.yaml')) ||
      fs.existsSync(path.join(folder, 'workflow.yaml')) || fs.existsSync(path.join(folder, 'pipeline.yaml')) ||
      fs.existsSync(path.join(folder, 'outcome.json')));
    if (candidates.length !== 1) return null;
    const folder = candidates[0], file = path.join(folder, 'outcome.json'), stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.mtimeMs < started) return null;
    const outcome = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!['succeeded', 'failed'].includes(outcome.outcome) || !Number.isInteger(outcome.exit_code)) return null;
    return {folder, outcome};
  } catch { return null; }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const started = Number(process.argv[3]);
  process.exitCode = process.argv.length === 4 && Number.isFinite(started) && started > 0 &&
    terminalRun(process.argv[2], started) ? 0 : 1;
}
