// A concurrent AC stop can follow a successful push. Record only the checked heads already on the target.
import fs from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual as equal} from 'node:util';
import {doneTaskStage} from '../lane-launcher/joppa-nodes.mjs';
import {hash} from '../lane/bin/gate-files.mjs';
import {read, require, remoteHead, ancestor, git} from './git.mjs';

export function confirmedLanding(config, target, items, schema, output) {
  const root = config.vars?.WORKTREE_ROOT;
  require(root && config.repair_budget && ['LANDED', 'PARTIAL_LANDING'].includes(output.outcome?.reason_code),
    'An owning AC is excluded from work');
  const state = read(path.join(target, 'lander.json'));
  const {checkout, checked, hookProof: proof, landed} = state;
  const repo = config.repositories.find(row => row.id === state.repository);
  const stat = fs.lstatSync(checkout);
  require(repo && stat.isDirectory() && stat.dev === state.dev && stat.ino === state.ino &&
    fs.realpathSync(checkout) === checkout && path.dirname(checkout) === root &&
    path.basename(checkout).startsWith('lander-' + path.basename(path.dirname(target)) + '-') &&
    checked?.passed === true && proof?.tasks?.length && proof.commit === landed &&
    proof.tree === checked.tree && checked.commit === landed && proof.target === repo.targetBranch &&
    state.target === repo.targetBranch && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(landed) &&
    git(checkout, 'rev-parse', landed + '^{tree}') === checked.tree, 'Missing the verified landing');
  const bytes = fs.readFileSync(checked.receipt), receipt = JSON.parse(bytes);
  require(proof.sha256 === hash(bytes) && receipt.tree === checked.tree && receipt.base === landed &&
    receipt.repository === repo.path && receipt.run === fs.realpathSync(checked.attempt) &&
    receipt.passed === true && receipt.unchanged === true && receipt.execution_finished === true,
  'The gate receipt changed');
  const done = new Set(proof.tasks);
  require(done.size === proof.tasks.length && done.size <= items.length &&
    (done.size === items.length) === (output.outcome.reason_code === 'LANDED'), 'Invalid set of landed heads');
  const operations = [];
  for (const address of done) {
    const item = items.find(row => row.address === address), data = item?.document.data;
    const pin = state.accepted.find(row => row.address === address);
    require(item?.kind === 'task' && data.repository === repo.id && pin?.head === data.commit &&
      pin.branch === data.delivery.branch && data.delivery.target === state.target && data.delivery.head === pin.head &&
      /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(pin.head) && ancestor(checkout, pin.head, landed),
    'The landed Task differs from the checked input');
    const rows = output.operations.filter(({command: c}) => (c.target ?? c.kind + ':' + c.id) === address);
    const [save, archive] = rows.map(row => row.command);
    require(rows.length === 2 && save.op === 'save_object' && save.kind + ':' + save.id === address &&
      equal(save.data, {stage: doneTaskStage(config, schema, item)}) && !save.relations &&
      archive.op === 'archive_object' && archive.target === address, 'Unexpected landing operations');
    operations.push(...rows);
  }
  require(remoteHead(repo.path, state.target) === landed, 'The remote target moved after landing');
  return {...output, operations};
}
