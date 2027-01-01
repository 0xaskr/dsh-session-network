# dsh-session-network

[English](README.md) | 中文

## 概述

为相互独立的顶层 DSH 会话提供两个基础工具。一个创建持久化会话端点，另一个向确切的 Session ID 发送不透明文本消息。配置包负责端点位置、消息封装、幂等、持久化和即时投递结果。消息如何解释、任务如何编排、如何路由和回复由调用方负责。

**从 Codex、Claude 或脚本接入？** 请直接看[外部 CLI 接入指南](#external-cli)。新建会话用 `open` → `send` → `read`；要找已有会话的 ID，用 `search`。

DSH 插件和外部 CLI 可独立使用。插件在 DSH 内注册两个工具：

| 工具 | 用途 |
|---|---|
| `session_open` | 预留并创建一个持久化的顶层会话端点。不发送首个任务，也不选择模型或 provider。 |
| `session_send` | 按确切 Session ID 发送一条不透明文本消息，支持幂等键和可选不透明元数据。 |

## 目录

- [使用此包](#use-this-package)
- [手动更新 GitHub 安装](#manual-update)
- [外部 Agent 使用 CLI](#external-cli)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与暂缓工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用此包

已在 Node.js 24 和 DSH `0.4.0-rc.1` 上验证。Web 配置默认关闭 `tool-session-control`。要使用 `session_send`，请在安装后[启用消息投递](#enable-delivery)。只用外部 CLI 时可跳过本节。

从 GitHub 将 `dsh-session-network` 安装到 DSH Web 配置中。安装时固定完整提交 SHA，方便日后重装同一版本。在 Bash 中执行：

```bash
read -r sha _ < <(git ls-remote --exit-code https://github.com/0xaskr/dsh-session-network.git refs/heads/main)
[[ $sha =~ ^[0-9a-f]{40}$ ]] && dsh plugin --profile web add "github:0xaskr/dsh-session-network#$sha" --save-exact
```

DSH 会把包名加入 `dsh.profile.bundles`，并通过包内的 [`cordis.patch.yml`](cordis.patch.yml) 加载 `session-network` Host 条目。

该配置包需要 `ctx.tools`、`ctx.sessionController`、`ctx.sessionQuery`、`ctx.workingDirectory`、`ctx.workspaceRegistry` 和 `ctx.storageDomain`。它没有配置字段。组合必须提供 DSH Session 控制、Session 查询、Workspace 和 Storage Domain 服务。工具只允许顶层 Session 使用。

<a id="enable-delivery"></a>
### 启用消息投递

使用 `session_send` 前，在 Web 配置的 `cordis.patch.yml` 中启用内置工具 `session_send_message`。

```yaml
- id: tool-session-control
  disabled: false
```

运行 `dsh --profile web --dump-config`，确认 `dsh-session-network` 只加载一次，且 `tool-session-control` 已启用。

<a id="manual-update"></a>
### 手动更新 GitHub 安装

`github:0xaskr/dsh-session-network` 是可移动的 Git 选择器，但 profile 的 lockfile 会记录实际安装的提交。重复执行相同的 `add` 命令通常仍会保留旧提交。先从当前 checkout 安装一次更新助手，再显式解析并固定分支或 release tag：

```bash
npm install -g .

# 先预览提交，再更新 Web 配置。
dsh-session-network-update --profile web --ref main --dry-run
dsh-session-network-update --profile web --ref main
```

更新助手用 `git ls-remote` 解析分支或标签，再通过 `dsh plugin --profile web add … --save-exact` 固定完整提交 SHA。若要安装预览时的确切版本，请将第二条更新命令中的 `main` 换成预览返回的 `commit`。显式指定的 `--ref` 优先于 `--source` 中的 `#ref`，两者均省略时使用 `main`。每个选项只传一次。

更新助手不修改本仓库，也不需要 `DSH_LOGIN_URL`。访问私有仓库请使用 Git 凭据助手或 SSH。`--source` 不接受内嵌的 HTTP(S) 凭据、SSH 密码或查询参数，`--dry-run` 同样会检查。如果 Web Host 没有自动重新加载插件，请在更新完成后重启 Web Host。

### 边界选择

网络层有意把高层行为留给调用方。它不提供角色、角色组、Goal、provider 或 model 选择、固定的 `REQUEST` 或 `RESULT` 协议、Workspace 标题匹配、任务完成追踪、回复循环或自动恢复。Agent 或其他插件可以在这些原语之上叠加自己的语义。

### 打开端点

```json
{
  "request_id": "worker-a",
  "title": "消息互测 · A",
  "workspace_id": "workspace-123"
}
```

`title` 是侧栏显示的会话名，省略或留空时使用 `request_id`。返回值包含 DSH 实际接受的标题。重复打开同一端点会保留你手动修改的名称。如果命名失败，返回值仍包含会话 ID 和 `warning`，用原请求键重试即可补设标题。

传入确切的 `workspace_id` 或绝对路径 `cwd`，二选一。两者都省略时继承调用方当前 Workspace 或目录。两个工具均将空字符串或纯空白的可选字段视为省略，重试时也一样。结果会返回稳定的 `session_id` 和以下状态之一。

| 状态 | 含义 |
|---|---|
| `ready` | Host 已确认该地址对应的 Session。 |
| `unknown` | Host 结果没有得到确认。使用完全相同的 open 请求重试以核实状态。 |
| `archived` | 地址已经归档，插件没有改动它。 |
| `unavailable` | 已确认过的 Session 不再存在，原地址不会重建。需要新端点时请使用新的 `request_id`。 |

若 DSH 已创建会话，但明确报告工作区挂接失败，可用原请求重试。插件仅在会话尚未归属其他工作区、原工作区和目录仍匹配时补挂接，不会撤销日后的手动移动或解除关联。

同一个 `request_id` 配合不同位置会被拒绝。符号链接和它指向的目录视为同一位置，即使目录未登记为 Workspace。创建失败不会换发新的 Session ID。打开端点不会创建任务，也不会发送初始消息。

### 发送不透明消息

请把 `session-example` 替换成 `session_open` 返回的 `session_id`。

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

`kind`、`correlation_id` 和 `reply_to` 会作为不透明字段复制。由于 Host 消息 API 只接受文本，消息体会带有版本化的 `DSH-SESSION-NETWORK` 头。头部之后的正文保持原样，插件不会解析应用内容。

每个 `request_id` 都限定在发送方会话范围内。重试时请保持目标、元数据和正文不变。改动已记录的请求会报 `SESSION_NETWORK_IDEMPOTENCY_CONFLICT`。新消息请使用新编号。

### 投递和失败

| 结果 | 含义 |
|---|---|
| `accepted` | 收件方收件箱已接收消息，不代表收件方已经执行或回复。 |
| `rejected` | 消息未投递。重试前请查看 `code` 和 `retryable`。 |
| `unknown` | 投递或结果无法确认。重试会返回这个持久化结果，不会再次发送副本。 |

仅当拒绝结果包含 `retryable: true` 时，才可用完全相同的请求再次尝试投递：

- `UNKNOWN_TOOL`：请检查[消息投递配置](#enable-delivery)和会话权限，确保调用方可使用 `session_send_message`。旧版记录了此错误码的请求也可以原样重试。
- `SESSION_NETWORK_RATE_LIMIT`：每个发送方在任意 60 秒内最多记录 60 条消息。限流拒绝不占用请求编号，有空余配额后可再试。

其他已记录的结果对该编号生效，重复请求只返回原结果，不再次投递。这包括目标已归档、由子代理占用或被其他写入者锁定（`session/writer-held`）等情况。无效参数会在创建记录前被拒绝。

<a id="external-cli"></a>
## 外部 Agent 使用 CLI

CLI 直接连接运行中的 DSH Web Host。Host 无需安装本插件，也无需启用额外的模型工具。已在 Node.js 24 和 DSH `0.4.0-rc.1` 上验证。v1.0.0 已包含下方四个命令。

### 连接 Web Host

在仓库根目录运行 `npm install -g .`，再运行 `dsh-session-network --help`，确认有下方四个命令。免安装时，将示例中的 `dsh-session-network` 替换为 `node /绝对路径/dsh-session-network/cli.js`。

使用已有 Host，或通过 `dsh --profile web --no-open` 启动。运行 CLI 的进程需要环境变量 `DSH_LOGIN_URL`，值是启动时 `dsh web:` 后的**完整登录 URL**，包含 `?token=…`。仅有浏览器地址无法登录。在 Bash 中用以下方式输入，内容不会回显：

```bash
read -rsp 'DSH Web URL > ' DSH_LOGIN_URL
printf '\n'
export DSH_LOGIN_URL
```

默认登录 URL 授予 owner 权限。只通过环境变量提供给可信客户端，勿写入提示词、命令行参数、日志或命令历史。Host 重启后需更新地址，用完后运行 `unset DSH_LOGIN_URL`。

### 发送一条消息并读回回复

以下 Bash 脚本需要 `jq`，且 Host 已配置可用模型。请在 Host 能访问的目录中运行。脚本在**发送之前**记录游标，避免把旧回复当成本次结果。

```bash
set -euo pipefail
sid=$(dsh-session-network open --cwd "$PWD" --title 'CLI 互测' | jq -er '.session_id')
cursor=$(dsh-session-network read "$sid" | jq -er '.cursor')
printf '%s' '请只回复 PONG。' | dsh-session-network send "$sid" --from Codex --request-id ping-1
page=$(dsh-session-network read "$sid" --after "$cursor" --wait-ms 30000)
jq '{session_id, reason, cursor, has_more, replies: [.messages[] | select(.role == "assistant") | .text]}' <<<"$page"
```

`send` 返回 `{"request_id":"ping-1","accepted":true}` 只表示 Host 已接收输入。用 `read` 读取实际回复。下面是 `jq` 筛选前的**原始返回示例**：

```json
{
  "session_id": "session-example",
  "cursor": 18,
  "reason": "idle",
  "messages": [
    {"seq": 9, "role": "user", "text": "[From: Codex] 请只回复 PONG。", "request_id": "ping-1"},
    {"seq": 15, "role": "assistant", "text": "PONG"}
  ],
  "has_more": false
}
```

### 命令速查

```text
dsh-session-network open [--cwd PATH | --workspace-id ID] [--title TITLE]
dsh-session-network send SESSION_ID [MESSAGE] [--mode steer|queue] [--from LABEL] [--request-id ID]
dsh-session-network read SESSION_ID [--limit N] [--before SEQ] [--after SEQ] [--wait-ms MS]
dsh-session-network search QUERY [--expanded] [--archived exclude|include|only]
```

第三方程序启动子进程时，建议用参数数组传参。每个选项只传一次。先检查退出码：成功时标准输出是一个 JSON 对象，失败时退出码非零，错误写入标准错误。

| 命令 | 何时使用 | 返回值和重试规则 |
|---|---|---|
| `open` | 在当前目录、Host 上的指定目录或指定工作区中创建空白会话。默认标题为 `Session` 加会话 ID 的末八位。 | 保存 `session_id`。每次调用都会新建会话。若返回 `warning` 而非 `title`，说明命名未确认，继续使用已有 ID。 |
| `send` | 已知目标 ID 时发送消息。省略 `MESSAGE` 时从标准输入读取。默认 `steer` 在下一个输入点插话，`queue` 排到下一轮，两者都会唤醒空闲会话。 | `accepted` 只表示输入已被接收。仅在同一会话重试原消息时复用 `--request-id`。DSH 会忽略已接收编号下改动后的正文。 |
| `read` | 已知 ID，需要获取实际消息，即使事先不知道对方会回复什么。读取不会唤醒会话。 | `messages` 按时间正序返回文本。Web 输入可包含 `request_id`，会话来信可包含 `sender_session_id`。不输出工具调用及结果、推理、附件和系统上下文。 |
| `search` | 只知道关键词或标题，需要找到 ID。例如运行 `dsh-session-network search 'CLI 互测'`，发送前先确认目标。 | `items` 包含 `session_id`、可选的 `title`、命中字段 `field` 和摘录 `snippet`。获取对话请用 ID 调用 `read`。`--expanded` 扩大结果范围。默认排除已归档会话。若 `complete` 为假，空结果不能证明没有匹配。 |

CLI 发出的提示记为 `user` 输入。`--from Codex` 只添加文本前缀，不验证身份。省略请求编号时 CLI 自动生成新编号。需要可靠重试时，在发送前自行生成并保存编号。会话 ID、请求编号和发送方标签应符合 `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`。

### 等待、翻页与重试

- `read` 默认直接读历史。指定 `--wait-ms`（1–120000）时，返回值才包含 `reason`：`idle`（空闲）、`input-required`（需要输入）或 `timeout`（超时）。空闲不保证有新回复，仍需检查 `messages`。请求编号只标识输入，不直接关联某条助手回复。需要逐条核对时，建议使用独立会话，每次只发一个请求。
- 收到 `timeout` 时，先处理已返回的消息，再从保存的游标**继续读取**，不要重发。遇到 `input-required` 时，查看该会话中待回答的问题或审批。等待超时不会取消当前任务。
- `--limit` 是 Host 过滤前的消息条数上限（默认 50，范围 1–200）。即使 `messages` 为空，`has_more` 也可能为真。将 `next_before` 传给 `--before`，保持原 `--after` 不变，去掉 `--wait-ms`，逐页向前读取。两个序号边界都不包含在结果中。将每个旧页放到已读消息之前，直到 `has_more` 为假。
- 每个会话分别保存**第一页**的 `cursor`，下次增量读取时传给 `--after`。若游标为 `-1`，省略 `--after`。CLI 通过 Web 读取，无需安装独立的本地 `dsh-session-reader` 技能。

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节 — 点击展开</summary>

`index.js` 注册两个工具，并保持较小的传输状态机。`session_open` 根据调用方 Session 和 `request_id` 派生稳定端点地址，在 Host 创建之前持久化地址，并校验 Host 返回的 Session 头。`session_send` 在调用内置 `session_send_message` 流水线前写入指纹，因此发送者身份和 Host 准入仍由运行时掌握。

`network-store.js` 负责 `session_network` StorageDomain。`endpoints` 表保存端点身份和位置。`messages` 表保存发送方、目标、不透明元数据、指纹和发送结果。消息正文留在收件方 Session 事件日志中，不会在网络存储中复制。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`index.js`](index.js) | 工具定义、端点生命周期和消息分发。 |
| [`cli.js`](cli.js) | 面向外部客户端的 `open`、`send`、`read` 和 `search` 命令。 |
| [`update.js`](update.js) | 解析 Git ref，并将 profile 安装固定到对应提交。 |
| [`web-client.js`](web-client.js) | DSH Web 认证、RPC 调用和流式搜索。 |
| [`network-store.js`](network-store.js) | 持久化 StorageDomain 声明和单飞写入。 |
| [`ledger.js`](ledger.js) | 共享校验、幂等哈希和端点观察辅助函数。 |
| [`cordis.patch.yml`](cordis.patch.yml) | 插入 Host 插件条目的 profile 补丁。 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [DSH Session controller](https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/api/session-controller) — 创建和解析普通 Session。
- [DSH Session control tool](https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/session/tool-session-control) — `session_send` 使用的 Host 文本投递流水线。
- [DSH Session query](https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/session-query) — 被动 Session 观察和事件读取。
- [DSH Storage Domain](https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/storage/storage-domain) — 持久化领域和表的契约。

-----

<a id="model-experience"></a>
## 模型体验

### 工具 Schema 与结果

#### 模型看到什么

工具 Schema 暴露确切 Session ID、稳定请求键、不透明文本正文和可选不透明关联字段。它不会暴露发送方身份或权限覆盖参数。发送方身份由运行时从调用 Agent 获取。

`session_open` 返回稳定端点地址和生命周期状态。`session_send` 返回 `accepted`、`rejected` 或 `unknown`。`accepted` 不代表收件方已经执行或回复；`unknown` 会持久化，重试不会再次投递。

#### Token 影响

配置包可见时，两个 Schema 会加入工具目录。调用会把参数和紧凑的 JSON 结果追加到调用方历史。网络层不会加入任务提示、角色名单、Goal 或回复指令。

#### KV Cache 影响

改变配置包的工具集合可能使运行中 Session 的缓存请求前缀失效一次。调用和结果只追加到普通历史，不会改写之前的消息。

### 投递的消息

收件方会收到 Host 普通的 `agent-message` 输入。文本首先包含 Host 的发送者前缀，随后是 `DSH-SESSION-NETWORK` 版本头和调用方原样保留的正文。头部携带请求键和可选不透明关联字段。网络层不会告诉收件方如何解释这些字段。

## 已知限制与暂缓工作

<a id="known-limitations-and-deferred-work"></a>

- **仅限顶层 Session** — subagent 不能使用这组网络工具。
- **只接受确切地址** — 模型工具按确切 Session ID 投递。外部客户端可通过 CLI 的 `search` 命令查找 ID。
- **仅支持文本消息** — 消息不能附加文件，工具也不会等待回复。
- **依赖 Host 流水线** — `session_send` 需要活动组合中提供内置 `session_send_message` 工具和 Session controller。
- **发送方速率限制** — 每个发送方每分钟最多接纳 60 条持久化消息记录。
- **没有应用协议** — 回复语义、任务完成、路由和恢复仍由更高层实现。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文 — 点击展开</summary>

在包根目录运行单测和 Host 检查。

```bash
npm test
npm run test:host
npm run test:web
git diff --check
```

Host 集成夹具会禁用 `sdk-app-startup` 和 `sdk-jsonrpc-server`，因为受管测试运行器把子进程 stdin 呈现为已结束的流。夹具自行管理 `appExit`，仍会验证 Host 重启后的端点和消息持久化。

CLI 测试使用临时主目录，在本机回环地址的随机端口启动独立 Web Host，使用本地模拟模型生成测试回复，不使用外部模型凭据。

</details>
