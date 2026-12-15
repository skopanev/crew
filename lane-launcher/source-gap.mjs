// Both workflows use the same evidence, question and tag policy.
import {saveNode} from './joppa-nodes.mjs';

const need = (condition, message) => { if (!condition) throw new Error('SOURCE_GAP: ' + message); };
const line = value => typeof value === 'string' && value.trim() && !/[\x00-\x1f\x7f]/.test(value);
const fields = (object, allowed) => object && typeof object === 'object' && !Array.isArray(object) &&
  Object.keys(object).every(key => allowed.includes(key));

export function sourceGapTags(config) {
  const {CEO_TAG: ceo, CTO_TAG: cto} = config.vars ?? {};
  if (!ceo && !cto) return null;
  const excluded = config.joppa ? config.joppa.excludeTags : config.exclude_tags;
  need(ceo !== cto && Array.isArray(excluded) && [ceo, cto].every(tag =>
    line(tag) && tag.trim() === tag && excluded.includes(tag)),
  'Set distinct CEO_TAG and CTO_TAG and exclude both from selection.');
  return {ceo, cto};
}

export const sourceGapInstructions = [
  'Report SOURCE_GAP only if a required published Source rule is missing after a complete check.',
  'Use the completed search if it covers the rule. Do not repeat it.',
  'An empty field, an unavailable search, unread evidence or a technical error cannot establish this result.',
  'If a comment already answers the question, request publication only. Keep the decision.',
  'Use one JSON object. Copy the AC address and its exact revision from the input.',
  '{"ac":"kind:id","revision":1,"search":"complete","required_by":"mandatory rule and basis","checked":"scope and evidence of absence",',
  '"gap":{"owner":"cto|ceo","question":"one question","a":"first option","b":"second option","recommended":"A|B"}}',
].join(' ');

export function sourceGapCommands(config, ac, revision, value) {
  const tags = sourceGapTags(config), {gap, required_by, checked} = value;
  need(tags && value.ac === ac.address && value.revision === ac.current_revision &&
    Number.isSafeInteger(revision) && revision > 0, 'AC or revision differs from the assignment.');
  need(fields(value, ['ac', 'revision', 'search', 'required_by', 'checked', 'gap', 'verdict', 'reason_code']) &&
    fields(gap, ['owner', 'question', 'a', 'b', 'recommended', 'reason_code']) &&
    (value.verdict === undefined || value.verdict === 'SOURCE_GAP') &&
    value.search === 'complete' && line(required_by) && line(checked) &&
    [value.reason_code, gap?.reason_code].every(code => code === undefined || code === 'DECISION_REQUIRED') &&
    ['ceo', 'cto'].includes(gap?.owner) && ['A', 'B'].includes(gap.recommended) &&
    [gap.question, gap.a, gap.b].every(line) && gap.a.trim() !== gap.b.trim(),
  'A verified gap needs its basis, checked scope, owner, question and two options.');
  const tag = tags[gap.owner], existing = ac.document.data.tags ?? [];
  need(Array.isArray(existing), 'Invalid AC tags.');
  const change = saveNode({...ac, current_revision: revision}, {tags: [...new Set([...existing, tag])]},
    'Ask the owner to supply a required published Source.');
  const option = key => key + (gap.recommended === key ? ' ★' : '') + ': ' + gap[key.toLowerCase()];
  const note = {op: 'note', target: ac.address, id: 'source-gap-' + gap.owner + '-' + revision,
    text: ['OPEN QUESTION (' + gap.owner + ', tag ' + tag + '): ' + gap.question, option('A'), option('B'),
      'Required by: ' + required_by, 'Checked: ' + checked, 'AC revision: ' + value.revision].join('\n')};
  return [change, note];
}
