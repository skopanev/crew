# Report consecutive empty landings

Set the optional top-level `repeatNotify` route in the private Lander configuration.
Use the same MCP command, recipient and absolute token file format as the dispatcher selection alerts.

~~~json
{
  "repeatNotify": {
    "mcpCommand": ["/opt/runner/bin/notify"],
    "to": "operations",
    "tokenFile": "/var/lib/runner/notify.key"
  }
}
~~~

The second consecutive confirmed publication with zero landed tasks and the same reason sends one message.
The message includes both run IDs and trees. A different tree does not reset the count.
The counter is separate for each server, workspace, repository and target branch.
A positive result, an unconfirmed publication or a new reason ends the previous sequence.
Candidate selection alone does not count as a run.

The runner stores counters and pending messages under the history folder.
It starts counting when the option is enabled. It retries an unconfirmed message on the next run for that branch.
An alert failure does not change the result or the claim.
