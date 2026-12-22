// Intervals are half open Unix milliseconds. Group events at equal times.
export function blocked(wait, work) {
  const events = [];
  for (const [rows, kind] of [[wait, 0], [work, 1]]) for (const [from, to] of rows)
    events.push([from, kind, 1], [to, kind, -1]);
  const active = [0, 0], spans = [];
  let previous;
  for (const [time, kind, delta] of events.sort((a, b) => a[0] - b[0])) {
    if (time > previous && active[0] && !active[1]) {
      if (spans.at(-1)?.[1] === previous) spans.at(-1)[1] = time;
      else spans.push([previous, time]);
    }
    active[kind] += delta;
    previous = time;
  }
  return spans;
}

export const duration = spans => spans.reduce((total, [start, end]) => total + end - start, 0);

export function validIntervals(rows, start, end) {
  return Array.isArray(rows) && rows.length <= 4096 && rows.every(pair => Array.isArray(pair) &&
    pair.length === 2 && pair.every(Number.isSafeInteger) && start <= pair[0] && pair[0] < pair[1] && pair[1] <= end);
}

export function queueIntervals(data, start, end) {
  if (data?.schema !== 1 || data.complete !== true || data.reused !== undefined ||
      !validIntervals(data.wait, start, end) || !validIntervals(data.work, start, end) || !data.work.length) return [];
  return blocked(data.wait, data.work);
}
