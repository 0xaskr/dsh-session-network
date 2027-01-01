---
description: "DSH Session tools and a CLI for opening Sessions, sending messages and searching Session history."
kind: "package-bundle"
---

# dsh-session-network

English | [中文](README.zh.md)

## Summary

Provide two transport primitives for independent top-level DSH Sessions. One creates a durable Session endpoint. The other sends an opaque text message to an exact Session ID. The bundle handles endpoint placement, message framing, idempotency, persistence, and the immediate send outcome. Message interpretation, task orchestration, routing, and replies remain with the caller.

The bundle registers two tools inside DSH. Codex, Claude and other external clients can [use the CLI](#external-cli) to open Sessions, send messages and search Session history.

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

Install `dsh-session-network` in the DSH Web profile. Pin the full Git commit so the Web updater can restore this version if a later update fails. In Bash:

```bash
read -r sha _ < <(git ls-remote --exit-code https://github.com/0xaskr/dsh-session-network.git refs/heads/main)
[[ $sha =~ ^[0-9a-f]{40}$ ]] && dsh plugin --profile web add "github:0xaskr/dsh-session-network#$sha" --save-exact
```

DSH adds the package to `dsh.profile.bundles` and loads the `session-network` Host entry from [`cordis.patch.yml`](cordis.patch.yml).

The bundle needs `ctx.tools`, `ctx.sessionController`, `ctx.sessionQuery`, `ctx.workingDirectory`, `ctx.workspaceRegistry`, and `ctx.storageDomain`. It has no configuration fields. A composition must provide DSH Session control, Session query, Workspace, and Storage Domain services. The tools are available to top-level Sessions only.

<a id="manual-update"></a>
### Manually update a GitHub installation

`github:0xaskr/dsh-session-network` is a moving Git selector, but the profile lockfile records the commit that was installed. Re-running the same `add` command therefore keeps the old commit. Install this checkout's helper once, then resolve and pin the desired branch or release tag explicitly:

```bash
npm install -g .
dsh-session-network-update --profile web --ref main

# Preview the exact commit and spec without changing the profile.
dsh-session-network-update --profile web --ref main --dry-run

# Or update to a release tag that exists in GitHub.
dsh-session-network-update --profile web --ref release-tag
```

The helper resolves the ref with `git ls-remote`, then runs `dsh plugin --profile web add github:0xaskr/dsh-session-network#<40-char-sha> --save-exact`. It does not modify this repository or require `DSH_LOGIN_URL`. For private repositories use a Git credential helper or SSH; HTTP(S) credentials in `--source` are rejected. Restart the Web Host after the command if the running profile does not recompose the changed bundle automatically.

### Update from the Web Plugins page

The installed dependency must pin a full 40-character SHA in the profile manifest. A lockfile alone is not enough. If you installed from an unpinned GitHub source, branch, or tag, [run the manual updater](#manual-update) once to pin it.

Open **Plugins → GitHub updates**. Enter `main`, a release tag, or a full commit SHA, then choose **Check for update**. The tab reads the commit and `package.json` directly from GitHub and hands the pinned `github:0xaskr/dsh-session-network#<40-char-sha>` spec to DSH's native update dialog; it does not use npm or execute an installer in the browser. The target `package.json` version must be newer than the installed version.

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
  "title": "Message test · A",
  "workspace_id": "workspace-123"
}
```

`title` sets the sidebar name and defaults to `request_id` when blank or omitted. The result includes the title DSH accepted. Retries preserve manual renames. If naming fails, the result keeps the Session ID and includes a `warning`; retry with the same key to finish naming it.

Supply either an exact `workspace_id` or an absolute `cwd`. Omit both to inherit the caller's current Workspace or directory. Both tools treat empty or whitespace-only optional fields as omitted, including on retries. The result contains a stable `session_id` and one of these states.

| State | Meaning |
|---|---|
| `reserved` | The address was persisted before Host creation. |
| `ready` | The Host confirmed the Session at that address. |
| `unknown` | The Host outcome was not confirmed. Retry the exact open request to reconcile it. |
| `archived` | The address is archived and was left untouched. |
| `unavailable` | A previously confirmed Session can no longer be found. The address is not recreated. Use a new `request_id` for a new endpoint. |

The same `request_id` with a different placement is rejected. A symlink and its target count as the same directory, even outside a Workspace. A failed creation never receives a replacement Session ID. Opening an endpoint creates no task and sends no initial message.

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

Each message key is scoped to its sending Session. An exact repeat returns the original result and never creates a second delivery. Reusing the key with different content or a different target is rejected. A sender may create at most 60 tracked message records per minute.

### Delivery and failures

| Result | Meaning |
|---|---|
| `accepted` | The recipient inbox accepted the message. This says nothing about execution or reply. |
| `rejected` | The Host refused delivery before inbox insertion, for example because the target is archived, subagent-owned, or held by another writer (`session/writer-held`). |
| `unknown` | The delivery or its result could not be confirmed. Retry returns this durable result without sending a second copy. |

An exact repeat returns the original result and never sends another copy. Invalid arguments, including a self target, fail before a message record is created.

<a id="external-cli"></a>
## CLI for external agents

Codex, Claude and scripts can use `dsh-session-network` with a running DSH Web Host. The CLI uses the built-in Web API and sidebar search index. It works without installing the Host bundle or enabling extra tools. Tested with Node.js 24 and DSH `0.4.0-rc.1`.

### Connect

From the repository root, run `npm install -g .` or use `node /path/to/dsh-session-network/cli.js` in place of the command. Start `dsh --profile web --no-open` or use an existing Host. In Bash, paste the full login URL printed after `dsh web:` at the hidden prompt.

```bash
read -rsp 'DSH Web URL > ' DSH_LOGIN_URL
printf '\n'
export DSH_LOGIN_URL
```

**Give this environment variable only to trusted clients.** The default login URL contains an owner token. Keep it out of prompts, logs and shell history. Refresh it when the Host restarts and run `unset DSH_LOGIN_URL` when finished.

### Open, send and search

```bash
# Open a blank Session in this directory and capture its ID with jq.
sid=$(dsh-session-network open --cwd "$PWD" --title 'Diff review' | jq -er .session_id)
dsh-session-network send "$sid" 'Review the current diff.' --from Codex
printf '%s\n' 'Summarize the test results.' | dsh-session-network send "$sid" --mode queue
dsh-session-network search 'test results'
```

Each command writes one JSON object to stdout. Errors go to stderr and exit nonzero. Run `dsh-session-network --help` for options.

| Command | Behavior |
|---|---|
| `open` | Create a new blank Session in the current directory or specify `--cwd PATH` or `--workspace-id ID`. Use `--title TITLE` to override the default `Session` plus the last eight characters of the ID. Save the returned `session_id`. |
| `send SESSION_ID [MESSAGE]` | Use an existing ID from `open`, `search` or the plugin's `session_open`. Omit the message to read stdin. The default `steer` inserts at the next input boundary. `--mode queue` waits for the next turn. Both wake an idle Session. |
| `search QUERY` | Search across workspaces visible in the Web sidebar. The default excludes archived Sessions. Use `--archived include` or `--archived only` to change the scope and `--expanded` for a larger result window. |

Web prompts are recorded as `user` input. `--from Codex` adds the text label `[From: Codex]` without authenticating the sender. A send returns `request_id` and `accepted` as soon as the Host accepts the prompt. It does not wait for a reply. Each send generates a new ID. Use `--request-id ID` for an identical retry in the same Session. DSH ignores changes to the text under an already accepted ID.

Search returns `items` with `session_id`, optional `title`, matched `field` and `snippet`. Check `has_more` for more matches and `complete` for index coverage. When `complete` is false, an empty result is inconclusive.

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
| [`cli.js`](cli.js) | External `open`, `send` and `search` commands. |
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

The CLI test starts a separate Web Host on a random loopback port with a temporary home and model providers disabled.

</details>
