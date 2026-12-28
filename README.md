# Session spawner and network tools

Adds Web Host tools for top-level Agents:

- `session_create` creates one independent Session.
- `session_group_create` creates and safely resumes up to twelve role-specific Sessions in one Workspace.
- `session_status` looks up a Workspace, Session, or creation request without waking an Agent.
- `session_send_request` sends one typed, idempotent message to another Session.
- `session_message_status` checks the recipient log after an uncertain send.

Sessions are independent top-level conversations. Each has its own history and optional Goal. A group member receives its role, the group key, a list of reserved peer addresses and its creator's return ID. Some peers may still be starting.

## Select a Workspace

Omit `workspace` to inherit the caller Session's current Workspace. Select an existing Workspace by its exact unique title or ID. An explicit absolute path resolves to an existing Workspace, or registers that existing directory if it is not registered yet. Relative path guesses are rejected. Ambiguous Workspace titles fail before any Session is created. Results include the resolved Workspace title and ID.

## Idempotent Session creation

Version 2 requires `request_id` on `session_create` and `session_group_create`. Choose a stable key for each operation. Keys are scoped to the creating Session, start with an ASCII letter or digit, and allow up to 128 letters, digits, dots, colons, underscores and hyphens.

- The same key with the same Workspace, prompt, title, model and Goal resumes the same Session.
- Different content or Workspace under the same key is rejected; an existing Goal is never silently replaced.
- If prompt admission or Goal persistence is uncertain, the result retains the Session ID and warning; retry the exact request.
- Groups derive one operation per unique role and include a roster in every member's first task. If some roles fail, retry the identical group to resume incomplete roles.
- The optional `provider`, `model` and `reasoning_effort` are validated through DSH, then selected only on that Session. They do not change the profile-wide default.
- Goal results distinguish durable phase from process-local activation; an `active` but `disarmed` Goal needs `/goal resume` after restart.

The Host saves the operation fingerprint and reserved addresses in its `session_spawn` storage domain before creating peers. Keep this domain together with the Session logs across restarts. Use one Web Host per storage root. The record does not duplicate prompt or message bodies. Older untracked work has no operation record, so look it up by its original Session ID.

## Create one Session

| Parameter | Meaning |
|---|---|
| `request_id` | Required stable operation key. Reuse only for an exact retry. |
| `prompt` | Required self-contained first task. |
| `workspace` | Optional exact Workspace title/ID or absolute path. Omit to inherit the caller's Workspace. |
| `title` | Optional title shown in the sidebar. |
| `provider`, `model` | Optional explicit per-Session route; supply both. |
| `reasoning_effort` | Optional reasoning level for the explicit route. |
| `goal` | Optional long-running objective. |
| `max_goal_rounds` | Optional positive cap; requires `goal`. |

The result distinguishes the reserved address (`reservedSessionId`), created Session (`sessionId`), first input receipt (`promptAccepted`) and finished setup (`state=ready`). Check `goalStatus`, `goalActivation` and `goalBlockedReason` independently. A ready Session may still be working. After an interrupted call, use `session_status` with the creation `request_id` to inspect the saved addresses. Use `session_id` for a single known Session or `workspace` to preview a Workspace match. A cold Session reports `not-loaded` in this Host. Another SDK process can still be active.

## Create a role group

`session_group_create` accepts one to twelve unique lowercase roles. Set the default route for this group at the top level. A member can override the route with its own provider and model, and set `title`, `goal` and `max_goal_rounds`.

```json
{
  "request_id": "dsa-bwd-2026-12-16",
  "workspace": "dsa_train/pallas-kernel",
  "members": [
    {"role":"developer","title":"DSA BWD · Kernel 开发","prompt":"Review and implement the approved DSA BWD task.","goal":"Complete implementation and validation.","max_goal_rounds":24},
    {"role":"performance","title":"DSA BWD · 性能分析","prompt":"Analyze bottlenecks without editing production code.","goal":"Report an evidence-based analysis.","max_goal_rounds":12},
    {"role":"correctness","title":"DSA BWD · 正确性验证","prompt":"Validate gradients and edge cases without editing production code.","goal":"Report correctness and coverage gaps.","max_goal_rounds":12}
  ]
}
```

Members start sequentially. The result reports each role and Session ID or its failure. For `partial=true`, check the warnings and retry incomplete setup with the outer group key and full original membership. Member order may change. A changed membership or changed task conflicts before any extra role starts.

## Send a tracked message

Use `session_send_request` only for explicitly authorized handoffs. A message key is unique per sender across recipients. Specify the recipient by `session_id` or use `group_id` (the creator's group request key) with `role`. A shared `task_id` correlates a conversation. `NOTIFY` is the default. Only `REQUEST` and `QUESTION` can set `reply_required=true`.

```json
{
  "request_id": "dsa-bwd-042-review-1",
  "session_id": "session-recipient-id",
  "task_id": "dsa-bwd-042",
  "type": "REQUEST",
  "reply_required": true,
  "message": "Please review the candidate's edge cases and report any mismatch."
}
```

A repeated exact request returns the original `message_id` without sending another copy. Reusing an ID with different content returns a conflict. The tool runs DSH's built-in `session_send_message` through the normal tool execution and policy pipeline; the durable request marker is written with the recipient inbox event so the reader can report type, task and reply requirement.

`session_message_status` accepts the original message `request_id`. `accepted` confirms inbox insertion only. `reply_status` reports the most recent linked response. `rejected` indicates a known pre-delivery refusal. If delivery is `unknown`, the tool checks the recipient's log on a status query or exact retry and withholds a second send. Do not switch keys to retry an uncertain result.

When an authorized request asks for a reply, the recipient can use `session_send_request` with a new message key and the original `in_reply_to`. The reply inherits `task_id`. A request allows one `ACK`, up to twelve `PROGRESS` updates and one terminal `RESULT` or `BLOCKED`. There is a limit of 60 tracked messages per sender per minute. These checks apply to the tracked tools. The official one-off tool keeps its native behavior.

```json
{"request_id":"review-result-1","session_id":"session-original-sender","type":"RESULT","in_reply_to":"dsa-bwd-042-review-1","message":"Review complete. See the attached run ID in the task report."}
```

Busy Agents process messages at their next input step; idle Agents wake automatically. The message does not interrupt active generation or commands. Use one `ACK` only when required, send `RESULT` when done, and never auto-reply to acknowledgements or results.

The built-in `session_send_message` remains available for simple one-off messages without task types or request receipts.

## Limits

- Only top-level Sessions may create peer Sessions; subagents and workflow members are refused.
- New Sessions use the deployment default model unless an explicit per-Session route is provided.
- Approvals belong to the receiving Session.
- After process restart, active Goals may be disarmed and need `/goal resume`.
- SDK Sessions in a separate process can hold the single-writer lock; the Web Session controller cannot activate that Session until the process releases it.
- For an ID whose message result is unknown, automatic retry is disabled; use `session_message_status` to reconcile delivery first.

## Verify after upgrades

Run `npm test` here for the unit suite, then `npm run test:host` with the installed `dsh` on PATH. The integration test uses a temporary SDK Host with the official Session controller, a local model adapter and a fresh store. It restarts that Host to check persisted identities, grouped retries and inbox receipts. Reload a linked installation via Plugin Manager by enabling the existing `include:session-spawn` entry. Check the five tools in the Host tool directory and the official `session_send_message` entry.
