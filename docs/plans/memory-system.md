# Memory system — implementation plan

状态：**本地实现与自动化/真实 harness 验证完成（2026-12-19）；上游 v0 正式写接口尚未发布。**

- 已完成并自动化验证：Phase 0–3、Phase 5 的读取/Gen UI/调试面、Phase 4 的本地 journal 合并与离线恢复，以及远程 Git 同步（Bitbucket `mymemory` 仓库 `origin/main`；启动 / 每 30s / `happy memory sync`）。
- 真实 harness 联调：V10、V11、V12、V13、V14（claude-code 子 agent）已于 2026-12-19 实跑通过
  （V13 用真实 `agy 1.5.25` ACP 进程 + 本地假 Gemini endpoint 验证首轮 preamble / MCP 工具 / 写入链路；
  当前环境没有 Google 登录 / `GEMINI_API_KEY`，真实 Google 端点未跑）。V11 实跑发现并修复：
  Claude SDK hooks 里的 `SessionStart: undefined` 会让 SDK initialize 抛错，导致 `systemPrompt`
  （含 App append prompt 与 memory preamble）未发送。
- 同步配置与隐私边界：Git 内容本身无需加密（私有 Bitbucket `mymemory` 仓库保存明文 `journal.jsonl` / `snapshot.json`）；remote URL 存 account settings（`memoryGitRemote`），经加密 profile vault 同步给各机器 daemon 并写入 memory.git config。
- V5 本地 v0 HTTP 写契约定为附加扩展：loopback 控制面与 LAN 使用同一路径和返回体；LAN 写入除 bearer token 外还要求 account proof（`memory-assert` / `memory-retract` / `memory-entity`）。上游尚未发布正式写接口，未来若发布再按其契约适配；日常写入口仍为 daemon RPC / MCP / `happy memory`。
完整研究、外部对比和设计推导见 `docs/memory-repo-design.md`；本文是实现顺序、兼容契约和待验证清单的入口。

## 1. 目标

给 Happy 的所有 agent harness 提供一套**统一、可共享、可追溯**的项目记忆：

- 记忆由 daemon 拥有，基于 Git-backed journal / snapshot 存储；
- 同一项目或同一 worktree 的会话共享记忆，跨 harness 切换不丢、不分叉；
- 支持 Claude Code、Codex、Antigravity（`agy acp`）、Happy Harness，以及
  `create_agent` 启动的外部子 harness；
- 对外尽量采用 Happy Agent 的 **v0 memory API** 读取契约，后端是我们的记忆系统，
  为未来 CLI/App 迁移到新 v0 API 留出空间；
- 记忆写入有来源（session/agent/user/system）、evidence 和权限/审计边界。

明确不做：
- 不修改 happy-server；
- 不把记忆写进 `CLAUDE.md`/`AGENTS.md` 或各 harness 私有文件；
- 不先做 Happy Cloud memory graph 的完整后端复刻；先做兼容读取适配器和本地记忆系统。

## 2. 核心架构决定

1. **存储**：daemon 单写者，Git-backed journal 为 source of truth（`journal.jsonl`），
   `snapshot.json` 可重建；按 scope 分 ref（global/project/branch/agent/session）。
   Git 只负责日志/历史/同步，不承担查询或多写者事务。
2. **身份与作用域**：使用 v0 实体/关系规则，不在 harness 侧生成独立记忆键。
   - 反射实体：`session`、`user`、`computer`、`repository`、`predicate`；
   - 项目/仓库锚点：`repository:<baseId>`，同一项目共享；
   - worktree 锚点：基于 repository + 规范化 worktree 根目录 + 分支，作为可选 overlay；
   - 关系：`core/repository`、`core/parent`、`core/owner`、`core/computer`、
     `core/origin`、`core/type`、`core/name`、`core/note`。
   - 检索优先级：`session > worktree/branch > repository > user/computer/global`；
     `cardinality: one` 冲突优先近作用域，再按 assertedAt 与 source/evidence 呈现，
     不跨仓库泄露。
3. **注入**：统一 daemon 生成 memory context + 共享 Happy MCP memory tools，各 harness
   只负责自己的指令/工具接入：
   - Happy Harness：`runHappyAgent.ts` 的 `AgentModule.beforeStart.instructions` + tools；
   - Claude Code：现有 `appendSystemPrompt` + `mcpServers`（`startHappyServer.ts`）；
   - Codex：`startThread`/`resumeThread` 的 `developerInstructions` + `mcpServers`；
   - Antigravity：ACP `session/new` 的 `mcpServers` + 首轮/ACP preamble；
   - 外部子 harness：透传同一 memory MCP/preamble，作用域按子会话 cwd/repository 解析。
4. **v0 兼容**：
   - 严格实现已观察到的读取契约和事件：
     `GET /v0/memory/graph`、`GET /v0/memory/entities/:id`、`memory.changed`；
   - 内部 journal sequence 映射为十进制 `revision`；
   - 实体 ID、`core/*` predicates、assertion value/source/evidence/retractedAt、disabled、
     live-only graph 与 entity detail 历史保持一致；
   - `ui` 字段先返回 `null`，后续补 Gen UI render；
   - scope 过滤、写入 endpoints 作为附加扩展，不改变现有 v0 字段语义。

## 3. Harness 注入矩阵

| Harness | 现有注入点 | 记忆工具 | 需要验证 |
| --- | --- | --- | --- |
| Happy Harness | `runHappyAgent.ts` `SYSTEM_PROMPT` / `AgentModule.beforeStart.instructions`；`platformTools.ts` 或共享工具 | 共享 memory tools | 指令可见性、工具注册、子 agent 继承 |
| Claude Code | `appendSystemPrompt`（App meta → `runClaude.ts`；`claudeLocal.ts` `--append-system-prompt`）；`mcpServers` | Happy MCP | local/remote prompt 合成、工具可用性 |
| Codex | `developerInstructions`（`startThread`/`resumeThread`）+ `mcpServers` | Happy MCP | resume 时指令刷新、managed home/profile 下工具可用 |
| Antigravity (`agy acp`) | `AcpBackend.ts` / `runAcp.ts` `session/new` `mcpServers`；无通用 append-system-prompt | Happy MCP | preamble 注入机制、MCP 工具可用 |
| External child harness | `create_agent` 的 claude-code/codex-cli/antigravity/opencode | 同一 memory MCP/preamble | 子会话 scope 按 cwd/repository 解析，不继承错误 session 锚点 |

共享 memory tools（建议名称，稳定后再定）：
- `memory_context(scope?, focus?)` — 返回预算内 scoped 摘要；
- `memory_search(query, entity?, predicate?)` — 按实体/字段查图；
- `memory_remember(subject, predicate, value, evidence)` — 提交 assert intent；
- `memory_retract(assertionId)` — 受权限控制。

## 4. 实施顺序

### Phase 0 — 契约夹具与适配器骨架
- 以 `happyAgentMemoryRead.ts`、`happyAgentMemoryStore.ts`、`happyAgentMemoryFixtures.ts`
  为契约夹具，实现 journal → v0 graph/entity detail 的纯函数适配器；
- 建立 `revision` 单调序列、live-only graph、retracted detail、disabled/truncated 的测试；
- 不改 CLI/App 用户路径。

### Phase 1 — Scope resolver 与 Git journal
- 定义 session/repository/worktree/entity ID 与关系写入规则；
- 实现从 session workspace/cwd/git 信息到 anchor set 的 resolver；
- 实现 journal 写入、snapshot 重建、scope 检索、优先级与 cardinality one 处理；
- 增加固定 fixture 的 scope 共享/隔离测试。

### Phase 2 — 共享 memory MCP 与 harness 注入
- 在 Happy MCP server 注册 memory tools，服务端由 daemon memory service 支撑；
- 接入 Happy Harness、Claude Code、Codex、Antigravity；
- 实现 canonical preamble/context 格式和 token budget；
- 验证同一 repo/worktree 跨 harness 读取同一批事实。

### Phase 3 — 写入、归因、事件与权限
- daemon 校验 assert/retract intent，记录 `source`（agent/session/user/system）和 evidence；
- `memory.changed` 事件推送到活跃会话/客户端；
- memory write 按现有权限策略控制；处理 retraction/disabled 对注入的过滤。

### Phase 4 — Git 同步、多机器/多写者与持久化策略
- 多机器 staging/ref/合并策略；离线写入恢复；
- 解决 worktree 跨机器身份归一化；
- 明确加密/E2E、缓存和清理策略。

### Phase 5 — v0 API 对外的正式兼容面
- 在 daemon/本地服务暴露 `GET /v0/memory/graph`、`GET /v0/memory/entities/:id`、
  `memory.changed`；
- 评估/补齐 Gen UI `ui` render；
- 为未来 CLI/App 迁移到 v0 API 保持读取契约不变；本地写入口为附加扩展，按 V5 的 LAN 鉴权与返回形状实现，上游正式写契约发布后再适配。

## 5. 待验证的点（逐项确认）

### A. v0 读取契约与实体语义
- [x] **V1. graph 形状**：`GET /v0/memory/graph` 的 `revision`、`entities`、`predicates`、
      `assertions`、`truncated` 能被 `happyAgentMemoryGraphRead` 原样解析，字段缺省/未知字段行为一致。
- [x] **V2. entity detail**：`GET /v0/memory/entities/:id` 的 `entity/assertions/incoming/ui`
      与 desktop reader 一致；predicate ID 查询、retracted 历史、incoming live-only 行为确认。
- [x] **V3. 事件与修订**：`memory.changed` 的 `payload.revision` 是十进制字符串；
      新 revision 触发防抖重读，重连/丢状态触发全量读；旧 revision 不触发无谓读。
- [x] **V4. 实体 ID 与 predicate 约定**：反射实体 `<baseType>:<baseId>`、内置 `core:<name>`、
      agent 创建实体 24 位 opaque ID；predicate entity 不出现在 graph.entities；“reflected vs agent”
      和 `core/*` predicate 的 cardinality/valueType 对齐。
- [x] **V5. 写入契约**（2026-12-19 本地契约已定；上游正式写接口仍未发布）：`POST /v0/memory/assertions`、`POST /v0/memory/entities`、`POST /v0/memory/retract` 在 loopback 控制面与 LAN 共用同一套 handler 和返回体；LAN 写入要求 bearer token + account proof（operation 分别为 `memory-assert` / `memory-entity` / `memory-retract`，target 分别取 `subjectId` / `key` 或 `type:name` / `assertionId`），路由体上限 256KB，返回与 memory service `request` / `createEntity` 结果一致。daemon RPC、MCP 与 `happy memory` 保持不变；若上游发布正式 v0 写接口，再按上游路径/字段适配。

### B. Scope 与实体关系
- [x] **V6. repository 身份**：同一项目在不同目录/机器映射到同一 repository entity；
      确定使用 catalog project id、git root/remote 还是组合键，并定义无 git 仓库时的 fallback。
- [x] **V7.**（本地 realpath/worktree 身份与跨机器仓库按 branch 归一化已完成） worktree 身份**：同一 worktree 目录共享、同仓库不同 worktree 的关系、分支 overlay、
      realpath/symlink/大小写/移动后的稳定性；稳定 repository 身份下按 repository + branch 跨机器归一化，
      无稳定远端/detached HEAD 时回退到 checkout path；worktree 为独立实体并通过 `core/repository` 关联。
- [x] **V8. 查询与隔离**：从 session → repository/worktree/lineage 的检索结果符合预期；
      不跨仓库泄露；`cardinality: one` 冲突按 scope 优先/时间规则处理；retracted/disabled 不注入。
- [x] **V9. 跨机器 Git 同步**（2026-12-19 已接入 Bitbucket `mymemory` 仓库 `origin/main`）：本地 journal 确定性合并、冲突检测、stale flush 恢复已完成；`GitMemoryJournal` 支持远程 fetch/push、分叉历史合并提交、保留远端非 memory 文件（如 `.gitignore`）；memory 服务启动时、每 30s 及 `happy memory sync` 触发同步，SSH 使用 machine SSH agent；离线时本地提交与 pending spool 保留，恢复后重试推送。FTS 已关闭。

### C. 各 Harness 注入
- [x] **V10. Happy Harness**（2026-12-19 live 验证）：在 `AgentModule.beforeStart.instructions` 注入 preamble/context 后，
      模型可见 memory tools；实跑 `memory_context` → `memory_remember` → `memory_context` 写入并召回成功，未破坏会话。
- [x] **V11. Claude Code**（2026-12-19 live 验证）：App `appendSystemPrompt` 与 daemon memory preamble 正确组合，
      local (`--append-system-prompt`) 与 remote SDK 路径都生效；Happy MCP memory tools 可见且可用。
      live 实跑确认 system prompt 包含 Happy memory preamble，`mcp__happy__memory_context` /
      `mcp__happy__memory_remember` 写入并召回成功；同步修复了 SDK hooks 中 `undefined`
      hook 使 initialize 失败、systemPrompt 未下发的问题（`claudeSession.hooks.test.ts`）。
- [x] **V12. Codex**（2026-12-19 live 验证）：`developerInstructions` 在 startThread 和 resumeThread 都包含 memory preamble；
      `mcpServers` 下 memory tools 可用；profile/managed `CODEX_HOME` 场景不丢配置。
      live 实跑使用 DeepSeek Responses API（`CODEX_BASE_URL` + `CODEX_API_KEY` + `CODEX_MODEL`），
      模型确认 developer instructions 包含 Happy memory，写入并召回 `CODEX-MEMORY-TOKEN-7731`。
- [x] **V13. Antigravity (`agy acp`)**（2026-12-19 live 验证，无 Google 凭据时用本地假 Gemini endpoint）：确认 ACP 是否有 instruction/system prompt 字段可用；
      ACP `session/new` 预加载 happy MCP server，工具列表包含 `mcp_happy_memory_context/search/remember/retract`；
      首轮 prompt 带 memory preamble（`systemInstruction` 仍是 Antigravity 自身提示）；agy 注入必填
      `toolSummary` 参数后，假模型发出的 `mcp_happy_memory_remember` 调用成功写入 journal（rev 64）。
- [x] **V14. 外部子 harness**（2026-12-19 live 验证 claude-code；其余外部 harness 共用同一子 scope 传递，未单独实跑）：`create_agent` 启动 claude-code 子会话时，
      子会话通过 MCP bridge 调用 `memory_context` / `memory_remember`，写入来源为 child agent id、scope 为 worktree（无 session 锚点）。

### D. 写入、权限与安全
- [x] **V15. 归因与证据**：`memory_remember`/`memory_retract` 的 source/evidence/session 归因正确；
      `cardinality: one` 自动 retract、重复提交/幂等、失败回滚和审计记录。
- [x] **V16.**（本地权限、MCP annotations、prompt injection 归一化、0600/0700 存储权限已完成；用户确认 Git 内容无需加密，remote URL 入 account settings 并通过加密 profile vault 同步给各机器 daemon） 权限与安全边界**：写入工具是否默认只读/需权限、会话级 allowlist 是否适用；
      记忆内容作为 data 注入（防 prompt injection），不把记忆断言当系统指令执行；
      确认 E2E/本地存储的隐私与密钥边界。

### E. 迁移与兼容
- [x] **V17.**（已用 apps/happy-desktop 的真实 happyAgentMemoryRead 与 Gen UI parser 做往返测试） v0 客户端复用**：未来 CLI/App 使用新 v0 API 时，现有 `happyAgentMemoryStore` /
      `happyAgentMemoryGraphRead` 读取我们的适配器无需改 payload；scope/entity 映射不丢数据。
- [x] **V18.**（predicate ui 元数据与 Gen UI render document 已完成并经 desktop parser 验证） Gen UI**：`ui: null` 是否足够第一阶段；若不够，确认 predicate `ui` 元数据到
      Gen UI render document 的最小兼容实现。

## 6. 当前建议的推进顺序

先做 **Phase 0 + V1–V4**（纯函数适配器与契约夹具验证，成本低且决定后端 schema）；
随后做 **Phase 1 + V6–V8**（scope resolver/worktree 身份）；
再接 **Phase 2 + V10–V14**（逐 harness 注入验证，每接入一个 harness 就记录实际结果）；
最后处理 **Phase 3/4/5 + V5/V9/V15–V18**（写权限、多机同步、v0 正式兼容面）。
