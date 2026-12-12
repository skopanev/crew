import {MCPError, READ_TOOLS} from './mcp.mjs';
import {Files, TOOL, CONTEXT_TOOL, ATTACHMENT_TOOL, readAttachment} from './reader-files.mjs';

export class Reader {
  constructor(api, workspace) { this.api = api; this.workspace = workspace; this.files = new Files(); }

  async tools() {
    const tools = (await this.api.tools()).filter(tool => READ_TOOLS.has(tool.name)).map(tool => {
      const copy = {...tool, annotations: {...tool.annotations, readOnlyHint: true, destructiveHint: false}};
      if (tool.inputSchema?.properties?.workspace) copy.inputSchema = {...tool.inputSchema, properties: {
        ...tool.inputSchema.properties, workspace: {type: 'string', default: this.workspace}}};
      return copy;
    });
    if (this.files.paths.size || this.files.roots.length) tools.push(CONTEXT_TOOL, TOOL);
    tools.push(ATTACHMENT_TOOL);
    return tools;
  }

  async call(name, arguments_) {
    if (name === 'read_context') return this.files.context(arguments_, this.workspace);
    if (name === 'read_file') return this.files.read(arguments_);
    if (name === 'read_attachment') return readAttachment(this.api, this.workspace, arguments_);
    if (!READ_TOOLS.has(name)) throw new MCPError('The planning reader does not permit this tool');
    if (!arguments_ || typeof arguments_ !== 'object' || Array.isArray(arguments_)) throw new MCPError('Tool arguments must be an object');
    const args = {...arguments_};
    delete args.verbose;
    if (name === 'joppa_objects' && args.address !== undefined && args.address !== null &&
        (typeof args.address !== 'string' || args.address.split(',').some(part => !part.trim() || !part.includes(':')))) {
      throw new MCPError('Use full kind:id object addresses');
    }
    if (name === 'joppa_search' || name === 'joppa_objects' && !args.address) {
      const limit = args.limit ?? 25;
      if (!Number.isSafeInteger(limit) || limit < 1) throw new MCPError('Read limit must be a positive integer');
      args.limit = Math.min(limit, 25);
    }
    if (name === 'joppa_objects' && !args.address && !args.relations_of && args.fields === undefined) args.fields = ['title', 'status'];
    if (args.item_id) throw new MCPError('Use workspace and a full object address instead of item_id');
    if (!Object.hasOwn(args, 'workspace')) args.workspace = this.workspace;
    return (this.api.rawCall ?? this.api.call).call(this.api, name, args);
  }
}
