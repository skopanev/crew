// Private storage is relative to one lane checkout. Medulla owns the actual mounts.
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

if (import.meta.main) {
  try {
    const targets = privateTargets(process.argv[2], JSON.parse(process.env.LANE_PRIVATE_DIRS_JSON || '[]'));
    if (targets.length) process.stdout.write(targets.join('\n') + '\n');
  } catch (error) { console.error(error.message); process.exitCode = 2; }
}
