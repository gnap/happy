# Happy Harness 与官方 iOS / Desktop 对拍及后续对齐

**状态：2026-12-25 已完成第一阶段（prompt / tools / DeepSeek 路由，commit `21dacd0ed`）。
后续阶段待排期。**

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
- 保留旧 snake_case 工具面给 `codex` / `grok` / `foreign` 等 provider。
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

### Phase 2：其余 model-native 工具面

- `codex`：`exec_command` / `apply_patch` / `write_stdin` / `kill_session` / `view_image`
  等 Codex 原生工具面，以及 Codex 风格 prompt。
- `grok`：Grok 原生工具名（`run_terminal_command`、`read_file`、`write`、`search_replace`、
  `list_dir`、`grep` 等）。
- `codex` / `grok` 的 `toolPolicy` 和 UI 卡片同步覆盖（现有 `knownTools.tsx`
  已有部分 Claude/Codex 模板，需要核对参数和权限文案）。

### Phase 3：官方 prompt / modules 补齐

- 对齐官方 `SystemPromptModule` 的动态部分：
  - `AGENTS.md` 变化时向会话注入 superseding notice，而不是每次只刷新 system prompt；
  - skills / documentation / available models 环境信息；
  - 权限模式与 sandbox 的完整文案。
- 评估直接复用 `@slopus/happy-agent-modules`（`SystemPromptModule`、`ComputeModule`、
  `SkillsModule` 等）替代当前自研 tools，缩小与官方 runtime 的长期差异。
- 视需要升级 `@slopus/happy-providers`（当前 `0.0.61`，官方本地 checkout 为 `0.0.65`）
  并复核 `patches/@slopus+happy-providers+0.0.61.patch`。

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

如果继续 A，建议仍做以下增量对齐：

- App `ChatList` 对齐官方 `TurnFold` 语义：已结束 turn 默认折叠中间 assistant 文本与工具步骤，
  保留最终回答 + trace 开关（当前只折叠工具，不隐藏 assistant prose）。
- `knownTools.tsx` / `ToolView` 增加原生 `Bash/Read/Edit/Write/Glob/Grep` 的结构化展示
  （当前已有基础标题/参数解析，可进一步对齐 `presentation`）。
- 富内容：compaction / configuration / failure / 问题卡片的 UI 表达；
- 流式：评估把文本块 flush 改成更细粒度 partial/delta（阶段一暂未改）。

### Phase 5：验证扩展

- 补跑 vault profile live lane（需要隔离 relay/vault 配置）。
- 增加 DeepSeek 真实模型的输出分布回归：统计 tool call 次数与最终 assistant 文本长度，
  对比新 prompt/tools 前后的变化。
- 对比官方 iOS / Desktop 的 turn folding 截图，形成渲染验收基准。

## 开放问题

1. 长期是继续在旧 session protocol 上适配，还是迁移官方 AgentWire API？
2. 是否愿意引入 `@slopus/happy-agent-modules` 完整模块，还是继续精简自研工具？
3. DeepSeek 的图片输入能力是否所有模型/endpoint 都支持，必要时是否需要按模型声明
   `inputTypes`？
4. 是否将官方 `TurnFold` 的“默认折叠中间文本”行为同步到 App（会改变现有阅读体验）？
