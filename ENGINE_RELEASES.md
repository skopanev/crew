# Engine releases

Release tags identify immutable source snapshots.
Project configuration and role code stay in their own repositories.
Use the tag metadata for its source revision and release notes.
Historical deployment records stay outside this public repository.

## Prepare a detached runtime

1. Create a detached worktree for the published tag or the approved commit.
2. Set `REVISION` to the expected tag or full commit ID.
3. Run this block in the new worktree before you give its path to a panel.

```sh
(
  set -eu
  expected=$(git rev-parse --verify --end-of-options "${REVISION:?Set REVISION}^{commit}")
  test "$(git rev-parse HEAD)" = "$expected"
  test "$(git rev-parse --abbrev-ref HEAD)" = HEAD
  changes=$(git status --porcelain --untracked-files=all)
  test -z "$changes"
  test ! -L node_modules
  bun run deps
  bun run - <<'JS'
import fs from 'node:fs';
import path from 'node:path';
const root = fs.realpathSync('.') + path.sep + 'node_modules';
if (!fs.lstatSync(root).isDirectory()) throw Error('Expected a local node_modules directory');
const manifest = JSON.parse(fs.readFileSync('package.json', 'utf8'));
for (const name of Object.keys(manifest.dependencies)) {
  const file = fs.realpathSync(Bun.resolveSync(name, process.cwd()));
  if (!file.startsWith(root + path.sep)) throw Error('Dependency outside this runtime: ' + name);
  await import(name);
}
JS
  test "$(git rev-parse HEAD)" = "$expected"
  changes=$(git status --porcelain --untracked-files=all)
  test -z "$changes"
  printf 'Ready %s %s\n' "$expected" "$(pwd -P)"
)
```

4. If the block fails, stop the installation. Keep the current runtime active.
5. Record the verified revision and path in operator configuration when you switch versions.

Git excludes `node_modules` from the worktree status. A clean worktree can lack dependencies.
Run `bun run deps` in each new worktree. Never copy or link another runtime's dependencies.
