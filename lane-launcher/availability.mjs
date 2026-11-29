// Display native candidates without running Task admission or repository checks.
import {api} from './joppa-common.mjs';
import {availabilityLabel} from './native-availability.mjs';
import {taskQuery} from './task-filter.mjs';

export async function dolberAvailability(config, signal, read = (tool, args) =>
  api(config, config.joppa.workers[0], tool, {workspace: config.workspace, ...args}, {signal})) {
  const started = performance.now();
  try {
    const types = (await read('joppa_tree', {}))?.schema?.types;
    const kinds = Object.keys(types || {}).filter(kind => types[kind].role === 'task');
    if (!kinds.length || !config.joppa.filter?.data?.stage || config.joppa.priorities?.length)
      return {text: '?', ms: performance.now() - started};
    const args = {...taskQuery(config), workspace: config.workspace, kind: kinds, count: true};
    delete args.fields; delete args.limit; delete args.order;
    const result = await read('joppa_objects', args);
    if (!Number.isSafeInteger(result.total) || result.total < 0) throw new Error('Invalid aggregate count');
    return {text: String(result.total), reads: 1, ms: performance.now() - started};
  } catch { return {text: '?', ms: performance.now() - started}; }
}

export async function refreshAvailability(config, display, signal) {
  const result = await dolberAvailability(config, signal);
  if (display) display.available = result.text;
  return availabilityLabel({available: result.text});
}
