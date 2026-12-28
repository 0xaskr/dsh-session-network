# DSH Session Network

`@local/session-network` is the small transport layer for communication between independent top-level DSH Sessions. It gives higher-level agents a durable address, an opaque message envelope, and a delivery receipt. Message meaning, task state, routing policy, replies, and recovery policy stay with the caller.

The plugin exposes four tools.

| Tool | Purpose |
|---|---|
| `session_open` | Reserve and create one durable top-level Session endpoint. It sends no first task and does not choose a model or provider. |
| `session_send` | Send one opaque text body to an exact Session ID with an idempotency key and optional opaque metadata. |
| `session_receipt` | Read a durable receipt and reconcile an unconfirmed delivery from the recipient log. It never sends again. |
| `session_inspect` | Read one exact Session ID and its passive status without activating the Session. |

## Boundary

The network owns endpoint identity, placement, message framing, idempotency, persistence, and delivery outcome. It does not own roles, groups, goals, provider or model selection, fixed message types, task completion, reply loops, workspace title matching, or automatic recovery. Those semantics can be layered on top by an Agent or another plugin.

All four tools require a top-level Session. `session_open` accepts an exact `workspace_id` or an absolute `cwd`. When both are omitted, it inherits the caller's current Workspace or directory. Workspace IDs are resolved exactly and paths are never guessed.

## Opening an endpoint

```json
{
  "request_id": "worker-a",
  "workspace_id": "workspace-123"
}
```

The result contains a stable `session_id`, placement, and one of these states.

- `reserved` means the address has been persisted before Host creation.
- `ready` means the Host confirmed the Session at that address.
- `unknown` means the Host outcome was not confirmed. Retry the exact open request to reconcile it.
- `archived` means the address is archived and was left untouched.

Reusing the same `request_id` with a different placement is rejected. A failed creation never receives a replacement Session ID.

## Sending a message

```json
{
  "request_id": "worker-a-review-1",
  "session_id": "session-…",
  "kind": "review",
  "correlation_id": "case-7",
  "message": "The body is application data."
}
```

`kind`, `correlation_id`, and `reply_to` are copied as opaque fields. The body is framed with a versioned `DSH-SESSION-NETWORK` header so the recipient can identify the transport record. The plugin does not parse or validate application content.

Each message key is scoped to its sending Session. An exact repeat returns the original receipt and never creates a second delivery. Reusing the key with different content or a different target is rejected. A sender may create at most 60 tracked message records per minute.

The receipt has one of three outcomes.

- `accepted` confirms insertion into the recipient inbox. It does not mean that the recipient has run or replied.
- `rejected` confirms a known pre-delivery refusal from the Host, such as an archived or subagent-owned target. Invalid arguments, including a self target, fail before a receipt is created.
- `unknown` means the Host could not prove whether insertion happened. Call `session_receipt` with the same key. The network never retries an unknown delivery automatically.

## Storage and lifecycle

The plugin owns one `session_network` StorageDomain with `endpoints` and `messages` tables. Endpoint records retain the stable address and placement. Message records retain the sender, target, opaque metadata, fingerprint, and receipt state, while the body remains in the Session event log.

The implementation uses the built-in `session_send_message` pipeline for admission and sender attribution. It does not bypass Session permissions or wake a Session during `session_inspect`. A self target is refused, subagent-owned targets are refused by the Host tool, and a target that is archived is not recreated.

## Local development

```bash
npm test
npm run test:host
git diff --check
```

The host test starts a temporary DSH SDK Host, persists an endpoint and message, restarts the Host, and verifies exact retries and receipts from the durable store.
