// Read each prerequisite again on the next selection pass. Create no run for waiting work.
import {dependencyCheck, DEPENDENCY_FIELDS} from '../lane-launcher/dependencies.mjs';
import {nodeAssignee} from '../lane-launcher/joppa-nodes.mjs';

export function dependencySelection(read) {
  const reads = new Map();
  const current = (tool, args) => {
    const key = JSON.stringify([tool, args]);
    if (!reads.has(key)) reads.set(key, read(tool, args));
    return reads.get(key);
  };
  return async address => {
    const selected = await current('joppa_objects', {address, fields: DEPENDENCY_FIELDS});
    if (selected?.archived) return false;
    if (selected?.address !== address || selected.historical !== false ||
        !Number.isSafeInteger(selected.current_revision) || !selected.document) {
      throw new Error('Dependency selection needs a current full object');
    }
    if (selected.document.present !== true || nodeAssignee(selected)) return false;
    return (await dependencyCheck(current)(address)).ready;
  };
}
