import fs from 'node:fs';
import path from 'node:path';
import {closeOrphanedDocker} from './orphan-docker-cli.mjs';

// Medulla writes the final outcome before it removes session containers.
function finalOutcome(run, started) {
  try {
    let found;
    for (const entry of fs.readdirSync(run.runFolder, {withFileTypes: true})) {
      if (!entry.isDirectory()) continue;
      const folder = path.join(run.runFolder, entry.name);
      if (run.resume && folder !== run.resume.run) continue;
      const file = path.join(folder, 'outcome.json');
      const stat = fs.lstatSync(file, {throwIfNoEntry: false});
      if (!stat?.isFile() || stat.mtimeMs < started) continue;
      const {outcome, exit_code: code, run_id: id} = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (found || (id && entry.name !== id && !entry.name.endsWith('-' + id))) return;
      if (!Number.isInteger(code) || code < 0 || code > 255) return;
      if (code === 0 ? outcome !== 'succeeded' : !['failed', 'crashed', 'timed_out', 'interrupted'].includes(outcome)) return;
      found = {file, code, modified: stat.mtimeMs};
    }
    return found;
  } catch {
    // An incomplete or unreadable file cannot end a lane.
    return undefined;
  }
}

function signalGroup(child, signal) {
  if (!Number.isSafeInteger(child.pid) || child.pid <= 1) return false;
  try { process.kill(-child.pid, signal); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
}

export function waitLaneExit(child, run, started, announce) {
  // The host can still run the 120-second afterLand hook with a five-second kill delay.
  const grace = (run.config.laneExitGraceSeconds ?? 60) * 1000 + (run.repository?.afterLand ? 125000 : 0);
  return new Promise((resolve, reject) => {
    let exit, marker, fallback, stoppedAt, escalated, finishing = false;
    async function finish(outcome, error) {
      if (finishing) return;
      finishing = true;
      clearInterval(timer);
      child.off('exit', onExit);
      child.off('close', onClose);
      child.off('error', onError);
      if (fallback) {
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref();
        try {
          const final = finalOutcome(run, started);
          if (run.config.laneRuntime !== 'host' && final?.code === outcome?.code && !signalGroup(child, 0))
            await closeOrphanedDocker(run, announce);
        }
        catch (failure) { announce(`[lane] ORPHAN_DOCKER_CLI_RETAINED · ${failure.message}`); }
      }
      if (error) reject(error);
      else resolve(outcome);
    }
    function onExit(code, signal) { exit = {code, signal, at: performance.now()}; }
    function onClose(code, signal) {
      if (!fallback) finish({code, signal});
      else if (!signalGroup(child, 0)) finish(fallback);
    }
    function onError(error) { finish(null, error); }
    const timer = setInterval(() => {
      const now = performance.now();
      if (fallback) {
        if (!signalGroup(child, 0) || now - stoppedAt >= 7000) return finish(fallback);
        if (!escalated && now - stoppedAt >= 5000) escalated = signalGroup(child, 'SIGKILL');
        return;
      }
      if (exit) {
        // Descendants can inherit the pipes and delay close after the shell exits.
        if (now - exit.at < 2000) return;
        fallback = {code: exit.code, signal: exit.signal, exitRecovery: 'pipe_timeout'};
      } else {
        const current = finalOutcome(run, started);
        if (!current) { marker = null; return; }
        if (marker?.file !== current.file || marker.modified !== current.modified || marker.code !== current.code)
          marker = {...current, at: now};
        if (now - marker.at < grace) return;
        fallback = {code: marker.code, exitRecovery: 'final_outcome'};
      }
      stoppedAt = now;
      announce(`[lane] EXIT_RECOVERY · ${fallback.exitRecovery} · code ${fallback.code ?? fallback.signal}`);
      if (!signalGroup(child, 'SIGTERM')) finish(fallback);
    }, 1000);
    child.once('error', onError);
    child.once('exit', onExit);
    child.once('close', onClose);
  });
}
