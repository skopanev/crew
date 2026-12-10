// Display local integration phases. A configured command can supply external progress as JSON.
import fs from 'node:fs';
import path from 'node:path';
import {execFile} from 'node:child_process';

const samples = new Map();
export function progressCommand(config) {
  const command = config?.progress_command;
  if (command !== undefined && (!Array.isArray(command) || !command.length ||
      command.some(arg => typeof arg !== 'string' || !arg || arg.includes('\0')))) {
    throw new Error('progress_command must contain executable arguments');
  }
  return command;
}
function percent(folder, command, attempt) {
  if (!command) return null;
  const key = JSON.stringify([folder, command, attempt]);
  let sample = samples.get(key);
  if (!sample || !sample.running && Date.now() - sample.at >= 60000) {
    sample = {at: Date.now(), running: true, percent: sample?.percent ?? null};
    samples.set(key, sample);
    const current = sample;
    execFile(command[0], command.slice(1), {timeout: 30000, maxBuffer: 1024 * 1024,
      env: {...process.env, CREW_PROGRESS_RUN_DIR: folder}}, (error, stdout) => {
      current.running = false; current.at = Date.now();
      if (error) return;
      try {
        const {completed, total} = JSON.parse(stdout);
        if (Number.isFinite(completed) && completed >= 0 && Number.isFinite(total) && total > 0) {
          current.percent = Math.min(100, Math.round(completed * 100 / total));
        }
      } catch { /* An optional display probe cannot stop the dashboard. */ }
    });
    for (const [old, value] of samples) if (!value.running && Date.now() - value.at > 3600000) samples.delete(old);
  }
  return sample.percent;
}
export function landingStage(folder, stage, count, config) {
  if (!fs.existsSync(path.join(folder, 'artifacts/lander.json')) &&
      !fs.existsSync(path.join(folder, 'artifacts/checks'))) return stage;
  if (['push', 'publish', 'complete_ac'].includes(stage)) return 'landing';
  if (stage !== 'build') return stage;
  try {
    const checks = path.join(folder, 'artifacts/checks');
    const dirs = fs.readdirSync(checks, {withFileTypes: true}).filter(entry => entry.isDirectory())
      .map(entry => ({name: entry.name, at: fs.statSync(path.join(checks, entry.name)).mtimeMs}))
      .sort((a, b) => a.at - b.at || a.name.localeCompare(b.name));
    const last = dirs.at(-1)?.name;
    if (last?.startsWith('branch-')) return `branch ${dirs.filter(dir => dir.name.startsWith('branch-')).length}/${count || '?'}`;
    if (!last?.startsWith('check-')) return stage;
    const full = dirs.filter(dir => dir.name.startsWith('check-')).length;
    const value = percent(folder, progressCommand(config), last);
    return (full > 1 ? `full check ${full}` : 'full check') + (value === null ? '' : ` ${value}%`);
  } catch { return stage; }
}
