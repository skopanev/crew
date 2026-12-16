# Deferred host outcome

The optional `deferredOutcome` configuration adds a host confirmation path before ordinary Task completion.
Without this configuration or its request artifact, the existing `finishTask` path remains unchanged.

```json
{
  "deferredOutcome": {
    "module": "queue/host-adapter.mjs",
    "artifact": "transfer-request.json"
  }
}
```

The module must reside inside the pinned workflow source root. The request artifact must reside inside the current lane run.
The engine waits for lane writer cleanup before it invokes the adapter. The adapter runs on the trusted host.
The module exports `handoffOutcome({run, stateFile, result, artifact})`.

The adapter must verify the durable transfer with its service before it returns `state: "confirmed"`.
It returns every claimed Task address in `tasks` and a durable receipt identity in `receipt`.
The engine checks package membership and records `HANDED_OFF`. It does not record `DONE`, a pending Git delivery, or Task completion.
No `landing.txt` is required or synthesized.

Return `state: "none"` only when no transfer occurred and the ordinary outcome remains safe.
Any other state or adapter failure records `HANDOFF_PENDING`. The engine retains the claim for reconciliation.
Automatic terminal release does not race a pending transfer. An operator must resolve that retained state through the adapter.

The request artifact delays checkout removal. The adapter can read the checkout before it confirms the transfer.
The engine saves the receipt before it removes an eligible checkout. It checks the directory identity, HEAD, worktree status and writers again.
Pending transfers keep the checkout. The adapter must preserve its own copy before it confirms the transfer.

For native runs, the engine records `deferred-cleanup.json` before it calls the adapter.
Only a successful original workflow with a clean, owned checkout and stopped writers can create this receipt.
A pending retry uses the original workflow result and accepts only an identical existing receipt.
After confirmation, the existing cleanup checks the receipt, ownership, HEAD, worktree status and writers again.
The adapter confirms a durable copy of this exact source before the engine removes its checkout.
A failed workflow, changed checkout or unconfirmed transfer keeps the checkout.
Native profiles are removed after the process stops. Scratch follows the configured run retention policy.

The adapter remains responsible for authorization, idempotent transfer and service-specific result handling.
The engine does not infer a transfer from an untrusted lane assertion alone.
