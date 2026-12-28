---
description: "Provide durable top-level Session endpoints, opaque messages, idempotent delivery receipts, and passive inspection for DSH."
kind: "package-bundle"
---

# dsh-session-network

English | [中文](README.zh.md)

## Summary

Provide the transport primitives for communication between independent top-level DSH Sessions. The bundle owns endpoint identity, placement, message framing, idempotency, persistence, and delivery outcome. Application meaning, task state, routing policy, replies, and recovery policy remain with the caller.

The bundle registers four tools.

| Tool | Purpose |
|---|---|
| `session_open` | Reserve and create one durable top-level Session endpoint. It sends no first task and does not choose a model or provider. |
| `session_send` | Send one opaque text body to an exact Session ID with an idempotency key and optional opaque metadata. |
| `session_receipt` | Read a durable receipt and reconcile an unconfirmed delivery from the recipient log. It never sends again. |
| `session_inspect` | Read one exact Session ID and its passive status without activating the Session. |

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Install `dsh-session-network` from GitHub in the DSH Web profile.

```sh
dsh plugin --profile web add github:0xaskr/dsh-session-network
```

DSH adds the package to `dsh.profile.bundles` and loads the `session-network` Host entry from [`cordis.patch.yml`](cordis.patch.yml). To pin a revision, append `#<commit-sha>` to the GitHub source.

The bundle needs `ctx.tools`, `ctx.agents`, `ctx.sessions`, `ctx.sessionController`, `ctx.sessionQuery`, `ctx.workingDirectory`, `ctx.workspaceRegistry`, and `ctx.storageDomain`. It has no configuration fields. A composition must provide DSH Session control, Session query, Workspace, and Storage Domain services. The tools are available to top-level Sessions only.

### Enable message delivery

For `session_send`, enable the built-in `session_send_message` tool in the Web profile's `cordis.patch.yml`.

```yaml
- id: tool-session-control
  disabled: false
```

Run `dsh --profile web --dump-config` to check that `dsh-session-network` appears once as a bundle and `tool-session-control` is enabled.

### Choose the boundary

The network deliberately leaves higher-level behavior to the caller. It has no roles, groups, goals, provider or model selection, fixed `REQUEST` or `RESULT` protocol, workspace title matching, task completion tracking, reply loop, or automatic recovery. A higher-level Agent or plugin can layer those semantics over these primitives.

### Open an endpoint

```json
{
  "request_id": "worker-a",
  "workspace_id": "workspace-123"
}
```

`workspace_id` is an exact Workspace ID. An absolute `cwd` can be supplied instead. Omitting both inherits the caller's current Workspace or directory. The result contains a stable `session_id` and one of these states.

| State | Meaning |
|---|---|
| `reserved` | The address was persisted before Host creation. |
| `ready` | The Host confirmed the Session at that address. |
| `unknown` | The Host outcome was not confirmed. Retry the exact open request to reconcile it. |
| `archived` | The address is archived and was left untouched. |

The same `request_id` with a different placement is rejected. A failed creation never receives a replacement Session ID. Opening an endpoint creates no task and sends no initial message.

### Send an opaque message

```json
{
  "request_id": "worker-a-review-1",
  "session_id": "session-…",
  "kind": "review",
  "correlation_id": "case-7",
  "reply_to": "message-0",
  "message": "The body is application data."
}
```

`kind`, `correlation_id`, and `reply_to` are copied as opaque fields. The body is framed with a versioned `DSH-SESSION-NETWORK` header because the Host message API accepts text. The body remains unchanged after the header, and the plugin does not parse application content.

Each message key is scoped to its sending Session. An exact repeat returns the original receipt and never creates a second delivery. Reusing the key with different content or a different target is rejected. A sender may create at most 60 tracked message records per minute.

### Delivery and failures

| Result | Meaning |
|---|---|
| `accepted` | The recipient inbox accepted the message. This says nothing about execution or reply. |
| `rejected` | The Host confirmed a pre-delivery refusal, such as an archived or subagent-owned target. |
| `unknown` | The Host could not prove whether insertion happened. Query `session_receipt` with the same key. |

Unknown deliveries block further dispatch under that key. An exact repeat can reconcile a late inbox event, but it never sends another copy. Invalid arguments, including a self target, fail before a receipt is created.

### Inspect without waking

`session_inspect` takes one exact `session_id`. It reads the Session log and projections passively, reports the endpoint state when the Session belongs to this network, and does not call the Session controller to activate an Agent. It does not search by title, path fragment, role, or group.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation details — click to expand</summary>

`index.js` registers the four tools and keeps the transport state machine small. `session_open` derives a stable endpoint address from the caller Session and `request_id`, persists the address before Host creation, and validates the returned Session header. `session_send` records a fingerprint before calling the built-in `session_send_message` pipeline, so sender attribution and Host admission remain runtime-owned.

`network-store.js` owns the `session_network` StorageDomain. The `endpoints` table stores endpoint identity and placement. The `messages` table stores the sender, target, opaque metadata, fingerprint, and receipt state. Message bodies stay in the recipient Session event log instead of being duplicated in the network store.

When a send result is uncertain, `session_receipt` scans the recipient's passive history for the authenticated sender and transport envelope. A matching inbox event changes the receipt to `accepted`. No code path sends a second copy for an existing message key.

### Source map

| File | Role |
|---|---|
| [`index.js`](index.js) | Tool definitions, endpoint lifecycle, message dispatch, receipts, and passive inspection. |
| [`network-store.js`](network-store.js) | Durable StorageDomain declaration and single-flight writes. |
| [`ledger.js`](ledger.js) | Shared validation, idempotency hashing, and passive history helpers. |
| [`cordis.patch.yml`](cordis.patch.yml) | Profile patch that inserts the Host plugin entry. |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [DSH Session controller](https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/api/session-controller) — create and resolve ordinary Sessions.
- [DSH Session control tool](https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/session/tool-session-control) — the Host text delivery pipeline used by `session_send`.
- [DSH Session query](https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/session-query) — passive Session observations and event reads.
- [DSH Storage Domain](https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/storage/storage-domain) — durable domain and table contracts.

-----

<a id="model-experience"></a>
## Model Experience

### Tool schema and result

#### What the model sees

The tool schema exposes exact Session IDs, stable request keys, an opaque text body, and optional opaque correlation fields. It does not expose sender identity or permission overrides. Sender identity comes from the calling Agent at runtime.

`session_open` returns the stable endpoint address and lifecycle state. `session_send` returns a receipt with `accepted`, `rejected`, or `unknown`. An accepted receipt does not mean the recipient has run or replied. `session_receipt` is the only reconciliation operation, and it never resends. `session_inspect` returns passive status for one exact ID.

#### Token effect

The four schemas add tool definitions whenever the bundle is visible. Calls append their arguments and compact JSON receipts to the caller's history. The network layer does not add task prompts, role rosters, goals, or reply instructions.

#### KV Cache effect

Changing the bundle's tool set can invalidate a live Session's cached request prefix once. Calls and receipts append to ordinary history and do not rewrite prior messages.

### Delivered message

The recipient receives the Host's ordinary `agent-message` input. The Host sender prefix appears first, followed by the `DSH-SESSION-NETWORK` version header and the caller's body unchanged. The header carries the request key and optional opaque correlation fields. The network does not tell the recipient how to interpret those fields.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Top-level Sessions only** — subagents cannot use this network surface.
- **Exact addresses only** — the network does not search or resolve titles, roles, groups, or path fragments.
- **Text messages only** — messages do not attach files and the tools do not wait for replies.
- **Unknown delivery blocks that key** — callers must inspect the receipt and choose their own higher-level recovery policy. A late inbox event can reconcile the receipt, but the network never resends automatically.
- **Host pipeline dependency** — `session_send` needs the built-in `session_send_message` tool and Session controller in the active composition.
- **Per-sender rate limit** — at most 60 tracked message records are admitted per minute.
- **No application protocol** — reply semantics, task completion, routing, and recovery remain deferred to a higher layer.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Maintainer context — click to expand</summary>

Run the unit and Host checks from the package root.

```bash
npm test
npm run test:host
git diff --check
```

The Host integration fixture disables `sdk-app-startup` and `sdk-jsonrpc-server` because the managed test runner presents child stdin as an already-ending stream. The fixture owns `appExit` and still verifies endpoint and message persistence across a Host restart.

</details>
