# Happy Harness 多 Provider 动态切换与上下文交接设计

> 状态：设计已评审，待实施
> 日期：2026-12-31
> 涉及：`happy-cli`（daemon / happy-agent / Agent API / wire）、`happy-app`（composer 与会话视图）
> 不涉及：happy-server 协议与数据库（零改动）
> 调研对象：upstream `happy-agent`（`slopus/happy-agent`）、`happy-desktop`，以及本地 `happy-cli` 的 Happy Harness 实现

## 结论

Upstream 已经完整实现了“同一会话内切换 provider/account/model/harness”。我们可以直接沿用它的核心语义，但不照搬 Desktop 的配置中心和 UI：

- **会话层是无缝的**：会话 ID、用户可见历史、消息流不变；切换后同一个会话继续工作。
- **兼容路由之间保留上下文**：同兼容家族（Claude↔Claude、Codex↔Codex、Grok↔Grok 等）销毁旧 provider session，用持久会话记录重建新 provider session。
- **跨兼容家族不是 token 级无损迁移**：清空 provider 私有的上下文，保留持久历史，并向新模型注入一段 handoff（历史摘录、统计、完成任务约束、`read_agent_history` 工具）。
- **本地必须补齐的缺口**：多 provider 配置投影、`providerId` 透传、真正的 `switchAndContinue`、provider 生命周期与原子切换、兼容矩阵、handoff 与历史读取、App 选择与提示。
- **兼容底线**：旧 App、旧 CLI、旧 daemon、旧会话、旧 profile 流程、LAN/relay/Agent API 均不回归；server 不改 schema；新能力通过 capability + feature flag 逐步开启。

本文档描述目标架构、协议形状、兼容矩阵、实施阶段和验收方式。本计划能力尚未开始实现；Smart Profile 内置版已在此之前落地，两者的边界与现状见 §1.6。

## 1. 调研结论

### 1.1 Upstream 的模型

Upstream Happy Agent 把下面几件事分开：

| 概念 | 含义 |
|---|---|
| Provider account / provider | 一个已配置的账号或端点：Codex 账号、Claude 账号、Grok、Bedrock、OpenAI-compatible，或 `smart` 轮询池 |
| Harness | agent 实际运行形态：`happy`、`claude-code`、`codex-cli`、`antigravity`、`opencode`、`acp` |
| Mode / route | 一次运行的选择：`providerId` + `modelId` + `effort` + `serviceTier` + `permissionMode` |
| Provider session | 某个 route 对应的私有运行态（SDK 会话、thread、连接等） |
| Durable agent history | 用户可见的持久对话历史，跨 provider 保留 |
| private context | 某个 provider session 的私有上下文，跨不兼容 provider 不可迁移 |

关键事实：

- 一个 agent 只保留一个**当前** provider session，但 provider 注册表里可以同时存在任意多个 provider account。
- 模式（provider/model/effort/profile 等）是 agent 的持久设置，不是一次性请求参数。
- 正常切换通过修改 draft/mode，下一轮按新 route 运行；失败回合可以通过 `POST /v0/agents/:id/messages/:messageId/switch` 换 route 继续。
- `switchAndContinue` 会选择目标 route；如果原 effort 在新模型上不支持，则回退到默认 effort；权限模式保持不变。
- 切换允许跨 provider account、跨 family、跨 harness；是否保留上下文由兼容矩阵决定，而不是由 UI 决定。

### 1.2 上下文兼容矩阵

Upstream 的 `ProviderModelCompatibility` 语义如下：

| 源 → 目标 | 结果 |
|---|---|
| `claude` ↔ `claude` | 保留上下文，重建 provider session |
| `codex` ↔ `codex` | 保留上下文，重建 provider session |
| `grok` ↔ `grok` | 保留上下文，重建 provider session |
| `foreign` ↔ `foreign` | 保留上下文 |
| `bedrock` ↔ `bedrock` | 保留上下文（GPT continuation 受 region 约束） |
| `gym` | 测试用 |
| `openai_compatible` | 空矩阵，fail-closed：任何模型/provider 变化都重置 |
| 跨家族（Claude→Codex 等） | 重置 provider 私有上下文 |
| 未知类型 / 无法判定 | fail-closed：按重置处理 |

### 1.3 Upstream 的 handoff

不兼容切换时，upstream 的 `HistoryModule` 与 `ModelSwitchModule` 协作：

- `modelChanged` hook 在新 provider 的 fresh context 里植入 system 消息。
- 三种上下文标签：
  - `<model-switch-history-context>`：换了 provider/model；
  - `<profile-reset-history-context>`：profile 导致上下文重置；
  - `<context-reset-history-context>`：上下文溢出等重置。
- 内容包含统计信息、开头摘录（最多约 4 条）、最近摘录（最多约 8 条）；单条消息截断到约 1,500 字符，总预算约 32,000 字符。
- 明确告诉新模型：
  - 先调查已有历史，不要重复或撤销已完成工作；
  - 需要完整历史时调用 `read_agent_history` 工具；
  - 摘录来自持久对话历史，不包含原始 provider 协议流量或隐藏推理；工具调用是摘要、输出被截断。
- 摘录读取失败会被吞掉，不阻塞切换；但 `modelChanged` hook 自身失败会回滚切换，保证不会出现“已经切了但上下文没交接”的状态。

### 1.4 Upstream Desktop 的职责

- 通过 `/v0/config` 列出 provider/account/model/effort/speed。
- 选择器只是保存 draft/mode；切换账号时尽量保留同一模型，否则选默认模型。
- 失败卡片用 `switchAndContinue` 调用 `messages/:id/switch`。
- 展示 `configuration` service 记录（切换前后 mode 快照）与 `context_reset` notice。
- **上下文管理完全在 daemon，不在客户端**。

### 1.5 与 Smart Profile 计划的关系

`docs/plans/happy-harness-smart-profile.md` 定义在本计划之上的 profile 级智能路由（原 Adaptive Usage 升级）：用一个虚拟 Smart Profile provider 管理同家族 profile 的成员切换、用量阻断和失败 failover。

两套计划的依赖与顺序：

- 本计划阶段 1 必须预留虚拟 provider（`kind: smart_profile`）与成员解析结构，避免 Smart Profile 二次改协议。
- 原阶段 2 拆为 **2a 兼容切换** 与 **2b 不兼容切换/handoff**。Smart Profile 只需要 2a（同家族成员切换保留上下文），不需要 2b。
- 推荐顺序：Provider 阶段 1 → Provider 2a → Smart Profile（组配置、虚拟 provider、策略）→ 共享 App UI → Provider 2b（跨家族 reset/handoff）→ Provider 阶段 4。
- Smart Profile 不能建在旧的 profile 签名重置逻辑上；跨 family 的自动切换明确不做，组外/跨 family 只允许显式切换并依赖 2b 的 handoff。

### 1.6 术语与阶段边界

本节用于消除“profile / provider / harness / Smart Profile”之间的歧义；实现和评审以本节的分层为准。

#### 1.6.1 术语

| 术语 | 含义 | 本计划中的例子 |
|---|---|---|
| **Profile** | daemon vault 里的一项账号/凭证配置，是凭证与端点的事实源；不另建账号库 | Profile A（Claude OAuth）、Profile B（Codex 账号）、Profile C（Grok / OpenAI-compatible 端点） |
| **Provider / runtime 类型** | Happy Harness 内部实际调用的模型提供方类型；通常由 profile 的凭证/env 解析得到 | `claude`、`codex`、`grok`、`bedrock`、`openai_compatible` |
| **Provider entry / providerId** | Provider 目录中面向客户端的稳定条目；首期为 “profile + Happy runtime”，只投影展示信息，不暴露密钥 | `happy-profile:<profileId>`；legacy `happy` 保留为当前 profile 的旧入口 |
| **Harness** | Agent 的外层执行形态/外壳，不等同于模型 provider | `happy`（Happy Harness）；foreign harness：`claude-code`、`codex-cli`、`antigravity`、`opencode`、`acp` |
| **Mode / route** | 会话持久保存的运行选择：`providerId` + `modelId` + `effort` + `serviceTier` + `permissionMode` | 新客户端选择 `happy-profile:<id>`；旧客户端继续使用 `happy` + profile/model |
| **Provider session** | 某个 route 对应的私有运行态（SDK 会话、thread、连接等）；切换时只替换它 | Claude provider session、Codex provider session |
| **Durable public history** | 用户可见的持久会话历史（消息、工具摘要、配置记录等），跨 provider 始终保留 | 本地会话日志及 Agent API 投影 |
| **Provider-private context** | 仅属于某个 provider session 的上下文（SDK/thread 状态、内部 handoff 种子等），不可跨不兼容 provider 迁移 | Claude SDK 会话上下文、Codex thread 私有状态 |

两个容易混淆的层次：

- **切换 profile 可以同时切换 provider/runtime 类型**：在 Happy Harness 主会话里，目标 profile 解析出哪种 runtime，route 就使用哪种 provider session。例如 Claude profile → Codex profile 会改变 provider session 类型；是否保留上下文由兼容矩阵决定，外层 `happy-agent` 进程、会话 ID、Agent API 和 durable history 不变。
- **切换 harness 是另一回事**：主 Agent 从 `happy` 切到 foreign harness（如 `claude-code`、`codex-cli`）属于阶段 4，不是首期的 profile/provider 切换。现有 `create_agent(harness, profile)` 是子 Agent 能力，不等同于主会话切换。
- **providerId 不是 harnessId**：首期 Provider entry 的 `harness` 固定为 `happy`；之后若要支持主 Agent foreign harness，才会出现带 foreign harness 的 entry（如 `happy-profile:<profileId>:<harness>` 或独立 harness provider）。

#### 1.6.2 Provider Switching 与 Smart Profile 的边界

| 维度 | Smart Profile（独立计划，已落地内置版） | Provider Switching（本计划） |
|---|---|---|
| 目标 | 同 harness/同兼容家族内按用量自动选成员 | 显式选择 provider/account/model route；覆盖跨 family 和后续 foreign harness |
| 入口 | `happy-smart:<harness>` 虚拟 provider、daemon `smart-select`、usage relay | Provider 目录 + `mode.providerId` + `switchAndContinue` |
| 切换范围 | 仅同一兼容家族；不跨 family、不跨 harness | 阶段 2a 同家族兼容切换；阶段 2b 跨家族 reset + handoff；阶段 4 foreign harness |
| 触发方式 | 人工回合按用量选择；自动回合保持当前成员，硬阻断时 failover | 用户保存 mode/选择 provider，或失败卡片显式 switch；不做自动 fallback 链 |
| 上下文 | 兼容切换保留上下文 | 兼容保留；不兼容重置 + handoff + `read_agent_history` |
| Legacy 主会话 | 三家 legacy 的 session-start / live-preserving 由 Smart Profile 计划负责 | 本计划首期不改传统 `runClaude` / `runCodex` / `runAcp` 主会话 |
| 现状 | CLI/App 已有内置 Smart Profile、provider usage relay 与 App 选择器 | 阶段 1–4 尚未实现 |

当前实现注记（2026-12-31）：Smart Profile 内置版已经先行落地，使用 `happy-smart:<harness>`、legacy message meta 的 `smartProfileId` 和 daemon `smart-select`；本计划阶段 1 的虚拟 provider 预留应直接对接现有 Smart Profile 形态，而不是重复引入早期的“用户手动创建组”模型。Provider Switching 的 canonical provider 目录、`mode.providerId` 路由和切换引擎仍需按本计划实现。

#### 1.6.3 阶段边界

- **阶段 1（Provider 目录与 mode 透传）**
  - 做：profile 到 provider 目录的投影（`happy-profile:<profileId>`）、共享 route/compat 类型、`mode.providerId` 穿透 Agent API/legacy meta、capability/feature flag、旧会话兼容和惰性映射。
  - 不做：真正的 provider session 切换、跨 provider 自动切换、handoff、App 多 provider UI、主 Agent foreign harness。
  - 验收状态：flag 关闭时行为与当前等价；没有用户可见变化。
- **阶段 2a（兼容切换引擎）**
  - 做：同兼容家族内换 profile/route 时重建 provider session 并保留上下文；`switchAndContinue` 真正使用 `providerId`；route identity 与 credential revision 分离；原子替换/恢复清理和 configuration 记录。
  - 不做：跨家族 reset/handoff；`openai_compatible` / 未知类型仍 fail-closed 不开放 canonical 跨家族切换。
  - 这是 Smart Profile 组内自动成员切换依赖的兼容切换基础。
- **阶段 2b（不兼容切换与上下文交接）**
  - 做：跨兼容家族切换时清空 provider-private context、从 durable history 生成 handoff、注入 `read_agent_history`、产生 `context_reset` notice、原子切换与失败回滚、幂等 `switchAndContinue`。
  - 不做：主 Agent foreign harness、subagent 跨 provider 切换。
- **阶段 3（共享 App 选择器与 UI）**
  - 做：同时支持具体 `happy-profile:<id>` 与 `happy-smart:<harness>` 虚拟 provider 的选择器、tier/effort/mode 保存、失败卡片 switch、configuration/active member/上下文重置提示、旧会话回退。
  - 不做：新增第二套账号/组模型；Smart Profile 组配置仍以其独立计划为准。
- **阶段 4（扩展）**
  - 做：主 Agent foreign harness 作为可选 route、subagent provider 切换与 handoff、后续策略（如 Round Robin/更多调度策略等）。
  - 不在首期承诺。

#### 1.6.4 典型 case 对照

| 操作 | 结果 |
|---|---|
| Happy Harness 会话内 Claude Profile A → Claude Profile B | Provider session 重建，保留上下文；属于阶段 2a / Smart Profile 兼容切换范围 |
| Happy Harness 会话内 Claude Profile → Codex Profile | 切换到 Codex provider session；阶段 2b 起重置私有上下文并注入 handoff |
| 同一 profile 只轮换 API key/token | credential revision 变化，不重置上下文；必要时重建 session 并重放兼容上下文 |
| 主 Agent 从 `happy` 切到 `claude-code` / `codex-cli` | Harness 切换，不是首期 profile/provider 切换；阶段 4 才支持 |
| Subagent 通过 `create_agent(harness, profile)` 选 foreign harness | 现有子 Agent 能力；不等同于本计划的主 Agent provider switching |
| Smart Profile 组内成员自动切换 | 只用同兼容家族成员；状态/用量由 daemon 驱动；跨家族不自动切 |

## 2. 本地现状与缺口

本地 `happy-cli` 的 Happy Harness 目前是“一个进程一个 runtime”的模型：

- `packages/happy-cli/src/happy-agent/daemonConfig.ts`
  - 只发布一个 `happy` provider。
  - `patchConfig` 只能开关 provider 或改默认设置，不能增量配置多个 provider。
- `packages/happy-cli/src/happy-agent/runHappyAgent.ts`
  - 启动时根据 profile env 解析一次 runtime（Claude/Codex/Grok/OpenAI-compatible）。
  - 只注册一个 `happy` provider。
  - profile env 变化通过替换 `happy` provider 与改变 `profile` 签名生效，签名变化会触发 AgentBase 上下文重置。
  - `switchAndContinue` 回调接收 `providerId` 但当前忽略它（`_providerId`）。
  - 没有 HistoryModule / ModelSwitchModule / `read_agent_history`。
- `packages/happy-cli/src/happy-agent/agentApi.ts`
  - 能解析 `mode.providerId/modelId/...`，但向 legacy message meta 写入时只保留 `model/effort/serviceTier/permissionMode`，**`providerId` 被丢弃**。
  - 已有 `switchAndContinue` 请求入口，但底层未实现按 provider 切换。
- `packages/happy-cli/src/happy-agent/sessionProtocolMapper.ts`、`agentApiEvents.ts`
  - 已有 `configuration` 事件与 AgentWire schema 支持；上下文重置 notice 尚未产生。
- `packages/happy-wire/src/agentWire.ts`
  - 已有 `user/agent/system/service` 角色和 `configuration` block，可承载新增事件。
- `packages/happy-cli/package.json`
  - 依赖 `@slopus/happy-agent-base 0.0.69`、`@slopus/happy-providers 0.0.65`；当前没有 `@slopus/happy-agent-modules`。
- 历史方面：
  - 用户可见的完整会话历史已经在本地会话日志中，Agent API 与 App 的读取投影都来自它。
  - 目前不存在独立的持久历史索引模块。

## 3. 目标与非目标

### 3.1 目标

1. 一个 Happy Harness 会话可以同时看到多个 provider account（来自 daemon vault 的 profile 投影），并在会话内动态切换。
2. 目标 route 的模型、effort、permissionMode、serviceTier 按 mode 持久化；普通切换在下一轮生效，失败回合可立即按新 route 继续。
3. 兼容切换保留上下文；不兼容切换重置私有上下文并可靠交接历史，绝不静默丢失上下文。
4. 旧会话、旧 App、旧 CLI、旧 daemon、旧 profile/model 流程继续工作；server 无改动。
5. 为后续主 Agent foreign harness、subagent provider 切换，以及独立的 Smart Profile 计划预留虚拟 provider 扩展位。

### 3.2 非目标

- 不做跨 provider 的 token/隐藏推理/协议级无损迁移。
- 不做故障时自动换 provider 的 fallback 链；provider 切换必须由用户显式选择，或用户点击失败回合的 switch。Smart Profile 组内的成员切换另见 `happy-harness-smart-profile.md`；它同样只在显式选择组后、同兼容家族内生效，不跨家族自动切换。
- 首期不改传统 `runClaude`、`runCodex`、`runAcp` 等非 Agent API 主会话的 provider 切换。
- 首期不支持主 Agent 切换 foreign harness（`claude-code`、`codex-cli`、`antigravity`、`opencode`、`acp`），也不支持 subagent 跨 provider 切换；这些在阶段 4。
- 不新增第二套凭证存储；不把密钥投影给 App。
- 不修改 happy-server 的 API、schema 或存储。
- 不复制 provider 私有的会话状态；不把完整历史无上限地发送给新 provider。

## 4. 设计

### 4.1 总体结构

```text
daemon vault profiles ──投影──> ProviderCatalog（每个 provider 的账号/类型/模型/可用性/能力）
                                      │
用户选择 / 失败卡片 / draft、mode 保存 ─┘
                                      ↓
Session durable mode ──解析 route──> Provider session（claude / codex / grok / openai-compatible）
                                      │
持久会话日志 ──History adapter──> handoff 摘录 / read_agent_history
```

外层 happy-agent 进程、会话 ID、Agent API、日志、通知都不因切换 provider 而重启。切换只替换内部 provider session 和 durable mode。

### 4.2 Provider 目录：profile 是账号事实源

**不新建独立账号库。** daemon vault 里的 profile 就是本地 provider account 的来源；provider 目录是 profile 与 Happy Harness 能力的只读投影。

- 只投影能够解析出受支持 runtime/harness 的 profile；不可用的 profile 也可以出现，但必须带 `available: false` 与可读原因（缺 API key、runtime 不支持、harness 不可用等）。
- App 只拿到展示所需信息（名称、类型、模型、可用性、兼容类型、能力），不拿环境变量或密钥。
- provider 所需凭据由 daemon 按 profile 解析；CLI 在真正创建或切换 provider session 时获取最新版本，不依赖进程启动时的 env 快照。
- profile 更新（改名、换 key、改端点、删除）沿用现有 profile 同步/刷新路径，不新增同步通道。目录更新后，已打开会话收到新的 provider/可用性变化。
- 首期 provider 条目对应 “profile + Happy runtime”：
  - `id` 使用稳定、不透明的命名空间，例如 `happy-profile:<profileId>`。
  - 显式 harness 条目后续可用 `happy-profile:<profileId>:<harness>`。
  - `happy` 保留为 legacy provider 标识，表示“当前 profile 的 legacy Happy runtime”。
  - profile 改名不改变 provider ID；profile 删除后，引用它的会话显示 provider 不可用，不静默替换为其它 provider。

Provider 条目（草案形状）：

```ts
type ProviderCompatibility =
    | 'claude'
    | 'codex'
    | 'grok'
    | 'bedrock'
    | 'foreign'
    | 'openai_compatible'
    | 'gym';

interface ProviderEntry {
    id: string;                         // 稳定 ID，如 happy-profile:<profileId>
    name: string;                       // 展示名，如 profile 名 + runtime
    providerType: string;               // claude / codex / grok / openai_compatible / harness
    harness: string;                    // 首期为 'happy'
    compatibility: ProviderCompatibility;
    profileId?: string;                 // 兼容旧客户端所需的 profile 关联
    models: Array<{
        id: string;                     // 原生模型 ID，不使用复合前缀（provider 条目已区分 route）
        label: string;
        defaultEffort: string;
        supportedEfforts: string[];
        supportedServiceTiers?: Array<string | null>;
    }>;
    availability: { available: boolean; reason?: string };
    capabilities: Array<'route-switch' | 'context-handoff' | 'read-history'>;
    legacyAliases?: string[];           // 例如 ['happy']，仅旧客户端兼容使用
}
```

**配置发布**：`/v0/config` 增加 provider 列表与根级 capability 标记；`happy` legacy 条目继续保留，旧客户端忽略新增字段即可。`patchConfig` 首期仍只负责开关/默认偏好，不在本轮引入任意账号写入；账号仍来自 profile。

### 4.3 Mode、路由与 provider session

- Mode 是会话持久状态，也是每条新消息可携带的目标选择：

```ts
interface AgentMode {
    providerId: string;
    modelId: string;
    effort: string;
    serviceTier?: string | null;
    permissionMode: 'read_only' | 'workspace_write' | 'auto' | 'full_access';
}
```

- `providerId` 必须从 Agent API 的 send / mode / draft 一路传到运行时，不能再在 legacy meta 映射时丢弃。
- 消息继续双写 legacy 字段：`profileId`、`model`、`effort`、`serviceTier`、`permissionMode`。旧客户端和旧 CLI 至少能正确读取；新增的 `providerId` 作为附加字段，旧读者忽略。
- 新客户端保存 mode 时持久化 provider selection；普通切换只影响**下一轮**，不打断正在进行的流式回合。
- 失败回合卡片调用 `switchAndContinue` 时，立即以目标 route 继续该失败用户消息；不得重复插入用户消息。
- 路由切换时字段兼容规则：
  - `permissionMode` 原样保留；
  - 目标模型支持原 `effort` 时保留，否则使用目标模型默认 effort；返回实际生效的 mode；
  - `serviceTier` 同理，不支持则为空；
  - provider/model 不存在、已禁用或不可用时明确报错，不自动改用其它 provider。

**Provider session 生命周期**：

- 一个 agent 同时只有一个活跃 provider session；provider 工厂按 route 创建 session。
- 切换时新建目标 provider session；成功提交后销毁旧 provider session；不是重启外层 session 进程。
- 同一 session 内多个 agent（主 agent / subagent）各自拥有独立 provider session；主 agent 切换不影响正在运行的 subagent。

### 4.4 Profile 语义：路由身份与凭据版本分离

本地 profile 既是账号，也是凭据来源。不能直接照搬 upstream “profile 变了就重置私有上下文”的规则，否则刷新 API key 也会丢上下文。

拆分两个概念：

1. **Route identity（路由身份）**：provider 类型、harness、非敏感端点/区域/组织信息等决定上下文兼容性。
2. **Credential revision（凭据版本）**：由密钥类 env 得出，只用于判断是否需要重建/重新认证 provider session；变化本身不触发上下文重置。

据此：

| 变化 | 上下文处理 |
|---|---|
| 同一 profile 内只轮换 API key / token | 不重置；必要时重建 provider session 并重放兼容上下文 |
| 同兼容家族内换 profile（Claude 账号 A→B） | 兼容切换，保留上下文 |
| profile 导致 runtime/harness 改变（Claude→Codex） | 按兼容矩阵，通常重置 + handoff |
| OpenAI-compatible 换上游端点 | fail-closed，重置 + handoff |
| profile 被删除/失效 | route 不可用；当前 provider session 可继续到失败为止，切换必须明确选择有效目标；不静默替换 |

这是对现有实现的行为修正：当前 `currentProfileSignature` 把 env 参与签名，任何 env 变化都会重置上下文，新路径必须拆开。

旧客户端发送 `happy` + `profileId` 时仍按 legacy 解析；对旧会话在升级后的首次加载不应该因为签名计算方式变化而误重置。

### 4.5 上下文分层与兼容判定

将两类数据明确分开：

- **Durable public history**：用户可见的消息、工具调用摘要/输出、时间线；由现有会话日志持有，跨 provider 永远保留。
- **Provider-private context**：SDK 会话、thread、模型私有上下文、内部 handoff 种子等；只在兼容 route 之间重放，不兼容时清空。

切换分类：

1. **同 route**：no-op。
2. **兼容 route**：读取持久 Base 记录，重建新 provider session，不重置上下文，不注入 reset handoff。
3. **不兼容 route**：清空 Base 私有上下文；基于 durable public history 生成 handoff；新 provider session 从 fresh context 开始并注入 handoff。
4. **首次选择**：新会话第一次设置 route 不注入切换通知。
5. **上下文溢出**：把当前 provider 上下文重置视为不兼容重置，注入 `<context-reset-history-context>` 并产生 `context_reset` notice。

兼容矩阵按第 1.2 节实现；未知和 `openai_compatible` 一律重置，不允许“看起来像同一个模型”就猜测兼容。后续新增 provider 类型必须先声明兼容类型，未声明时 fail-closed。

### 4.6 Handoff 与历史适配层

#### 4.6.1 为什么不直接把 upstream HistoryModule 作为首期存储

- 既有会话的完整历史已经在本地会话日志；upstream 模块是新的空历史库，直接用会让老会话第一次切换得到空摘录，还需要额外回填、迁移和双写。
- 本地 `happy-cli` 当前未依赖 `@slopus/happy-agent-modules`，引入会同时带来包版本和模块数据库迁移问题。
- 首期目标是先把切换语义和兼容性做对，而不是立刻统一历史存储。

因此先实现一个 `ConversationHistory` 适配层，接口和输出对齐 upstream；未来可以把后端替换为 upstream `HistoryModule`，切换引擎和 UI 不变。

```ts
interface ConversationHistory {
    readExcerpt(
        agentId: string,
        budgetChars: number,
        options?: { excludeMessageIds?: string[] },
    ): Promise<HistoryExcerpt>;
    readPage(agentId: string, cursor?: string, limit?: number): Promise<HistoryPage>;
    search(agentId: string, query: string, limit?: number): Promise<HistorySearchResult>;
}
```

- 首期实现：基于现有会话日志读取，不复制一份历史。
- `readExcerpt` 只读 durable public history，排除内部 handoff、隐藏推理、原始 provider 协议流量、service/configuration 记录；工具调用以摘要呈现，工具输出截断。
- 在 `switchAndContinue` 中，要重试的当前失败消息排除在摘录之外，随后作为新回合正常发送，避免同一条消息既在摘录里又被重发。
- 先读开头和最近窗口，不做全量历史加载；搜索按需扫描/分页。

#### 4.6.2 Handoff 内容

与 upstream 保持相同标签和约束：

- `<model-switch-history-context>`：provider/model 切换导致重置；
- `<profile-reset-history-context>`：profile 导致重置；
- `<context-reset-history-context>`：上下文溢出/容量重置。

内容至少包括：

- 切换前后的 route 摘要；
- 历史统计（消息数、时间范围等）；
- 开头摘录最多 4 条，最近摘录最多 8 条；
- 单条消息上限约 1,500 字符，总量上限约 32,000 字符；
- 明确要求先调查已有历史，不要重复或撤销已完成工作；
- 指向 `read_agent_history` 工具（若当前 harness 支持工具；首期 Happy runtime 必须支持）；
- 明确声明：摘录是持久历史摘要，不是原始 provider 协议流量或隐藏推理；工具调用是摘要且输出被截断。

实现约束：

- 必须注册 `read_agent_history` 工具后才能启用 handoff；工具读取 durable public history，支持分页与搜索。
- 摘录读取失败不阻塞切换，记录原因并生成最小 handoff（仍指向历史工具）；handoff 生成/注入失败则回滚整个切换（对齐 upstream `modelChanged` hook 失败回滚）。
- Handoff prompt 作为 **provider-neutral 的内部上下文种子** 保存在 Base 私有上下文中：
  - 新模型能看到；
  - 后续兼容切换重放时仍能看到；
  - 不进入用户可见 transcript，不被 `read_agent_history` 搜索，也不被下一次摘录当成历史消息；
  - 下次不兼容重置时重新从 durable history 生成，不把旧 handoff 当正文。
- 用户可见层只产生简洁的 `configuration` 变更记录与重置提示，不把完整 XML 摘录显示在聊天里；旧客户端不会看到一大段原始标签。

隐私影响：不兼容切换会把历史摘录发送给新 provider，`read_agent_history` 还可按模型需要读取更多历史。这是功能固有行为。App 在选择会跨 provider 的切换时给出明确说明；不能悄悄进行。

### 4.7 原子切换与故障恢复

外部 provider session 的创建/销毁不能只放在一个数据库事务里，必须使用两阶段状态机。

```text
idle
  │ 校验 route + 判定兼容性 + 生成 handoff（如需）
  ▼
preparing（持久化 pending switch：旧 mode、新 mode、kind、handoff 摘要、mutationId）
  │ 创建新 provider session（成功后才继续）
  ▼
prepared
  │ 单事务提交：新 mode、provider session 指针、私有上下文清理/种子、configuration/notice 记录
  ▼
committed
  │ 销毁旧 provider session；清理 pending 记录
  ▼
idle
```

- **兼容切换**：从 Base 持久记录构造新 provider session；仍先创建新 session，提交后再销毁旧 session。提交前失败保持旧 route 和旧 provider session，不丢上下文。
- **不兼容切换**：旧上下文在提交前保留；新 provider session 先以 fresh context + handoff 创建；单事务提交时同时更新 mode/指针、清空旧私有上下文、写入记录；提交后再销毁旧 session。若新 session 创建失败，直接回滚，旧状态不变。
- **崩溃恢复**：
  - 提交前崩溃：旧 route 仍有效，清理未提交的新 session（孤儿）；
  - 提交后崩溃：新 route 已是事实，清理旧 session；
  - 任何时刻都不允许出现“旧历史 + 新 provider”或“新历史 + 旧 provider”的混合活跃状态。
- **`switchAndContinue` 幂等**：
  - 请求携带 `messageId`/`mutationId`（按现有协议字段对齐）；
  - 同一 mutation 重复到达只返回第一次结果，不重复发送用户消息；
  - 切换失败时失败回合保持可重试/可再次 switch；
  - 成功后记录 `resolution: { action: 'switched', providerId, modelId }` 之类结果，供客户端更新与重放。
- **并发/流式**：
  - 普通选择器修改只更新下一轮 mode；进行中的回合不被打断；
  - `switchAndContinue` 在 agent 命令队列中串行执行；正在运行的原回合失败后才能继续；
  - 新旧客户端同时操作时，由 agent 串行化并返回生效 mode，不并行执行两个切换。
- **提供者错误**：凭据/网络/模型错误不自动换 provider；把错误抛给当前回合/失败卡片，由用户决定重试或切换。

### 4.8 Agent API、事件与能力协商

新增内容尽量是加法，不破坏现有 wire：

1. **Config**
   - 返回多个 provider，保留 `happy` legacy 条目；
   - 根级/条目级 capability：`route-switch`、`context-handoff`、`read-history`；
   - 不暴露密钥；不可用原因可读。
2. **Mode**
   - `send` 与 mode 保存接口持久化完整 mode，包含 `providerId`；
   - 返回实际生效的 mode（effort/serviceTier 可能被规范化）。
3. **Switch**
   - 复用现有 `POST /v0/agents/:id/messages/:messageId/switch` 语义：接收 `providerId`、`modelId`、`mutationId`；
   - 返回 resolution 与生效 mode；不兼容切换也通过同一入口，由 daemon 决定上下文处理；
   - 不支持的能力返回明确 reason，不静默忽略 providerId。
4. **Events / records**
   - 每次 mode/route 变化记录 `configuration` service row，包含切换前后 mode 快照，供 UI 展示历史；
   - 不兼容重置和上下文溢出产生 `context_reset` notice；用户可见内容简短，不携带完整摘录；
   - 使用现有 `system`/`service` 角色；旧客户端不认识时安全忽略，不产生解析失败。
5. **Legacy 解析（关键兼容点）**

   旧客户端发来的 `mode.providerId === 'happy'` 不能简单等同于“切回 legacy profile”，否则在切换后的会话里会误切回并触发重置。规则：

   - 如果请求的 `profileId` 与会话当前兼容投影一致，且 `modelId` 属于当前 route：视为“保持当前 route”，只应用 effort/serviceTier/permissionMode 等变化；
   - 如果 profile 明确变化，解析为该 profile 对应的 route，按正常兼容规则切换；
   - 如果 model 不在当前 route，按旧语义在对应 profile 的模型中解析并切换；
   - 解析结果永远不可用/不存在的 provider 时明确报错，不静默回退到其它 provider。

### 4.9 App UI

- 对 Happy Harness 主会话（通过 capability 判断）：
  - composer 显示 provider/account + model + effort 选择器；provider 项展示类型、profile 名称与可用性，模型列表来自对应 provider；
  - 普通切换保存 mode，不打断正在运行的输出；
  - 失败回合卡片提供“换 provider/model 继续”，调用 switchAndContinue；
  - 展示 configuration 变更记录；出现上下文重置时展示简洁说明；
  - 跨 provider 且会发生重置时，在确认/提示中说明历史会交接给新 provider。
- 对旧会话、传统 runner 会话、旧 CLI/daemon：不显示新选择器，继续使用现有 profile/model 流程。
- subagent composer 现有 harness/profile 选择保持；主 Agent foreign harness 切换和 subagent 切换放到阶段 4。
- UI 改动按 App 规则通过 web/iOS dev-loop 验证；新增可访问的 testID 与必要 fixture。

## 5. 兼容性计划

### 5.1 能力与发布顺序

1. CLI/daemon 先实现 provider 目录、capability、mode 透传和切换引擎，默认受 feature flag 控制（例如 `HAPPY_HARNESS_MULTI_PROVIDER=1`）。
2. App 读取 capability 后显示新选择器与失败卡片；未声明时完全保持旧 UI。
3. 逐机/逐步开启 flag；server 不参与发布，不需要升级。
4. 最后再按需要默认开启。

Feature flag 只控制“是否允许新的多 provider 操作和显示入口”，**不控制已有 canonical mode 的解析**。已经切换到非 `happy` provider 的会话在关闭 flag 后仍必须能继续运行、读取、恢复，不能变成孤儿。需要禁止新切换时，独立返回不可用原因。

### 5.2 新旧组合

| 组合 | 行为 |
|---|---|
| 新 CLI + 旧 App | 保留 `happy` provider 与 legacy 字段双写。旧 App 继续按 profile/model 使用；对已切换会话，若它发送的 `happy` profile/model 与当前 route 投影一致则保持 route，不触发重置；显式换 profile 才按兼容规则切换。非 profile 的新 route（未来 harness/smart）无法被旧 App 准确表达，只保证读取/继续不被破坏，必要时提示升级 App。 |
| 新 App + 旧 CLI/daemon | 缺少 capability，隐藏 provider 切换，继续走 legacy `happy` + profile/model；不发 canonical mode，不调用不支持的 switch。 |
| 旧会话 | 不做破坏性迁移；加载时惰性解析为 `happy` + 原 profile。已有 AgentBase 上下文保持有效；升级不能因为签名算法调整而误重置。引用的 provider/profile 不存在时显示不可用，绝不自动替换。 |
| 旧 server | 零改动。provider 列表、mode、切换、handoff、configuration 都在本地 CLI/daemon 与 Agent API 内。 |
| 旧 CLI/daemon + 已切换会话 | 正常回滚前应先切回 legacy route，或依赖双写 legacy 字段继续 profile-backed route；非 profile route 不保证旧二进制可解释，需在降级说明中写清。 |
| 同时连接的新旧 App | 操作由 agent 串行化；旧 App 的 legacy 投影按 5.2 规则保持当前 route，避免误切；UI 分别按自身能力展示。 |

### 5.3 回滚

- 关闭 App/CLI 的切换入口与 switch 接受开关；
- 保留 provider 目录与 canonical route 解析，已有会话继续运行；
- 旧 App 仍可通过 legacy 投影读取/继续 profile-backed route；
- 不需要 server 数据回滚或数据库破坏性降级；
- 若需降级 CLI 二进制，先通过新 UI 将活跃会话切回 `happy`/profile route。

## 6. 实施阶段

### 阶段 1：Provider 目录与 mode 透传

目标：先让“多个 provider、正确 route 选择”成为事实，但暂不开放完整跨 provider 切换 UI。

改动：

- `packages/happy-cli/src/happy-agent/daemonConfig.ts`
  - provider 目录从 profile 投影；增加 `happy-profile:<profileId>` 条目；保留 `happy`；
  - 增加 capability 字段；不可用原因；
  - 不暴露密钥；不改变 profile 作为事实源。
- 新增共享类型/模块（放在 happy-agent 或 happy-wire）
  - `ProviderEntry`、`AgentMode`、route identity、兼容类型、route 解析接口；
  - 预留虚拟 provider 结构（`kind: smart_profile`、成员列表/优先级、tier 解析），首期不实现 Smart Profile 选择策略；
  - 兼容矩阵纯函数与 upstream 对齐的 fixture。
- `packages/happy-cli/src/happy-agent/agentApi.ts`
  - 解析并传递 `mode.providerId`，不再映射时丢弃；
  - mode 保存/发送返回实际生效 mode；
  - switch 请求在能力未开启时明确返回 unavailable，而不是未来悄悄忽略 providerId。
- legacy message meta
  - 双写 `profileId/model/effort/serviceTier/permissionMode`，附加 `providerId`；
  - 旧读取路径保持兼容。
- `runHappyAgent.ts`
  - 按 route 解析 runtime/provider session 工厂；保留 legacy 行为；
  - 引入 feature flag 与 capability；
  - 旧会话惰性映射，不因升级误重置。

验收：

- 单测覆盖 profile→provider 投影、稳定 ID、不可用原因、old meta round-trip、legacy `happy` 解析；
- 旧 App 对新 CLI 的现有会话读写/发送回归通过；
- 新 App 在旧 CLI 上隐藏新能力、走旧路径；
- 无用户可见行为变化（flag 关闭时与当前等价）。

### 阶段 2a：兼容切换引擎（Smart Profile 的前置）

目标：先实现同兼容家族内可靠的 provider 切换，并保持上下文；这是 Smart Profile 组内成员切换的基础。

改动：

- `runHappyAgent.ts`
  - provider session 切换引擎；真正使用 `switchAndContinue` 的 `providerId`；
  - 兼容切换重放（同兼容家族），原子替换 provider session；
  - profile 的 route identity / credential revision 拆分；
  - pending switch 状态机与恢复清理；
  - 预留虚拟 provider 到具体成员的 route 解析接口（Smart Profile 策略在独立计划中接入）。
- Mode/profile 语义
  - effort/serviceTier 规范化和失败 switch 回退；
  - permissionMode 保留；
  - 凭据轮换不重置、同家族 profile 切换保留上下文；
  - 开放同家族 canonical route 切换；不兼容 route 在 2b 前保持 legacy 行为或明确拒绝，不能静默丢上下文。
- 事件/协议
  - configuration 记录与成员/模型切换快照；
  - mutationId 幂等与 resolution 记录；
  - 不兼容 reset / handoff 暂不进入本阶段。

验收：

- Claude 账号 A→B 保留上下文；同家族模型切换按矩阵；`openai_compatible`/未知目标在 2a 中不开放 canonical 切换；
- 原子切换、崩溃恢复、`switchAndContinue` 幂等通过；
- profile 仅轮换 API key 不重置上下文；
- 旧会话、旧 App 的跨家族 profile 切换保持既有行为，不被本阶段破坏；
- 虚拟 provider 结构可被目录/路由解析识别，但行为尚不启用。

### 阶段 2b：不兼容切换与上下文交接

目标：开放跨兼容家族 provider 切换、handoff、失败回合继续和完整上下文恢复。

改动：

- `runHappyAgent.ts`
  - 不兼容重置 + handoff 种子；
  - 失败 switch 与 `switchAndContinue` 跨 provider；
  - profile route identity 变化时的兼容判定完善。
- 历史适配层（新模块）
  - `ConversationHistory` 接口 + 会话日志实现；
  - 摘录算法、过滤规则、预算与截断；
  - `read_agent_history` 工具注册与搜索/分页；
  - handoff 生成与标签；内部种子保存、不进入可见历史。
- 事件/协议
  - context_reset notice、context overflow；
  - configuration 记录补齐；
  - resolution 记录与幂等跨 route 测试。

验收：

- 兼容矩阵与 upstream 对齐测试全部通过（含 `openai_compatible` fail-closed、未知 fail-closed）；
- Claude→Codex 重置且注入 handoff；`read_agent_history` 能读取被截断的完整历史；handoff 不超过预算；current failed message 不重复；
- 注入失败回滚；创建失败保持旧 route；模拟崩溃各窗口都只有旧或新一个有效状态；
- 同一 `mutationId` 重放不重复执行用户消息；
- 旧会话首次升级不误重置。

### 阶段 3：共享 App 选择器与 Smart Profile UI

目标：用户可实际使用多 provider 与 Smart Profile（在 2a + Smart Profile 运行时就绪后一起交付，避免选择器做两遍）。

- App capability 读取、provider/account/model/effort 选择器；
- 同时支持具体 profile provider 与 Smart Profile 虚拟 provider（组 + tier + active member）；
- Smart Profile 设置管理（成员优先级、可用性、用量显示）；
- 普通选切换只保存 mode，不打断流；
- 失败卡片 switchAndContinue、组耗尽信息；
- configuration 行、active member 变化提示、context reset 提示；
- 跨 provider 历史发送提示（在 2b 后可用）；
- 旧会话/传统 runner 保持原 UI；
- 新增/更新 i18n、testID、fixture、web/iOS dev-loop 验证；
- 新旧 App/CLI 组合回归。

验收：

- web 与 iOS dev-loop 验证选择器、失败卡片、提示、旧会话回退；
- 旧 App 连接已切换会话不会误切回；
- 新 App 连接旧 CLI 不显示不可用入口；
- 切换后同一会话继续输出，历史不分裂。

### 阶段 4：扩展

- 主 Agent foreign harness 作为可选 route（统一 provider + harness 解析与模型 ID 规则；评估现有 `create_agent` foreign provider 是否可复用为主会话 provider session）；
- subagent provider 切换与 handoff（沿用同一切换引擎/历史接口）；
- Smart Profile 的后续策略（如 usage 排名、不同轮询/优先级策略）与主 Agent foreign harness 的组合；不再作为普通故障 fallback。
- 评估用 upstream `HistoryModule`/`ModelSwitchModule` 替换本地历史适配层：接口、标签、摘录算法和测试保持兼容。

## 7. 测试方案

### 7.1 单元与契约

- Provider 目录投影：profile 元数据、稳定 ID、不可用原因、删除/改名、密钥不下发。
- 兼容矩阵：逐一对照 upstream 表；`openai_compatible` 空矩阵；未知类型 fail-closed；bedrock 限制。
- Route identity / credential revision：仅换 key 不重置；端点变化重置；runtime 变化按矩阵。
- Handoff：4/8/1500/32,000 预算；开头+最近；排除内部种子/失败重试消息/隐藏内容；工具调用摘要；超长与空历史。
- History 适配：大历史懒读取、分页/搜索、日志损坏与读取失败降级。
- 协议：legacy meta 双写 round-trip；旧客户端忽略未知字段；mode 规范化和 effort/serviceTier fallback。
- 幂等：同 mutationId 只执行一次；不同 mutationId 顺序执行。

### 7.2 集成

- 假 provider A（Claude 类型）、B（Claude 类型）、C（Codex 类型）、D（openai_compatible）：
  - A→B 兼容重建并保留上下文；
  - A→C 重置、handoff、新 provider 收到正确种子；
  - A→D 同样重置；
  - A 内模型变化按矩阵；
  - 首次选择和同 route no-op。
- 失败回合 switchAndContinue：原用户消息只出现一次；新 provider 收到历史 handoff；失败可重试。
- 并发：流式回合中保存 mode 只影响下一轮；并发 switch 串行化；旧客户端 legacy 请求不造成意外重置。
- 崩溃注入：每个状态机的 prepare/commit/cleanup 窗口重启恢复，最多一个有效 provider session。
- 上下文溢出触发 `<context-reset-history-context>` 与 notice。

### 7.3 兼容回归

- 新 CLI + 旧 App：旧会话读取/发送、profile 切换、已切换会话的 legacy 投影；
- 新 App + 旧 CLI/daemon：capability 缺失回退；
- 旧会话升级：不误重置、不丢历史、Agent API 投影一致；
- LAN/relay/Agent SSE：mode、configuration、context notice 经各通道一致；
- 传统 Claude/Codex/ACP runner 会话不受影响；
- 子 Agent 创建/消息在未切换路径下不受影响；
- App dev-loop（web + iOS）覆盖所有可见变化。

## 8. 风险与后续待定

- **跨 provider 数据外发**：历史摘录与 `read_agent_history` 会把旧对话内容发给新 provider；必须在 UI 明示，产品是否需要在首次跨 provider 切换时增加确认，可在阶段 3 定稿。
- **旧客户端投影**：profile-backed route 可以双写 legacy 字段；未来 harness/smart 等非 profile route 无法完整投影给旧 App，需要明确“只读/继续兼容”的边界。
- **历史适配器 vs upstream 模块**：首期建议日志适配层；如果后续 upstream 模块能提供更强的搜索/性能且迁移成本可控，再替换后端。不要在首期同时引入两套历史存储。
- **Provider 目录范围**：哪些 profile 出现在主 Agent provider 列表（仅可解析受支持 runtime 的 profile，还是也包含可用作 foreign harness 的 profile）需要实现前用实际 vault 数据确认，默认只投影首期可运行的 Happy runtime。
- **Effort/serviceTier 映射**：各模型支持集合需与现有 profile/model tier 逻辑对齐，避免旧 App 的档位选择与新 UI 的 literal effort 冲突；旧 App 继续走旧映射。
- **Provider session 启动成本与认证**：首期不在切换时做额外 token 预检；provider session 创建成功但首个请求因认证失败时按普通失败回合处理，用户可重试或再切换。
- **模式并发写入**：agent 内串行化是主要保障；是否需要显式 mode revision 供多客户端合并，可在看实际冲突后决定，不提前增加协议复杂度。
