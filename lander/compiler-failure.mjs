// Compiler diagnostics stop the candidate before test isolation.
import fs from 'node:fs';
import path from 'node:path';

const defaults = [String.raw`\berror TS\d+:`, String.raw`\bTS\d+: error\b`,
  String.raw`\bNo matching export in\b`, String.raw`\bdoes not provide an export named\b`];
export function compilerFailure(attempt, patterns = defaults) {
  if (!Array.isArray(patterns) || !patterns.length || patterns.some(pattern => typeof pattern !== 'string'))
    throw new Error('compilerFailurePatterns must contain regular expressions');
  const expressions = patterns.map(pattern => new RegExp(pattern));
  const diagnostics = [];
  const walk = (folder, depth) => {
    if (depth < 0 || !fs.existsSync(folder)) return;
    for (const entry of fs.readdirSync(folder, {withFileTypes: true})) {
      const file = path.join(folder, entry.name);
      if (entry.isDirectory() && !entry.name.startsWith('setup-')) walk(file, depth - 1);
      else if (entry.isFile() && entry.name.endsWith('.log')) {
        const fd = fs.openSync(file, 'r');
        try {
          const bytes = Buffer.alloc(Math.min(fs.fstatSync(fd).size, 2 * 1024 * 1024));
          fs.readSync(fd, bytes, 0, bytes.length, 0);
          let text = bytes.toString('utf8');
          if (fs.fstatSync(fd).size > bytes.length) {
            fs.readSync(fd, bytes, 0, bytes.length, fs.fstatSync(fd).size - bytes.length);
            text += '\n' + bytes.toString('utf8');
          }
          for (const line of text.replace(/\x1b\[[0-9;]*m/g, '').split('\n')) {
            if (expressions.some(expression => expression.test(line)) && diagnostics.length < 50)
              diagnostics.push({log: file, message: line.slice(0, 2000)});
          }
        } finally { fs.closeSync(fd); }
      }
    }
  };
  walk(attempt, 7);
  return diagnostics.length ? {code: 'BUILD_FAILED', diagnostics} : null;
}

export function compilerOwners(state, heads, failure, git) {
  const tracked = git(state.checkout, 'ls-files', '-z').split('\0').filter(Boolean);
  const files = tracked.filter(file => failure.diagnostics.some(row => row.message.includes(file)));
  const owners = heads.filter(item => git(state.checkout, 'diff', '--name-only', '-z',
    `${state.base}...${item.head}`).split('\0').some(file => files.includes(file)));
  return {...failure, files, owners: owners.map(({address, branch, head}) => ({address, branch, head})),
    attribution: new Set(owners.map(item => item.branch)).size === 1 ? 'single_branch' : 'unresolved'};
}

export function gateError(receipt, process) {
  if (process.error) return process.error.message;
  if (process.signal) return 'Gate stopped by ' + process.signal;
  const failed = receipt?.checks?.find(check => check.exit_code !== 0 || check.stdout_matches === false);
  if (failed?.log && fs.existsSync(failed.log)) {
    const fd = fs.openSync(failed.log, 'r');
    try {
      const bytes = Buffer.alloc(Math.min(fs.fstatSync(fd).size, 128 * 1024));
      fs.readSync(fd, bytes, 0, bytes.length, 0);
      const line = bytes.toString('utf8').split('\n').find(line => /\b(error|failed|fatal|unavailable|exception)\b/i.test(line));
      if (line) return line.slice(0, 2000);
    } finally { fs.closeSync(fd); }
  }
  return receipt?.test_report?.error || 'Gate exited ' + process.status + (failed?.log ? '; log: ' + failed.log : ' without a receipt');
}
