# Host preparation

Run `bun run host:check CONFIG.json` from Crew. Use a synthetic configuration:

```json
{
  "laneRuntime": "host",
  "host": {
    "medulla": "/absolute/path/to/medulla",
    "nofile": 4096,
    "timeoutSeconds": 30
  }
}
```

Set `nofile` from operator policy. The value above is an example, not a required limit.
An optional absolute `host.checkRoot` selects the parent of the fresh scratch directory.
The check uses the installed Medulla with real host paths. It changes no host service limits.
The child shell sets both soft and hard file limits. Runtimes cannot raise the soft limit above that hard limit.
Each check gets its own working directory, HOME, temporary directory and harness homes.
Only PATH, locale and timezone enter from the caller environment. Credentials and connectors do not enter.

The workflow has one shell node. It reads no Tasks, credentials, repositories or local MCP servers.
It writes one synthetic file and verifies the child process file limit and native outcome.
The scratch directory keeps the journal, log and receipt for review. The command deletes no existing files.

`HOST_PREPARED` proves this shell check only. It never means production readiness or filesystem isolation.
No CPU, memory, process, Docker API or local MCP access boundary is claimed.
Normal Dolber refuses `laneRuntime: host` before credential reads or claims until these boundaries are implemented and verified.
Omitting `laneRuntime`, or setting it to `docker`, preserves existing behavior.
`dockerEngine` still selects Docker-in-Docker. Its meaning does not change.
Host configuration rejects Docker resource settings and private directory mounts instead of ignoring them.

No production pin, existing workflow, frozen packet or Tester protocol changes in this preparation contract.
