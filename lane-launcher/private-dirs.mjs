import fs from 'node:fs';
import path from 'node:path';

// Private storage is relative to a mounted directory. Medulla owns the actual mounts.
export function privateDirs(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error('privateDirs must be an array');
  const dirs = [...new Set(value)];
  for (const dir of dirs) {
    if (typeof dir !== 'string' || !dir || /[~:=,\\\x00-\x1f\x7f]/.test(dir) ||
        !dir.isWellFormed() || dir.split('/').some(part => !part || ['.', '..', '.git'].includes(part.toLowerCase())))
      throw new Error('privateDirs must name relative directories outside Git metadata');
  }
  dirs.sort();
  if (dirs.some((dir, i) => dirs.slice(i + 1).some(other => other.startsWith(dir + '/'))))
    throw new Error('privateDirs must not overlap');
  return dirs;
}

export function privateTargets(ticket, value) {
  const dirs = privateDirs(value);
  if (dirs.length && (typeof ticket !== 'string' || ticket.includes('/') || privateDirs([ticket]).length !== 1))
    throw new Error('Private storage needs one checkout directory name');
  return dirs.map(dir => ticket + '/' + dir);
}

export function sourcePrivateDirs(config) {
  const dirs = privateDirs(config.sourcePrivateDirs);
  if (!dirs.length) return dirs;
  const root = fs.realpathSync(config.sourceRoot);
  const protectedPaths = [config.worktreeRoot, config.sharedLockDir, config.stateDir,
    ...(config.readOnlyRepos || []), ...(config.readWriteDirs || []),
    ...(config.repositories || []).map(repo => repo.path),
    config.repairDelivery?.runsFolder, config.repairDelivery &&
      (config.repairDelivery.historyFolder || config.repairDelivery.runsFolder + '-history'),
    ...(config.repairDelivery?.evidenceFolders || [])].filter(Boolean)
    .map(file => fs.existsSync(file) ? fs.realpathSync(file) : path.resolve(file));
  const inside = (file, parent) => file === parent || file.startsWith(parent + path.sep);
  for (const dir of dirs) {
    const hidden = path.join(root, dir);
    if (!fs.statSync(hidden).isDirectory() || fs.realpathSync(hidden) !== hidden)
      throw new Error('sourcePrivateDirs must name existing canonical directories inside sourceRoot');
    if (protectedPaths.some(file => inside(file, hidden) || inside(hidden, file)))
      throw new Error('sourcePrivateDirs must not overlap configured mounts, run state or repair evidence');
  }
  return dirs;
}

if (import.meta.main) {
  try {
    const targets = privateTargets(process.argv[2], JSON.parse(process.env.LANE_PRIVATE_DIRS_JSON || '[]'));
    if (targets.length) process.stdout.write(targets.join('\n') + '\n');
  } catch (error) { console.error(error.message); process.exitCode = 2; }
}
