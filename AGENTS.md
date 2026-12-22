# Public source rules

1. Publish only generic engine code and synthetic examples.
2. Keep project, customer, company, person, host and workspace identities outside this repository.
3. Keep operator configuration and incident reports in their private repositories.
4. Create synthetic fixtures. Do not copy real logs, Task IDs, source paths or source commit hashes.
5. Use a public Git identity with a GitHub noreply email. Never publish a local hostname in Git metadata.
6. Run `node scripts/public-check.mjs --tree HEAD` before a push.
7. Keep private scan terms in the Git-local `privacy-terms` file. Never add that file to a source tree.
8. Use the tracked `.githooks/pre-push` hook. Install it with `git config core.hooksPath .githooks`.
9. Preserve uncommitted operator work. Obtain direct owner approval before rewriting published history or deleting remote references.

## Codebase Memory

1. Before you change the engine or its operator code, use the codebase-memory MCP.
2. Use `list_projects` to select the matching root. Start with a scoped `search_graph` or `search_code` query.
3. Check `SIMILAR_TO` before you add a function or a module. Report which code you reuse.
4. Check index coverage and verify each result in the current worktree. Report missing indexes.
5. Do not start a watcher or index a worktree.
