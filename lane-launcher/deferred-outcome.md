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

## Final refusal of a stopped transfer

Only the host coordinator can call `reconcileDeclined` from `refusal-release.mjs`.
This optional interface has no automatic worker fallback or command line.
It releases one stopped claim on an exhausted branch under an existing parent hold.

1. Keep the service lock for the entire call. Use the same engine module that acquired it.
   Pass its release function as `serviceLock`, the private service directory as `serviceRoot`,
   the trusted dispatcher directory as `stateDir` and the canonical `stateFile`.
   Use the service's single writer. Do not start another transfer, worker or cleanup for this launch.
2. Supply a synchronous `readRefusal()` from the trusted service. It must check its own final decision and all admission and return records.
   Reject missing, competing or uncertain evidence. Never derive authorization from lane files alone.
   Return the exact record below. Use `digest` from `tester-receipt.mjs` for JSON and SHA-256 for the raw pointer.
3. Call the interface instead of ordinary transfer retry. The engine reads the launch again.
   A missing request branch is valid only for a refusal with matching launch, claim, prepared merge and current Task branches.
   A refusal never authorizes repair, admission, publication or checkout removal.
4. On error, retain the hold and all evidence. Reconcile a saved request only through this interface.
   After an uncertain response, use the same request ID and both original revisions.
   A free Task alone does not confirm the release.
5. On success, use the saved launch as the result. Do not save an earlier copy over it.
   The engine keeps the original lane result. It records a failed transfer with a confirmed release and no retry.

```js
({
  state: 'declined', admission: 'absent', otherReturn: 'absent',
  id: digest({claim, execution: executionId, nonce}), nonce, branch, commit, tree,
  request: digest(request), decision: digest(decision), artifact: sha(pointerBytes)
})
```

The atomic batch checks the current parent revision with an empty save.
It clears only the Task assignee at the claimed revision. Both the receipt and the readback must agree.
The parent hold, stages, counters, delivery and checkout stay intact.
Run `bun tests/refusal-release.mjs` to check the protocol with a synthetic service and an in-memory transport.
