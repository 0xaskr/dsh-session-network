# dsh-session-network

[English](README.md) | 中文

## 概述

为相互独立的顶层 DSH 会话提供两个基础工具。一个创建持久化会话端点，另一个向确切的 Session ID 发送不透明文本消息。配置包负责端点位置、消息封装、幂等、持久化和即时投递结果。消息如何解释、任务如何编排、如何路由和回复由调用方负责。

该配置包在 DSH 内注册两个工具。Codex、Claude 等外部客户端可以[通过 CLI 创建会话、发送消息和搜索历史](#external-cli)。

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

从 GitHub 将 `dsh-session-network` 安装到 DSH Web 配置中。安装时固定完整提交 SHA，方便 Web 更新失败后恢复原版本。在 Bash 中执行：

```bash
read -r sha _ < <(git ls-remote --exit-code https://github.com/0xaskr/dsh-session-network.git refs/heads/main)
[[ $sha =~ ^[0-9a-f]{40}$ ]] && dsh plugin --profile web add "github:0xaskr/dsh-session-network#$sha" --save-exact
```

DSH 会把包名加入 `dsh.profile.bundles`，并通过包内的 [`cordis.patch.yml`](cordis.patch.yml) 加载 `session-network` Host 条目。

该配置包需要 `ctx.tools`、`ctx.sessionController`、`ctx.sessionQuery`、`ctx.workingDirectory`、`ctx.workspaceRegistry` 和 `ctx.storageDomain`。它没有配置字段。组合必须提供 DSH Session 控制、Session 查询、Workspace 和 Storage Domain 服务。工具只允许顶层 Session 使用。

<a id="manual-update"></a>
### 手动更新 GitHub 安装

`github:0xaskr/dsh-session-network` 是可移动的 Git 选择器，但 profile 的 lockfile 会记录实际安装的提交。重复执行相同的 `add` 命令通常仍会保留旧提交。先从当前 checkout 安装一次更新助手，再显式解析并固定分支或 release tag：

```bash
npm install -g .
dsh-session-network-update --profile web --ref main

# 只预览将要使用的提交和 spec，不修改 profile。
dsh-session-network-update --profile web --ref main --dry-run

# 也可以更新到 GitHub 上已经存在的 release tag。
dsh-session-network-update --profile web --ref release-tag
```

该助手用 `git ls-remote` 解析 ref，然后执行 `dsh plugin --profile web add github:0xaskr/dsh-session-network#<40 位 SHA> --save-exact`。它不修改本仓库，也不需要 `DSH_LOGIN_URL`。访问私有仓库请使用 Git 凭据助手或 SSH；`--source` 不接受内嵌凭据的 HTTP(S) 地址。如果运行中的 Web Host 没有自动重新组合变更后的 bundle，请在命令完成后重启 Web Host。

### 在 Web Plugins 页面更新

已安装的依赖必须在 profile 的 `package.json` 中固定到完整的 40 位 SHA，仅由 lockfile 记录提交不够。如果之前使用未固定的 GitHub 源、分支或 tag 安装，先[运行一次手动更新助手](#manual-update)固定提交。

打开 **Plugins → GitHub 更新**。输入 `main`、release tag 或完整 commit SHA，点击 **检查更新**。该页会直接从 GitHub 读取 commit 和 `package.json`，再把固定的 `github:0xaskr/dsh-session-network#<40 位 SHA>` spec 交给 DSH 原生更新对话框；浏览器不会使用 npm，也不会自行执行安装器。目标 `package.json` 的版本必须高于当前安装版本。

### 启用消息投递

使用 `session_send` 前，在 Web 配置的 `cordis.patch.yml` 中启用内置工具 `session_send_message`。

```yaml
- id: tool-session-control
  disabled: false
```

运行 `dsh --profile web --dump-config`，确认 `dsh-session-network` 只加载一次，且 `tool-session-control` 已启用。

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
| `reserved` | Host 创建前，地址已经持久化。 |
| `ready` | Host 已确认该地址对应的 Session。 |
| `unknown` | Host 结果没有得到确认。使用完全相同的 open 请求重试以核实状态。 |
| `archived` | 地址已经归档，插件没有改动它。 |
| `unavailable` | 已确认过的 Session 不再存在，原地址不会重建。需要新端点时请使用新的 `request_id`。 |

同一个 `request_id` 配合不同位置会被拒绝。符号链接和它指向的目录视为同一位置，即使目录未登记为 Workspace。创建失败不会换发新的 Session ID。打开端点不会创建任务，也不会发送初始消息。

### 发送不透明消息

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

`kind`、`correlation_id` 和 `reply_to` 会作为不透明字段复制。由于 Host 消息 API 只接受文本，消息体会带有版本化的 `DSH-SESSION-NETWORK` 头。头部之后的正文保持原样，插件不会解析应用内容。

每个消息键都限定在发送方 Session 范围内。完全相同的重复调用返回原结果，不会产生第二次投递。相同键配合不同内容或不同目标会被拒绝。每个发送方每分钟最多接纳 60 条持久化消息记录。

### 投递和失败

| 结果 | 含义 |
|---|---|
| `accepted` | 收件方收件箱已接收消息，不代表收件方已经执行或回复。 |
| `rejected` | Host 在消息入箱前拒绝投递，例如目标已归档、由 subagent 路由占用或被其他写入者锁定（`session/writer-held`）。 |
| `unknown` | 投递或结果无法确认。重试会返回这个持久化结果，不会再次发送副本。 |

完全相同的重复调用返回原结果，不会再次发送副本。包括自发自收在内的无效参数会在创建消息记录之前失败。

<a id="external-cli"></a>
## 外部 Agent 使用 CLI

Codex、Claude 和脚本可以用 `dsh-session-network` 连接运行中的 DSH Web Host。CLI 直接使用内置 Web API 和侧边栏搜索索引，无需在 Host 安装本插件或启用额外工具。已在 Node.js 24 和 DSH `0.4.0-rc.1` 上验证。

### 连接 Web Host

在仓库根目录运行 `npm install -g .` 安装命令，也可直接用 `node /path/to/dsh-session-network/cli.js` 代替命令名。运行 `dsh --profile web --no-open` 或使用已有 Host。在 Bash 中执行以下命令，看到提示后，粘贴启动时 `dsh web:` 后面的完整登录 URL，输入时不会回显。

```bash
read -rsp 'DSH Web URL > ' DSH_LOGIN_URL
printf '\n'
export DSH_LOGIN_URL
```

**只向可信客户端提供该环境变量。** 默认登录 URL 含有 owner 令牌，请勿写入提示词、日志或命令历史。Host 重启后需更新地址，使用完毕可运行 `unset DSH_LOGIN_URL`。

### 创建会话、发送消息和搜索

```bash
# 在当前目录创建空白会话，用 jq 取出 ID。
sid=$(dsh-session-network open --cwd "$PWD" --title '代码审阅' | jq -er .session_id)
dsh-session-network send "$sid" '请审查当前代码差异。' --from Codex
printf '%s\n' '请总结测试结果。' | dsh-session-network send "$sid" --mode queue
dsh-session-network search '测试结果'
```

每条命令向标准输出写入一个 JSON 对象。失败时向标准错误输出原因并返回非零退出码。运行 `dsh-session-network --help` 查看选项。

| 命令 | 行为 |
|---|---|
| `open` | 每次新建空白会话，默认使用当前目录。可指定 `--cwd PATH` 或 `--workspace-id ID`。用 `--title TITLE` 命名，默认用 `Session` 加会话 ID 的末八位。保存返回的 `session_id`。 |
| `send SESSION_ID [MESSAGE]` | 使用 `open`、`search` 或插件 `session_open` 返回的已有 ID。省略正文时读取标准输入。默认 `steer` 在下一个输入点插话，`--mode queue` 排到下一轮。两种模式都会唤醒空闲会话。 |
| `search QUERY` | 跨工作区搜索 Web 侧边栏可见的会话。默认排除已归档会话，`--archived include` 包含归档，`--archived only` 只查归档。使用 `--expanded` 扩大结果范围。 |

Web 消息记为 `user` 输入。`--from Codex` 只添加 `[From: Codex]` 文本前缀，无法验证身份。Host 接收后，`send` 返回 `request_id` 和 `accepted`，不等待回复。每条新消息自动生成 ID。只在同一会话重试原消息时复用 `--request-id ID`，DSH 会忽略同一 ID 下改动后的正文。

搜索结果的 `items` 包含 `session_id`、可选标题 `title`、命中字段 `field` 和摘录 `snippet`。`has_more` 表示还有更多匹配，`complete` 表示索引是否覆盖全部历史。`complete` 为假时，空结果也可能是索引尚未覆盖相关内容。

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
| [`cli.js`](cli.js) | 面向外部客户端的 `open`、`send` 和 `search` 命令。 |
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

CLI 测试使用临时主目录，在本机回环地址的随机端口启动独立 Web Host，并禁用模型服务。

</details>
