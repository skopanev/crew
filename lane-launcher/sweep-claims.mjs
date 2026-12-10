#!/usr/bin/env node
// List current claims held by finished local runs. This command makes no writes.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {api} from './joppa-common.mjs';
import {nodeAssignee, nodePages} from './joppa-nodes.mjs';
import {scopeDirectory} from './scope.mjs';

const json = file => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
};
const dirs = root => fs.existsSync(root) ? fs.readdirSync(root, {withFileTypes: true})
  .filter(entry => entry.isDirectory()).map(entry => path.join(root, entry.name)) : [];

function candidates(config, commands) {
  const found = [], seen = new Set();
  const add = (folder, state, parent) => {
    const outcome = json(path.join(folder, 'outcome.json'));
    if (!outcome || seen.has(folder)) return;
    const result = state?.result ?? json(path.join(folder, 'artifacts/result.json'));
    if (result?.claim_released === true || state &&
        (result?.released || result?.completed || result?.pendingDelivery || result?.blockConfirmed)) return;
    const receipt = state ? null : json(path.join(folder, 'artifacts/claim.json'));
    const args = state?.claimRequest ?? receipt?.arguments;
    const rows = args?.command ? [args.command] : (args?.operations ?? []).map(row => row.command);
    const owners = state?.claim?.assignee ? [state.claim.assignee] : [...new Set(rows.map(row => row?.data?.assignee).filter(Boolean))];
    if (owners.length !== 1 || typeof owners[0] !== 'string' || !/^crew-(?:planning|lane):/.test(owners[0])) return;
    const active = commands.some(command => command.includes(folder) || parent && command.includes(path.join(parent, 'launch.json')));
    seen.add(folder);
    found.push({run: state ? path.basename(parent) : path.basename(folder), folder,
      owner: owners[0], active, reason_code: outcome.error?.code ?? result?.reason_code ?? null});
  };
  if (config.joppa) {
    const root = path.join(scopeDirectory(config.stateDir || path.join(os.homedir(), '.medulla/lane-launcher'), config.id), 'runs');
    for (const folder of dirs(root)) {
      const state = json(path.join(folder, 'launch.json'));
      if (!state?.claim && !state?.claimRequest) continue;
      for (const native of dirs(state.runFolder || path.join(folder, 'lane'))) add(native, state, folder);
    }
  } else {
    const roots = dirs(config.runs_folder), parents = new Map();
    for (const folder of roots) {
      const launch = json(path.join(folder, 'launch.json'));
      if (launch?.medullaRun) parents.set(path.resolve(launch.medullaRun), folder);
    }
    for (const folder of roots) add(folder, null, parents.get(folder));
  }
  return found;
}

export async function sweepClaims(files) {
  const commands = execFileSync('ps', ['-axo', 'command='], {encoding: 'utf8'}).split('\n');
  const scopes = new Map(), errors = [];
  for (const file of files) {
    try {
      const config = json(path.resolve(file));
      if (!config) throw new Error('Config is missing');
      const service = config.joppa ? config : {joppa: {url: config.url, mcpCommand: config.mcp_command}};
      const tokenFile = config.token_file ?? config.joppa?.readerTokenFile ?? config.joppa?.workers?.[0]?.tokenFile;
      const key = JSON.stringify([config.workspace, service.joppa.url, service.joppa.mcpCommand, tokenFile]);
      if (!scopes.has(key)) scopes.set(key, {config, service, tokenFile, candidates: new Map()});
      const scope = scopes.get(key);
      for (const candidate of candidates(config, commands)) scope.candidates.set(candidate.folder, candidate);
    } catch (error) { errors.push({config: path.basename(file), error: error.message}); }
  }
  const stale = [], active = [], resolved = [];
  for (const scope of scopes.values()) {
    if (!scope.candidates.size) continue;
    try {
      const read = (tool, args) => api(scope.service, {tokenFile: scope.tokenFile}, tool,
        {workspace: scope.config.workspace, ...args});
      const owned = new Map();
      for await (const page of nodePages(read, {parent: '*', filled: ['assignee'],
        fields: ['revision', 'data.assignee'], limit: 25, status: ['red', 'yellow', 'orange', 'blue', 'green']})) {
        for (const row of page.items) {
          const owner = nodeAssignee(row) ?? row.assignee;
          if (typeof owner !== 'string' || !Number.isSafeInteger(row.revision) || row.revision < 1)
            throw new Error('Assigned node metadata is incomplete');
          if (!owned.has(owner)) owned.set(owner, []);
          owned.get(owner).push({address: row.address, revision: row.revision});
        }
      }
      for (const candidate of scope.candidates.values()) {
        const claims = owned.get(candidate.owner) ?? [];
        const row = {...candidate, workspace: scope.config.workspace, claims};
        (candidate.active ? active : claims.length ? stale : resolved).push(row);
      }
    } catch (error) { errors.push({workspace: scope.config.workspace, error: error.message}); }
  }
  return {read_only: true, complete: errors.length === 0, stale_claims: stale.reduce((sum, row) => sum + row.claims.length, 0),
    stale, active, already_released: resolved.length, errors};
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  try {
    const files = process.argv.slice(2);
    if (!files.length || files.some(file => file.startsWith('-')))
      throw new Error('Usage: node sweep-claims.mjs CONFIG.json [CONFIG.json ...]');
    const result = await sweepClaims(files);
    console.log(JSON.stringify(result, null, 2));
    if (!result.complete) process.exitCode = 2;
  } catch (error) { console.error('sweep-claims: ' + error.message); process.exitCode = 2; }
}
