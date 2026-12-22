// An optional host command controls selection and each claim mutation attempt.
import fs from 'node:fs';
import path from 'node:path';
import {runHostHook} from './pre-launch.mjs';
import {parseExclusions} from './dispatch-exclusions.mjs';

function outputLines(file, start) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = Math.max(0, fs.fstatSync(fd).size - start), buffer = Buffer.alloc(size);
    const read = fs.readSync(fd, buffer, 0, size, start);
    return buffer.subarray(0, read).toString('utf8').trim().split('\n');
  } finally { fs.closeSync(fd); }
}

export function validateDispatchGate(config) {
  const args = config.dispatchGate;
  if (args != null && (!Array.isArray(args) || !args.length ||
      args.some(arg => typeof arg !== 'string' || arg.includes('\0')) || !args[0].trim())) {
    throw new Error('dispatchGate must be a command argument array');
  }
  if (config.dispatchGateCandidates !== undefined && typeof config.dispatchGateCandidates !== 'boolean')
    throw new Error('dispatchGateCandidates must be true or false');
  if (config.dispatchGateCandidates && !args) throw new Error('dispatchGateCandidates requires dispatchGate');
  const seconds = config.dispatchGateTimeoutSeconds ?? 60;
  if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 2147483) {
    throw new Error('dispatchGateTimeoutSeconds must be 1 to 2147483');
  }
}

export async function runDispatchGate(config, {dir = config.stateDir, candidate, ...options} = {}) {
  if (config.dispatchGate == null) return;
  const log = path.join(dir, 'dispatch-gate.log');
  const start = fs.statSync(log, {throwIfNoEntry: false})?.size || 0;
  try {
    validateDispatchGate(config);
    fs.mkdirSync(dir, {recursive: true, mode: 0o700});
    await runHostHook(config, dir, {...options, args: config.dispatchGate,
      seconds: config.dispatchGateTimeoutSeconds ?? 60, name: 'dispatch-gate', prefix: 'DISPATCH_GATE',
      hookEnv: {DISPATCH_GATE_PARENT_EXCLUSIONS: '1', DISPATCH_GATE_CANDIDATE: JSON.stringify(candidate)},
      validate: () => validateDispatchGate(config)});
    return parseExclusions(outputLines(log, start), {candidate: Boolean(candidate)});
  } catch (error) {
    let fd;
    try {
      fd = fs.openSync(log, 'r');
      const end = fs.fstatSync(fd).size, size = Math.min(16384, Math.max(0, end - start));
      const buffer = Buffer.alloc(size);
      fs.readSync(fd, buffer, 0, size, end - size);
      for (const line of buffer.toString('utf8').trim().split('\n').reverse()) {
        let value;
        try { value = JSON.parse(line); } catch { continue; }
        if (typeof value?.reason_code !== 'string' || !/^[A-Z][A-Z0-9_]{0,79}$/.test(value.reason_code) ||
            ![value.reason_current, value.reason_limit].every(number => Number.isSafeInteger(number) && number >= 0)) continue;
        error.reasonCode = value.reason_code;
        error.threshold = {current: value.reason_current, limit: value.reason_limit};
        break;
      }
    } catch { /* Missing diagnostic output never changes the gate result. */ }
    finally { if (fd !== undefined) fs.closeSync(fd); }
    if (String(error.code || '').startsWith('DISPATCH_GATE_')) throw error;
    throw Object.assign(new Error('DISPATCH_GATE_FAILED: ' + error.message), {code: 'DISPATCH_GATE_FAILED'});
  }
}
