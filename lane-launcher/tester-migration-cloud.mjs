// Confirm a single native build per attempt. The executor inside the build reports a local result.
import fs from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual as equal} from 'node:util';
import {bytes, directory, json, need, sha} from './host-pressure.mjs';
import {digest, key64, tokenId} from './tester-receipt.mjs';

// Read only the original literal declarations. Never load a module from the candidate.
function frozen(host, manifest, name) {
  const members = manifest.tooling.crew.members.filter(row => row.name === name);
  const raw = bytes(path.join(host, 'tooling', 'crew', name));
  need(members.length === 1 && sha(raw) === members[0].sha256, 'Different archived cloud policy');
  return raw.toString();
}

function single(text, pattern) {
  const matches = [...text.matchAll(pattern)];
  need(matches.length === 1, 'Expected one archived cloud setting');
  return matches[0][1];
}

export function cloudAttempt(job, row, result, raw) {
  const {key, manifest: m, dir} = job, {start: {lease}, proof, stop, attempt} = row;
  const {machine, token, cloud_native: child} = lease, {image} = m.environment;
  const host = directory(path.join(dir, token)), tag = 'tester-' + token, id = proof.build_id;
  const settings = json(path.join(host, 'agent.json'));
  need(settings.work_root === path.join(host, 'worker') && settings.sandbox === 'test-container' &&
    settings.native_services === true && result.cpu.native_services === true && result.cpu.cpu_limit === 8 &&
    /^[a-f0-9]{40}$/.test(settings.executor_crew.commit) && key64(settings.executor_crew.sha256),
  'Different native executor settings');
  const platform = frozen(host, m, 'tester/cloud-platform.mjs');
  const target = frozen(host, m, 'workflow/scripts/cloud-gate-build.mjs');
  const cpu = single(frozen(host, m, 'tester/stop-proof.mjs'), /state\.lease\.([a-z_]+_cpu) === 0\b/g);
  need(m.tooling.crew.commit === m.environment.crew_sha && key64(m.environment.crew_digest) &&
    m.tooling.crew.identity === m.environment.crew_digest &&
    single(platform, /^export const testerIndex = '(sha256:[a-f0-9]{64})';$/gm) === image &&
    single(platform, /^export const cloudImage = '(sha256:[a-f0-9]{64})';$/gm) === child &&
    image !== child && settings.image === image && settings.cloud_native === child &&
    equal(settings.routes, ['local']) && equal(settings.machines, [machine]) && machine === 'cloud-build' &&
    equal(lease, {machine, route: 'cloud', token, sequence: 0, [cpu]: 0, cloud_native: child, expires_at: lease.expires_at}),
  'Different native cloud lease or image pair');

  const ledger = directory(path.join(host, 'cloud-ledger')), ids = tag + '.ids.json';
  need(equal(fs.readdirSync(ledger), [tag]) &&
    equal(fs.readdirSync(host).filter(name => name.endsWith('.ids.json')), [ids]) &&
    typeof id === 'string' && tokenId(id) && equal(json(path.join(host, ids)), [id]), 'Ambiguous cloud build history');
  const entry = json(path.join(ledger, tag)), project = single(target, /^export const PROJECT = '([\w.-]+)';$/gm);
  const bucket = single(target, /^export const BUCKET = '([\w.-]+)';$/gm);
  const {generation} = entry.source;
  need(typeof generation === 'string' && /^[1-9]\d*$/.test(generation) &&
    equal(entry, {key, token, tag, project, recorded_at: entry.recorded_at,
      source: {bucket, object: 'tester/' + key + '/' + token + '.tar.gz', generation}}) &&
    Date.parse(entry.recorded_at) < Date.parse(lease.expires_at) &&
    Date.parse(stop.observed_at) < Date.parse(row.running.lease.expires_at) &&
    Date.parse(entry.recorded_at) <= Date.parse(result.started_at) &&
    Date.parse(result.started_at) <= Date.parse(result.finished_at) &&
    Date.parse(result.finished_at) <= Date.parse(proof.observed_at) &&
    Date.parse(proof.observed_at) <= Date.parse(stop.observed_at), 'Different cloud source or build times');

  need(equal(stop, {key, token, attempt, termination_confirmed: true, external_builds_terminal: true,
    builds: [{id, tag, status: 'SUCCESS'}], assumed_not_created: [], evidence: path.join(host, 'executor-stop.json'),
    observed_at: stop.observed_at}) &&
    equal(proof, {key, token, attempt, stopped: true, before_docker: false, container: null, image, cloud_native: child,
      build_id: id, machineType: 'E2_HIGHCPU_8', build_status: 'SUCCESS', result_sha256: digest(result), observed_at: proof.observed_at}) &&
    result.schema === 1 && result.route === 'local' && result.cloud_native === child &&
    bytes(path.join(host, 'agent-result.json')).equals(raw), 'Different cloud stop or executor result');
  return id;
}
