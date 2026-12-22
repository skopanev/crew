import path from 'node:path';
import {isDeepStrictEqual as equal} from 'node:util';
import {hash, plain, verifyPins} from './group-repair.mjs';
import {saveNode} from './joppa-nodes.mjs';
import {api} from './joppa-common.mjs';
import {repositoryGit} from './publication-guard.mjs';
import {requireTesterPass} from './size-handoff.mjs';
import {need} from './rebuild-archive.mjs';
import {checkRebuildCandidate, rebuilding} from './rebuild.mjs';

export async function rebuildPublication(run, objects, sha, branch) {
  const claimed = run.claim?.ticket?.rebuild;
  if (!claimed && !objects.some(rebuilding)) return;
  const [node] = objects, {config} = run;
  need(objects.length === 1 && rebuilding(node) && claimed && !run.repairDelivery,
    'Only a single reviewed rebuild can replace the source');
  const {candidate} = requireTesterPass(run, node, sha, branch);
  const state = JSON.parse(plain(config.testerConfigFile)).state_dir;
  const bytes = plain(path.join(state, 'candidates', candidate.key, 'exchange.json'));
  need(hash(bytes) === candidate.artifacts['exchange.json'] && candidate.workspace === config.workspace &&
    equal(candidate.claim.ticket.rebuild, claimed), 'The Tester manifest does not bind this review');
  const read = (tool, args) => api(config, run.joppaWorker, tool, {...args, workspace: config.workspace});
  const {source, ticket, guards} = await checkRebuildCandidate(config, node, candidate, JSON.parse(bytes), read);
  const old = source.document.data.tester, current = node.document.data.tester;
  need(equal(claimed, ticket) && current.key !== old.key && current.manifest_sha256 !== old.manifest_sha256 &&
    current.result_sha256 !== old.result_sha256, 'The review or Tester result belongs to another delivery');
  const repo = config.repositories.find(item => item.id === candidate.repository);
  const git = args => repositoryGit(config, repo, args);
  const tree = commit => git(['rev-parse', commit + '^{tree}']);
  const {base} = candidate, {delivery} = node.document.data;
  need(await tree(sha) === candidate.tree && await tree(base) !== candidate.tree &&
    await tree(delivery.source_head) !== candidate.tree, 'Missing or reused candidate tree');
  await git(['merge-base', '--is-ancestor', base, sha]);
  await verifyPins(config, repo, {base, target: delivery.target,
    pins: [{branch: delivery.source_branch, head: delivery.source_head}, {branch, head: sha}]});
  const field = config.repairDelivery.attemptField;
  return {node, guards, patch: {[field]: {...node.document.data[field], branch, head: sha}}};
}

export function guardRebuild(replacement, resets) {
  if (!replacement) return resets;
  const commands = [...resets];
  for (const node of replacement.guards) {
    const saved = commands.filter(row => row.kind + ':' + row.id === node.address);
    if (!saved.length) commands.push(saveNode(node, {}, 'Guard the reviewed rebuild context.'));
    else need(saved.length === 1 && saved[0].op === 'save_object' && saved[0].revision === node.current_revision &&
      node.address === replacement.node.document.parent && equal(saved[0].data, {lane_no_commit: 0}),
    'Conflicting rebuild context update');
  }
  return commands;
}
