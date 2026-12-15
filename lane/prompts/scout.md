Read {{var:RUN_ARTIFACTS}}/scout-contract.txt and execute its steps.
Task: {{var:ticket_id}}.
Check exact-path CBM coverage before relying on indexed results. Verify each hit in the current checkout.
Use rg and file reads for coverage gaps, changed files and unknown freshness.
Read its source, workspace, checkout, checks and artifact paths: {{var:RUN_ARTIFACTS}}/scout-context.json.
Read the ticket:
  rtk proxy node /workspace/lane/bin/ticket-input.mjs --read {{var:ticket_id}} --workspace {{var:project_name}}
If the ticket has tasks, inspect every Task contract and its writable roots.
Only when the ticket includes sourceGap, follow that rule for a missing mandatory Source.
In that case, stop with the SOURCE_GAP signal. Use the specified JSON as its entire message.
