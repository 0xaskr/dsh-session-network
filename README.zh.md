# dsh-session-network

[English](README.md) | 中文

## 概述

为相互独立的顶层 DSH 会话提供两个基础工具。一个创建持久化会话端点，另一个向确切的 Session ID 发送不透明文本消息。配置包负责端点位置、消息封装、幂等、持久化和即时投递结果。消息如何解释、任务如何编排、如何路由和回复由调用方负责。

该配置包注册两个工具。

| 工具 | 用途 |
|---|---|
| `session_open` | 预留并创建一个持久化的顶层会话端点。不发送首个任务，也不选择模型或 provider。 |
| `session_send` | 按确切 Session ID 发送一条不透明文本消息，支持幂等键和可选不透明元数据。 |

## 目录

- [使用此包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与暂缓工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

## 使用此包

从 GitHub 将 `dsh-session-network` 安装到 DSH Web 配置中。

```sh
dsh plugin --profile web add github:0xaskr/dsh-session-network
```

DSH 会把包名加入 `dsh.profile.bundles`，并通过包内的 [`cordis.patch.yml`](cordis.patch.yml) 加载 `session-network` Host 条目。要固定版本，可以在 GitHub 安装源末尾加上 `#<提交 SHA>`。

该配置包需要 `ctx.tools`、`ctx.sessionController`、`ctx.sessionQuery`、`ctx.workingDirectory`、`ctx.workspaceRegistry` 和 `ctx.storageDomain`。它没有配置字段。组合必须提供 DSH Session 控制、Session 查询、Workspace 和 Storage Domain 服务。工具只允许顶层 Session 使用。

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
  "workspace_id": "workspace-123"
}
```

`workspace_id` 必须是确切的 Workspace ID，也可以改传绝对 `cwd`。两者都省略时继承调用方当前 Workspace 或目录。结果会返回稳定的 `session_id` 和以下状态之一。

| 状态 | 含义 |
|---|---|
| `reserved` | Host 创建前，地址已经持久化。 |
| `ready` | Host 已确认该地址对应的 Session。 |
| `unknown` | Host 结果没有得到确认。使用完全相同的 open 请求重试以核实状态。 |
| `archived` | 地址已经归档，插件没有改动它。 |

同一个 `request_id` 配合不同位置会被拒绝。创建失败不会换发新的 Session ID。打开端点不会创建任务，也不会发送初始消息。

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
| `rejected` | Host 已确认投递前拒绝，例如目标已归档或由 subagent 路由占用。 |

完全相同的重复调用返回原结果，不会再次发送副本。包括自发自收在内的无效参数会在创建消息记录之前失败。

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

`session_open` 返回稳定端点地址和生命周期状态。`session_send` 返回 `accepted` 或 `rejected`。`accepted` 不代表收件方已经执行或回复。

#### Token 影响

配置包可见时，两个 Schema 会加入工具目录。调用会把参数和紧凑的 JSON 结果追加到调用方历史。网络层不会加入任务提示、角色名单、Goal 或回复指令。

#### KV Cache 影响

改变配置包的工具集合可能使运行中 Session 的缓存请求前缀失效一次。调用和结果只追加到普通历史，不会改写之前的消息。

### 投递的消息

收件方会收到 Host 普通的 `agent-message` 输入。文本首先包含 Host 的发送者前缀，随后是 `DSH-SESSION-NETWORK` 版本头和调用方原样保留的正文。头部携带请求键和可选不透明关联字段。网络层不会告诉收件方如何解释这些字段。

## 已知限制与暂缓工作

<a id="known-limitations-and-deferred-work"></a>

- **仅限顶层 Session** — subagent 不能使用这组网络工具。
- **只接受确切地址** — 网络层不会搜索或解析标题、角色、组名或路径片段。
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
git diff --check
```

Host 集成夹具会禁用 `sdk-app-startup` 和 `sdk-jsonrpc-server`，因为受管测试运行器把子进程 stdin 呈现为已结束的流。夹具自行管理 `appExit`，仍会验证 Host 重启后的端点和消息持久化。

</details>
