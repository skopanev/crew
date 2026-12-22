// One compact header for every dispatcher and read-only monitor.
const clean = value => String(value).replace(/[\x00-\x1f\x7f]/g, ' ');
const blockedLabels = {DEPENDENCIES: 'waiting for deps', CHILD_BLOCKED: 'blocked by active work',
  PARENT_STAGE: 'parent not ready', COOLDOWN: 'waiting for cooldown', RETRY_NEVER: 'already tried',
  RETRY_ON_REVISION: 'waiting for changes', CONTEXT_BUSY: 'context busy', SLOT_BUSY: 'busy slots'};

export function reasonCounts(rows, key = 'reason') {
  const counts = {};
  for (const row of rows || []) {
    const code = row[key] || 'UNKNOWN';
    if (row.threshold) counts[code] = `${row.threshold.current}>${row.threshold.limit}`;
    else if (typeof counts[code] !== 'string') counts[code] = (counts[code] || 0) + 1;
  }
  return counts;
}

function reasonText(code, value, labels) {
  if (code.startsWith('GATE_INTERRUPTED ') || code === 'GATE_GUARD_UNAVAILABLE') return code;
  const match = /^(\d+)[>/](\d+)$/.exec(String(value));
  const fields = {count: value, current: match?.[1] || value, limit: match?.[2] || ''};
  const label = labels[code];
  if (typeof label === 'string' && /\{(?:count|current|limit)\}/.test(label))
    return label.replace(/\{(count|current|limit)\}/g, (_all, field) => fields[field]);
  if (code === 'BATCH_WAIT') return `waiting for batch (${fields.current}/${fields.limit} ready)`;
  if (code === 'DISPATCH_GATE') return label || 'dispatch paused';
  const name = label || blockedLabels[code] || (code.startsWith('TAG:') ? code.slice(4) : code.toLowerCase().replaceAll('_', ' '));
  if (match) return `${name} (${fields.current}/${fields.limit})`;
  if (label && code.startsWith('TAG:')) return `waiting for ${name} (${value})`;
  return `${name} (${value})`;
}

export function dashboardHeader({step, running, limit, pace, availability, idle = {}, paint = (_tone, text) => text,
  width = process.stdout.columns || 120, labels = {}}) {
  const values = availability?.values || [], visible = values.filter(entry => entry.value !== 0);
  const total = availability?.total ?? (values.length === 1 ? values[0].value :
    !visible.length && values.length ? 0 : availability?.text?.startsWith(':') ? '?' : availability?.text ?? 'checking');
  let rate = clean(pace ?? '?').replace(/^avg pace:\s*/, '').replace(/\/hr$/, '/h');
  if (rate === '?') rate = '?/h';
  const buckets = (availability?.buckets || []).filter(entry => entry.value !== 0).map(entry =>
    ({...entry, label: entry.label === '🔥' ? 'urgent' : clean(entry.label)}));
  const first = paint('blue', clean(step).padEnd(10)) + ' · ' +
    paint(running >= limit ? 'yellow' : running ? 'ready' : 'gray', `${running}/${limit}`) + ` running · ${rate}`;
  let plain = `ready ${clean(total)}`, second = paint(Number(total) > 0 ? 'ready' : 'gray', plain);
  for (const entry of buckets) {
    const text = ` · ${entry.label} ${entry.value}`;
    if (plain.length + text.length > width) break;
    plain += text;
    const tone = entry.label === 'urgent' ? 'red' : entry.label === 'p0' ? 'orange' :
      entry.label === 'p1' ? 'yellow' : entry.label === 'p2' ? 'blue' : 'gray';
    second += paint(tone, text);
  }
  const lines = [first, second];
  if (running >= limit) return lines;
  const reasons = Object.entries(idle).filter(([code, value]) => value !== 0 && code !== 'CLAIMED');
  const caps = reasons.filter(([code, value]) => code === 'DISPATCH_GATE' || code === 'BATCH_WAIT' ||
    /^\d+>\d+$/.test(String(value)));
  const weight = value => Number(String(value).split(/[>/]/)[0]) || 0;
  caps.sort((a, b) => weight(b[1]) - weight(a[1]));
  const blockers = reasons.filter(([code]) => !['COUNT_ERROR', 'SUMMARY_READ_ERROR', 'CHECKING', 'NO_WORK', 'SELECTING'].includes(code));
  blockers.sort((a, b) => weight(b[1]) - weight(a[1]));
  let text;
  const hold = reasons.find(([code]) => code.startsWith('GATE_INTERRUPTED ') || code === 'GATE_GUARD_UNAVAILABLE');
  if (hold) text = reasonText(...hold, labels);
  else if (caps.length) text = reasonText(...caps[0], labels);
  else if (Number(total) > 0) text = `starting next run${limit - running > 1 ? 's' : ''}`;
  else if (blockers.length) text = reasonText(...blockers[0], labels);
  else if (total === 0 || total === '0') text = 'no work in queue';
  else text = total === 'checking' ? 'checking status' : 'status read failed';
  lines.push(paint('orange', `${limit - running} free · ${clean(text)}`));
  return lines;
}
