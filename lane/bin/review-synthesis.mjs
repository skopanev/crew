// Require one complete verdict and a coverage report from every configured reviewer.
import fs from 'node:fs';
import {synthesize} from './review-response.mjs';
import path from 'node:path';

export function main() {
  const manifest = process.env.MEDULLA_MANIFEST_EXPERT_REVIEW;
  if (!manifest || !fs.statSync(manifest, {throwIfNoEntry: false})?.isFile()) throw new Error('Review manifest is missing');
  const rows = fs.readFileSync(manifest, 'utf8').split('\n').filter(line => line.trim()).map(line => JSON.parse(line));
  const inputs = JSON.parse(fs.readFileSync(path.join(path.dirname(manifest), 'inputs.json'), 'utf8'));
  if (process.argv.includes('--structured'))
    return synthesize(path.join(process.env.MEDULLA_RUN_DIR, 'artifacts'), inputs, rows);
  const expected = inputs.map(item => item.slug), verdicts = new Set(['CLEAR', 'REJECT', 'SCOPE_MISMATCH', 'SOURCE_GAP']);
  const gaps = [];
  if (!expected.length || new Set(expected).size !== expected.length ||
      expected.some(seat => typeof seat !== 'string' || !/^[A-Za-z0-9_-]+$/.test(seat)))
    throw new Error('Reviewer inputs need distinct valid slugs');
  const art = path.join(process.env.MEDULLA_RUN_DIR, 'artifacts');
  fs.mkdirSync(art, {recursive: true});
  const seats = rows.map(row => row.slug || row.input?.slug), notes = [], incomplete = [], scope = [];
  if (JSON.stringify(seats.map(String).sort()) !== JSON.stringify([...expected].sort()))
    incomplete.push('Expected one result from every configured reviewer seat.');
  let clear = 0;
  for (const row of rows) {
    const names = new Set((row.signals || []).map(signal => signal.name).filter(name => verdicts.has(name)));
    let verdict = names.size === 1 ? [...names][0] : '', result = verdict || 'no verdict';
    const who = row.harness || '?', seat = row.slug || row.input?.slug;
    if (verdict === 'SOURCE_GAP') {
      try {
        const value = JSON.parse(row.message);
        if (!value?.ac || !value.gap || !value.revision) throw new Error();
        gaps.push(value);
      } catch { incomplete.push(who + ': invalid SOURCE_GAP message'); }
    }
    let report = '';
    if (expected.includes(seat)) {
      try { report = fs.readFileSync(path.join(art, seat + '.md'), 'utf8'); }
      catch (error) { if (!['ENOENT', 'EACCES', 'EISDIR'].includes(error.code)) throw error; }
    }
    if (!/^COVERAGE:[ \t]*\S[^\r\n]*$/m.test(report)) incomplete.push(who + ': missing report or coverage statement');
    const high = report.match(/^[ \t]*[-*][ \t]+(?:\*\*|__)?HIGH(?![A-Za-z0-9])(?:\*\*|__)?[^\r\n]*/gm) || [];
    if (verdict === 'SCOPE_MISMATCH') {
      try {
        const proofs = [...report.matchAll(/^SCOPE_MISMATCH:[ \t]*(.+)$/gm)];
        const detail = proofs.length === 1 ? JSON.parse(proofs[0][1]) : null;
        if (!detail || Array.isArray(detail) || Object.keys(detail).sort().join() !== 'evidence,required_change,restriction' ||
            !Object.values(detail).every(value => typeof value === 'string' && value.trim()) || !high.length)
          throw new Error('Need an open HIGH and one scope proof with restriction, evidence and required_change');
        scope.push(seat + ': ' + JSON.stringify(detail)); notes.push(scope.at(-1));
      } catch (error) { incomplete.push(who + ': invalid SCOPE_MISMATCH proof: ' + error.message); }
    }
    if (verdict === 'CLEAR' && high.length) { verdict = 'REJECT'; result = 'REJECT: HIGH findings contradict CLEAR'; }
    if (row.timed_out) {
      verdict = '';
      result = `TIMEOUT (${row.model || '?'}, rc=${row.rc}, attempts=${row.attempts})`;
      console.error('[lane] ' + who + ': ' + result);
    }
    if (row.ok !== true || row.rc !== 0 || row.timed_out || !verdict)
      incomplete.push(`${who}: ${result}; attempts=${row.attempts}`);
    notes.push(`- ${who}: ${result} ${row.message || ''}`.trim(), ...high);
    if (verdict === 'CLEAR') clear++;
  }
  const filename = path.join(art, 'panel-findings.txt');
  fs.appendFileSync(filename, notes.join('\n') + '\n---\n');
  console.error(`panel: ${clear} of ${rows.length} returned CLEAR`);
  if (!incomplete.length && gaps.length) {
    if (gaps.every(value => value.ac === gaps[0].ac && value.revision === gaps[0].revision &&
      value.gap.owner === gaps[0].gap.owner && value.gap.question === gaps[0].gap.question)) {
      console.log('<signal:SOURCE_GAP>' + JSON.stringify(gaps[0]).replaceAll('<', '\\u003c') + '</signal:SOURCE_GAP>');
      return;
    }
    incomplete.push('Reviewers reported different Source gaps.');
  }
  const code = incomplete.length ? 'REVIEW_INCOMPLETE' : scope.length ? 'SCOPE_MISMATCH' : clear === rows.length ? 'CLEAR' : 'REJECT';
  const detail = incomplete.length ? incomplete.join('; ') : scope.length ? scope.join('; ') :
    code === 'CLEAR' ? `All ${rows.length} reviewers returned CLEAR` : 'Reviewer blockers';
  console.log(`<signal:${code}>${detail}; full results: ${filename}</signal:${code}>`);
}

if (import.meta.main) {
  try { main(); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
