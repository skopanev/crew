// Validate a Tester publication against the original job, holder and result.
import path from 'node:path';
import {isDeepStrictEqual as equal} from 'node:util';
import {hash, plain} from './group-repair.mjs';

const need = (ok, text) => { if (!ok) throw Error(text); };
const read = file => JSON.parse(plain(file));
const oid = value => typeof value === 'string' && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(value);

export function requireTesterPass(run, node, sha, branch) {
  const repair = run.repairDelivery, proposed = run.config.pendingDeliveryData?.tester;
  const data = node.document.data, current = data.tester;
  const key = current?.key, token = current?.lease?.token;
  need(oid(sha) && data.stage === 'to_test' &&
    current?.state === 'awaiting_verification' && /^[a-f0-9]{64}$/.test(key) && /^[a-f0-9-]{36}$/.test(token) &&
    data.assignee === 'crew-tester:' + key.slice(0, 16) + ':' + token && run.claim.assignee === data.assignee,
  'Only the current Tester job can publish a repair');
  const expected = {...current, state: 'passed'};
  delete expected.local_retry;
  need(equal(proposed, expected), 'The proposed Tester pass differs from its active attempt');
  const root = read(run.config.testerConfigFile).state_dir;
  need(path.isAbsolute(root), 'Expected the Tester state directory');
  const job = path.join(root, 'jobs', key);
  const bytes = plain(path.join(job, 'candidate.json')), candidate = JSON.parse(bytes);
  const result = plain(path.join(job, 'agent-result-' + token + '.json')), proof = JSON.parse(result);
  need(hash(bytes) === current.manifest_sha256 && candidate.key === key && candidate.commit === sha &&
    candidate.branch === branch && candidate.repository === run.repository.id &&
    candidate.claim?.id === run.executionId && equal(candidate.claim.ticket?.integrationRepair, repair) &&
    candidate.tasks?.length === 1 && candidate.tasks[0].address === node.address &&
    hash(result) === current.result_sha256 && proof.key === key && proof.token === token &&
    proof.manifest_sha256 === current.manifest_sha256 && proof.attempt === current.attempt &&
    proof.status === 'completed' && proof.passed === true, 'Missing a matching Tester pass for this repair commit');
  return {job, candidate};
}
