// The runner assigns one reviewer per input. The verdict belongs to that input and its frozen claim.
import fs from 'node:fs';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {isDeepStrictEqual as equal} from 'node:util';

const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const text = value => typeof value === 'string' && value.trim().length > 0;
const fields = (item, keys) => item && typeof item === 'object' && !Array.isArray(item) &&
  equal(Object.keys(item).sort(), keys.sort());
const oid = value => /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(value);
const need = (condition, reason) => { if (!condition) throw new Error(reason); };

export function reviewAssignment(art, reviewer, nonce = randomUUID()) {
  const claim = read(path.join(art, 'claim.json'));
  need(text(nonce) && text(claim.workspace), 'Missing assignment or workspace');
  const [tree, head, end] = fs.readFileSync(path.join(art, 'reviewed-tree.txt'), 'utf8').trim().split(/\r?\n/);
  need(oid(tree) && oid(head) && end === undefined && claim.claimed === true && text(claim.runId) &&
    Array.isArray(claim.tasks) && claim.tasks.length && claim.tasks.every(row =>
      text(row.address) && Number.isSafeInteger(row.revision) && row.revision > 0 && /^[a-f0-9]{64}$/.test(row.digest)),
  'Missing review snapshot or Task claim');
  const {slug, harness, model} = reviewer;
  need([slug, harness, model, nonce].every(text), 'Missing assigned reviewer');
  const tasks = claim.tasks.map(({address, revision, digest}) => [address, revision, digest]);
  const assignment = createHash('sha256').update(JSON.stringify([claim.workspace, claim.runId, tasks, tree, head, slug, harness, model, nonce])).digest('hex');
  return {...reviewer, nonce, assignment};
}

export function reviewDecision(art, input, row) {
  const {slug, harness, model, nonce, assignment} = input;
  need(text(nonce) && row.ok === true && row.rc === 0 && !row.timed_out && row.slug === slug && row.harness === harness &&
    row.model === model && equal(row.input, input) && assignment === reviewAssignment(art, input, nonce).assignment,
  'Different assignment or incomplete reviewer run');
  const verdict = row.signal;
  need(['CLEAR', 'REJECT', 'SCOPE_MISMATCH', 'SOURCE_GAP'].includes(verdict) && row.signals?.length === 1 &&
    row.signals[0].name === verdict && row.message === row.signals[0].message && text(row.message), 'Ambiguous verdict');
  const response = JSON.parse(row.message), scope = verdict === 'SCOPE_MISMATCH', gap = verdict === 'SOURCE_GAP';
  need(fields(response, ['assignment', 'coverage', 'findings', ...(scope ? ['scope'] : gap ? ['source'] : [])]) &&
    response.assignment === assignment && text(response.coverage) && Array.isArray(response.findings) &&
    response.findings.every(f => fields(f, ['severity', 'detail']) && ['HIGH', 'MED', 'LOW'].includes(f.severity) && text(f.detail)),
  'Missing coverage or invalid review response');
  const high = response.findings.some(f => f.severity === 'HIGH');
  if (scope) need(high && fields(response.scope, ['restriction', 'evidence', 'required_change']) &&
    Object.values(response.scope).every(text), 'Missing scope proof or open HIGH');
  if (gap) {
    const claim = read(path.join(art, 'claim.json')), source = response.source;
    need(claim.ticket?.sourceGap && source?.search === 'complete' && text(source.checked) && text(source.required_by) &&
      text(source.gap?.question) && ['ceo', 'cto'].includes(source.gap.owner) && ['A', 'B'].includes(source.gap.recommended) &&
      text(source.gap.a) && text(source.gap.b) && source.gap.a.trim() !== source.gap.b.trim() && claim.contexts?.some(item =>
        item.criterion && item.address === source.ac && item.revision === source.revision), 'Invalid source proof');
  }
  return {...response, verdict: high && !scope ? 'REJECT' : verdict};
}

export function panel(art, inputs, rows) {
  const seats = inputs.map(item => item.slug);
  const configured = JSON.parse(process.env.REVIEWERS_JSON);
  need(equal(configured, inputs.map(({nonce, assignment, ...item}) => item)), 'The assigned panel changed');
  need(seats.length && new Set(seats).size === seats.length && seats.every(seat => /^[\w-]+$/.test(seat)) &&
    equal([...seats].sort(), rows.map(row => row.slug).sort()), 'Expected exactly one result per assigned reviewer');
  const decisions = inputs.map((input, index) => {
    const row = rows.find(row => row.slug === input.slug);
    need(row.index === index + 1, 'Different reviewer position');
    return reviewDecision(art, input, row);
  });
  const notes = decisions.map((decision, i) => JSON.stringify({seat: seats[i], ...decision}));
  fs.appendFileSync(path.join(art, 'panel-findings.txt'), notes.join('\n') + '\n---\n');
  if (decisions.some(row => row.verdict === 'REJECT')) return ['REJECT', 'Reviewer blockers'];
  const scopes = decisions.filter(row => row.verdict === 'SCOPE_MISMATCH');
  if (scopes.length) return ['SCOPE_MISMATCH', JSON.stringify(scopes.map(row => row.scope))];
  const gaps = decisions.filter(row => row.verdict === 'SOURCE_GAP');
  if (gaps.length) {
    need(gaps.every(row => equal(row.source, gaps[0].source)), 'Different source proofs');
    return ['SOURCE_GAP', JSON.stringify(gaps[0].source)];
  }
  return ['CLEAR', 'All reviewers returned CLEAR'];
}

export function synthesize(art, inputs, rows) {
  let verdict, message;
  try { [verdict, message] = panel(art, inputs, rows); }
  catch (error) {
    console.error('Incomplete reviewer response', error.message.replaceAll('<', '['));
    verdict = 'REVIEW_INCOMPLETE';
    message = 'Check the review manifest and assignment';
  }
  console.log('<signal:' + verdict + '>' + message.replaceAll('<', '\\u003c') + '</signal:' + verdict + '>');
}

if (import.meta.main) {
  const art = path.join(process.env.MEDULLA_RUN_DIR, 'artifacts');
  const reviewers = JSON.parse(process.env.REVIEWERS_JSON);
  console.log(JSON.stringify(reviewers.map(row => reviewAssignment(art, row))));
}
