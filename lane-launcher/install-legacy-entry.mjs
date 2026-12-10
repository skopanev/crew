// Install only future process entrypoints. Keep loaded modules and existing workers unchanged.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';

const runtime = fs.realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const legacy = fs.realpathSync(process.argv[2]);
if (legacy === runtime) throw new Error('Select an older runtime');
const helper = path.join(runtime, 'lane-launcher/legacy-entry.mjs');
const shell = value => "'" + value.replaceAll("'", "'\\''") + "'";
const files = [
  ['planning-joppa/run.sh', 'planning-joppa/.run-original.sh',
    `#!/bin/sh\nset -eu\nexec ${shell(process.execPath)} ${shell(helper)} planner ${shell(legacy)} "$@"\n`],
  ['lane-launcher/worker.mjs', 'lane-launcher/.worker-original.mjs',
    `#!/usr/bin/env node\nimport {execve} from 'node:process';\nexecve(${JSON.stringify(process.execPath)}, ` +
    `[${JSON.stringify(process.execPath)}, ${JSON.stringify(helper)}, 'lane', ${JSON.stringify(legacy)}, ...process.argv.slice(2)], {...process.env});\n`]
];
// Validate both originals before changing either entrypoint. Reinstallation preserves the first originals.
for (const [file, backup] of files) {
  const relative = fs.existsSync(path.join(legacy, backup)) ? backup : file;
  const expected = execFileSync('git', ['-C', legacy, 'show', 'HEAD:' + file]);
  if (!fs.readFileSync(path.join(legacy, relative)).equals(expected)) throw new Error('Original entrypoint differs: ' + relative);
}
for (const [file, backup, text] of files) {
  const target = path.join(legacy, file), original = path.join(legacy, backup);
  if (!fs.existsSync(original)) fs.copyFileSync(target, original, fs.constants.COPYFILE_EXCL);
  const temporary = target + '.next-' + process.pid;
  fs.writeFileSync(temporary, text, {flag: 'wx', mode: fs.statSync(target).mode & 0o777});
  fs.renameSync(temporary, target);
  console.log('Installed future entrypoint: ' + target);
}
