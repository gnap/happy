# Happy Harness 与官方 iOS / Desktop 对拍及后续对齐

**状态：2026-12-25 已完成第一阶段（prompt / tools / DeepSeek 路由）；
第二阶段（Codex native 工具面）与第三阶段动态 prompt 已落地并验证：
CLI commit `8f0cb84da`（feature/cursor-agent）、App commit `055131038`。
2026-12-26 完成 Phase 4 的 Happy Harness 独立 Agent API/SSE 兼容层
（daemon + relay，CLI/relay commits `bf968b795`、`977ec966e`，feature/cursor-agent）；
并完成 Phase 5 中的真实反向代理、断线重连、版本混跑 SSE 回归、
vault profile live lane（真实 daemon + 本地 TLS relay + 加密 profile vault）、
DeepSeek 真实模型输出分布回归，以及 iOS/Desktop TurnFold 渲染验收基准；
并已按该基准完成 trace 控制（`View traces, N tools` + 首个可见 agent 行）、
tool-only last-step anchor、iOS 中间 assistant 文本折叠（按平台决定：iOS 折叠、
Web/Desktop 保留）、file_diff 统一折叠策略、Desktop trace 控制的 token 总数统计、
failure 保留与 tool section 汇总行、严格 grouped / live 单行语义，以及 failure 卡片的
retry/new-chat 动作映射。
App 渲染/协议迁移与其他 Phase 5 验证项仍按后续排期。
2026-12-27 起，Happy Harness 的新 Agent API、执行能力与渲染对齐收敛为
Happy Harness-only 计划，见 `docs/plans/happy-harness-agent-parity-plan.md`；其他 harness 与
App 框架性视觉布局不在本轮对拍范围内。
`@slopus/happy-agent-modules` 未发布，暂不引入；`@slopus/happy-providers` 升级评估后暂缓。**

## 背景

上游官方 iOS native 与 Happy Desktop 的 Happy Harness 使用同一套 Happy Agent 栈：

- 官方 iOS：`packages/happy-ios/Sources/HappyCore/Agents/`（`AgentWire`、`MessageSchema`、
  `Transcript`、`Turns`、`Conversation`）
- Happy Desktop：`apps/happy-desktop/packages/happy-desktop-state/src/happyAgentConnection/`
  与 `happyAgentConversationProject` 等
- 官方 Happy Agent runtime：独立 daemon / API（`happy-agent`）

官方 iOS 另有一条旧 Happy CLI session chat 路径（`ChatNormalizer.swift`），它基本对应当前
`happy-app/sources/sync/typesRaw.ts`。但官方 Happy Harness 使用的是新的 Agent API，不是旧
session envelope。

我们这侧的 `happy-agent` 是 `packages/happy-cli/src/happy-agent/` 里的 in-process harness，
最终仍通过 `@slopus/happy-wire` 的旧 session protocol（`role: 'session'` + `SessionEnvelope`）
同步给 App / macOS。

## 对拍结论

主要差异按影响排序：

1. **prompt / tools / provider 路由**
   - 我们此前只有 5 行 system prompt 和自定义 snake_case 工具
     （`bash`、`read_file`、`write_file`、`edit_file`、`list_files`、`search_files`）。
   - 官方按模型家族拼装 prompt、环境、`AGENTS.md`、权限说明，并给 Claude /
     OpenAI-compatible 模型原生工具面。
   - 内置 DeepSeek profile 是 `ANTHROPIC_BASE_URL=.../anthropic`，我们此前直接走
     `AnthropicProvider`；官方 DeepSeek 走 OpenAI-compatible Chat Completions，并 replay
     `reasoning_content`。
   - 这是“官方正常、我们像 Claude 用 DeepSeek 一直在调工具”的主要根因。

2. **消息封装格式**
   - 官方 Agent API：`Message { content: Block[] }`，含 `text` / `reasoning` / `image` /
     `file` / `tool_call_request` / `tool_call`（带 `status`、`presentation`、`review`） /
     `compaction` / `configuration` / `service` / `failure`，配合 `runId` 和
     `message.delta` / `message.partial`。
   - 我们：旧 session envelope 事件流（`turn-start`、`text`、`tool-call-start`、
     `tool-call-end`、`turn-end`、`file` 等），没有块级更新、presentation、compaction、
     configuration 等结构。

3. **渲染逻辑**
   - 官方 iOS `TurnFold` / `ToolSections` 默认折叠已结束 turn 的中间步骤，展示最终回答和
     “View traces”；Desktop 同源。
   - 我们 `ChatList` 目前只折叠 tool call / task cluster，**不隐藏 assistant 文本**；
     `AgentTurnRow` 等 UI 已按 Desktop 风格补充，但底层仍是 session envelope。

4. **运行时能力**
   - 官方有独立 daemon 与完整 modules：`SystemPromptModule`、`ComputeModule`、skills、
     MCP、compaction、MCP、工作流、artifact、Gen UI 等。
   - 我们是自定义精简 harness：基础文件/shell 工具、`create_agent`、bridge/A2A、
     AskUserQuestion、sandbox、session allowlist。

## 本轮已落地（2026-12-25，`21dacd0ed`）

### Prompt

- 新增 `packages/happy-cli/src/happy-agent/systemPrompt.ts`：
  - 模型家族 lean prompt：
    - `openai_compatible`（含 DeepSeek）→ GLM/Claude Code 非 Claude lean prompt；
    - `claude` / `bedrock` → Claude prompt；
    - 其他 → simple prompt。
  - 环境段：工作目录、platform、shell、OS、当前 model/provider、文档路径、scratch 目录；
  - 最终回答可见性说明（用户默认只看到最后一条 assistant 消息）；
  - 权限模式说明（read only / workspace write / auto / full access）；
  - `AGENTS.md` / `AGENTS_SECURITY.md` 发现：
    - 项目根按最近 `.git` 边界确定，从根到当前目录收集；
    - 全局 `~/Happy/Config/AGENTS.md`（macOS）或 `~/happy/config/AGENTS.md`；
    - 带文件大小、数量上限，跳过 symlink；
  - 保留 `change_title` 和 `[Happy bridge]` 说明。

### 工具面

- `packages/happy-cli/src/happy-agent/tools.ts` 新增 Claude Code 形状的 native surface：
  - `Bash`
  - `Read`（`file_path`、`offset`、`limit`）
  - `Edit`（`file_path`、`old_string`、`new_string`、`replace_all`）
  - `Write`（`file_path`、`content`）
  - `Glob`（`pattern`、`path`）
  - `Grep`（`pattern`、`path`、`glob`、`output_mode`、`-A/-B/-C`、`-i`、`-n`、
    `head_limit`、`offset`、`multiline` 等）
- 保留旧 snake_case 工具面给 `codex` / `foreign` 等 provider（Grok 暂不支持）。
- `runHappyAgent.ts` 按 `providerKind` 选择工具面；两套工具面都追加 `create_agent`、
  `agent_status` 和 Happy platform tools。
- `toolPolicy.ts` 识别 native 读写/shell 工具，并统一 `Bash(command)` session 权限 key。
- `sessionProtocolMapper.ts` 的标题提取支持 `file_path`。

### DeepSeek 路由

- `harnessEnv.ts`：
  - 当 Claude profile 的 base URL 指向 `*.deepseek.com` 时，转为
    `OpenAICompatibleProvider`：
    - endpoint 归一化到 `https://api.deepseek.com/v1`；
    - `reasoningField: 'reasoning_content'`；
    - 去掉 `[1m]` 等 Claude Code 后缀，例如 `deepseek-flash[1m]` → `deepseek-flash`；
    - 通过 `providerForModel` 保留原有模型档位切换；
    - 模型配置为 `inputTypes: ['text', 'image']`，保持图片附件能力。
  - `OPENAI_COMPATIBLE_*` 指向 DeepSeek 时也开启 `reasoning_content` replay。
  - 支持独立 `DEEPSEEK_API_KEY` / `DEEPSEEK_AUTH_TOKEN` + `DEEPSEEK_MODEL` /
    `DEEPSEEK_BASE_URL`。
  - 非 DeepSeek 的 Anthropic-compatible 端点（例如 `llm-center`）继续走
    `AnthropicProvider`。
- `modelTiers.ts` 增加 `resolveModel`，保证 DeepSeek 路由下抽象档位仍解析到具体模型。

### 重启恢复修复

- `packages/happy-cli/src/daemon/fetchSessionProfileMeta.ts`：
  - 最新消息只带 `profileId`、不带 `environmentVariables` 时，不再立即停止恢复；
  - 保留最新 `profileId`，继续向前寻找同一 profile 的 env 消息；
  - 不同 profile 的旧 env 不会被借用；
  - 修复 daemon restart + `restart-session` 后 Agent Base 因 profile 签名变化清空上下文的问题。

### 验证

- 隔离 E2E（DeepSeek profile env）：**9 passed, 1 skipped**（vault lane 未配置）
  - 回复、Bash 权限 + session allowlist、外部 Claude Code subagent、Full Access、
    非图片/图片附件、AskUserQuestion、停止、profile env 切换、daemon 重启恢复全部通过。
- `happy-cli` 单测：**96 passed, 1 skipped**（gated sandbox integration）。
- `happy-cli` / `happy-app` typecheck 通过。

## 后续计划

### Phase 2：Codex model-native 工具面（已实现，CLI `8f0cb84da` / App `055131038`）

- `codex` provider 使用 Codex 风格 prompt 与原生工具面：
  - `exec_command`（`cmd` / `workdir` / `login` / `yield_time_ms` / `max_output_tokens`，
    长任务返回 `session_id`）
  - `apply_patch`（Lark grammar freeform patch，支持 Add / Update / Move / Delete）
  - `write_stdin`、`kill_session`（管理长运行 `exec_command` session）
  - `view_image`（图片文件读取并返回 image block）
- `HappyHarnessSessionMapper` 保留 freeform `apply_patch` 原文到 `{ patch }`，并提取目标文件作为
  tool title。
- `toolPolicy` 覆盖 `exec_command` / `apply_patch` / `view_image` 分类与 `exec_command(cmd)`
  session 权限 key。
- App `knownTools.tsx`、`PermissionFooter`、`BashView` / `_all` 增加 Codex 原生工具卡片和
  `exec_command` 命令展示。
- 验证：`happy-agent` 单测 18 files / 90 tests 通过（含新增 Codex surface、session polling、
  apply_patch、view_image、prompt 和 mapper 测试）。
- Grok 暂不支持，不纳入本计划。

### Phase 3：官方 prompt / modules 补齐（动态 prompt 已实现，CLI `8f0cb84da`）

已实现：

- `AGENTS.md` / `AGENTS_SECURITY.md`：
  - 初始快照保存在 agent KV，已投递快照保存在 history KV；
  - `systemNotificationsTransact` 在消息/推理边界比较文件变化，变化时注入 superseding
    system notice，而不是每次刷新 system prompt history；
  - history 被 compaction/reset 清除后会基于当前文件重新注入差异。
- Skills：发现项目 `.claude/skills`、`.agents/skills`、`.codex/skills` 与 Happy 全局
  skills 目录，读取 `SKILL.md` frontmatter 的 name/description 并写入 `# Skills` prompt 段。
- Environment：补充 `# Environment` 的 available models、documentation 路径。
- 权限与 sandbox：扩展 permission mode 文案；sandbox 启用时输出 filesystem/network/
  deny-read/deny-write/extra-write 边界说明。
- 验证：CLI 20 files / 109 tests passed；1 skipped gated sandbox integration；build 通过。

评估结果：

- `@slopus/happy-agent-modules`：npm registry 返回 404，未发布，本机也没有可复用 checkout；
  当前继续维护自研 tools，不引入该依赖。
- `@slopus/happy-providers`：当前 `0.0.61`，最新 `0.0.75`；两者 dist 有 141 处差异，且
  Claude null guard、Codex auth symlink、model compatibility 三段 patch 在 `0.0.75` 仍需要
  重新应用。暂不升级，等有明确需要的 provider 修复时单独做兼容验证。

### Phase 4：Agent API / 渲染对齐

先决定长期协议方向：

- **选项 A：继续使用旧 session envelope**
  - 只能增加有限兼容映射；
  - 无法原生承载 `presentation`、`compaction`、`configuration`、`message.delta/partial`
    和 run/group 语义；
  - 适合维持现有服务端/LAN 通道，短期优先。
- **选项 B：迁移到官方 AgentWire / Happy Agent API**
  - 需要适配现有 App/daemon 同步和 LAN/relay 通道；
  - 可获得完整 block、presentation、run、流式 delta、compaction、Gen UI 能力；
  - 影响面大，需要单独设计。

#### Phase 4 兼容性边界（选项 B 的前置门槛）

**适用范围（明确）**：

- 新 AgentWire / Agent API 只用于以下两类：
  1. Happy Harness 自己的主会话（当前 `flavor: 'happy-agent'` / `happy-agent` harness）。
  2. Happy Harness 自己运行的子代理（包括 `create_agent`、后台子代理及其映射到同一
     session 的 `subagent`，以及 Happy Harness 托管的外部 harness 子代理）。
- 不在范围内：凡不是由 Happy Harness 启动的现有 Happy 会话（直接由 CLI/daemon 启动的
  legacy session，含 Claude、Codex、Cursor、Gemini、ACP 等及其子代理），当前阶段继续走
  历史 session protocol / `SessionEnvelope` 实现，不迁移到 AgentWire / Agent API，也不自动
  改走新的 SSE 路径。Grok 暂不支持。
- AgentWire / Agent API 不能影响上述范围之外的任何路径：legacy daemon、LAN/relay/server
  通道、App 的旧 session reducer/渲染，以及已发布客户端。Cursor 与 Grok 保持 legacy 路径。

当前边界事实：

- Happy Harness 在 `packages/happy-cli/src/happy-agent/` 内运行，通过
  `HappyHarnessSessionMapper` 输出 `@slopus/happy-wire` 的 `SessionEnvelope`。
- 其他 agent 各自有 mapper，但最终都走同一个 `ApiSessionClient`、
  `SessionEnvelope` schema 和 `session.sendSessionProtocolMessage`。
- Happy Harness 的子代理不是新的 Happy session，而是在同一个 Happy Harness session 内通过
  `subagent` / `taskCall` 映射；新 API 需要同时覆盖这些子代理，但不能改变普通 session 的
  身份、生命周期和存储模型。
- 因此不能直接改 `SessionEnvelope` 的既有字段/语义，否则会连带影响所有 agent 和旧 App。

选项 B 开始实现前必须满足：

1. **协议隔离**：AgentWire 必须是 Happy Harness 专属的版本化扩展/旁路，不能替换或改变
   现有 `SessionEnvelope` 的形状、默认行为和其他 agent 的 mapper。
2. **会话级 opt-in 与能力协商**：只有明确声明支持 AgentWire 的 happy-agent session 才启用；
   旧 App / 旧 CLI 以及未声明能力的客户端继续走现有映射。未知消息类型必须可安全忽略。
3. **单一事实源**：Happy Harness 的 AgentWire 状态、内部 SQLite（目前按 sessionTag 隔离在
   `~/.happy/happy-agent/<sessionTag>/agents.sqlite`）和 session replay 之间不能出现两份
   不一致的 transcript；迁移和回退不能丢历史。
4. **通道不变**：不改 happy-server（不在我们可部署范围），不改现有 daemon/LAN/relay 的
   路由、认证、加密和其他 session 的收发逻辑。若新增传输，只能在 Happy Harness 适配层封装。
5. **回归门**：Claude / Codex / Cursor / Gemini / ACP 等所有现有 agent 的创建、消息、工具、
   权限、A2A、bridge、停止/归档、重启恢复，以及 LAN/relay/server 通道都要有回归覆盖；
   `happy-wire` schema 和旧客户端渲染不能回退；必须能通过 feature flag 回退到旧 mapper。

#### SSE over daemon relay 兼容性

现状（2026-12-25）：

- 现有 relay HTTP 代理 `/r/<tag>/<lan path>` 是完整 request/response 模型：relay 发送一个
  `http` 帧，等待一个带完整 base64 body 的 `http-res`；`packages/happy-relay/src/relay.ts`
  默认 `httpTimeoutMs = 15s`。
- daemon 侧 `packages/happy-cli/src/daemon/relay/relayClient.ts` 的 `forwardHttp` 使用
  `AbortSignal.timeout(12_000)` 和 `res.arrayBuffer()`，会缓冲整个响应。因此当前路径不能承载
  SSE。
- relay 已有 `/client` WebSocket hub stream（`open` / `msg` / `close`）和 daemon
  `/lan/socket` WebSocket 事件流，可作为流式承载参考或复用，但不得改变它们现有语义。

如果 AgentWire 使用 SSE，必须满足：

1. **独立路径/命名空间**：例如 `/r/<tag>/agentwire/v1/...`，不复用或改变
   `/r/<tag>/lan/...` 的路径、鉴权 proof/forwarded-path、CORS 或响应行为。
2. **独立流式协议**：需要版本化的流式 HTTP 帧协议（open/headers/chunk/end/abort）或明确的
   流式复用，支持：响应不缓冲、chunk 级转发、客户端/daemon 断开双向取消、背压与 credit、
   心跳/keepalive、SSE 专用超时策略（不能套用 12s/15s 请求超时）、重连和
   `Last-Event-ID`/cursor 语义。
3. **能力协商与回退**：relay/daemon 通过注册 features 协商 AgentWire SSE 能力；旧
   relay/daemon/App 不识别时必须回退现有 session envelope，不报错、不影响其他 session；
   不得要求 happy-server 改动。
4. **relay 反向代理/边缘**：TLS 终止或 nginx 等代理需要为新增 SSE 路径单独禁用响应缓冲、
   压缩和缓存（如 `proxy_buffering off`、`proxy_cache off`、`gzip off`、
   `X-Accel-Buffering: no`），放宽 read/idle timeout，保留长连接与流式 chunk；配置只作用于
   新增路径，不影响其他路由。
5. **App/客户端**：仅声明支持 AgentWire SSE 的 happy-agent session 使用；断线或回退时能继续
   走现有 session/LAN/relay 通道；旧客户端渲染不受影响。
6. **验证覆盖**：直接 LAN、relay `/r/<tag>`、relay `/client` hub、反向代理后的 SSE、断线
   重连、慢消费者/背压、daemon/relay 重启、版本混跑与回退；同时回归现有非 SSE HTTP 路由、
   WebSocket 和全部 legacy session 通道。

#### Phase 4 本轮落地（2026-12-26，`bf968b795`，仅 daemon + relay 兼容层）

**范围门禁**

- 只有 `LanSessionSummary.agent === 'happy-agent'` 的会话可以打开新路径；legacy agent
  session 返回 403，未知 session 返回 404。
- Happy Harness 子代理映射在同一 session 内，因此随主 session 走同一 SSE，不新增 session
  身份、生命周期或存储模型。
- 未改 `SessionEnvelope`、既有 LAN `/lan/...`、relay `/r/<tag>/lan/...`、`/client` hub、
  `/daemon` 注册或 happy-server。

**独立路径与认证**

- LAN：`GET /agentwire/v1/sessions/:sessionId/events`
  - 接受 `happySessionId` / `serverSessionId` / `sessionUid` / `tag` 作为地址。
  - 复用现有 challenge-response 签发的 Bearer token；不新增查询串 token。
  - CORS allow headers 增加 `last-event-id`。
- Relay：`GET /r/<tag>/agentwire/v1/sessions/:sessionId/events`
  - 仅 `/agentwire` 命名空间进入新路径；legacy `/r/<tag>/lan/...` 继续走原 `http` 帧。
  - 对 `/agentwire/...` 的 WebSocket Upgrade 返回 426，不代理到 LAN socket。
- Agent API（Phase 1 追加）：`GET /r/<tag>/v0/events/stream` 使用同一套 `shttp-*` 帧协议，
  通过独立能力 `agent-api-sse` 协商；对 `/v0/events/stream` 的 WebSocket Upgrade 返回 426
  `agent-api-sse-only`。daemon 仍对 `/v0/agents/:id/*` 使用原有缓冲 `http` 帧。

**SSE 协议（`agentwire-sse-v1`）**

- 握手：`retry: 2000`，随后 `event: ready`，data 为
  `{ v: 1, protocol: 'agentwire-sse-v1', sessionId, cursor, resumed, reason? }`。
- 事件：首连（或过期重同步）先回放现有 snapshot 中匹配该 session 的 `update` / `ephemeral`
  （不占 live id）；之后每个匹配事件带 per-session 递增 `id:`。
- 心跳：每 15s 发送 `: keepalive` 注释；daemon 停止时发送 `event: close` 并关闭。
- 断线重连：支持 `Last-Event-ID`。每个 session 保留最近 256 条 / 1 MiB 事件；
  若 cursor 尚在窗口内则回放缺口并返回 `resumed: true`；若窗口已淘汰或非法则返回
  `resumed: false, reason: 'cursor_expired'` 并重发 snapshot。
- 背压：单 SSE reader 的 Node 写缓冲超过 1 MiB 即断开，让客户端用 cursor 重连，避免慢消费者
  无限占用 daemon 内存。
- 响应头：`text/event-stream; charset=utf-8`、`cache-control: no-cache, no-transform`、
  `x-accel-buffering: no`，并保留 CORS。

**Relay 独立流式帧与能力协商**

- 能力：
  - relay `/health` 的 `features` 与 control 注册 `ok.features` 增加 `agentwire-sse`。
  - daemon control 注册增加 `capabilities: ['agentwire-sse']`（旧 relay 忽略未知字段）。
  - 旧 daemon 未声明 capability 时 relay 返回 501 `agentwire-sse-unsupported`，不落回
    缓冲 `/r` 路径；新 daemon 在旧 relay 上收到 `/agentwire/...` 的 legacy `http` 帧时立即
    返回同结构 501；未协商却收到 `shttp-open` 时返回 `shttp-error` 501。
- 帧协议：
  - relay → daemon：`shttp-open`（`method/path/headers/ip/body/credit`）、`shttp-credit`、
    `shttp-abort`。
  - daemon → relay：`shttp-head`、`shttp-data`、`shttp-end`、`shttp-error`。
  - 独立于 legacy `http` / `http-res` 完整响应帧；header-only 超时仍用 relay 既有
    `httpTimeoutMs`，收到 headers 后不再套用 12s/15s 请求超时。
  - 流控：初始 256 KiB byte credit，daemon 每块最多 64 KiB，relay 每帧最多 128 KiB；
    relay 按实际入队/消费返回 credit；单 daemon 最多 32 条 active stream。
  - 双向取消：客户端断开触发 relay `shttp-abort`，daemon 中止本地 fetch；daemon 断开时
    unstarted 请求以 502 完成，已开始响应关闭流。
- 响应头兼容：relay 删除 `content-length` / `content-encoding` / `transfer-encoding`，保留
  SSE 头并补 `access-control-allow-origin: *`、`x-accel-buffering: no`、
  `cache-control: no-cache, no-transform`（缺失时）。

**反向代理 / 边缘配置**

只为新增路径配置禁用缓冲/缓存/压缩与放宽读超时，不影响其他 Relay 路由，例如：

```nginx
location ~ "^/r/[0-9a-f]{32}/agentwire/" {
    proxy_pass http://127.0.0.1:<relay-port>;
    proxy_http_version 1.1;
    proxy_set_header Connection '';
    proxy_buffering off;
    proxy_request_buffering off;
    proxy_cache off;
    gzip off;
    proxy_read_timeout 1h;
    proxy_send_timeout 1h;
    add_header X-Accel-Buffering no always;
}
```

**验证**

- relay：`bun test` — 61 passed / 6 files（含 streaming 分块、credit、abort、旧 daemon 501、
  legacy `/r` 回归及 11s 空闲流超时回归）。
- CLI：`tsc --noEmit` 通过；`vitest run src/daemon/lanServer.test.ts
  src/daemon/relay/relayClient.test.ts` — 112 passed, 1 skipped；全量 `vitest run` —
  194 files / 1663 passed / 15 skipped。
- 另修复 `packages/happy-cli/tsup.config.ts` ESM banner 的 `createRequire` 命名冲突，避免
  构建包在 Node/Bun 加载时出现重复声明（影响完整 CLI 端到端测试）。

#### Phase 4 本轮落地（2026-12-26，App 客户端接入 AgentWire SSE）

- 新增 `packages/happy-app/sources/sync/lan/agentwire.ts`：
  - 增量 `text/event-stream` 解析器，支持 CRLF/分块边界、注释/keepalive、多行 data、`id:`、
    `retry:`，以及 `ready` 握手校验（只接受 `agentwire-sse-v1`）。
  - `AgentWireStream`：先对 relay base URL 查 `<origin>/health` 的
    `features` 是否包含 `agentwire-sse`（按 origin 缓存 60s；旧 relay 缺 feature 直接
    回退，5xx/网络失败按退避重试，LAN 跳过此步），再使用 Bearer token 打开
    `GET <baseUrl>/agentwire/v1/sessions/:sessionId/events`；每次重连重新取 token（401 时
    invalidate 后重试一次）；发送 `Last-Event-ID` 续传；45s 无数据（含 15s keepalive）或
    握手超时断开重连；指数退避（2s → 30s）；400/403/404/405/426/501 视为能力不支持，
    停止重试并交给 legacy 通道。
  - 原生使用 `expo/fetch` 的流式 response（RN 默认 fetch 不暴露可读流），Web/Tauri 使用
    浏览器全局 fetch；客户端不发送不在 daemon/relay CORS 允许列表内的 `cache-control` 头。
  - 只处理 `update` / `ephemeral` 事件并沿用现有 `handleUpdate` / `handleEphemeralUpdate`
    路径；未知事件名安全忽略。写入和 `delivered` 结论仍走现有 legacy 写通道。
- 新增 `packages/happy-app/sources/sync/lan/agentWireConnections.ts` + `sync.ts` 接入：
  - 仅对当前可见、`agent === 'happy-agent'` 或 `metadata.flavor === 'happy-agent'`、且
    channel resolver 选中的是 LAN/relay 的会话打开 SSE（走该通道的 endpoint，relay 即
    `/r/<tag>/agentwire/...`）。打开子代理 transcript 视图时保留父会话的 SSE（子代理映射在
    同一 session 内），不因父聊天失焦退回 legacy；子代理视图本身不改变可见/轮询会话。
  - 断线期间立即退出 live 状态，legacy machine socket 恢复投递；重连带 cursor。若重连收到
    `resumed: false` / `cursor_expired`，调度一次会话读取补齐消息日志。
  - AgentWire live 期间忽略 legacy socket 上同一会话的重复 `update` / `ephemeral` 帧
    （`log-entry` / `log-grew` / `update-session` / `activity`）；machine-wide `lifecycle` /
    `memory.changed` 和其他 session 不受影响。SSE 断开或能力不支持时自动回退。
  - App 恢复、网络切换时强制带 cursor 重连；会话隐藏/删除、热重载停止时关闭 SSE。能力拒绝
    后有 60s 冷却再重试，不阻塞 legacy 通道。
- 验证：
  - `yarn typecheck` 通过；新增 `agentwire.test.ts`、`agentWireConnections.test.ts` —
    20 passed；LAN/channel 回归 28 files / 342 passed。
  - 隔离 dev-loop（server 3305、web 8082、iOS Metro 8083、dev daemon 55682/55683）真实
    happy-agent 会话：Web 与 iOS 模拟器打开会话均出现 daemon 日志
    `[agentwire] sse open session=cmy3y37in000hog80a6yoywva resumed=false`；发送消息后
    `📡 LAN entries applied ... (batched)` + `log-grew ... already covered` 说明日志条目通过
    SSE 到达且 legacy 重复帧被抑制。测试后已归档临时会话、停止隔离 daemon/server/web/Metro
    并关闭模拟器；稳定 daemon（55672/55673）与 Metro（8081）未受影响。
  - 另起本地 TLS relay（feature/cursor-agent `happy-relay`，`/health` 返回
    `features: ["agentwire-sse"]`）+ 隔离 daemon 真实 happy-agent 会话：App 强制
    `channelPriority: ['relay', 'server']`，浏览器捕获到
    `GET /health` → `GET /r/<tag>/agentwire/v1/sessions/cmy3zh8g6000hog3e9rzgb6qw/events`，
    App 日志 `[agentwire] live ... route=relay` / `[agentwire] ready ...`，daemon 日志
    `[agentwire] sse open ... from=::ffff:127.0.0.1`，发送消息后 SSE 批次已应用。
  - 子代理视图验证（2026-12-26）：隔离真实 happy-agent 会话直接打开
    `/session/<id>/agent/<subagent>`，App 日志 `[agentwire] opening/live/ready` 仍针对父会话
    `cmy40zyc7000hogs1j9s6467t`，daemon 日志
    `[agentwire] sse open session=cmy40zyc7000hogs1j9s6467t resumed=false`；随后已归档会话并
    停止隔离进程。

如果以上边界无法同时成立，则保持选项 A：不引入共享协议迁移，只在 Happy Harness 内部和
其 mapper 上做增量对齐，避免影响 Happy Harness 之外的任何行为。

如果继续 A，建议仍做以下增量对齐：

- App `ChatList` 对齐官方 `TurnFold` 语义：已结束 turn 默认折叠中间 assistant 文本与工具步骤，
  保留最终回答 + trace 开关（当前只折叠工具，不隐藏 assistant prose）。
- `knownTools.tsx` / `ToolView` 增加原生 `Bash/Read/Edit/Write/Glob/Grep` 的结构化展示
  （当前已有基础标题/参数解析，可进一步对齐 `presentation`）。
- 富内容：compaction / configuration / failure / 问题卡片的 UI 表达；
- 流式：评估把文本块 flush 改成更细粒度 partial/delta（阶段一暂未改）。

### Phase 5：验证扩展

#### 已完成（2026-12-26）：AgentWire SSE 真实反向代理 / 重连 / 版本混跑

使用真实 nginx 1.31.11（临时解包 Homebrew bottle，不安装到系统）、真实
`startRelay` / `startLanServer` / `startRelayClient` 与上一版
`8f0cb84da` 的旧 relay/daemon 源进行混跑，全部通过：

- **真实反向代理**：nginx 只对 `location ~ "^/r/[0-9a-f]{32}/agentwire/"` 关闭
  buffering/cache/gzip 并放宽读超时；验证 SSE 响应头（`text/event-stream`、
  `cache-control: no-cache, no-transform`、`x-accel-buffering: no`、CORS、无
  `content-length`/`content-encoding`）、live 事件约 1ms 到达、15s keepalive 正常穿过、
  legacy `/r/<tag>/lan/...` 与 `/client` hub 经同一 nginx 正常。
- **断线重连**：经 nginx 断开后带 `Last-Event-ID` 重连，命中历史窗口时 `resumed: true`
  并只回放缺口；累计 260 个事件淘汰窗口后重连得到 `cursor_expired` 并重发 snapshot；
  客户端经 nginx abort 后能追踪到 daemon 本地 SSE fetch 被中止。
- **进程重启**：relay 在同一端口重启后 daemon 自动重连，旧 cursor 仍从 daemon 历史续传；
  daemon 重启后内存 cursor 归零，旧 `Last-Event-ID` 触发 `cursor_expired` 并从新 snapshot
  恢复。
- **版本混跑**：
  - 新 relay + 旧 daemon（`8f0cb84da`）：`/agentwire/...` 立即 501
    `agentwire-sse-unsupported`，legacy `/r/<tag>/lan/...` 正常 200。
  - 旧 relay + 新 daemon：旧 relay 走 legacy `http` 帧，新 daemon 立即返回结构化 501
    （不等 12s 超时），新 daemon 保持连接，legacy 路由正常 200；旧 relay `/health`
    无 `features` 时新 client 也正常注册。

本轮发现并修复：

1. **nginx 配置必须引用正则**：`location ~ ^/r/[0-9a-f]{32}/agentwire/` 会被 nginx 解析为
   block 并报 `unknown directive "32}/agentwire/"`；已改为
   `location ~ "^/r/[0-9a-f]{32}/agentwire/"`。
2. **Bun.serve 默认 HTTP idle timeout 10s 短于 SSE keepalive 15s**：空闲 SSE 流会在 10s
   被 relay 关闭。`bf968b795` 后已用 per-request `srv.timeout(req, 0)` 仅对接受的
   `/agentwire/...` 流关闭 idle timeout，legacy 路由保持默认；`977ec966e` 增加 11s 空闲
   流回归测试。

#### 已完成（2026-12-26）：vault profile live lane

使用当前 `feature/cursor-agent` CLI bundle（`977ec966e` 后构建）、隔离 dev-loop
server/account/CLI home、本地 HTTPS relay（自签证书，daemon/test 通过
`NODE_EXTRA_CA_CERTS` 信任）与真实 `happy-agent` 会话补跑
`happy-agent-live.test.ts > runs create_agent with a vault profile and uses its model`：

- 隔离账户 settings 临时写入 2 个 profile（含 `Vault DeepSeek Pro`，模型
  `deepseek-v4-pro`）；App 通过 relay hub 发现 daemon 的 vault public key，发布
  `profiles=2` snapshot（relay log：`profile vault published v1 profiles=2 machines=1`）。
- daemon 拉取并在内存解密 vault（daemon log：`[profile-vault] loaded version=1 profiles=2`）。
- 主 Happy Harness 会话调用 `create_agent` 指定该 vault profile；子代理状态记录
  `model=deepseek-v4-pro`，回复 `VAULT-PROFILE-OK`，主会话回复 `VAULT-PARENT-DONE`，
  子代理卡片模型展示通过。
- Playwright：**1 passed (6.1s)**；截图：
  `.dev-loop/artifacts/happy-agent-live-vault-profile.png`（约 103 KiB）。
- 测试后已归档两条 lane 会话、停止临时 daemon/relay/web/server，并恢复隔离账户原有
  settings（profiles 恢复为 0）；稳定 daemon（55672/55673）与 Metro（8081）未受影响。

#### 已完成（2026-12-26）：DeepSeek 真实模型输出分布回归

新增可复用脚本 `packages/happy-cli/scripts/deepseek-harness-regression.mjs`
（feature/cursor-agent `aef7fc0db`）：通过隔离 dev-loop daemon 的 LAN socket 真实驱动
`happy-agent`，解析加密 session log，统计每个 turn 的 tool-call 次数与最终非 thinking
assistant 文本长度。

对比配置：

- 旧版本：`2899527e2`（`8f0cb84da` 前，旧 system prompt + snake_case 工具 + Anthropic
  DeepSeek 路由）bundle。
- 新版本：当前 `977ec966e` bundle（新 prompt、native 工具面、DeepSeek OpenAI-compatible
  路由）。
- 模型统一 `deepseek-v4-pro`（`api.deepseek.com`），Full Access，
  `ANTHROPIC_MODEL=deepseek-v4-pro`；4 个任务（`read_sum`、`list_ts`、
  `fix_counter`、`exact_reply`）各跑 3 次，共 24 个独立会话，单 turn 超时 120s。

结果（每版本 12 个 turn）：

| 指标 | 旧版 `2899527e2` | 新版 `977ec966e` |
|---|---|---|
| 任务正确率 | 12/12 | 12/12 |
| 错误 / 超时 | 0 / 0 | 0 / 0 |
| tool call 总数 / 均值 / 中位 | 17 / 1.42 / 1 | 15 / 1.25 / 1 |
| 最终文本长度均值 / 中位 | 36.5 / 8.5 | 37.25 / 8.5 |

分任务观察：

- `read_sum` / `list_ts`：两版均为 1 tool call，最终答案均为 `150` / `2`；旧版工具名
  `read_file` / `bash`，新版为 `Read` / `Bash`。
- `fix_counter`：旧版 tool call 均值 3.67（3、4、4，有两次先调用 `list_files`），
  新版均值 3.0（3、3、3，`Bash → Edit → Bash`）；最终文本均值 128 vs 131、中位
  121 vs 132，范围 115–148 vs 123–138，均 3/3 修好并打印 `COUNTER-OK`。
- `exact_reply`：两版均 0 tool call，输出 `DEEPSEEK-READY`（14 字符）。
- 成本观察：新版 prompt 更完整，输入上下文约 5.5–6.3k tokens，旧版约 3.6–4.2k tokens。
- 结论：本次 4 个任务未观察到旧版“一直调工具”的退化；新版整体 tool call 略少
  （1.42 → 1.25），`fix_counter` 不再先做 `list_files`，最终回答长度基本持平。

结果 JSON：`.dev-loop/artifacts/deepseek-harness-regression-1798247129473.json`。

#### 已完成（2026-12-26）：iOS/Desktop TurnFold 渲染验收基准

新增基准文档 `docs/plans/turnfold-rendering-baseline.md`，把官方 iOS
`TurnFold`/`ToolSections` 与官方 Desktop `ConversationTraceFolding` 的语义和上游内部差异
固化成对照表，并建立可重复的双端验收：

- fixture：`packages/happy-app/sources/app/(app)/dev/turn-fold-baseline.tsx`
  （settled / tool-only / running / plain 四种 case），Developer Tools 入口
  `dev-turn-fold-baseline` / `dev-turn-fold-tool-only` / `dev-turn-fold-running`；
- Web/Desktop：`e2e/dev-loop/smoke.test.ts` 新增 2 个测试（共 2 passed），断言 settled
  turn 的正文/工具折叠与展开顺序、tool-only、running、plain 以及 trace 控制；
- 原生 iOS：新增 `.maestro/turn-fold-baseline.yml`，在隔离模拟器上通过，覆盖 settled
  closed/open/再次 closed、tool-only 与 running；
- 截图：`.dev-loop/artifacts/turnfold-baseline-web-*.png`（5 张）与
  `turnfold-baseline-ios-*.png`（5 张）。

本轮只建立基线并记录差异，**未改变现有 App 阅读行为**。基准文档明确列出的待决差异：
tool-only turn 未保留最后 step、iOS settled turn 缺状态行/copy、trace 控制文案与位置
未对齐，以及中间 assistant 文本是否在 iOS 折叠（开放问题 #4）。

随后（同日）按该基准完成 trace 控制对齐：

- 双端统一 `View traces` / `Hide traces` + `N tools`（无障碍名 `View traces, N tools`），
  新增共享 `TraceToggle` 与 10 种语言文案 `tracesToolCount`；
- Web/Desktop：identity + trace 控制从 turn-start 行移到 turn 的首个可见 agent-owned 行正上方，
  展开后随新的首个可见行移动；
- iOS：移除 `WorkGroup`（`Worked for …`）折叠头，改用同一 trace 控制并同样跟随首个可见 agent
  行；同时补 `TurnSummary`（`Completed in …` + copy），避免移除折叠头后丢失时长；
- 验证：Web baseline 2 tests passed；iOS `.maestro/turn-fold-baseline.yml` 与既有
  `.maestro/chat-turns.yml` 均通过；双端截图已刷新。
- 随后补齐 tool-only last-step anchor：无最终回答时，双端 closed 保留最后一条 tool/task
  step（trace 控制在其上方），其余工具折叠；展开恢复完整运行；新增/刷新
  `turnfold-baseline-{web,ios}-tool-only*` 截图，iOS flow 覆盖 closed/open 两态。
- 随后决定并对齐 iOS 中间 assistant 文本：iOS 跟随官方 iOS，closed 折叠中间回复、只保留
  最终回答（trace 控制回到最终回答前）；Web/Desktop 跟随官方 Desktop，保留全部 agent
  回复。iOS baseline flow 已断言 closed 隐藏中间文本、open 恢复，截图已刷新。
- 决定 `file_diff` 策略：统一折叠（对齐官方 Desktop 与官方 iOS 默认 grouped
  `groupsToolCalls = true`）；当前无 ungrouped 模式，不单独保留 Edit；Web/iOS baseline
  断言 closed 时 Edit 不可见、open 恢复。
- 补齐 token 总数统计：把 turn-end ready 的 `usage` 保留在 reducer message / hot cache 中，
  ChatList 按 turn 汇总 input+output+cache read/write；Web/Desktop trace 控制显示
  `N tools · X tokens`（官方 Desktop 形态），iOS 保持 `N tools`（官方 iOS `TraceLayout`
  不显示 token）。`tokenCount.ts` + 3 个单测覆盖汇总和 `840 / 3.4k / 12k / 1.2M` 格式；
  Web baseline 断言 `3.4k tokens` / `2.1k tokens`，iOS flow 断言无 token 文本。
- 对齐 failure 与 tool section 汇总：session service `Error:` 事件渲染为 failure 卡片，
  折叠后仍保留并位于最后 step 与 status 之间；结束的多调用 tool run 增加
  `tool-section-summary`（kinds 按频率/首次运行排序、最多列 3 类 + 剩余计数、duration
  `12s`/`3m 7s`）。新增 `toolSectionSummary.ts` + 4 个单测；tool-only fixture 增加 failure
  事件，Web/iOS baseline 均覆盖 closed/open 两态并刷新截图。
- 完成严格 grouped / live 单行语义：grouped run 在 live 时只绘制最新调用（如 running fixture
  的 `tool-call-running-live-read`），ended 多调用 run 只绘制 `kinds · duration` 汇总行；
  通过 `View traces` 打开的 settled turn 按官方 `opened` 语义取消分组，逐条显示每个调用。
  baseline fixture 增加 ended run + live run 的 running case，Web/iOS 断言与截图已刷新。
- 映射 failure 卡片动作：`failureActions.ts` 分类 legacy `Error:` 文本（context 溢出 →
  New chat，其余 → Retry）；`ChatList` 默认 Retry 重发失败 turn 的起始 prompt（含附件），
  New chat 带 prompt/machineId/path 跳转 `/new`；`MessageView` 动作后本地记录
  `Retried`/`Handled` 并移除动作。fixture 新增 `context-failure` 与 `dev-turn-fold-context-failure`
  入口，Web 3 tests 与 iOS baseline flow 覆盖两种动作点击；截图已刷新。
- failure Switch 动作已映射：composer 模型与失败模型不同时显示 `Switch to <model> and continue`，按当前模型重发失败 turn 的 prompt，并在本地记录 `Switched to <model>`；跨设备 resolution 仍需 typed 协议。
- 已补齐：orphan / prompt 不在加载窗口的历史 run 现在合成 orphan turn：turn-end 照常闭合，
  closed 保留最后 step 并挂 trace 控制，打开后恢复逐条调用详情；Web Playwright 与
  `.maestro/orphan-turn.yml` 通过。
- 已补齐：官方 iOS 同形的 Appearance › Group Tool Calls（默认开）——关闭后不生成
  tool-run 汇总，running/open 逐条显示；iOS closed 保留 file_diff/编辑类 result，
  trace 控制位于最终回答或最后 step 之前；Web/Desktop 保持 closed 折叠策略。
  Web Playwright 与 iOS `.maestro/turn-fold-ungrouped.yml` 通过，截图见
  `.dev-loop/artifacts/turnfold-baseline-*-ungrouped*.png`。
- failure 的 `Retried`/`Handled` resolution 已本地持久化到 MMKV，同设备重启保留。
- 对齐打开/关闭 trace 的滚动锚点：`DisclosureAnchorContext` 让 `AgentTurnRow` /
  `TraceToggle` 在点击时记录控制节点与屏幕 y，`ChatList` 在行布局稳定后按 measured delta
  调整 inverted list offset。Web Playwright 断言长 transcript（`state=anchor`）开/关后控制
  y 误差 ≤1px；iOS Maestro/hierarchy 实测开/关后控制 y 不变，截图见
  `.dev-loop/artifacts/turnfold-baseline-{web,ios}-anchor*.png`。
- 对齐 Happy Harness 文本流式输出：session protocol `text` 事件增加可选 `stream` /
  `reset` 字段；CLI mapper 按块分配 stream id，runner 每 80ms flush 一次缓冲文本（thinking /
  output 分开），provider `block_reset` 会发出 `reset: true` 清掉已 tentatively 发送的文本并
  复用同一流。App normalizer/reducer 按 stream 合并主会话与子代理 sidechain 的 chunk，支持
  reset 替换，空 reset 行在 ChatList / MessageView / subagent transcript 中隐藏；`streamMessages`
  随 reducer cache 序列化。新增 CLI mapper/integration 测试、App reducer/typesRaw/cache 测试与
  `/dev/streaming-fixture`，Web Playwright 与 iOS `.maestro/streaming-fixture.yml` 通过，截图见
  `.dev-loop/artifacts/streaming-fixture-{web,ios}.png`。
- 对齐 failure resolution 跨设备共享：App failure card 的 Retry 走 session RPC
  `retryFailedTurn`（CLI 写入 metadata 后用 system nudge 继续原失败 turn，不产生第二条
  App 用户气泡）；Switch 走 session RPC `switchAndContinue`（App 传目标 tier label/code，
  CLI 更新当前模型、写入 `action: 'switched'` metadata，再用 system nudge 继续原失败 turn，
  同样不产生重复用户消息/气泡）；旧 CLI 对两者回退到随重发 prompt 的 meta。CLI 将
  `failureResolutions` 写入 session metadata（保留最近 250 条）；App `MessageView` 读取
  metadata 并显示 `Retried` / `Switched to X`，action 随之隐藏。失败卡 resolution key 使用
  稳定 envelope id（`Message.realId`），避免 reducer 内部 id 在不同设备/冷启动变化。
  `New chat` 不向旧会话发 prompt，改为通过 session RPC `failureResolution`
  （`action: 'handled'`）写入同一 metadata，App 端 best-effort 发送并正常跳转 `/new`；
  其他设备同样显示 `Handled` 并隐藏动作。新增 CLI integration、failureActions 单测与
  `/dev/turn-fold-baseline?state=shared-failure` fixture，Web/iOS 均覆盖。
- 对齐问题卡命名：`request_user_input` 与 `ask_user_question` 统一复用
  `AskUserQuestionView` / knownTools / fold 保留语义；此前只有 `request_user_input` 在折叠判断中
  出现，实际 ToolView 与 detail registry 未注册，导致视图缺失。新增 `/dev/turn-fold-baseline?state=question`
  fixture、Web 测试与 iOS baseline 断言。随后补 answered 表单：保留完整问题/选项与选中
  radio/checkbox，只读禁用 Submit，并新增本地化 `Choose one` / `Choose any` 规则行。
- 对齐 configuration 变更通知：session protocol 新增 `configuration` 事件（`changes` 含
  `field` / `before` / `after`）；CLI `handleUserMessage` 在 profile / 模型 / effort / 权限变化时、
  发送 reply 前发出通知；App normalizer 归一化为 `agent-event`，`MessageView` 按编译进 metadata 的
  operatingModes 解析权限名称、按本地 profiles/built-in profiles 解析 profile 名称，并渲染为可见
  通知行（不随 turn 折叠）。新增 mapper/integration、
  typesRaw 测试以及 `/dev/turn-fold-baseline?state=configuration` fixture，Web Playwright 与
  iOS baseline Maestro 追加断言及截图。
- 对齐 tool compact 活动行：`ToolView` 的紧凑行按官方 `ToolWords` 语义渲染本地化 verb
  （Read/Reading/Edit/Editing/Explore/Bash/Shell/Spawning…）+ subject（路径/命令/pattern），
  扩展 bash/exec/shell/command/run 与 terminal input 使用 mono；`toolActivity.ts` 从
  Edit/MultiEdit/Write/apply_patch 输入计算 `+N` / `−N` 行数并保留图标/状态。新增 helper
  单测，Web baseline 断言 verb/subject/diff counts，iOS baseline flow 断言对应 testID。
  运行中的 compact 行按官方把 spinner 放入 glyph 槽并移除 trailing elapsed/status；grouped
  section 的 kind 名称复用本地化 verb key（如 `Bash · 读取`）。compact 行补充本地化
  accessibilityLabel，并长按把 subject 交给消息 hold/copy overlay（对齐官方 tool row 长按复制）。
- 对齐 compact tool 行的状态/输入/等待/Web 动词：按官方 Desktop `toolVerb` /
  `toolCallStillGlyph`，`toolActivityVerbKey` 新增 stopped（denied/canceled/tool-use-error →
  `Stopped`，spawn → `Stopped spawning`）、terminal input（`write_stdin`/`BashInput` 等 →
  `Typing`/`Typed`，不再误报 `Edited`）、wait（`wait`/`wait_until`/`wait_agent` →
  `Waiting`/`Waited`，`wait`/`wait_until` 以 clock glyph 替代 running spinner）、WebSearch →
  `Searching`/`Searched`、WebFetch → `Fetching`/`Fetched`；新增 10 个本地化 key 覆盖全部
  locale。`/dev/tools2` 增加 Activity Verbs fixture 与 iOS `.maestro/tool-views.yml` 断言，
  Web Playwright 与 iOS Maestro 均通过，截图见
  `.dev-loop/artifacts/tool-views-activity-verbs-ios.png` 与
  `.dev-loop/artifacts/activity-verbs-web.png`。
- 对齐 compact tool 行的 wait subject 与未知工具命名：新增 `toolActivityWaitSubject`
  （`wait` 从 `duration` 或 days/hours/minutes/seconds 生成 `for 30 seconds`，`wait_until`
  从 `at` 生成 `until <at>`）与 `humanizeToolActivityName`（对照官方 Desktop
  `humanizeToolName`，无已知标题/描述的工具把 `send_agent_message` 显示为
  `Send agent message` 而不是 `Used send_agent_message`）。`/dev/tools2` Activity Verbs
  fixture 增加 unknown tool 行，Web/iOS 断言更新；截图已刷新。
- 对齐 Skill 详情展示：`SkillView` 在详情页使用标准 `toolFullViewStyles.section` 边距，
  展示 skill 名与完整 args，新增 `skill-full` / `skill-name` / `skill-args` testID、fixture、
  Web 断言与 iOS `.maestro/tool-detail.yml` 步骤。
- 对齐 MCP 详情页：新增 `MCPFullView`，展示 `MCP: Server Tool` 标题、Arguments JSON、
  Output（最多 5 行 + `… N more` 本地化计数）与 error box；`getToolFullViewComponent` 对
  `mcp__*` 统一分派；新增 `tools.fullView.moreLines` 文案（全 locale）、7 行结果 fixture、
  Web 断言与 iOS `.maestro/tool-detail.yml` 步骤；同时给 tool-detail flow 的 read-file/mcp
  滚动加 `centerElement` 稳定点击。
- 对齐 terminal input compact subject：新增 `toolActivityTerminalInputSummary`（官方
  Desktop `terminalInputSummary` 语义），`write_stdin` / `BashInput` / `send_command_input` /
  `TaskInput` 行显示实际输入（`y`、多行折叠为 `first … +N lines`、控制字符以 `^C` 形式），
  无输入时回退 session id；helper 单测与 Activity Verbs/Web/iOS 断言刷新。
- 对齐 Task/Agent 失败详情 outcome：`ToolFullView` 为 Task/Agent/Workflow 在 error 时追加
  `ToolFullOutcome` 错误框（无 result 时回退通用 Error 文案），completed 时仍由 TaskView 展示
  结果；新增 `task-error` fixture、Web 断言与 iOS `.maestro/tool-detail.yml` 步骤。
- 对齐 CodexPatch/GeminiPatch 多形状输入：`parseCodexPatchFiles` 支持 map 与 list
  `changes`，以及 add/modify/delete、`kind.type`/`type` + content、`diff`/`unified_diff`
  （unified diff 与整文件 diff）；`ApplyPatchFull`、`toolActivityStats` 共用并计算新增/删除
  行数。新增 helper 单测与 `codex-patch-list` fixture / Web 断言，iOS tool-detail flow 回归
  通过。
- 对齐 diff/patch 详情 outcome：`ToolFullView` 在 specialized diff/patch view 后渲染
  `ToolFullOutcome`（完成时显示工具 output，失败时显示 error box，`apply_patch` 已有错误框时
  不重复），覆盖 Edit/Write/MultiEdit/apply_patch/CodexPatch/GeminiPatch/CodexDiff/GeminiDiff/
  Cursor edit 等；新增 `edit-error` fixture、Web 断言与 iOS `.maestro/tool-detail.yml` 的
  outcome 断言；并修正 tool-detail flow 中 read-file 的滚动方向。
- 对齐 grouped section kind 命名：`toolSectionKindName` 新增 WebSearch → `Searched`、
  WebFetch → `Fetched`、terminal input → `Typed`、wait → `Waited`、spawn → `Spawned`，
  `toolSectionVerbKey` 复用已有本地化 activity key；新增 mixed-summary baseline fixture、
  helper 单测、Web 与 iOS 断言/截图。
- 对齐 live turn 的等待/提问相位：新增 `toolActivityLivePhase`（question > wait >
  ordinary tools），`ChatList` live line 在 running wait 时显示 `Waiting`、在 pending
  question 时显示 `Waiting for your answer`（新增 `session.awaitingAnswer` 全 locale 文案），
  不再统一显示 `Calling tools`。新增 `waiting` baseline fixture、Web/iOS 断言与截图；
  helper 单测覆盖优先级。
- 对齐 ToolSummary 显示字段：新增 `toolActivitySummarySubject`，按官方 ToolSummary 的
  50 个 described 工具与 fallback 字段映射（如 `send_agent_message.explanation`、
  `read_agent_history.query`、`move_vault_file.path/toPath`）生成 compact subject；未知工具
  与 MCP 不接受任意 `name`/`description`/`title` 参数当标签；文本按空白归一化并限制 120
  Unicode scalar。支持 `request_user_input` questions 首个非空问题。helper 单测与
  Activity Verbs send_agent_message fixture 覆盖，Web/iOS 断言与截图已刷新。
- 对齐 Gemini `execute` 标题描述解析：新增 `toolActivityTrailingParenthesis`
  按官方 `trailingParenthesis` 语义读取末尾括号（支持嵌套 `rm a (x (y)` → `x (y`，
  结尾 `(Remove (old) file)` 返回 nil），`knownTools.execute` 与 `GeminiExecuteView` 共用；
  fixture 改为嵌套括号样例，helper 单测与 Web/iOS 断言通过。
- 对齐 CodexPatch/GeminiPatch diff stats：`toolActivityStats` 解析 `changes` 结构的
  add/modify/delete 计算 `+N` / `−N`，compact 行与 `apply_patch` 一样显示增删行数；新增
  helper 单测与 Activity Verbs CodexPatch fixture，Web/iOS 断言与截图刷新。
- 对齐 MCP 行命名与图标：Web/Desktop compact MCP 行使用官方 Desktop 的
  `server · tool` subject（如 `Explored linear · create_issue`），iOS 保持
  `MCP: Linear Create Issue`；`ToolHeader` 为 MCP 工具使用 extension-puzzle 图标。新增
  Activity Verbs MCP fixture、Web/iOS 断言与截图刷新。
- 对齐 `request_user_input` 嵌套 input 结构：新增 `askUserQuestionQuestions`
  读取 `{ questions }` 与 `{ input: { questions } }` 两种形状，`AskUserQuestionView` 与
  `knownTools` title/subtitle 共用；question fixture 改为官方嵌套 shape，helper 单测 + Web
  `request_user_input renders the question card without folding` 与 iOS 定向 Maestro 均通过；
  同时给 `.maestro/turn-fold-baseline.yml` 的 question 入口加 `centerElement` 稳定滚动点击。
- 对齐 prompt 不在加载窗口内的 failure 动作：`ChatList` 不再要求 `prompt !== null` 才显示
  Retry / Switch；Happy Harness 的 retryFailedTurn / switchAndContinue session RPC 不依赖
  App 里的原始 prompt，旧 CLI 回退 resend 无 prompt 时自然无操作。新增
  `/dev/turn-fold-baseline?state=outside-failure` fixture（只有 failure 事件、无 user prompt）、
  Web Playwright 与 iOS `.maestro/turn-fold-baseline.yml` 步骤，点击 Retry 后显示
  `Retried` 并隐藏动作；截图见
  `.dev-loop/artifacts/turnfold-baseline-web-outside-failure.png` 与
  `.dev-loop/artifacts/turnfold-baseline-ios-outside-failure*.png`。
- 对齐 ExitPlanMode 权限决策：PermissionFooter 为 plan 工具新增
  `Yes, allow everything during this session`（`sessionAllow(..., 'bypassPermissions')` 并更新
  本地 permission mode，按钮 testID `permission-approve-everything-<id>`），`Yes` 对 plan
  工具传 `mode: 'default'`；pending permission 现在展示待决策的 input body（如计划 markdown /
  edit diff），对应官方 `awaitingDecision body = full.inputOnly`。新增
  `ExitPlanMode` pending fixture、Web 断言与 iOS `.maestro/tool-views.yml` 权限步骤，
  同时修复 dev `Permission States` 过滤不显示权限 fixture 的问题。新增
  `claude.permissions.yesAllowEverything` 全部 locale 文案；截图见
  `.dev-loop/artifacts/exit-plan-permissions-ios.png` /
  `exit-plan-permissions-web.png`。
- 对齐 media 行内预览：`ToolView` compact 行不再只给 `view_image` 显示预览，只要工具结果
  带结构化 image payload（CLI mapper 对任意带 image block 的工具都会输出
  `{path, mime_type, data, bytes}`）就在行下渲染图片预览；Activity Verbs fixture 增加
  `codex_imagegen` 图片结果行，Web/iOS 断言与截图更新（`activity-image-preview`）。
- 对齐 task / wakeup 详情：`toolFullViewRegistry` 注册 `TaskCreate` / `TaskUpdate` →
  `TaskTrackerView`、`ScheduleWakeup` → `ScheduleWakeupView`；TaskTracker 详情展示
  `#taskId` + 状态图标/颜色，ScheduleWakeup 详情展示倒计时。新增
  `/dev/tool-detail?kind=task|wakeup` fixture、Web 断言与 iOS `.maestro/tool-detail.yml`
  步骤，截图见 `.dev-loop/artifacts/tool-detail-task-ios.png` /
  `tool-detail-wakeup-ios.png`。
- 对齐 Gemini `execute` 工具详情：`GeminiExecuteView` 保留 command / cwd / description，
  并改用 `CommandView` 展示执行结果中的 stdout、stderr 与 error（此前只显示命令，不显示输出），
  增加 `gemini-execute-full` testID、`/dev/tool-detail?kind=execute` fixture、Web 断言与 iOS
  `.maestro/tool-detail.yml` 步骤，截图见 `.dev-loop/artifacts/tool-detail-execute-ios.png` /
  `tool-detail-execute-web.png`。
- 对齐 patch / diff 工具详情：`ApplyPatchFull` 同时解析 `apply_patch` 文本与
  CodexPatch/GeminiPatch 的 `changes`（add/modify/delete → per-file old/new），新增
  `parseCodexPatchChanges` 单测；`toolFullViewRegistry` 注册 `CodexPatch` / `GeminiPatch` →
  `ApplyPatchFull`、`GeminiDiff` → `CodexDiffView`、`write` → `WriteViewFull`、
  `search_replace` → `EditViewFull`。新增 `/dev/tool-detail?kind=codex-patch` fixture、
  Web 测试与 iOS `.maestro/tool-detail.yml` 断言，截图见
  `.dev-loop/artifacts/tool-detail-codex-patch-ios.png` /
  `tool-detail-codex-patch-web.png`。
- 对齐 terminal 工具详情：`toolFullViewRegistry` 增加 `CodexBash` / `GeminiBash` /
  `shell` / `run_terminal_command` → `BashViewFull`；`BashViewFull` 用
  `toolActivityTerminalCommand` 解析 `parsed_cmd` / command 数组（含 `bash -lc` 解包）/
  `exec_command.cmd` / `execute.title`，并正确拆分 structured result 的
  `{stdout, stderr}` 与 CodexBash 的 `{output, stderr}`（此前 stderr 丢失），增加
  `bash-full` testID。新增 `/dev/tool-detail?kind=codex-bash` fixture、Web 测试与 iOS
  `.maestro/tool-detail.yml` 断言，截图见
  `.dev-loop/artifacts/tool-detail-codex-bash-ios.png` /
  `tool-detail-codex-bash-web.png`。
- 对齐未知 / MCP 工具详情命名：`ToolHeader` 在没有 provider title / knownTools 时，
  MCP 工具显示 `formatMCPTitle`（`mcp__linear__create_issue` → `MCP: Linear Create Issue`），
  其他未知工具用 `humanizeToolActivityName`（`read_agent_history` → `Read agent history`）；
  空/裸 tool name 的 title 不覆盖回落。`GenericToolBody` 在有 provider title 但无 description
  时用 title 作为 Description（对齐官方 `ToolFullGeneric`）。新增
  `read-named` / `bash` / `mcp` / `unknown` / `unknown-titled` fixture 与 Web 断言，截图见
  `.dev-loop/artifacts/tool-detail-web-unknown-header.png`。
- 对齐工具详情标题：`ToolHeader` 按官方 `ToolFullPresentation.title` 取值——shell control
  显示本地化控制 label（如 `Sending input to shell (7)`），terminal 工具显示实际执行命令
  （`Bash` command / `bash -lc` 解包 / `CodexBash` parsed_cmd / `exec_command` cmd /
  `execute` title），provider 显式命名的调用（非裸 tool name）保留 title，否则回退
  `knownTools.title`；terminal / shell control 不再重复显示副标题。新增
  `toolActivityTerminalCommand` 单测、`/dev/tool-detail?kind=read-named|bash` fixture、
  Web 断言与 iOS `tool-header-title` 断言，截图见
  `.dev-loop/artifacts/tool-detail-terminal-header-web.png`、`tool-detail-named-header-web.png`、
  `tool-detail-shell-control-ios.png`。
- 对齐 shell control 详情：新增 `shellControlDetail` 与 `ShellControlFull`，为
  `write_stdin` / `BashInput` / `send_command_input` / `BashOutput` /
  `get_command_or_subagent_output` / `kill_session` / `BashStop` /
  `kill_command_or_subagent` 在详情页显示终端面板（本地化 `Stopping shell (id)` /
  `Reading shell output (id)` / `Sending input to shell (id)` /
  `Waiting for shell output (id)` + 输出）以及 `Input` 区块展示输入字符，与官方
  `shellControl` / `ToolFullTerminal.controlInput` 对齐。新增 `input` 与 4 个
  `tools.shellControl` 本地化 key（覆盖全部 locale）、helper 单测、
  `/dev/tool-detail?kind=shell-control` fixture、Web 与 iOS `.maestro/tool-detail.yml`
  断言；截图见 `.dev-loop/artifacts/tool-detail-shell-control-ios.png` 与
  `.dev-loop/artifacts/tool-detail-web-shell-control.png`。
- 对齐工具详情页的 session root 路径：消息详情页把 `session.metadata` 传给 `ToolHeader`
  与 `ToolFullView`，`ToolHeader` 接收 metadata 并用 `resolvePath` 显示相对 session root 的
  Read/Edit 标题（seeded fixture 的 `/tmp/happy-dev-session/demo.ts` 显示为 `demo.ts`），
  `ToolFullView` 的子视图同样拿到 metadata。新增 `/dev/tool-detail?kind=read-absolute&root=/demo`
  fixture 与 `read-tool-file` 断言、`tool-header-title` testID，Web 既有 tool-row-detail 测试和
  iOS `.maestro/tool-detail.yml` 覆盖，截图见
  `.dev-loop/artifacts/tool-detail-read-root-ios.png`。
- 对齐未知工具 compact subject：非 MCP、无 knownTools、无显式 title/description 的未知工具
  在非 generic 动词行也使用 `humanizeToolActivityName` 作 subject（如 `list_tasks` →
  `Explored List tasks`，不再露出 `list_tasks`），generic 动词行保持 humanize 名称作 verb。
  Activity Verbs fixture 增加 list_tasks 行，Web/iOS 断言与截图已刷新。
- 对齐 Happy Harness `create_task` / `create_bot` 行语义：二者不是 subagent spawn，
  从 spawn 动词族移除；未知工具在 generic verb 情况下统一用 humanize 工具名作 verb，
  若参数带 description/title 则保留为 subject（`create_task` → `Create task Track the cache fix`，
  不再显示 `Spawning create_task`）。Activity Verbs fixture 增加 create_task 行，Web/iOS 断言
  更新，截图已刷新。
- 对齐 Task/Agent compact 行 subject：Task/Agent 带 `input.model` 时，`extractSubtitle`
  返回模型名，原先 compact 行会把 subject 覆盖成 `Sonnet` 而丢失任务描述；现将
  spawn 工具族的 compact subject 固定优先 `toolTitle`（任务 description），模型只留在详情
  页 subtitle，与官方 compact label 以 description 为准一致。fixture 为 Task 加上
  `model: claude-sonnet-4-6`，Web 断言 subject 为 `Explore the cache` 且不含 `Sonnet`，
  iOS Maestro 增加同一文本断言；截图已刷新。
- 对齐 Task/Agent compact 行：把 `Task` / `Agent` 纳入 agent-spawn 动词族（`Spawning` /
  `Spawned` / `Failed to spawn` / `Stopped spawning`），并让 `knownTools` 的标题优先使用任务
  `input.description`（与官方 knownTitle 一致，subagent_type 只作回退），不再显示
  `Used Explore`。`/dev/tools2` Activity Verbs fixture 增加 Task 行，Web/iOS 断言更新，
  截图见 `.dev-loop/artifacts/tool-views-activity-verbs-lower-ios.png`。
- 对齐 TodoWrite / ExitPlanMode 详情：此前 compact 行点击进入详情页时因
  `toolFullViewRegistry` 未注册而回退 raw JSON；现注册既有 `TodoView` /
  `ExitPlanToolView`，分别展示按状态着色的 ☑/☐ 清单（completed 删除线、in_progress 蓝色、
  pending 灰色，优先使用 result.newTodos）与 Markdown 计划。新增
  `/dev/tool-detail?kind=todo|plan` fixture、Developer Tools 入口、Web 测试与
  `.maestro/tool-detail.yml` 断言，截图见
  `.dev-loop/artifacts/tool-detail-web-{todo,plan}.png` 与
  `.dev-loop/artifacts/tool-detail-ios-{todo,plan}.png`。
- 对齐结构化工具详情：新增 `ReadViewFull` / `SearchViewFull` 与 `toolResultParsing.ts`，
  覆盖 Happy Harness 结构化结果、Gemini `file` wrapper、`{ success, result }` wrapper 和
  文本 footer；展示文件/行范围/truncation/pattern/path/glob/file type/output mode/文件数/
  匹配数及结果正文。legacy snake_case 工具（`read_file` / `edit_file` / `write_file` /
  `list_files` / `search_files`）同样映射到对应结构化详情视图，parser 支持 `entries` 与
  `matches` 数组；新增 `/dev/tool-detail?kind=read|glob|grep|read-file|edit-file|write-file|list-files|search-files`
  fixture 与 Developer Tools 入口；新增 `ViewImageFull` 展示 `view_image` 的路径 / MIME /
  字节数并渲染 base64 图片（`/dev/tool-detail?kind=view-image`）；CLI mapper 将 image output
  block 转为结构化 `{ path, mime_type, data, bytes }` 工具结果，真实会话也能展示，并在 transcript
  的 compact tool 行下方内联预览图片；`apply_patch` 解析
  `*** Add/Update/Delete File` 为逐文件 diff 视图（`/dev/tool-detail?kind=apply-patch`）。
  Web Playwright 与 iOS `.maestro/tool-detail.yml` 均通过，截图见
  `.dev-loop/artifacts/tool-detail-{web,ios}-*.png`。
- 对齐 compaction：session protocol 新增 `compaction` 事件（`compactionId` / `status` /
  `trigger` / `tokensBefore` / `tokensAfter` / `failureReason` / `startedAt` / `completedAt`）。
  CLI 在 `beforeCompaction` / `afterCompaction` 发出 running → completed/cancelled/failed，
  `/compact` 触发独立 manual compaction turn（turn reason `compaction`），并按
  `knownModels.autoCompactWindow` 在 `prepareInference` 自动压缩；完成后用 replacement
  context 粗略估算 `tokensAfter`。App normalizer 归一化为 `agent-event`，reducer 按
  `compactionId` 原地更新同一行（`compactionMessages` 随热缓存序列化），completed 清空
  context usage 但保留 provider model；`MessageView` 以官方 tool activity 行风格渲染本地化
  `Compacting context` / `Compacted context` / `Compaction failed` 与
  `249k → 5.3k tokens` token 区间（funnel-outline 图标，失败用 alert 图标与 error 色）。新增
  `/dev/turn-fold-baseline?state=compaction` fixture、Web Playwright 与 iOS baseline Maestro
  断言，截图见 `.dev-loop/artifacts/turnfold-baseline-{web,ios}-compaction.png`。Compaction 行可点击
  进入官方 `ToolDetail` 同形的 compaction 详情页，展示状态、Before/After token 区间与失败原因
  （`CompactionFullView` / `/dev/compaction-detail`），Web 与 `.maestro/compaction-detail.yml`
  均覆盖并截图。

- 恢复加密 `file` 附件链路并对齐官方 `FileView`：从历史实现恢复 NaCl
  `crypto_secretbox` 二进制 blob 加解密（`encryption/blob.ts`），`Encryption` 增加
  master / per-session blob key 派生与 `getSessionBlobKey`，新增
  `sync/apiAttachments.downloadEncryptedAttachment`（`request-download` → 解析相对 URL →
  loopback host 修正 → 仅本地 server URL 带 Bearer → GET 密文）与
  `hooks/useAttachmentImage`（LRU 缓存 + in-flight 去重 + MIME 探测 → data URI），并新增
  `views/FileView`：图片按官方尺寸规则（最大 280×360，缺省 4:3 → 280×210，且不宽于所在行）内联渲染，
  thumbhash 作为 placeholder，失败时显示右上角 24pt 告警徽标与文件名；非图片附件显示文件
  行（图标 + 名称 + 大小）。`ToolView` 将 `file` 作为裸附件渲染（不再落入原始 JSON 卡片），
  `typesRaw` 归一化保留 `mimeType`。新增 `blob.test.ts`、`apiAttachments.test.ts`、
  `encryptionBlobKey.test.ts`、`useAttachmentImage.test.ts` 与 `typesRaw` mimeType 断言，覆盖 secretbox 往返/篡改/截断、
  legacy vs session blob key、本地与 S3 下载鉴权、相对/loopback URL；`/dev/tools2` 增加
  File Attachments fixture，Web Playwright 与 iOS `.maestro/tool-views.yml` 覆盖裸附件渲染与
  图片尺寸断言，截图见 `.dev-loop/artifacts/file-attachments.png` 与
  `.dev-loop/artifacts/tool-views-file-attachments-ios.png`。

- 对齐 Write 新文件呈现：`DiffView` / `ToolDiffView` 增加 `newFile` 模式，按官方
  `DiffRowSelection.listing` 把新增行画成普通 listing 行（无 `+` 标记、无 added 着色、无
  `@@` hunk bar，仅保留新行号）；`Write` / `WriteViewFull`（含 legacy `write_file`）与
  `apply_patch` / `CodexPatch` / `GeminiPatch` 的 added 文件启用该模式。新增
  `countNewFileLines` 还原官方 `ChatToolPresentation.newFileLines`（`file_path` + `content`
  行数，末行换行不计数），详情页 headerRight 对有效 Write 显示本地化 `NEW +N` badge
  （`NewFileBadge` / `ToolHeaderRight`，其它工具保持原状态指示器）。新增
  `/dev/tool-detail?kind=write` fixture 与 Developer Tools 入口、`newFile.test.ts`、Web
  Playwright 断言（listing 行号/无 `+`/badge 文本）与 iOS `.maestro/tool-detail.yml` 断言，
  i18n `tools.newFile.badge` 覆盖全部 locale；Web 截图见
  `.dev-loop/artifacts/tool-detail-web-write-new-file.png` 与
  `.dev-loop/artifacts/tool-detail-write-new-file-ios.png`。

- 对齐 compact tool 行的写入动词与缺失文件 subject：`Write` / `write_file` /
  `write_artifact_file` 按官方 Desktop `toolAction` 使用 `Writing` / `Wrote`（不再显示
  `Editing` / `Edited`），新增本地化 `tools.activity.writing` / `wrote`；`Read` / `Edit` /
  `MultiEdit` / `Write` 等文件工具在参数尚无路径时 subject 使用本地化 `a file`
  （`tools.activity.file`），不再拼出 `Editing Edit File` / `Read Read File`。新增
  `toolActivityMissingFileSubject` helper 与单测；Activity Verbs fixture 增加 Write 与
  缺路径 Edit 行，Web Playwright 与 iOS `.maestro/tool-views.yml` 覆盖 `Wrote new.ts`、
  `+2` 与 `Editing a file` 断言，截图见
  `.dev-loop/artifacts/activity-write-verbs.png` 与
  `.dev-loop/artifacts/tool-views-activity-write-ios.png`。

- 对齐 compact 文件工具行的“打开文件”入口：按官方 Desktop `toolSubjectPath` 新增
  `toolActivityOpenableFilePath`（读取 `file_path` / `filePath` / `path` /
  `notebook_path`，排除 artifact 文件工具），带路径的 compact 行尾部渲染 eye 按钮，点击跳转
  `/session/[id]/file?path=...` 文件查看器；新增本地化 `files.openFile` 覆盖全部 locale。
  新增 helper 单测、Activity Verbs fixture 的 Write 行 sessionId 与 Web Playwright 断言
  （可见性、非文件工具不出现、点击跳转 URL）；iOS `.maestro/tool-views.yml` 增加
  `tool-call-activity-write-open-file` 断言，截图见
  `.dev-loop/artifacts/activity-write-verbs.png` 与
  `.dev-loop/artifacts/tool-views-activity-open-file-ios.png`。

- 对齐最新官方 Desktop `ToolSummary` 细节：`copy_vault_file` / `move_vault_file` /
  `move_vault_folder` 将 `path` 与 `toPath` 组合为 `path → toPath`；
  `request_user_input` / `ask_user_question` 多问题以 ` · ` 连接全部非空问题；
  `send_agent_message` 优先 `textShort` 再回退 `explanation`；补齐
  `create_vault_surface.name` 映射；summary 超过 120 个 Unicode 码点时截断为 119 字符 +
  `…`（不再直接硬切）。新增 `toolActivity.test.ts` 断言与 Activity Verbs 的
  `activityTextShort` fixture（`textShort` 覆盖 `explanation`），Web Playwright 与 iOS
  `.maestro/tool-views.yml` 断言，截图见
  `.dev-loop/artifacts/activity-tool-summary.png` 与
  `.dev-loop/artifacts/tool-views-activity-summary-ios.png`。

- 对齐官方 Desktop artifact/page 动词：按 `ARTIFACT_TOOL` 规则为
  `create_artifact`（Creating/Created）、`edit_artifact_files`（Opening/Opened）、
  `update_artifact`（Updating/Updated）、`show_page`（Showing/Showed）提供专用 compact 动词，
  不再落入 `Used` / humanize 名称；新增 8 个本地化 `tools.activity.*` key 覆盖全部 locale。
  新增 `toolActivity.test.ts` 断言、Activity Verbs 的 `activityCreateArtifact` fixture，
  Web Playwright 与 iOS `.maestro/tool-views.yml` 断言，截图见
  `.dev-loop/artifacts/activity-artifact-verbs.png` 与
  `.dev-loop/artifacts/tool-views-activity-artifact-ios.png`。

其余 Phase 5 项暂无待排期条目。

## 开放问题

1. 长期是继续在旧 session protocol 上适配，还是迁移官方 AgentWire API？
2. 是否愿意引入 `@slopus/happy-agent-modules` 完整模块，还是继续精简自研工具？
3. DeepSeek 的图片输入能力是否所有模型/endpoint 都支持，必要时是否需要按模型声明
   `inputTypes`？
4. 是否将官方 iOS `TurnFold` 的“默认折叠中间文本”行为同步到 App（会改变现有阅读体验）？
   **已决定并实现（2026-12-26）**：iOS 折叠中间 assistant 文本、只保留最终回答；Web/Desktop
   保留全部 agent 回复（各自跟随官方平台差异）。差异对照与验证见
   `docs/plans/turnfold-rendering-baseline.md`。

- 2026-12-27：Agent API 事件流 `/r/<tag>/v0/events/stream` 复用 `agentwire-sse` 的 nginx 长连接
  配置思路，需要同等 `proxy_buffering off`；relay feature 与 daemon capability 使用独立的
  `agent-api-sse`，旧 relay 立即返回 `agent-api-sse-unsupported`。
