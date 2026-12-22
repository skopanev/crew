// Read paths and SQL identifiers from failed native test evidence.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';

/** Read an incomplete gate marker only from a finished, unchanged receipt and its bound log. */
export function incompleteFailure(receipt) {
  if (receipt?.execution_finished !== true || receipt.unchanged !== true) return null;
  const files = new Set(), evidence = [];
  let found = false;
  for (const check of receipt.checks ?? []) {
    if (check.exit_code !== 2 || check.timed_out || check.stdout_matches !== true || !check.log) continue;
    const bytes = fs.readFileSync(check.log);
    if (createHash('sha256').update(bytes).digest('hex') !== check.sha256) continue;
    for (const [, encoded] of bytes.toString('utf8').matchAll(/^GATE_INCOMPLETE64 ([A-Za-z0-9+/=]+)\r?$/gm)) {
      if (encoded.length > 1024 * 1024) continue;
      try {
        const row = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
        if (row.schema !== 1 || row.code !== 'INCOMPLETE' || !Array.isArray(row.files) || row.files.length > 10000 ||
            row.files.some(file => typeof file !== 'string' || !file || file.length > 4096 ||
              /^[-/]|[\\\x00-\x1f\x7f]/.test(file) || file.split('/').some(part => ['', '.', '..', '.git'].includes(part)))) continue;
        found = true;
        row.files.forEach(file => files.add(file));
      } catch { /* Invalid evidence cannot identify a branch. */ }
    }
    evidence.push({log: check.log, sha256: check.sha256});
  }
  return found ? {code: 'INCOMPLETE', files: [...files].sort(), evidence} : null;
}

export function failedTestsByFile(rows, nativeLog = '') {
  const files = new Map();
  const add = (file, test) => {
    if (typeof test !== 'string' || !test.includes(' > ') || typeof file !== 'string' ||
        /^[-/]|[\\\x00-\x1f\x7f]/.test(file) || file.split('/').some(part => ['', '.', '..', '.git'].includes(part))) return;
    const names = files.get(file) ?? new Set();
    names.add(test);
    files.set(file, names);
  };
  for (const row of Array.isArray(rows) ? rows : []) {
    if (row?.outcome === 'fail' && typeof row.test === 'string') add(row.file ?? row.test.split(' > ')[0], row.test);
  }
  if (!files.size) {
    for (const [, encoded] of nativeLog.matchAll(/^LANDER_FAIL_FAST64 ([A-Za-z0-9+/=]+)\r?$/gm)) {
      try {
        const row = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
        if (row?.status === 'fail' && typeof row.test === 'string') add(row.entryFile ?? row.test.split(' > ')[0], row.test);
      } catch {
        // A corrupt marker cannot identify a failed test.
      }
    }
  }
  return new Map([...files.keys()].sort().map(file => [file, files.get(file)]));
}

export function failureEvidence(nativeLog, junit, knownPaths) {
  const failed = [];
  let active = false;
  for (const raw of nativeLog.replace(/\x1b\[[0-9;]*m/g, '').split('\n')) {
    const line = raw.replace(/^[^|]*:test\s*\|\s?/, '');
    if (/^\s*(?:[✖✗] failing tests:|test at |FAIL\s|not ok\s|✗\s|\(fail\)\s)/.test(line)) active = true;
    else if (/^(?:\[test\]|[✔✓]|\(pass\)|▶|ℹ|TAP version|\s*Test Files)/.test(line)) active = false;
    if (active) failed.push(line);
    if (/^\[test\] file .*: rc=[1-9]\d*\b/.test(line)) failed.push(line);
  }
  for (const match of junit.matchAll(/<testcase\b(?![^>]*\/>)[^>]*>[\s\S]*?<\/testcase\s*>/g)) {
    if (/<(?:failure|error)\b/.test(match[0])) failed.push(match[0]);
  }
  const text = failed.join('\n').replace(/&(?:quot|apos|lt|gt|amp);/g, value =>
    ({'&quot;':'"', '&apos;':"'", '&lt;':'<', '&gt;':'>', '&amp;':'&'}[value]));
  const paths = new Set();
  for (const match of text.matchAll(/[^\s"'`<>:]+/g)) {
    const token = match[0].replace(/[.,;)\]]+$/, '');
    const parts = token.split('/');
    if (parts.includes('node_modules')) continue;
    for (let index = 0; index < parts.length; index++) {
      const file = parts.slice(index).join('/');
      if (knownPaths.has(file)) { paths.add(file); break; }
    }
  }
  const references = new Map();
  const decoded = text.replace(/\\+"/g, '"');
  const add = reference => references.set(JSON.stringify(reference), reference);
  for (const match of decoded.matchAll(/\brelation\s+"([A-Za-z_][A-Za-z0-9_$]*(?:\.[A-Za-z_][A-Za-z0-9_$]*){0,2})"\s+does not exist\b(?!\s*,\s*skipping\b)/gi)) {
    if (/\b(?:of|for)\s+$/i.test(decoded.slice(Math.max(0, match.index - 16), match.index))) continue;
    add({kind:'relation', name:match[1]});
  }
  // A column name alone cannot identify its table or a responsible branch.
  for (const match of decoded.matchAll(/\bcolumn\s+"([A-Za-z_][A-Za-z0-9_$]*)"\s+of\s+relation\s+"([A-Za-z_][A-Za-z0-9_$]*(?:\.[A-Za-z_][A-Za-z0-9_$]*){0,2})"\s+does not exist\b(?!\s*,\s*skipping\b)/gi)) {
    add({kind:'column', name:match[1], relation:match[2]});
  }
  for (const match of normalizeIdentifiers(decoded).matchAll(/\bfunction\s+([A-Za-z_][A-Za-z0-9_$]*(?:\.[A-Za-z_][A-Za-z0-9_$]*){0,2})\s*\(([^()\r\n]*)\)\s+does not exist\b(?!\s*,\s*skipping\b)/gi)) {
    const args = match[2].trim() ? match[2].split(',').map(value => value.trim()) : [];
    if (args.every(value => /^[A-Za-z_][A-Za-z0-9_$]*(?:\.[A-Za-z_][A-Za-z0-9_$]*){0,2}(?:\[\])?$/.test(value)))
      add({kind:'function', name:match[1], arguments:args});
  }
  return {files:[...paths].sort(), references:[...references.values()].sort((a,b) =>
    a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name) || JSON.stringify(a).localeCompare(JSON.stringify(b)))};
}

export function failurePaths(nativeLog, junit, knownPaths) {
  return failureEvidence(nativeLog, junit, knownPaths).files;
}

const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const normalizeIdentifiers = source => source.replace(/"([A-Za-z_][A-Za-z0-9_$]*(?:\.[A-Za-z_][A-Za-z0-9_$]*)*)"|'(?:''|[^'])*'|[A-Za-z_][A-Za-z0-9_$]*/g,
  (token, quoted) => quoted ?? (token.startsWith("'") ? token : token.toLowerCase()))
  .replace(/\s*\.\s*/g, '.');
const identifier = name => '(?:^|[^A-Za-z0-9_$' + (name.includes('.') ? '.' : '') + '])' + escape(name);
const contains = (source, name) => new RegExp(identifier(name) + '(?![A-Za-z0-9_$' + (name.includes('.') ? '.' : '') + '])').test(source);

// Bind a column to its table in one simple DDL statement. Other SQL forms keep ordinary gate checks.
function columnScope(source, {name, relation}) {
  if (!relation) return false;
  const table = (relation.includes('.') ? '' : '(?:[A-Za-z_][A-Za-z0-9_$]*\\.){0,2}') + escape(relation) + '(?![A-Za-z0-9_$.])';
  const sql = source.replace(/--[^\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'/g, ' ');
  return sql.split(';').some(statement => {
    const create = new RegExp('\\bcreate\\s+table\\s+(?:if\\s+not\\s+exists\\s+)?' + table + '\\s*\\(([\\s\\S]*)').exec(statement);
    if (create && new RegExp('(?:^|,)\\s*' + escape(name) + '\\s+[A-Za-z_]').test(create[1])) return true;
    const alter = new RegExp('\\balter\\s+table\\s+(?:if\\s+exists\\s+)?(?:only\\s+)?' + table + '\\s+([\\s\\S]*)').exec(statement);
    if (alter && new RegExp('\\b(?:add|drop|alter|rename)\\s+(?:column\\s+)?(?:if\\s+(?:not\\s+)?exists\\s+)?' + escape(name) + '(?![A-Za-z0-9_$])').test(alter[1])) return true;
    const index = new RegExp('\\bcreate\\s+(?:unique\\s+)?index\\b[\\s\\S]*?\\bon\\s+(?:only\\s+)?' + table + '\\s*\\(([\\s\\S]*)').exec(statement);
    return Boolean(index && contains(index[1], name));
  });
}

// Read only changed SQL or schema source files. Missing files cannot supply content evidence.
export function referenceFiles(references, files, readFile) {
  if (!references.length) return [];
  const matches = [];
  for (const file of files) {
    if (/(?:^|\/)routes?\//i.test(file)) continue;
    const schema = /(?:^|\/)(?:db|database)\//i.test(file) && /(?:^|[/.])schemas?(?:[/.])/i.test(file) && /\.(?:[cm]?[jt]sx?|json)$/i.test(file);
    const sql = /\.sql$/i.test(file);
    if (!sql && !schema) continue;
    if (/\.(?:test|itest|spec)\.[cm]?[jt]sx?$/i.test(file)) continue;
    const source = readFile(file);
    if (typeof source !== 'string') continue;
    const normalized = normalizeIdentifiers(source);
    const found = references.filter(reference => {
      if (reference.kind === 'column') return sql && columnScope(normalized, reference);
      if (reference.kind === 'function') return Array.isArray(reference.arguments) &&
        new RegExp(identifier(reference.name) + '\\s*\\(\\s*' + reference.arguments.map(escape).join('\\s*,\\s*') + '\\s*\\)').test(normalized);
      return contains(normalized, reference.name);
    });
    if (found.length) matches.push({file, references:found});
  }
  return matches.sort((a,b) => a.file.localeCompare(b.file));
}

// Rank equal directory matches by words in the changed filename. Scores never prove a failure.
export function suspectsFirst(state, units, failures, git, interaction = {}, combined) {
  const exact = new Set(), changed = new Map();
  let complete = true;
  if (!failures?.size) return units;
  const words = text => new Set(text.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().match(/[a-z]{4,}/g) ?? []);
  const targets = [...failures].map(([file, names]) => ({
    file, dirs: path.dirname(file).split('/'), stem: words(path.basename(file).split('.')[0]),
    titles: words([...names].map(name => name.split(' > ').at(-1).replace(/\[test_id:[^\]]+\]/g, '')).join(' '))
  }));
  const compare = (a, b) => b.depth - a.depth || b.stem - a.stem || b.title - a.title;
  const score = unit => {
    let best = {depth: 0, stem: 0, title: 0};
    for (const item of unit) {
      let files;
      try { files = git(state.checkout, 'diff', '--name-only', '-z', state.base + '...' + item.head); }
      catch { complete = false; continue; }
      for (const file of files.split('\0').filter(Boolean)) {
        if (failures.has(file)) exact.add(unit);
        if (!changed.has(file)) changed.set(file, new Set());
        changed.get(file).add(unit);
        const dirs = path.dirname(file).split('/'), tokens = [...words(path.parse(file).name)];
        for (const target of targets) {
          let depth = 0;
          while (depth < dirs.length && dirs[depth] === target.dirs[depth]) depth++;
          const match = {depth: file === target.file ? Number.MAX_SAFE_INTEGER : depth,
            stem: tokens.filter(word => target.stem.has(word)).length,
            title: tokens.filter(word => target.titles.has(word)).length};
          if (compare(match, best) < 0) best = match;
        }
      }
    }
    return best;
  };
  const ranked = units.map(unit => ({unit, ...score(unit)})).sort(compare);
  // Reuse these diffs. A partial scan or a directory match cannot identify a unique branch.
  if (complete && exact.size === 1) interaction.owner = [...exact][0];
  if (complete) interaction.first = interaction.owner || (!exact.size && failureOwner(state, failures, changed, git, combined));
  return ranked.map(entry => entry.unit).sort((a, b) => Number(b === interaction.first) - Number(a === interaction.first));
}

// A failed assertion can name a fixture only in its test declaration.
// Use it to schedule a sample. Only the verified sample can exclude a unit.
function failureOwner(state, failures, changed, git, combined) {
  if (!combined?.receipt) return;
  try {
    const report = path.join(path.dirname(combined.receipt), 'test-report');
    const read = name => fs.existsSync(name) ? fs.readFileSync(name, 'utf8') : '';
    const receipt = JSON.parse(read(combined.receipt));
    if (receipt.base !== combined.commit || !receipt.unchanged || !receipt.execution_finished) return;
    const xml = receipt.test_report?.path;
    const names = new Set(changed.keys());
    const files = failurePaths(read(path.join(report, 'native.log')),
      xml && path.basename(xml) === xml ? read(path.join(report, xml)) : '', names);
    const matches = new Set(files.flatMap(file => [...changed.get(file)]));
    if (!matches.size) for (const [file, tests] of failures) {
      const source = git(state.checkout, 'show', combined.commit + ':' + file);
      for (const test of tests) {
        const marker = test.match(/\[test_id:[\w-]+\]/)?.[0];
        if (!marker || source.split(marker).length !== 2) continue;
        const body = source.split(marker)[1].split('[test_id:')[0].slice(0, 2048);
        for (const [, ref] of body.matchAll(/["']([\w./-]+\/[\w.-]+\.[\w-]+)["']/g)) {
          for (const [name, owners] of changed)
            if (name === ref || name.endsWith('/' + ref)) for (const unit of owners) matches.add(unit);
        }
      }
    }
    if (matches.size === 1) return [...matches][0];
  } catch { /* Missing diagnostic context leaves the ordinary order intact. */ }
}
