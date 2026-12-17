# Happy Agent 作为 agent harness 集成 + desktop 兼容 — 可行性

**状态：2026-12-16 已改为 in-process `happy-agent` harness 路线（legacy Happy session 的新
flavor），原 rig 运行时/直连接入方案已被替代。** `packages/happy-cli/src/happy-agent/` 在普通
Happy session 进程里运行 Happy Agent loop，App 通过现有会话通道同步；旧 rig metadata/components、
`/dev/agent-direct` 和 Tauri Unix-socket 代理已删除。下文 §1–§8 是 2026-12-14/15 的历史调研，
其中“推荐 A / 不推荐 B”的结论已被这次实施反转，只保留作背景。

## 当前实现与剩余 scope（2026-12-16）

### 已落地

- **CLI in-process harness**：`packages/happy-cli/src/happy-agent/*`，依赖
  `@slopus/happy-agent-base` + `@slopus/happy-providers`；创建普通 Happy session
  (`flavor: happy-agent`)，每个 session 在 `~/.happy/happy-agent/<tag>/agents.sqlite` 拥有自己的
  持久 agent store，支持 resume、local-first/offline 重连和 LAN socket。
- **Runner 能力**：Anthropic/Claude 与 OpenAI/Codex profile env 的 provider 解析；profile env
  中途变化会重建 provider 并刷新 metadata；内置 `bash`、`read_file`、`write_file`、`edit_file`、
  `list_files`、`search_files` 和同步 `create_agent` 子 agent（可在 Happy harness 或外部 Claude
  Code / Codex CLI harness 上运行）；App 权限 RPC/协议 envelope 桥接；session protocol mapper
  （text/reasoning/tool/turn/usage）、steering/queue、子 agent 列表与流式 transcript。
- **App 接入**：`happy-agent` agent type/profile env/sibling prefill；新会话创建与
  daemon/control/LAN spawn；happy-agent 会话 UI、工具标题/复制/turn summary、pending approvals、
  按需加载且无 sidechain 的 subagent 展示；Antigravity OAuth profiles 与 Tauri 原生菜单。
- **启动与恢复**：各 runner 复用 local-first session startup（`b2d25bb0f`）；daemon 重启时从本地
  log 恢复 profile env（`ad57da9b9`）；daemon 会话 socket/归档状态稳定化（`4d62373ea`）。

### 已落地（2026-12-17，`083ccac56`）

- **会话级权限记忆**：`HappyToolSessionAllowlist` 让 `approved_for_session` 记住普通工具名或
  `bash(<exact command>)`，同一会话后续相同调用直接放行；App 的 `PermissionFooter` 对
  `bash`/`Bash` 使用一致的 `bash(<command>)` key。
- **Sandbox 生效**：`toolSandbox.ts` 接入 `@anthropic-ai/sandbox-runtime`；文件工具按
  `denyRead/allowWrite/denyWrite` 做路径级校验，`bash` 命令经 `wrapCommand` 包裹后执行；
  macOS 初始化时跳过实际不用的 `rg` 检查（Seatbelt 直接处理 glob）。
- **Bridge / A2A / Happy platform parity**：`runHappyAgent` 启动 `startHappyServer` 与
  `BridgeSessionAdapter`，bridge/federation 白名单加入 `happy-agent`；新增 `platformTools.ts`
  提供 `change_title`、A2A inbox 读写/URI、`list_peers`、`send_to_peer`、`AskUserQuestion`；
  A2A inbox 触发、重试/退避和消费结算接入主循环；`BasePermissionHandler` 支持返回
  `updatedInput`（question 作答）。
- **更深的 agent 能力**：非图片附件写入临时文件并作为输入块交付；`create_agent` 支持
  `background` 并发子 agent 和 `agent_status`，主循环退出时中止后台任务；启动时用
  `reconcileSubagentRecords` 把崩溃遗留的 running 子 agent 标为 interrupted 并发送 stop；
  `AskUserQuestion` 走权限 RPC 并在回答后以 `updatedInput` 返回。
- **归档元数据一致性**：daemon 归档会话时经 `SessionExpectedStatusReconciler` 写 archived
  lifecycle metadata，server-only 与 LAN/runtime 客户端看到一致的归档状态。
- **验证单测**：新增/扩展 `toolPolicy`、`tools`、`toolSandbox`（含 gated integration）、
  `platformTools`、`attachments`、`subagentReconcile`、`BasePermissionHandler`、bridge
  protocol/server、`sessionExpectedStatus` 测试，共 69 条通过；CLI `yarn typecheck` 通过。
- **自动化 E2E lane**：新增 `scripts/happy-agent-e2e.mjs` 与 opt-in
  `packages/happy-app/e2e/dev-loop/happy-agent-live.test.ts`（默认 skip，需 provider
  credentials），覆盖真实回复、bash 权限审批 + session allowlist 复用、长回复 stop。

### 已落地（2026-12-17，主循环单测 + live E2E 重跑）

- **主循环状态机拆分与单测**：从 `runHappyAgent.ts` 拆出并由主循环直接使用：
  - `inboxTurnScheduler.ts`：A2A inbox 调度、受理/结算、指数退避与 4 次后标记已读；
  - `bridgeTurnTracker.ts`：bridge turn 去重、受控开启、主 agent 结算时 completed/failed；
  - `backgroundSubagents.ts`：后台子 agent 记录/上限、abort 回调、清理后通知顺序。
  新增 3 个测试文件 9 条单测；`src/happy-agent` 全量 48 passed（1 条 gated integration skip），
  CLI `yarn typecheck` 通过。
- **Live E2E 实跑**：隔离 dev-loop server/web + 隔离 CLI home（配对当前 isolated account）
  + `happy-agent` daemon，用 Anthropic profile env（DeepSeek endpoint）实跑当前工作区 bundle：
  `happy-agent-live.test.ts` 2/2 passed（14.6s），覆盖回复、bash 权限审批 + session allowlist
  复用、长回复 stop；截图更新为
  `.dev-loop/artifacts/happy-agent-live-{reply,permission,allowlist,stop}.png`。
- 发现并补记一个 dev-loop 环境前提：写 `dataEncryptionKey` 的 dataKey 会话需要
  `patches/pglite-prisma-adapter+0.7.2.patch` 已应用到 `node_modules`，否则 fresh PGlite
  写入 Bytes 后 `POST /v1/sessions` 会 P2023 失败。

### 已落地（2026-12-17，验证补齐）

- **profile env 切换**：`profileEnv.ts` 清理 `OPENAI_`/`CODEX_`/`AZURE_OPENAI_` 前缀，Claude↔Codex
  切换不会残留旧 env；`profileRuntime.ts` 抽出 provider 注册/替换、external harness 注册与
  profile 切换，新增 6 条单测。
- **单测补齐**：权限模式映射（App↔Agent Base 四模式/旧别名）、附件输入块（text + 图片/非图片）、
  AskUserQuestion 拒绝/取消/无结构化回答、profile env 切换失败保持旧 provider；CLI 相关 46 条通过。
- **Live E2E 扩展**：`happy-agent-live.test.ts` 5/5 passed（32.6s），新增 Full Access 模式工具
  免审批、非图片附件交付、AskUserQuestion 作答，并在真实 running turn 断言 chat header 标题
  shimmer；截图 `.dev-loop/artifacts/happy-agent-live-*.png`。

### 已落地（2026-12-17，live E2E 扩展与恢复修复）

- **Live E2E 扩到 9/9 passing**（`scripts/happy-agent-e2e.mjs` +
  `packages/happy-app/e2e/dev-loop/happy-agent-live.test.ts`）：
  - 外部 harness 子 agent（Claude Code）：`create_agent` 审批 → 子 agent Bash 外部权限卡片 →
    完成 → 打开子 agent chat 验证 prompt / 实际模型 / transcript → 浏览器刷新直达路由仍可读；
  - 图片附件交付（valid 1×1 PNG）与非图片附件；
  - profile env 中途切换：App 从 Session Info 切换 profile，CLI 同一进程内 provider 重建
    （`profile env changed`）且后续消息继续成功；
  - daemon 重启（现有会话进程存活并重连注册）→ `daemon restart-session`（新进程从本地 log
    恢复 profile env，同一 server session/tag 继续，主 agent SQLite 上下文记得重启前的 code word）。
- **恢复路径修复**：`fetchSessionProfileMeta` 读本地 session log 时改为最新消息优先
  （`readSessionLogPage` 返回 oldest-first，原来会恢复较早 profile；profile 变化会触发 Agent Base
  历史重置，表现为重启后上下文丢失）；新增 `fetchSessionProfileMeta.test.ts`。
- **App 修复**：`ToolView` 点击 Task/Agent/create_agent 卡优先用 `agentState.subagents` 的 canonical
  记录直达子 agent chat（不再依赖 LAN listing，server channel 也生效）；ToolView / MessageView /
  PermissionFooter 增加稳定 testID 供 E2E 定位。
- **无凭据 runner 集成测试**：新增 `packages/happy-cli/src/happy-agent/runHappyAgent.integration.test.ts`，
  运行真实 runner + SQLite + Agent Base + mapper + tools，只替换 provider/session/daemon 边界；
  覆盖 profile env 中途切换（provider/model/metadata 重建）、图片输入块交付、外部 harness
  `create_agent` 子 agent 的 prompt/startModel/model 与子 agent envelope 流。
- 说明：`runHappyAgent` 的完整编排（profile 切换、外部 harness、附件、daemon/会话恢复）现同时由
  live E2E 与无凭据集成测试覆盖。

### 仍未做（剩余 scope）

1. **Provider/profile 一致性（用户明确延后）**：`resolveHappyHarnessRuntime` 目前只识别
   Anthropic/Claude 与 OpenAI/Codex env 家族，但 App 的 `validateProfileForAgent` 对
   `happy-agent` 放行所有 profile；只有 Gemini/Antigravity 等 env 的 profile 会在启动时报错。
   模型目录也只有 env 中当前模型；需要支持其余 provider，或在 App 侧过滤/提示，并补
   per-provider 模型与 effort 目录。
2. **计划/文档同步**：本节为当前事实源；`happy-agent-direct.md` 已关闭；旧 rig 下的
   `happy-agent-harness.md` §5–§8 仅作历史参考。

### 验证计划（当前路线）

- 从 App 新建 `happy-agent` session → 发消息得到流式文本 → 工具调用/权限审批 → stop/abort；
- 权限模式（default、acceptEdits、plan、bypassPermissions）与 session 级允许；
- 中途切换 profile env 后 provider 重建、metadata 更新；
- 外部 harness（Claude Code / Codex CLI）子 agent 与权限卡片；
- 图片附件、subagent transcript 在刷新/重载后仍可读；
- local-first 离线创建、daemon 重启后恢复 profile env 与主 agent 上下文。

### 验证记录（2026-12-16）

- 部署构建：`feature/cursor-agent` `0.14.0-626a4940c`；隔离 dev-loop daemon 从该 bundle 启动，
  spawn `agent: happy-agent`（Anthropic profile env，local-first 接受 → server id 采纳）。
- 真实 E2E（web App 通过隔离 server 驱动）通过：App 列出行并打开会话 → 发送 prompt 收到真实
  provider 回复 `HAPPY-AGENT-E2E-OK` → 默认权限模式下 `bash` 工具请求出现在 App → 点击 Yes
  批准后运行并回复 `HAPPY-AGENT-TOOL-DONE` → 长按 stop 结束长回复且不泄露完成标记。
- 截图：`.dev-loop/artifacts/happy-agent-live-{open,reply,permission,tool,stop}.png`。
- 仍未覆盖（需后续补自动化）：权限模式切换、session 级允许、profile env 中途切换、外部
  harness 子 agent、图片附件、daemon 重启恢复。session 级允许已在 2026-12-17 live E2E 中覆盖。

---

## 0. 先澄清三个同名物

| 名字 | 是什么 | 在本仓库的位置 |
|---|---|---|
| `packages/happy-agent` | 旧 `@slopus/agent`，一个**控制 CLI**（列 session、发消息、读历史、stop），没有 agent loop、provider、daemon | 本仓库，**不是**下面那个 Happy Agent |
| Happy Agent daemon | 官方新运行时：daemon + SQLite + provider/harness + 自研/外包 agent loop | 独立仓库 `~/Projects/happy-agent`（pnpm workspace） |
| Happy Agent desktop client | `@slopus/happy-agent-client`，官方 desktop 用它连 daemon 的 `/v0` HTTP/SSE | `~/Projects/happy-desktop` |

本仓库的 `packages/happy-agent` 不要拿来评估；它无法运行 turn，也不能作为 harness。

---

## 1. 两边运行模型的根本差异

### 1.1 happy-cli 的 harness

- daemon `spawnHappyCLI` 起一个 **per-session happy 子进程**；该进程执行 `runClaude` /
  `runCodex` / `runCursor` / `runGemini` / `runAcp`。
- 每个 runner 自己拥有：session tag/uid、server create/adoption、消息队列、turn 生命周期、
  metadata/agentState、权限、bridge adapter、session log/outbox、daemon webhook/LAN socket。
- 新增 agent 需要改一长串 union/spawn 分支（`daemon/run.ts`、control/LAN spawn、App 的 agent
  picker/profile/model 目录等）。
- ACP 是一个通用 seam：`happy acp -- <command>` 已经可以托管任意 stdio ACP agent
  （`packages/happy-cli/src/agent/acp/acpAgentConfig.ts`、`runAcp.ts`）。

### 1.2 Happy Agent 的运行时

- **一个安装一个 daemon**；所有 agent 在 daemon 进程内运行，durable SQLite 是唯一事实源
  （`packages/happy-agent-base` 的 `AgentBase`/`AgentSystem`，process lock）。
- Agent 是 workspace 下的一条持久对话；模型、effort、permission mode 是**每条消息**的
  `mode: {providerId, modelId, effort, serviceTier, permissionMode}`，不是 session 固有属性。
- 客户端通过 Unix socket + bearer token 调 `/v0`，用 `/v0/events/stream` SSE + cursor 观察；
  provider 子进程（Claude Agent SDK、codex app-server、ACP 等）由 daemon 自己起。
- Provider = 账号（Claude/Codex/Grok/Gemini/…），harness = 谁跑 loop
  （`happy`、`claude-code`、`codex-cli`、`antigravity`、`opencode`、`acp`）。它本身已经是一个
  harness runtime，不是一个 harness 子进程。

把一个拥有全局 SQLite、多 agent、多 provider 的 daemon 塞进 happy-cli 的 per-session runner，
会产生**两套 session 身份/两套 transcript/两套停止语义**；这不是抽象层面的“加一个 agent”。

---

## 2. Happy Agent 已经内置了 Happy 集成

这是整件事的关键：它已经能作为 Happy 机器存在，不需要我们发明 bridge。

- 它会从 `~/.happy/access.key` 导入较新的 Happy 凭据（可用 `HAPPY_HOME_DIR` 改源）。
- 注册为 `machineKind: "rig"`、`client.id: "rig"` 的机器，并带 `siblingMachineId` 指向同一台
  电脑上 legacy happy CLI 注册的机器（`createHappyMachineMetadata.ts`）。
- 发布完整 catalog：providers、models、efforts、contextWindow、默认选择，以及
  `auto / workspace_write / read_only / full_access` 四种 permission mode（含展示用 `kind`）。
- 每个 primary session 会实时同步到 Happy 手机端：消息、图片、模型/effort/permission 选择、
  权限问答、stop、归档；metadata 带 `rigMetadataVersion: 1`、`client`、`provider`、
  `currentModelProviderId/currentModelCode`、`operatingModes`、capabilities、draft/lastMode。
- 它实现了 legacy 机器的 `spawn-happy-session` RPC：App 可以用
  `agent: "rig"` + `spawn-in-directory` 或 `happy-agent-spawn` target 创建 Happy Agent session
  （`handleHappySpawnSession.ts`）。所以 App 侧不需要经过另一层 happy-cli harness，
  只要 UI 会发 rig 的 spawn 形状。
- Happy Agent 的 session payload 使用自己的 per-session key，并按账户内容公钥包裹；
  App 用账户 secret 可以解开，符合现有 E2E 模型。

也就是说：**App/Tauri 看到 Happy Agent session 的正路是 Happy 协议同步，不是 CLI runner。**
Desktop 则原生连 Happy Agent daemon。

---

## 3. Desktop 兼容是什么

官方 Electron desktop **只**连 Happy Agent daemon：

- Unix socket `~/.happy/agent/server.sock` + token `~/.happy/agent/token`（或
  `HAPPY_AGENT_SERVER_SOCKET_PATH` / `..._TOKEN_PATH`）。
- `GET /v0/health` 要求 protocol ≥ 26、product version ≥ 0.4.44。
- `GET /v0/bootstrap/desktop`、`/v0/events/stream`、`/v0/agents/:id/{bootstrap,messages,send,abort,question}`。
- 它不读 happy-wire、不连 legacy server、不持有 legacy 账户内容私钥；legacy session 对它不可见、
  不可解。

因此：

- **只要 Happy Agent daemon 跑起来，desktop 就原生兼容。** 不需要改 desktop，也不需要改 server。
- 把 Happy Agent 加进 happy-cli 的 harness 列表**不会**让 desktop 看到它；desktop 只认
  Happy Agent 自己的 daemon。
- 如果希望我们的 **Tauri/RN App** 也显示 Happy Agent sessions，最省事的是让它消费 Happy Agent
  已经同步到 Happy server 的 rig 机器/session，而不是在 Tauri 里再实现一套
  `@slopus/happy-agent-client`。

---

## 4. 方案矩阵

| 方案 | desktop 不改 | server 不改 | App/CLI 可见 | 事实源 | 主要代价 | 评价 |
|---|---|---|---|---|---|---|
| **A. Happy Agent 作为独立机器/运行时**（推荐） | ✓ 原生 | ✓ | 需要 App/Tauri 支持 rig 元数据 | Happy Agent daemon | App 元数据/UI/spawn 适配 | **最合理，最小重复** |
| **B. happy-cli 新增 `happy-agent` harness，事件镜像进 legacy session** | ✓（它不读 legacy） | ✓ | ✓ | Happy Agent | 双向事件/权限映射、双 session 身份、双写一致性 | 可行但中等偏高，易 split-brain |
| **C. 写一个 ACP shim，`happy acp -- shim`** | ✓ | ✓ | ✓（flavor 是 acp） | Happy Agent | shim 把 Happy Agent API 转 ACP；identity 仍是 legacy session | 适合原型，不适合产品 |
| **D. 让 desktop 直接读 legacy session（façade）** | 需要 /v0 façade | ✓ | ✓ | legacy | legacy 内容私钥只在 App；没有 project/workspace/task；需要重实现 `/v0` | **被 key 边界阻塞** |
| **E. legacy daemon 迁移到 Happy Agent 协议** | ✓ | 可能要 | 重写 App | Happy Agent | 替换生命周期/LAN/relay/local-first/RPC | 产品级迁移，不是 bridge |
| **F. 双 daemon 双向桥** | ✓ | ✓ | ✓ | 两边 | 排序/去重/归档/权限双向 | 一致性成本最高 |

**关键否证**：D 的 façade 对**任意已有 legacy session**不可行——daemon 只能拿到
`dataEncryptionKey` 密文，没有账户内容私钥（`docs/encryption-metadata-and-keys.md`）。只有
自己创建并持有 key 的 session 才能被 façade 暴露，那已经等价于 A/B。

---

## 5. 推荐落点：A + CLI 只做 companion（历史，已被 in-process harness 替代）

### 5.1 产品定义

Happy Agent 是一台“另一种机器”：同一台电脑上可以和 legacy happy daemon 并存，注册成独立
machine，`siblingMachineId` 让 App 把同一台电脑合成一张卡片。Desktop 直接连它；App 通过 Happy
同步看它的 session。

### 5.2 App/Tauri 需要补的能力

1. **机器元数据**
   - 接受 `machineKind: "rig"`、`client.id: "rig"`、`siblingMachineId`、`capabilities`、
     `defaults`、`models/providers/operatingModes`。
   - 把 rig 机器和 legacy sibling 合并为同一台电脑的一张卡片；不能显示成两台。
   - 机器 badge/名称/版本/在线状态使用 rig 的 descriptor。
2. **Session 元数据**
   - provider-qualified model key：`providerId + modelId`（不要只按 `code` ∪ 去重；
     `currentModelProviderId` 要参与 key）。
   - `models[].providerId/id/code/name/thinkingLevels/defaultThinkingLevel`、
     `currentModelCode`、`currentModelProviderId`、`thoughtLevels`。
   - `operatingModes[].kind` 只做图标/风险映射；发回给机器的是 `code`（`auto` /
     `workspace_write` / `read_only` / `full_access`），不能把 kind 当 mode 发回去。
   - metadata 里的 `session.status`、`summary`、`capabilities`、`draft/lastMode` 按 rig 语义显示；
     `currentModelCode` 等 deprecated 字段只读兼容。
3. **New Session**
   - machine picker 选到 rig 机器时，读它的 catalog 显示 provider/model/effort/permission。
   - spawn 请求走 Happy 已有的 machine RPC，payload 用 `agent: "rig"` +
     `happy-agent-spawn { target, clientRequestId, agentConfiguration }`，或 legacy
     `spawn-in-directory` 形状；不能用 `agent: "claude"`。
   - 处理 `success / pending / requestToApproveDirectoryCreation / error` 四种结果，
     `clientRequestId` 幂等，pending 2s 重试。
4. **控制面**
   - send 的 `mode` 每次带 provider/model/effort/permission；App 的 session 级 selector 只是
     下一次 send 的默认值，不是机器状态。
   - stop/abort、权限问答（pendingQuestionId）、图片附件、模型/effort/permission 选择按 rig
     capabilities 显示；无能力的操作隐藏或禁用。
   - 归档和删除按 Happy Agent 语义（归档优先；无 HTTP hard delete）。
5. **模型选择器**
   - 不能对未知 flavor 回退 Claude 模型；rig 必须用 metadata catalog。
   - provider 图标按 `provider.kind` 映射，未知 kind 用通用图标。
6. **消息/工具/子 agent**
   - Happy Agent 已映射到 legacy envelope；App 需要确认 text/tool-call/turn 边界、reasoning、
     pending question 的展示。
   - `subagents.processes` 等 activity 字段接入现有 activity badge（有则显示）。

### 5.3 CLI 需要补什么

- **不需要新增 harness union**。CLI 只需要一个 companion/launcher：
  - `happy agent install/start/status/pair`（或 `happy doctor` 检测）确保官方 `happy-agent`
    daemon 在跑，报告 socket/token/version/protocol，不接管它的 session。
  - 若要暴露本地 bridge/A2A，另做一个 adapter，把 Happy Agent 的 agent 列表/消息映射到 bridge；
    这不是 desktop 兼容的前提。
- 如果硬要“在 happy-cli 里选 Happy Agent 作为 agent”：
  - 可先做 **ACP shim** 用 `happy acp -- shim` 原型，继承现有 queue/turn/permission/metadata；
    但 flavor 是 `acp`，session 身份是 legacy，Happy Agent 仍另有一份。
  - 产品或长期方案是 B：daemon 级 spawn proxy + 单向 mirror。需要新增 union/spawn 分支、
    `runHappyAgent` adapter、事件/权限/模型映射、双写一致性；不建议在没有明确产品需求时做。

---

## 5.4 只 shim 到一个既有的 Happy Agent agent

这是上面 B/C 的一个更窄形态：**不创建新的 Happy Agent agent，而是 attach 到 daemon 上已经存在
的一个 `agentId`**，让它在 legacy 侧有一条对应的 Happy session。适合“把这个 Happy Agent 会话也
放进我们 App/Tauri”的桥接，而不是把 Happy Agent 作为通用 harness。

**可行性：高，API 已经够用。**

- Happy Agent 没有“独占 attach”概念；任何持有 daemon token 的客户端都可以读
  `GET /v0/agents/:id/{bootstrap,messages}`、订阅 `events/stream`、`POST /send`、`abort`、
  读/答 `question`。Shim 只是又一个客户端，不改变 desktop 的原生连接。
- Legacy 身份建议确定性映射：`tag = "happy-agent:" + agentId`，`sessionUid = agentId`（或持久化
  一张映射表）；daemon/session 重启后按同一 tag reattach，不重复建 session。
- 必须维护两个游标：Happy Agent 的 event cursor / message id，以及 legacy 已投影到的位置。
  启动时先 `getAgentBootstrap` + `getMessages` 回填当前/历史 run，再从 event stream 继续；
  按 `message.id`/run id 去重，不能靠时间。

**投影方向：Happy Agent 是唯一事实源。**

- 入：legacy 用户消息 → `POST /v0/agents/:id/send`，带
  `mode:{providerId,modelId,effort,permissionMode}`、`delivery`（运行中区分 queue/steer）、
  `id`/`localId`；stop → `abort`；权限答案 → question answer。
- 出：`run.started → turn-start`、`message.created/delta → text/reasoning/tool-call`、
  `run.finished → turn-end`、`question → permission-request` + `agentState.requests`、
  `agent.updated → metadata/activity`；usage/token 从 run 结果映射。
- 会话级 selector 只是“下一次 send 的默认 mode”；Happy Agent 的模型/effort/permission 本身是
  per-message 的，不能把它当成 session 持久状态。

**最主要的产品问题：会多一条会话。**

- 如果该 Happy Agent 安装同时开了 Happy integration，App 本来就会看到 rig session；再 shim
  一条 legacy session，就是同一对话两行。两种处理：
  1. 给 shim 用的 Happy Agent 安装设 `[settings] happy_integration = false`（只让 legacy shim
     进 App，desktop 仍原生）；
  2. 在 legacy metadata 里带 `shimOfAgentId`，App 把它和 rig session 合并/隐藏一条（要改 App）。
- 如果只想让 App 看到这个 agent，且 App 已支持 rig，**不需要 shim**；shim 的价值是复用 legacy
  session 的交互/通道/bridge，或作为 App 支持 rig 之前的过渡。

**边界**

- Desktop 继续原生看到/控制这个 agent；shim 不干扰它。两边同时发消息时由 Happy Agent 的 run
  循环串行化，但 App 看到的是投影后的 turn，可能比 desktop 的事件流晚一个 batched delta。
- 只投影 chat；project/workspace/task/artifact/memory/surfaces 不会出现在 legacy session。
- Happy Agent 归档：shim 应把 legacy session 也归档/结束；不能硬删除 agent。
- 如果 agent 正在运行，shim 启动时必须先回填当前 run，否则会漏掉已经产生的 assistant/tool
  消息。
- 远程 Happy Agent 不能直接用 Unix socket；需要 team/HTTP 模式或隧道，desktop 的本地 UDS 路径
  不适用。

**最小实现**

- 先写一个 ACP adapter，固定 `--agent <agentId>`，把 ACP `session/new` 当作 attach，而不是
  创建 agent；用 `happy acp -- node shim.js --agent <id>` 启动。
  它实现 `initialize`、`session/new`、`session/prompt`、`cancel`、`request_permission` 和
  `session/update`，内部调 Happy Agent client。
- 复用 `runAcp` 的 legacy session/queue/turn/permission/metadata；等验证通过后，再决定是否
  提升为 first-class runner。
- 这个原型仍然会多一条 legacy session；验证时要同时看 desktop 原生 agent 和 App 的 shim 版本，
  确认消息不丢、不重复、stop/权限一致。

## 6. 代码改动点（若走推荐 A）

### App（主工作量）

- `sources/sync/storageTypes.ts`：machine/session metadata schema 增加 rig/client/sibling/
  providers/models/operatingModes kind/capabilities；模型对象保留 providerId/id。
- `sources/sync/storage.ts` / `machines`：sibling machine 合并，避免同一电脑两张卡。
- `sources/components/modelModeOptions.ts`：rig flavor/机器不 fallback Claude；provider-qualified
  key；permission kind 展示。
- `sources/app/(app)/new/index.tsx`、`new/pick/machine.tsx`：rig machine 的 provider/model/
  effort/permission 选择与 `agent:"rig"` spawn payload；spawn 结果分支。
- `sources/sync/ops.ts` / machine RPC：支持 `happy-agent-spawn` 结果和 pending 重试。
- `sources/-session/SessionView.tsx`、`AgentInput.tsx`、`AgentTurnRow.tsx`、session info：
  rig client badge、模型/provider 标签、能力开关。
- 附件/权限问答：按 rig capabilities 走现有消息/RPC。

### CLI（可选 companion）

- 新 `happy agent` 子命令：安装/启动/停止/状态/配对；复用 Happy Agent 的 binary/socket/token；
  不做 per-session runner。
- `happy doctor` 检测 `happy-agent` 与 `/v0/health`。

### 不改

- Happy Agent daemon/client（官方 upstream）。
- Happy server。
- 官方 desktop。

### 若走 B（literal harness）

- 先加 ACP shim（零 core 改动）；若要 first-class：
  - `daemon/run.ts` spawn switch/validation/restart/tmux、control/LAN spawn enum、persistence
    profile compatibility、`createSessionMetadata` flavor、App agent union/picker/profile/
    model fallback。
  - 新增 `runHappyAgent`：连 `/v0`，create/attach agent，镜像 envelopes；tag/sessionUid 规则
    （建议 `tag = "happy-agent:" + agentId`，`sessionUid = agentId`），或反向以 legacy 为权威。
  - 关闭 Happy Agent 的 Happy sync（避免同一 session 多一条机器/session），或只保留一边。
  - 详情映射：turn/run、text/reasoning、tool_call、question/permission、usage、subagent、
    attachment/artifact、archive。
  - 风险：两套 transcript 权威、事件顺序、权限模式、模型 catalog、双写一致性。

---

## 6.5 App 参考官方新 iOS：移植什么、不移植什么

官方新 iOS（`packages/happy-ios`）和 upstream `happy-wire` 已经有完整的 rig 侧实现；我们的
RN App 没有。**可以移植，但不是把 Swift 搬进 RN，而是移植 wire 契约和逻辑模式。**

参考位置：

- upstream TS（最适合直接搬）：`happy-wire/src/rigMetadata.ts`（RigMetadataV1、Provider/Model/
  OperatingMode/Capabilities/Activity/ComposerDraft/MessageMode）、`messageMeta.ts`（
  `modelProviderId`、`serviceTier`、`delivery`、`expectsAcceptance`）。
- 官方 iOS 的逻辑样板：`Sources/HappyCore/Composer/RigCatalog.swift`（provider-qualified
  model key、selected pair、reasoning levels、capability gates）、
  `Home/RigSessionCreation.swift`（catalog + spawn 校验 + pending retry）、
  `Composer/ComposerModes.swift`（session pick vs metadata vs defaults）、
  `Agents/HappyAgentPermission.swift`（auto/full_access，retired read_only/workspace_write）、
  `Home/SessionStarter.swift`/`NewSessionChoices.swift`、`Agents/UserMessageEncoder.swift`。
- 官方 iOS 是**直连 Happy Agent `/v0`** 的客户端；我们的 App 现在走 legacy Happy sync。
  先不搬 transport，只搬 rig metadata → UI/消息的逻辑，能修大部分“映射过来的会话”问题；
  直连 `/v0` 是另一条架构线（tasks/workspaces/artifacts/live questions 才需要）。
- 直连的体验路径已经单独落地，见 `docs/plans/happy-agent-direct.md`：Tauri Rust 桥持有
  Unix socket/token，`/dev/agent-direct` 读取 desktop bootstrap、agent bootstrap 与 run 历史，
  可显式发送。它**不进入** App 的 channel 机制；多 channel 接入延后。

### 建议的移植顺序

1. **Wire + metadata**：把 `rigMetadata.ts` 搬进我们的 `happy-wire`；App `MetadataSchema` 接受
   rig 字段（client/pass-through 保留 provider 信息）；`MessageMeta` 加 `modelProviderId`、
   `serviceTier`、`delivery`。
2. **Rig catalog / model picker**：provider-qualified key `providerId:modelId`；selected 从
   `draft`/`lastMode` 再回退 deprecated `currentModelProviderId/currentModelCode`；reasoning
   levels per model；未知 model 显示为 unavailable，不回退 Claude。
3. **Permission picker**：只认 `operatingModes[].code`；展示用 `kind`；`read_only`/
   `workspace_write` 归一化为 `auto`；不再用 Claude 的 hardcoded 模式。
4. **Machine/session surface**：`siblingMachineId` 合并同一电脑的 rig + legacy 机器；机器/会话
   badge 用 `client.id=rig`/provider；会话列表/info 显示 provider、model、status/activity；
   不要把 rig 机器当未知 CLI。
5. **发送 path**：每条消息带 `mode`（providerId/modelId/effort/serviceTier/permissionMode）；
   运行中按 capability 使用 queue/steer；stop/权限回答按 rig capability 显示。
6. **Rig 新建会话**：New Session 读取 rig 机器的 `models/operatingModes/defaults/sessionCreation`，
   构造 `agent:"rig"` + `happy-agent-spawn`（或 `spawn-in-directory`），处理
   `success/pending/requestToApproveDirectoryCreation/error` 和 pending retry。
7. **逐步扩展**：attachments/draft/slash commands/questions；tasks/bots/workspaces/artifacts
   要么继续不做（App 只做 chat），要么走直连 `/v0` 的大工程。

### 已落地（第一批，2026-12-14）

- `sources/sync/rigMetadata.ts`：rig 识别、provider-qualified key、模型目录、draft/lastMode
  选择、reasoning levels/selection、permission 归一化、capability gates；配单元测试。
- `storageTypes.ts`：`MetadataSchema` 保留 `client/providers/provider/models[].provider*`、
  `draft/lastMode/draftUpdatedAt`、`reasoning`、`operatingModes[].kind`、`capabilities/activity`；
  `MachineMetadataSchema` 保留 `machineKind/rigOnly/client/cliAvailability/siblingMachineId`。
- 模型/权限选择器接 rig 目录；不再回退 Claude；`read_only`/`workspace_write` 显示与发送都归一化为
  `auto`。发送 meta 增加 `modelProviderId`，rig 消息带 `modelId + providerId + effort +
  permissionMode`（不含 maxMode/sandboxIsolation）。
- Per-model reasoning：模型切换后本地不再支持的 level 回退到该模型默认，不发送模型不接受的 level。
- `sources/sync/machineChoices.ts`：按 `siblingMachineId` 双向、传递合并同一电脑的 legacy + rig
  机器；会话列表、机器选择器、Settings 机器列表按一台电脑显示。
- 验证：App `yarn typecheck` 干净；48 条 rig/meta/machine 单测通过；新增 `/dev/rig-composer`
  夹具和 Playwright 用例，验证 provider-qualified 模型、per-model effort、仅 Auto/Full access。
- 已落地（第二批，2026-12-15）：
  - **Rig 新建会话**：`new/index.tsx` 与 `machine/[id].tsx` 构造 `agent: "rig"` 的
    `happy-agent-spawn` / `spawn-in-directory` 请求，携带 `clientRequestId`/`spawnRequestId`、
    provider/model/effort/permission；`pending` 沿用同一请求 id 重试，目录审批在 machine 页面处理。
  - **权限/问答**：`RigCommunicationCard` + `rigCommunications.ts` 展示并回答
    `agentState.communications` 的 question/permission 表单；会话行/列表/favicon 显示等待标记。
  - **附件**：`rigAttachments.ts` + `rigAllowsAttachment` 按 rig capabilities/mediaTypes/maxBytes
    门控图片/文件输入与编码。
  - **Service tier 与 activity**：`getRigServiceTiers`/选择写入会话与消息 meta；`activity`
    （subagents/processes/workflows/tasks）映射到 activity badge/rail。`isRigAbortEnabled` 控 stop，
    model/reasoning/permission 选择器按 capability 门控。
  - **直连体验**：Tauri `/dev/agent-direct` 原型在 `docs/plans/happy-agent-direct.md`，不进入 channel。
- 仍剩：发送路径消费 `capabilities.steering`（`isRigSteeringEnabled` 目前仅单测）；
  `happy-agent-direct.md` 的 SSE/问答/artifacts/tasks/workspaces 下一步；对真实 rig 会话的
  spawn/通信端到端验证。

### 原映射问题清单（2026-12-16 状态）

第一批/第二批已处理：sibling 合并、provider-qualified 模型与按 model 的 reasoning、权限归一化、
rig 新建会话（pending/目录审批）、activity/subagents/processes 映射、draft/lastMode 选择、
附件与权限问答的 capability 门控。仍保留的边界：steering capability 尚未在发送路径消费；
project/workspace/task/artifact 在 legacy session 里没有对应实体，App 只能把 legacy 侧当 chat，
这些能力走直连 `/v0` 评估。

## 7. 结论与建议（历史，已被 in-process harness 替代）

1. **“Happy Agent 作为 happy-cli 的 per-session harness” 不推荐**：架构层级不匹配，会制造第二套
   session/identity/transcript；desktop 也不会因此兼容。
2. **推荐 A**：Happy Agent 作为独立运行时/机器；官方 desktop 原生使用；我们的 App/Tauri 补 rig
   metadata、spawn 和控制面；CLI 只做 launcher/doctor。这是唯一同时满足“App 可见 + desktop
   原生 + server 不动”且不违反 legacy key 边界的方案。
3. **ACP shim 仅作原型**：`happy acp -- <shim>` 可以今天跑通，但只是把 Happy Agent 包成一个
   legacy ACP session，不是 desktop 兼容方案。
4. **B 只在明确需要“happy-cli 自己拥有 Happy Agent session”时做**；成本中等偏高，需先定义
   单向事实源和双写规则。
5. 这是对 Batch E “reference-only” 的一次**窄重开**：触发条件是 Happy-Agent-only capability
   / portable channel core；在动代码前应把决策记录回 `batch-e-desktop-integration.md`。

## 8. 验证计划（历史 rig 路线）

- Happy Agent 独立运行：build `~/Projects/happy-agent`，`happy-agent start`，`/v0/health` ready。
- 同一账户开启 Happy integration，确认它注册为 `rig` 机器、`siblingMachineId` 指向 legacy 机器；
  App 看到一台电脑（合并）和 rig session。
- App：机器 catalog、创建 rig session（provider/model/effort/permission）、发消息、stop、
  权限问答、图片附件；刷新/重启 daemon 后 session 仍在。
- Desktop：用同一 daemon（CDP 自动化）打开同一 session，确认 App 里的消息/模型/permission 与
  desktop 一致。
- 关闭 Happy integration：App 不再看到 rig session；desktop 仍正常。
- 回归：legacy Claude/Codex/ACP sessions 不受影响；sibling 合并不会隐藏 legacy 机器。
