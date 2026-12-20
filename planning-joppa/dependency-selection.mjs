// Read each prerequisite again on the next selection pass. Create no run for waiting work.
import {dependencyCheck, dependencyFields} from '../lane-launcher/dependencies.mjs';
import {candidateRefused} from '../lane-launcher/joppa-errors.mjs';
import {nodeAssignee} from '../lane-launcher/joppa-nodes.mjs';

export function dependencySelection(read, profile) {
  const reads = new Map();
  const current = (tool, args) => {
    const key = JSON.stringify([tool, args]);
    if (!reads.has(key)) reads.set(key, read(tool, args));
    return reads.get(key);
  };
  return async address => {
    const selected = await current('joppa_objects', {address, fields: dependencyFields(profile)});
    if (selected?.archived) return false;
    if (selected?.address !== address || selected.historical !== false ||
        !Number.isSafeInteger(selected.current_revision) || !selected.document) {
      throw new Error('Dependency selection needs a current full object');
    }
    if (selected.document.present !== true || nodeAssignee(selected)) return false;
    try { return (await dependencyCheck(current, profile)(address)).ready; }
    catch (error) {
      if (!candidateRefused(error) && error?.code !== 'DEPENDENCY_INVALID') throw error;
      return false;
    }
  };
}
