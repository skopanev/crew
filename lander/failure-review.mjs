import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {verifiedRows} from './branch-check.mjs';
import {taskTests} from './task-tests.mjs';
import {copyEvidence} from './evidence.mjs';
import {readLanderInput} from '../planning-joppa/lander-input.mjs';

const key = parts => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
export function reviewRoot(repo) {
  if (repo?.failureReviewFolder === undefined) return null;
  if (!path.isAbsolute(repo.failureReviewFolder) || repo.noNewRed)
    throw new Error('failureReviewFolder needs an absolute directory and strict gates');
  const relative = path.relative(repo.path, repo.failureReviewFolder);
  if (relative !== '..' && !relative.startsWith('..' + path.sep))
    throw new Error('Keep failureReviewFolder outside the repository');
  return path.join(repo.failureReviewFolder, key([repo.id, repo.targetBranch]));
}
export function inputFile(folder, base, heads) {
  return path.join(folder, 'inputs', key([base, heads.toSorted()]));
}

// A new test belongs to a Task. Its failure does not establish which change caused the failure.
export function testOwner(state, repo, heads, root, checked, helpers) {
  try {
    const rows = verifiedRows(state, checked, repo, helpers, false, true);
    const failures = rows?.filter(row => row.outcome === 'fail');
    if (!failures?.length || checked.preflight || checked.workerProof || checked.repeatedTree) return null;
    const {assignment} = readLanderInput(root);
    const items = assignment.items || [assignment.selected];
    const git = (...args) => helpers.git(state.checkout, ...args);
    if (git('rev-parse', checked.commit + '^{tree}') !== checked.tree) return null;
    const bases = heads.map(item => git('merge-base', state.base, item.head));
    const cases = [];
    let owner;
    for (const {file, test} of failures) {
      const match = test.match(/(?:^| > )(\[test_id:([A-Za-z0-9_-]+)\])(?: |$)/);
      if (!match || test.split('[test_id:').length !== 2 || !file || /^[-/]|[\\\x00-\x1f]/.test(file) ||
          file.split('/').some(part => ['', '.', '..', '.git'].includes(part))) return null;
      const [, marker, id] = match;
      if (rows.filter(row => row.test.includes(marker)).length !== 1) return null;
      const tasks = items.filter(item => taskTests(item.document.data)?.has('test:' + id));
      if (tasks.length !== 1) return null;
      const {address, document: {data}} = tasks[0];
      const pin = heads.find(item => item.address === address);
      if (!pin || owner && owner !== pin || data.repository !== repo.id || data.delivery.target !== state.target ||
          data.commit !== pin.head || data.delivery.head !== pin.head || data.delivery.branch !== pin.branch ||
          heads.filter(item => item.branch === pin.branch).length !== 1) return null;
      const entry = ref => git('--literal-pathspecs', 'ls-tree', ref, '--', file);
      const blob = entry(pin.head);
      if (!/^100(?:644|755) blob /.test(blob) || blob !== entry(checked.commit) ||
          git('cat-file', 'blob', pin.head + ':' + file).split(marker).length !== 2) return null;
      const edits = heads.filter((item, index) => entry(bases[index]) !== entry(item.head));
      if (edits.length !== 1 || edits[0] !== pin) return null;
      const from = bases[heads.indexOf(pin)];
      if ([from, state.base].some(ref => entry(ref) && git('cat-file', 'blob', ref + ':' + file).includes(marker))) return null;
      for (const [index, item] of heads.entries()) {
        const delta = git('diff', '--no-renames', '--name-only', '-z', '-S' + marker, bases[index], item.head);
        if (delta !== (item === pin ? file + '\0' : '')) return null;
      }
      owner = pin;
      cases.push({id, file, test, marker, from, blob});
    }
    return {...owner, cases, commit: checked.commit, tree: checked.tree, receipt: checked.receipt};
  } catch { return null; }
}

export function reviewNote(state, address) {
  const owner = state.testOwner;
  if (owner?.address === address && state.failed[address] === 'BRANCH_GATE_FAIL')
    return ' New failing test ' + owner.cases[0].marker + ' in ' + owner.cases[0].file +
      ' matches this Task and its diff at ' + owner.head + '. Cause unknown. Evidence in ' + owner.report;
  return state.review ? ' Owner review required. See ' + state.review : '';
}

// Reserve the tree before a gate. An interrupted writer leaves a visible record for manual review.
export function evidenceGate(state, repo, heads, failed, root, helpers, confirm) {
  const folder = reviewRoot(repo);
  const tree = helpers.git(state.checkout, 'rev-parse', 'HEAD^{tree}');
  const review = path.join(folder, tree);
  const pending = checked => ({accepted: [], failed, checked, review, pending: 'REVIEW_REQUIRED'});
  const source = readLanderInput(root);
  const assignment = source?.assignment;
  const items = assignment?.items || (assignment?.selected ? [assignment.selected] : []);
  const inputs = new Set([inputFile(folder, state.base, heads.map(item => item.head))]);
  // The dispatcher sees all claimed deliveries before conflicts remove any of them.
  if (confirm && items.length) inputs.add(inputFile(folder, state.base,
    items.map(item => item.document?.data?.delivery?.head)));
  fs.mkdirSync(path.join(folder, 'inputs'), {recursive: true, mode: 0o700});
  const remember = () => {
    for (const file of inputs) fs.writeFileSync(file, tree, {mode: 0o600});
  };
  try { fs.mkdirSync(review, {mode: 0o700}); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    remember();
    return pending({passed: false, tree, repeatedTree: true});
  }
  const record = {tree, base: state.base, heads, run: process.env.MEDULLA_RUN_ID, root};
  helpers.write(path.join(review, 'input.json'), record);
  remember();
  const checked = helpers.check(state, repo, heads, root, true);
  if (checked.passed && checked.tree === tree) {
    for (const file of inputs) fs.unlinkSync(file);
    fs.unlinkSync(path.join(review, 'input.json'));
    fs.rmdirSync(review);
    return {accepted: heads, failed, checked};
  }
  const proof = confirm && checked.tree === tree && testOwner(state, repo, heads, root, checked, helpers);
  const report = path.join(review, 'failure.json');
  helpers.write(report, {...record, checked, proof: proof || null, status: proof ? 'TEST_OWNER' : 'REVIEW_REQUIRED'});
  if (source) {
    const saved = path.join(review, 'assignment');
    fs.mkdirSync(saved, {mode: 0o700});
    fs.writeFileSync(path.join(saved, path.basename(source.file)), source.raw, {mode: 0o600});
  }
  if (checked.attempt) copyEvidence(checked.attempt, path.join(review, 'attempt'));
  if (!proof) return pending(checked);
  failed[proof.address] = 'BRANCH_GATE_FAIL';
  const remaining = heads.filter(item => item.address !== proof.address);
  const testOwnerProof = {...proof, report};
  if (!remaining.length) return {accepted: [], failed, pending: 'TASK_REJECTED', checked, testOwner: testOwnerProof};
  helpers.write(path.join(root, 'lander.json'), {...state, testOwner: testOwnerProof, failed: {...state.failed, ...failed}});
  const reduced = confirm(remaining);
  return {...reduced, failed: {...failed, ...reduced.failed}, testOwner: testOwnerProof};
}
