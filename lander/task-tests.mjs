// Read the typed Test references from a Task.
export function taskTests(task) {
  const list = task?.implements ?? task?.document?.data?.implements ?? task?.data?.implements;
  if (list == null) return null;
  if (!Array.isArray(list) || list.some(item => typeof item !== 'string' || !/^test:[A-Za-z0-9_-]+$/.test(item))) {
    throw new Error(`${task?.address ?? task?.id ?? 'Task'}: Invalid Task implements field`);
  }
  return new Set(list);
}
