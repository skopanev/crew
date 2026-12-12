import {Joppa, Reader, serve} from './mcp.mjs';
import {require} from './common.mjs';

try {
  const args = process.argv.slice(2), options = {};
  for (let index = 0; index < args.length; index += 2) {
    require(['--url', '--workspace', '--token-file', '--mcp-command'].includes(args[index]) &&
      args[index + 1] !== undefined && !Object.hasOwn(options, args[index]), 'Use --url, --workspace and one credential option');
    options[args[index]] = args[index + 1];
  }
  require(options['--url'] && options['--workspace'] &&
    Boolean(options['--token-file']) !== Boolean(options['--mcp-command']), 'Use --url, --workspace and one credential option');
  const command = options['--mcp-command'] ? JSON.parse(options['--mcp-command']) : null;
  await serve(new Reader(new Joppa(options['--url'], options['--token-file'], command), options['--workspace']));
} catch (error) {
  console.error('Joppa reader: ' + error.message);
  process.exitCode = 1;
}
