Follow the contract in your session context.
Resolve the landing conflict for ticket {{var:ticket_id}}.
Read the complete handoff and worktree: {{var:RUN_ARTIFACTS}}/gitfix-context.json.
Read {{var:RUN_ARTIFACTS}}/ticket.json. If it includes sourceGap, follow that rule for a missing mandatory Source.
In that case, stop with the SOURCE_GAP signal. Use the specified JSON as its entire message.
Read the target with bash /workspace/lane/bin/target.sh {{var:project_dir}}.
Write {{var:RUN_ARTIFACTS}}/git-fix-report.txt.
