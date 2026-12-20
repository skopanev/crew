// The native run name exists only after startup. Move one verified reservation directly between names.
import fs from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual as equal} from 'node:util';
import {bytes, directory, exists, json, marker, nativeDirectory, need, once, policy, policyFor, sha} from './host-pressure.mjs';
import {descriptorStop, manualFiles} from './descriptor-stop.mjs';

export function transferManual(root, env) {
  const markerFile = path.join(root, 'manual-continuation.json');
  if (env.CREW_WORKFLOW_NODE !== 'create_worktree' || !exists(markerFile)) return;
  const {digest} = json(markerFile), dir = directory(path.dirname(root)), native = nativeDirectory(root, env);
  const name = path.basename(native), attempt = env.MEDULLA_ATTEMPT_ID;
  const area = directory(path.join(dir, 'pressure-continuation')), handoff = path.join(area, 'handoff');
  const launch = path.join(dir, 'launch.json'), run = json(launch), active = run.pressureContinuation;
  const {plan, digest: saved} = json(path.join(area, 'plan.json')), {manual} = plan.proof;
  const original = bytes(path.join(area, 'original.json')), previous = JSON.parse(original);
  const first = json(path.join(area, 'starting.json'));
  need(active.launch === launch && active.area === area && active.digest === digest && saved === digest &&
    digest === sha(JSON.stringify(plan)) && plan.pins.launch === sha(original) && plan.pins.descriptor &&
    first.digest === digest && first.pid === run.worker.pid && run.hostStartup.control === root && !run.result &&
    run.runFolder === path.join(root, 'runs') && equal(fs.readdirSync(run.runFolder), [name]) &&
    /^[\w-]+$/.test(name) && attempt === '002.p1' && run.task === previous.task &&
    run.config.sourceRoot === previous.config.sourceRoot && run.config.sourceRoot === env.SOURCE_ROOT &&
    run.recoveryBase === plan.pins.target && equal(run.claim, previous.claim) && equal(policy(root), policyFor(previous)) &&
    equal(json(path.join(native, 'artifacts', 'claim.json')), {...previous.claim, run_dir: native,
      joppa_url: previous.config.joppa.url, excluded_tags: plan.excludeTags ?? previous.config.joppa.excludeTags ?? []}),
  'different launch, claim or native attempt');
  const reserved = run.task.replace(':', '-') + '.reserved-' + name + '.json';
  const receipt = {digest, name, reserved, attempt}, file = path.join(handoff, 'transferred.json');
  if (exists(handoff)) {
    const current = manualFiles(run, reserved);
    need(equal(json(file), receipt) && sha(bytes(current.file)) === manual.manifest &&
      sha(bytes(current.bundle)) === manual.bundle,
      'incomplete or different reservation transfer');
    return;
  }
  need(sha(bytes(previous.pressureHold.snapshot.patch)) === plan.pins.sha256 &&
    equal(policy(previous.hostStartup.control), policyFor(previous)), 'original patch or policy changed');
  const proof = descriptorStop(previous, plan.pins);
  need(equal(proof.manual, manual) && proof.receipt === plan.proof.receipt &&
    sha(bytes(path.join(area, 'reservation.json'))) === manual.manifest, 'original manual evidence changed');
  fs.mkdirSync(handoff, {mode: 0o700});
  const from = manualFiles(run, manual.reserved), to = path.join(path.dirname(from.file), reserved);
  need(!exists(to) && sha(bytes(from.file)) === manual.manifest && sha(bytes(from.bundle)) === manual.bundle &&
    !marker(run.config.sharedLockDir), 'reservation changed before transfer');
  // No open manifest and no second reservation, even if the worker stops during the rename.
  fs.renameSync(from.file, to);
  const fd = fs.openSync(path.dirname(to), 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  need(sha(bytes(manualFiles(run, reserved).file)) === manual.manifest, 'reservation changed during transfer');
  once(file, receipt);
}
