import {admissionAllowed, admissionForItem} from './configured-admission.mjs';
import {dependencySelection} from './dependency-selection.mjs';
import {Joppa, READ_TOOLS} from './mcp.mjs';

export async function admittedRows(config, rows, {full = false} = {}) {
  if (!config.admission_module && !config.wait_for_dependencies) return rows;
  const api = new Joppa(config.url, config.token_file, config.mcp_command);
  const read = (tool, args) => {
    if (!READ_TOOLS.has(tool)) throw new Error('Configured admission: reader does not permit ' + tool);
    return api.call(tool, {...args, workspace: config.workspace});
  };
  const dependencies = config.wait_for_dependencies ? dependencySelection(read, config) : null, admitted = [];
  for (const row of rows) {
    if (dependencies && !await dependencies(row.address)) continue;
    if (full ? await admissionForItem(config, config.token_file, row.address) : await admissionAllowed(row, config, read)) admitted.push(row);
  }
  return admitted;
}
