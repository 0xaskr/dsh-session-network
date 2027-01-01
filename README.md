---
description: "DSH Session tools and a CLI for opening Sessions, sending messages, reading replies and searching Session history."
kind: "package-bundle"
---

# dsh-session-network

English | [中文](README.zh.md)

## Summary

Provide two transport primitives for independent top-level DSH Sessions. One creates a durable Session endpoint. The other sends an opaque text message to an exact Session ID. The bundle handles endpoint placement, message framing, idempotency, persistence, and the immediate send outcome. Message interpretation, task orchestration, routing, and replies remain with the caller.

**Using Codex, Claude or a script?** Go to the [external CLI guide](#external-cli). Use `open` → `send` → `read` for a new conversation, or `search` to find an existing Session ID.

The DSH plugin and the external CLI work independently. The plugin registers two tools:

| Tool | Purpose |
|---|---|
| `session_open` | Reserve and create one durable top-level Session endpoint. It sends no first task and does not choose a model or provider. |
| `session_send` | Send one opaque text body to an exact Session ID with an idempotency key and optional opaque metadata. |

## Table of Contents

- [Use this package](#use-this-package)
- [Manually update a GitHub installation](#manual-update)
- [CLI for external agents](#external-cli)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Tested with DSH `0.4.0-rc.1` on Node.js 24. The default Web profile disables `tool-session-control`. To use `session_send`, [enable message delivery](#enable-delivery) after installation. External CLI users can skip this section.

Install `dsh-session-network` in the DSH Web profile. Pin the full commit SHA so you can reinstall the same version later. In Bash:

```bash
read -r sha _ < <(git ls-remote --exit-code https://github.com/0xaskr/dsh-session-network.git refs/heads/main)
[[ $sha =~ ^[0-9a-f]{40}$ ]] && dsh plugin --profile web add "github:0xaskr/dsh-session-network#$sha" --save-exact
```

DSH adds the package to `dsh.profile.bundles` and loads the `session-network` Host entry from [`cordis.patch.yml`](cordis.patch.yml).

The bundle needs `ctx.tools`, `ctx.sessionController`, `ctx.sessionQuery`, `ctx.workingDirectory`, `ctx.workspaceRegistry`, and `ctx.storageDomain`. It has no configuration fields. A composition must provide DSH Session control, Session query, Workspace, and Storage Domain services. The tools are available to top-level Sessions only.

<a id="enable-delivery"></a>
### Enable message delivery

For `session_send`, enable the built-in `session_send_message` tool in the Web profile's `cordis.patch.yml`.

```yaml
- id: tool-session-control
  disabled: false
```

Run `dsh --profile web --dump-config` to check that `dsh-session-network` appears once as a bundle and `tool-session-control` is enabled.

<a id="manual-update"></a>
### Manually update a GitHub installation

`github:0xaskr/dsh-session-network` is a moving Git selector, but the profile lockfile records the commit that was installed. Re-running the same `add` command therefore keeps the old commit. Install this checkout's helper once, then resolve and pin the desired branch or release tag explicitly:

```bash
npm install -g .

# Preview the commit before updating the Web profile.
dsh-session-network-update --profile web --ref main --dry-run
dsh-session-network-update --profile web --ref main
```

The helper resolves a branch or tag with `git ls-remote` and pins the full commit SHA with `dsh plugin --profile web add … --save-exact`. To install exactly what you previewed, replace `main` in the second command with the returned `commit`. An explicit `--ref` takes precedence over `#ref` in `--source`. If neither is set, the helper uses `main`. Specify each option only once.

The helper does not modify this repository or require `DSH_LOGIN_URL`. Use a Git credential helper or SSH for private repositories. Even in a dry run, `--source` rejects embedded HTTP(S) credentials, SSH passwords and query parameters. Restart the Web Host if it does not reload the updated bundle automatically.

### Choose the boundary

The network deliberately leaves higher-level behavior to the caller. It has no roles, groups, goals, provider or model selection, fixed `REQUEST` or `RESULT` protocol, workspace title matching, task completion tracking, reply loop, or automatic recovery. A higher-level Agent or plugin can layer those semantics over these primitives.

### Open an endpoint

```json
{
  "request_id": "worker-a",
  "title": "Message test · A",
  "workspace_id": "workspace-123"
}
```

`title` sets the sidebar name and defaults to `request_id` when blank or omitted. The result includes the title DSH accepted. Retries preserve manual renames. If naming fails, the result keeps the Session ID and includes a `warning`; retry with the same key to finish naming it.

Supply either an exact `workspace_id` or an absolute `cwd`. Omit both to inherit the caller's current Workspace or directory. Both tools treat empty or whitespace-only optional fields as omitted, including on retries. The result contains a stable `session_id` and one of these states.

| State | Meaning |
|---|---|
| `ready` | The Host confirmed the Session at that address. |
| `unknown` | The Host outcome was not confirmed. Retry the exact open request to reconcile it. |
| `archived` | The address is archived and was left untouched. |
| `unavailable` | A previously confirmed Session can no longer be found. The address is not recreated. Use a new `request_id` for a new endpoint. |

If DSH creates the Session but reports a failed Workspace attachment, retry the same request. The plugin can attach the original Session if it is still unassigned and the original Workspace and directory match. It does not undo a later manual move or detachment.

The same `request_id` with a different placement is rejected. A symlink and its target count as the same directory, even outside a Workspace. A failed creation never receives a replacement Session ID. Opening an endpoint creates no task and sends no initial message.

### Send an opaque message

Replace `session-example` with the `session_id` returned by `session_open`.

```json
{
  "request_id": "worker-a-review-1",
  "session_id": "session-example",
  "kind": "review",
  "correlation_id": "case-7",
  "reply_to": "message-0",
  "message": "The body is application data."
}
```

`kind`, `correlation_id`, and `reply_to` are copied as opaque fields. The body is framed with a versioned `DSH-SESSION-NETWORK` header because the Host message API accepts text. The body remains unchanged after the header, and the plugin does not parse application content.

Each `request_id` is scoped to its sending Session. Reuse it only with the original target, metadata and body. Changing a recorded request raises `SESSION_NETWORK_IDEMPOTENCY_CONFLICT`. Use a new key for a new message.

### Delivery and failures

| Result | Meaning |
|---|---|
| `accepted` | The recipient inbox accepted the message. This says nothing about execution or reply. |
| `rejected` | No message was delivered. Check `code` and `retryable` before retrying. |
| `unknown` | The delivery or its result could not be confirmed. Retry returns this durable result without sending a second copy. |

Retry a rejection with the same input only when `retryable: true`:

- `UNKNOWN_TOOL`: make `session_send_message` available to the caller. Check [message delivery](#enable-delivery) and Session permissions. An exact retry also works for older records with this code.
- `SESSION_NETWORK_RATE_LIMIT`: wait for capacity in the rolling 60-second window (60 tracked messages per sender). A rate-limited attempt does not reserve the key.

Other recorded results are final for that key. Repeating the request returns the stored outcome without sending again. This includes archived targets, subagent-owned targets and `session/writer-held`. Invalid arguments fail before a record is created.

<a id="external-cli"></a>
## CLI for external agents

The CLI talks directly to a running DSH Web Host. The Host does not need this bundle or extra model tools. Tested with Node.js 24 and DSH `0.4.0-rc.1`. All four commands below are included in v1.0.0.

### Connect once per client environment

From the repository root, run `npm install -g .` and check `dsh-session-network --help` for the four commands below. To run without installing, replace `dsh-session-network` with `node /absolute/path/to/dsh-session-network/cli.js`.

Use the existing Host or start one with `dsh --profile web --no-open`. Set `DSH_LOGIN_URL` in the environment of the process running the CLI. Use the **full login URL** printed after `dsh web:`, including `?token=…`. A browser address without the token will not work. In Bash, enter it at this hidden prompt:

```bash
read -rsp 'DSH Web URL > ' DSH_LOGIN_URL
printf '\n'
export DSH_LOGIN_URL
```

The default URL grants owner access. Pass it only to trusted clients through their environment. Keep it out of prompts, command arguments, logs and shell history. Refresh it after a Host restart and run `unset DSH_LOGIN_URL` when finished.

### Send a prompt and read the reply

This Bash script uses `jq` and a Host with a configured model. Run it in a directory the Host can access. It saves the cursor **before** sending so earlier replies cannot be mistaken for new ones.

```bash
set -euo pipefail
sid=$(dsh-session-network open --cwd "$PWD" --title 'CLI ping' | jq -er '.session_id')
cursor=$(dsh-session-network read "$sid" | jq -er '.cursor')
printf '%s' 'Reply only with PONG.' | dsh-session-network send "$sid" --from Codex --request-id ping-1
page=$(dsh-session-network read "$sid" --after "$cursor" --wait-ms 30000)
jq '{session_id, reason, cursor, has_more, replies: [.messages[] | select(.role == "assistant") | .text]}' <<<"$page"
```

`send` returns `{"request_id":"ping-1","accepted":true}` when the Host accepts the input. The reply comes from `read`. Here is an example of the **raw** page before the `jq` filter:

```json
{
  "session_id": "session-example",
  "cursor": 18,
  "reason": "idle",
  "messages": [
    {"seq": 9, "role": "user", "text": "[From: Codex] Reply only with PONG.", "request_id": "ping-1"},
    {"seq": 15, "role": "assistant", "text": "PONG"}
  ],
  "has_more": false
}
```

### Command reference

```text
dsh-session-network open [--cwd PATH | --workspace-id ID] [--title TITLE]
dsh-session-network send SESSION_ID [MESSAGE] [--mode steer|queue] [--from LABEL] [--request-id ID]
dsh-session-network read SESSION_ID [--limit N] [--before SEQ] [--after SEQ] [--wait-ms MS]
dsh-session-network search QUERY [--expanded] [--archived exclude|include|only]
```

Pass arguments as an array when spawning a subprocess. Check the exit code before parsing stdout: each successful operation returns one JSON object; errors go to stderr with a nonzero exit code. Specify each option at most once.

| Command | When to use it | Result and retry behavior |
|---|---|---|
| `open` | Create a blank Session in the current directory, a directory on the Host or an exact Workspace ID. The default title is `Session` plus the last eight ID characters. | Save `session_id`. Each call creates a new Session. A `warning` instead of `title` means naming failed; keep the ID. |
| `send` | Send to an exact ID. Omit `MESSAGE` to read stdin. `steer` (default) inserts at the next input boundary; `queue` waits for the next turn. Both wake an idle Session. | `accepted` confirms admission only. Reuse the same `--request-id` only for an identical retry in the same Session. DSH ignores changed text under an accepted ID. |
| `read` | You know the ID and want the actual messages, even if you cannot predict the reply. Reading does not wake the Session. | `messages` contains chronological text. Web inputs can include `request_id`; peer messages can include `sender_session_id`. Tool traffic, reasoning, attachments and system context are omitted. |
| `search` | You know a keyword or title but need the ID. For example, run `dsh-session-network search 'CLI ping'` and verify the match before sending. | `items` contains `session_id`, optional `title`, `field` and `snippet`. Use the ID with `read` for the conversation. `--expanded` widens the result window. Archived Sessions are excluded by default. If `complete` is false, an empty result is inconclusive. |

The CLI records prompts as `user` input. `--from Codex` adds a text prefix, not authenticated identity. The CLI generates a new request ID if omitted. For recoverable sends, choose and save an ID before sending. IDs and sender labels must match `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`.

### Waiting, paging and retries

- `read` returns immediately unless you set `--wait-ms` (1–120000). Only a waiting read returns `reason`: `idle`, `input-required` or `timeout`. Check `messages` even when idle. A prompt ID identifies the input, not a specific assistant reply. For unambiguous tests, use a dedicated Session and send one prompt at a time.
- On `timeout`, process the messages already returned and **read again** from the saved cursor. Do not resend the prompt. On `input-required`, check the Session for the pending question or approval. Waiting does not cancel the turn.
- `--limit` is the Host message budget before filtering (default 50, range 1–200). Even an empty page can have `has_more: true`. Fetch older pages with `--before NEXT_BEFORE` using `next_before` and the original `--after`, without `--wait-ms`. Both sequence bounds are exclusive. Prepend each older page until `has_more` is false.
- Save the **first page's** `cursor` per Session for the next `--after`. If the cursor is `-1`, omit `--after`. The CLI uses Web access; it does not require the separate local `dsh-session-reader` skill.

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation details — click to expand</summary>

`index.js` registers the two tools and keeps the transport state machine small. `session_open` derives a stable endpoint address from the caller Session and `request_id`, persists the address before Host creation, and validates the returned Session header. `session_send` records a fingerprint before calling the built-in `session_send_message` pipeline, so sender attribution and Host admission remain runtime-owned.

`network-store.js` owns the `session_network` StorageDomain. The `endpoints` table stores endpoint identity and placement. The `messages` table stores the sender, target, opaque metadata, fingerprint, and send result. Message bodies stay in the recipient Session event log instead of being duplicated in the network store.

### Source map

| File | Role |
|---|---|
| [`index.js`](index.js) | Tool definitions, endpoint lifecycle, and message dispatch. |
| [`cli.js`](cli.js) | External `open`, `send`, `read` and `search` commands. |
| [`update.js`](update.js) | Resolve a Git ref and pin a profile installation to its commit. |
| [`web-client.js`](web-client.js) | DSH Web authentication, RPC requests and streamed search. |
| [`network-store.js`](network-store.js) | Durable StorageDomain declaration and single-flight writes. |
| [`ledger.js`](ledger.js) | Shared validation, idempotency hashing, and passive observation helpers. |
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

`session_open` returns the stable endpoint address and lifecycle state. `session_send` returns `accepted`, `rejected`, or `unknown`. An accepted result does not mean the recipient has run or replied; an unknown result is durable and will not be redelivered on retry.

#### Token effect

The two schemas add tool definitions whenever the bundle is visible. Calls append their arguments and compact JSON results to the caller's history. The network layer does not add task prompts, role rosters, goals, or reply instructions.

#### KV Cache effect

Changing the bundle's tool set can invalidate a live Session's cached request prefix once. Calls and results append to ordinary history and do not rewrite prior messages.

### Delivered message

The recipient receives the Host's ordinary `agent-message` input. The Host sender prefix appears first, followed by the `DSH-SESSION-NETWORK` version header and the caller's body unchanged. The header carries the request key and optional opaque correlation fields. The network does not tell the recipient how to interpret those fields.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Top-level Sessions only** — subagents cannot use this network surface.
- **Exact addresses only** — the model tools require exact Session IDs. External clients can use the CLI's `search` command to find IDs.
- **Text messages only** — messages do not attach files and the tools do not wait for replies.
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
npm run test:web
git diff --check
```

The Host integration fixture disables `sdk-app-startup` and `sdk-jsonrpc-server` because the managed test runner presents child stdin as an already-ending stream. The fixture owns `appExit` and still verifies endpoint and message persistence across a Host restart.

The CLI test starts a separate Web Host on a random loopback port with a temporary home and a local model fixture. No external model credentials are used.

</details>
