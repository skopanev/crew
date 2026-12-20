// A reviewer checks the new text against this exact kit. The operator verifies the reviewer before approving the plan.
import path from 'node:path';
import {isDeepStrictEqual as equal} from 'node:util';
import {hash, need} from './group-repair.mjs';
import {read} from './initial-evidence.mjs';
import {contractDigest} from './joppa-common.mjs';
import {taskRepositoryChoice} from './task-contract.mjs';

export function bodyReviewSubject(config, prior, current, parent, run, pins) {
  const {repository, branch, source_head, target, target_head, fix, fix_tree, bundle_sha256, rejection_sha256} = pins;
  return {workspace: config.workspace, server: config.joppa.url, task: current.address, run,
    ac: parent.address, ac_revision: parent.current_revision, ac_digest: contractDigest(parent),
    previous_revision: prior.document.revision, previous_digest: contractDigest(prior),
    task_revision: current.document.revision, contract_digest: contractDigest(current),
    change_sha256: hash(JSON.stringify([prior.document.data.body, current.document.data.body])),
    repository, branch, source_head, target, target_head, fix, fix_tree, bundle_sha256, rejection_sha256};
}

export function bodyDecision(file, pins) {
  if (!Object.hasOwn(pins, 'body_review_sha256')) return;
  need(Object.hasOwn(pins, 'rejection_sha256') && !Object.hasOwn(pins, 'review_loop_sha256') &&
    !Object.hasOwn(pins, 'gate_sha256'), 'A body review requires a rejected manual Tester kit');
  const raw = read(path.resolve(path.dirname(file), pins.bundle + '.body-review.json'));
  need(hash(raw) === pins.body_review_sha256, 'Different applicability review');
  const review = JSON.parse(raw);
  need(review?.verdict === 'CLEAR', 'The reviewer did not clear the new Task body');
  return review;
}

export async function stoppedTask(config, current, parent, repo, pins, id, launch, at, review) {
  if (!Object.hasOwn(pins, 'body_review_sha256')) return current;
  const text = value => typeof value === 'string' && value.trim();
  need(review?.verdict === 'CLEAR' && text(review.reviewer) && review.reviewer.trim() !== launch.claim.assignee &&
    text(review.rationale) && current.current_revision === current.document.revision && current.current_revision >= 5,
  'Require an explicit applicability review for the new Task body');
  // Read just the immediate predecessor. Never search backwards for a matching contract.
  const prior = await at(current.address, current.current_revision - 1);
  const old = prior.document.data, data = current.document.data;
  const subject = bodyReviewSubject(config, prior, current, parent, id, pins);
  need(text(old.body) && text(data.body) && old.body !== data.body &&
    equal(data, {...old, body: data.body}) && equal(prior.relations, current.relations) &&
    contractDigest({...prior, document: {...prior.document, data}}) === subject.contract_digest &&
    taskRepositoryChoice(config, old, {required: true}) === repo &&
    equal(launch.repository.paths ?? ['.'], repo.paths ?? ['.']) &&
    equal(launch.claim.ticket.paths, repo.paths ?? ['.']),
  'Only the Task body can change after the stop transfer');
  need(equal(review.subject, subject), 'The applicability review does not cover this contract and kit');
  return prior;
}
