// A trusted workflow supplies the independent decision. This batch can only record evidence.
import {hash, verifyPins} from './group-repair.mjs';
import {excludedNodeTag, saveNode} from './joppa-nodes.mjs';
import {PARENT_DETAIL_FIELDS} from './parent-state.mjs';
import {repositoryGit} from './publication-guard.mjs';
import {need, oid, text} from './rebuild-archive.mjs';

export async function checkHandoff(config, source, parent, tests, evidence, approval, read) {
  const {plan, review, prior, repo} = evidence;
  const {task, revision, parentRevision, holdTag, candidate, review: decision} = approval;
  const {types} = (await read('joppa_tree', {})).schema;
  const tags = config.joppa.excludeTags;
  need(types[source.kind]?.role === 'task' && types[parent.kind]?.role === 'ac' &&
    task === source.address && revision === source.current_revision && approval.parent === parent.address &&
    parentRevision === parent.current_revision && Number.isSafeInteger(parentRevision) && parentRevision > 1 &&
    text(holdTag) && excludedNodeTag(parent, tags) === holdTag &&
    !excludedNodeTag(parent, tags.filter(tag => tag !== holdTag)) &&
    ![source, ...tests].some(node => excludedNodeTag(node, tags)), 'Unexpected hold or changed Task or parent');
  const before = await read('joppa_objects', {address: parent.address, revision: parentRevision - 1, fields: PARENT_DETAIL_FIELDS});
  need(before.address === parent.address && before.document.revision === parentRevision - 1 &&
    before.document.present === true && !excludedNodeTag(before, tags), 'Expected the revision that introduced the hold');
  need(approval.run === review.run && approval.rejection === review.rejection && approval.manifest === review.manifest &&
    approval.receipt === source.document.data.delivery.admission_return.receipt, 'Unexpected rejection or reservation');

  const {repository, commit, tree, base, branch} = candidate;
  need(repository === repo.id && [commit, tree, base].every(oid) && text(branch) &&
    ![plan.delivery.branch, plan.target, 'HEAD'].includes(branch) &&
    ![base, plan.delivery.head, review.candidate, review.repair].includes(commit) &&
    [plan.admission, ...prior].every(old => old.fix !== commit && old.tree !== tree),
  'Expected a fresh replacement');
  need(decision.verdict === 'CLEAR' && decision.commit === commit && decision.tree === tree &&
    decision.rejection === review.rejection, 'Review does not match the replacement');
  const git = (...args) => repositoryGit(config, repo, ['--no-replace-objects', ...args]);
  const ref = 'refs/heads/' + branch;
  await git('check-ref-format', ref);
  need(await git('show-ref', '--verify', '--hash', ref) === commit &&
    await git('show', '-s', '--format=%H %P %T', commit) === [commit, base, tree].join(' ') &&
    await git('rev-parse', base + '^{tree}') !== tree &&
    await git('rev-parse', plan.delivery.head + '^{tree}') !== tree, 'Local branch, parent or tree changed');
  await verifyPins(config, repo, {...plan, base});
}

export function handoffBatch(config, source, parent, tests, approval, stamps) {
  const {delivery} = source.document.data;
  const body = JSON.stringify({workspace: config.workspace, approval, rules: stamps, branch: delivery.branch,
    head: delivery.head, digest: delivery.admission_return.digest, attempts: source.document.data[config.repairDelivery.attemptField].count});
  const operations = [
    ...[source, parent, ...tests].map(node => ({command: saveNode(node, {}, 'Guard the reviewed replacement evidence.')})),
    {command: {op: 'note', target: source.address, id: 'rebuild-handoff-' + hash(body), text: body}},
  ];
  return {request_id: hash(JSON.stringify([config.workspace, operations])), operations};
}
