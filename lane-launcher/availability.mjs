// Display native candidates without running Task admission or repository checks.
import {api} from './joppa-common.mjs';
import {availabilityLabel} from './native-availability.mjs';
import {taskQuery, acceptanceStages} from './task-filter.mjs';
import {queueDiagnostics} from './queue-diagnostics.mjs';
import {nativeSummary} from './native-summary.mjs';

export async function dolberAvailability(config, signal, read = (tool, args) =>
  api(config, config.joppa.workers[0], tool, {workspace: config.workspace, ...args}, {signal}), {diagnostics = true} = {}) {
  const started = performance.now();
  try {
    const types = (await read('joppa_tree', {}))?.schema?.types;
    const kinds = Object.keys(types || {}).filter(kind => types[kind].role === 'task');
    if (!kinds.length || !config.joppa.filter?.data?.stage || config.joppa.priorities?.length)
      return {text: '?', ms: performance.now() - started};
    const args = {...taskQuery(config), workspace: config.workspace, kind: kinds, count: true};
    delete args.fields; delete args.limit; delete args.order;
    const selection = {...config.joppa.filter, kind: kinds};
    const field = config.taskFields?.repository;
    if (field?.startsWith('data:')) selection.data_any = {...selection.data_any,
      [field.slice(5)]: args.data_any?.[field.slice(5)]};
    const [result, idle] = await Promise.all([nativeSummary([args], query => read('joppa_objects', query),
      config.urgent_tag ? [config.urgent_tag] : []), diagnostics ? queueDiagnostics([
      {...config, selection, exclude_tags: config.joppa.excludeTags, parentStages: acceptanceStages(config),
        wait_for_dependencies: true}], query => read('joppa_objects', {...query, workspace: config.workspace})) : null]);
    if (!Number.isSafeInteger(result.total) || result.total < 0) throw new Error('Invalid aggregate count');
    const taskTotal = kinds.length === 1 && kinds[0] === 'task' ? result.total : undefined;
    return {text: String(result.total), total: result.total, taskTotal, buckets: result.buckets, idle: idle?.reasons || {},
      reads: 1 + (idle?.reads || 0), ms: performance.now() - started};
  } catch { return {text: '?', ms: performance.now() - started}; }
}

export async function refreshAvailability(config, display, signal, options) {
  const result = await dolberAvailability(config, signal, undefined, options);
  if (display) { display.available = result.text; display.nativeAvailability = result; display.idle = result.idle || {COUNT_ERROR: 1}; }
  return availabilityLabel({available: result.text});
}
