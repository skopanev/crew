// Only the failed candidate and its repair can share the reviewed bundle.
import fs from 'node:fs';
import path from 'node:path';
import {bytes, directory, need, sha} from './host-pressure.mjs';

function candidateBundle(config, repo, task, repair, expected) {
  const {tester, delivery} = task.document.data;
  const token = tester?.lease?.token, key = tester?.key;
  need(tester?.state === 'failed' && typeof key === 'string' && /^[a-f0-9]{64}$/.test(key) &&
    typeof token === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(token) &&
    delivery.source === 'tester' && delivery.state === 'repair' && delivery.run === 'tester-' + token &&
    repair.run === delivery.run && repair.branch === delivery.branch && delivery.branch === 'ticket-' + delivery.run &&
    delivery.head === repair.head && delivery.target === repair.target, 'unexpected candidate delivery');
  const artifacts = directory(repair.evidence), run = directory(path.dirname(artifacts));
  const repairs = directory(path.dirname(run)), root = directory(path.dirname(repairs));
  need(path.basename(repairs) === 'repairs' && config.repairDelivery.evidenceFolders.includes(repairs) &&
    root.startsWith(fs.realpathSync(config.sourceRoot) + path.sep) &&
    artifacts === path.join(repairs, delivery.run, 'artifacts') &&
    delivery.receipt === path.join(artifacts, 'receipt.json') && delivery.log === path.join(artifacts, 'gate.log'),
  'unexpected candidate evidence root');
  const keyed = name => directory(path.join(directory(path.join(root, name)), key));
  const candidate = keyed('candidates'), job = keyed('jobs');
  const metadata = bytes(path.join(candidate, 'manifest.json'));
  need(sha(metadata) === tester.manifest_sha256 && metadata.equals(bytes(path.join(job, 'candidate.json'))),
    'candidate manifest changed');
  const manifest = JSON.parse(metadata);
  need(manifest.key === key && manifest.repository === repo.id && manifest.commit === repair.head &&
    typeof manifest.branch === 'string' && manifest.branch === delivery.original_branch && manifest.tasks?.length === 1 &&
    manifest.tasks[0].address === task.address && manifest.source_sha256 === expected,
  'candidate does not identify this repair');
  const result = bytes(path.join(job, 'agent-result-' + token + '.json'));
  need(sha(result) === tester.result_sha256, 'candidate result changed');
  const agent = JSON.parse(result), receipt = bytes(delivery.receipt);
  need(agent.key === key && agent.token === token && agent.manifest_sha256 === tester.manifest_sha256 &&
    agent.status === 'completed' && agent.passed === false && agent.receipt_sha256 === sha(receipt),
  'candidate failure changed');
  const gate = JSON.parse(receipt), failed = gate.checks.at(-1);
  need(gate.base === repair.head && gate.passed === false && failed.command === delivery.command &&
    failed.exit_code === delivery.exit_code && failed.sha256 === sha(bytes(delivery.log)), 'gate evidence changed');
  return path.join(candidate, 'source.bundle');
}

export function repairBundle(config, repo, task, repair, expected) {
  const file = path.join(directory(repair.evidence), 'source.bundle');
  need(typeof expected === 'string' && /^[a-f0-9]{64}$/.test(expected), 'missing repair bundle digest');
  if (task.document.data.delivery.source !== 'tester') {
    const data = bytes(file);
    need(sha(data) === expected, 'repair bundle changed');
    return data;
  }
  const original = candidateBundle(config, repo, task, repair, expected);
  const options = {bigint: true}, first = fs.lstatSync(file, options);
  need(original !== file, 'candidate bundle paths overlap');
  const check = stat => need(stat.isFile() && stat.uid === BigInt(process.getuid()) && !(stat.mode & 0o022n) &&
    stat.nlink === 2n && stat.dev === first.dev && stat.ino === first.ino && stat.size === first.size &&
    stat.ctimeNs === first.ctimeNs && stat.mtimeNs === first.mtimeNs, 'candidate bundle links changed');
  const checkPaths = () => {
    for (const name of [file, original]) {
      need(fs.realpathSync(name) === name, 'redirected candidate bundle');
      check(fs.lstatSync(name, options));
    }
  };
  checkPaths();
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    check(fs.fstatSync(fd, options));
    const data = fs.readFileSync(fd);
    check(fs.fstatSync(fd, options));
    checkPaths();
    need(sha(data) === expected, 'candidate bundle digest changed');
    return data;
  } finally { fs.closeSync(fd); }
}
