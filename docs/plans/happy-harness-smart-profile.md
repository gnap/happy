# Happy Harness Smart Profile 与 Adaptive Usage 升级设计

> **实现更新（2026-12-31）**：Smart Profile 不再需要用户创建组。它是每个受支持
> harness（`claude` / `codex` / `agy`）内置的调度策略，成员自动取该 harness 下所有兼容
> profile，App 用稳定 ID `happy-smart:<harness>` 选择。策略改为**不设优先级、按可用额度
> 自动选择**：硬阻断（耗尽、不可用、不支持当前 tier）的成员跳过；人工回合选剩余额度最高的
> 成员，未知用量只作兜底、不压过已知用量；自动/后台回合在成员仍可用时保持当前成员。
> 下文关于“手动创建/排序组”和 `priority` 策略的内容视为早期设计记录，以本节和当前代码为准。


> 状态：设计已评审，待实施
> 日期：2026-12-31
> 涉及：`happy-app`（profile 设置、provider/model 选择器、用量展示）、`happy-cli`（daemon vault、happy-agent provider 运行时、Agent API）、`happy-wire`（新增可选字段）
> 关联：`docs/plans/happy-harness-provider-switching.md`
> 不涉及：happy-server 协议与数据库（零改动）

## 1. 背景与目标

当前“Adaptive Usage”只是 Claude model 列表里的一个静态别名：

- 它在 `CLAUDE_MODEL_OPTIONS` 中只是一个 model code，由 profile env 静态解析到某个具体模型。
- 它不读取 `providerUsage`，不切换 profile/account，也没有额度耗尽后的行为。
- 切换的粒度在 model 层，用户真正需要的“多个同家族账号之间按额度和优先级切换”并没有实现。

与此同时，现有系统已经具备所需基础：

- App 收集 Claude、Codex、Agy 订阅账号的 session/week/month 用量与 credits，daemon 持有探针缓存和运行时 live observation。
- Profile 已经是凭证与环境的事实源，并同步到 daemon vault。
- Happy Harness provider 切换计划会提供稳定的 provider 目录、持久 mode、兼容切换与原子 provider session 生命周期。

Smart Profile 的目标是把“Adaptive Usage”从 model 级别名升级为 **profile 级、保持模型级别一致的智能路由**：

1. 用户在一个会话里选择一个 **Smart Profile 组** 和一个 **模型级别（tier）**，而不是在多个账号之间手动切换。
2. daemon 在组内按优先级和额度状态选择具体 profile，同时保持用户选择的模型级别不变。
3. 同组内切换永远属于兼容切换，不重置上下文；用户只看到当前生效的 account/具体模型，不看到上下文被重建。
4. 硬性额度耗尽或登录失效时才切成员；绝不因为候选排序变化而每轮抖动，也不跨 provider family 自动切换。
5. 旧 `adaptiveUsage` 会话与旧客户端保持原语义，不被悄悄改成另一种行为。

## 2. 概念模型

Smart Profile 把原先混在一起的“账号、模型、provider”拆成三层：

| 层 | 含义 | 例子 |
|---|---|---|
| **Smart Profile（组）** | 一组同家族、按优先级排列的 profile；作为一个**虚拟 provider** 暴露给会话 | `claude-sub`：Work → Personal → Backup |
| **Model tier** | 用户选择的稳定语义级别，不是某个具体模型 ID，也不随账号变化 | `opus`、`sonnet`、Codex `sol`/`astra` |
| **Concrete member** | 实际选中的 profile、它解析出的具体模型与 provider session | Personal → `claude-opus-5-5` |

```text
daemon vault profiles + App smartProfiles 配置
        ↓ 校验、投影
ProviderCatalog:
  - 具体 profile provider: happy-profile:<profileId>
  - 虚拟组 provider:       happy-smart:<groupId>
        ↓ 会话 mode 选择组 + tier
Smart Route Resolver / Router
        ↓ 选择 active member（兼容切换）
Provider session（实际由某个 profile 的 env 创建）
```

示例：

```text
Smart Profile: claude-sub
  1. Work      (Claude 订阅 OAuth)
  2. Personal  (Claude 订阅 OAuth)
  3. Backup    (Claude 订阅 OAuth)

会话 mode:
  providerId = happy-smart:claude-sub
  modelId    = opus
```

实际 active member 在 Work / Personal / Backup 之间变化时：

- `mode.providerId` 保持 `happy-smart:claude-sub` 不变；
- `mode.modelId` 保持 `opus` 不变；
- 内部 concrete route 和 provider session 改变；
- 上下文保留（同兼容家族）。

## 3. 组规则与模型级别保真

### 3.1 组成员资格

Smart Profile 组本身是 **harness-agnostic** 的：组声明自己的 harness，所有成员必须属于该 harness。首期实现完整的 live smart routing 的 harness 是 `happy` 下的 `claude` / `codex` / `grok`；其他 harness 按 §3.5 的适配器能力分级支持。

一个合法组必须满足：

- 所有成员属于同一个 harness；组上显式记录 `harness`；
- 同一种 provider 家族/兼容类型（使用 provider 切换计划的兼容矩阵）；
- 每个成员必须真正支持组当前选择的 model tier；
- 对 `live-preserving` 级别，成员切换不能不丢上下文（具体判定见 §3.5）。

首期明确排除（live-preserving 范围内）：

- `openai_compatible`：兼容矩阵为空，任何成员切换都会重置上下文，不符合 Smart Profile 的无缝前提；
- 跨 family 混合组（Claude + Codex 等）；
- 跨 harness 混合组（例如 Agy + Claude Code）；
- 无法解析出稳定 provider session 或没有合格 harness adapter 的 profile；
- 不能保持会话数据/上下文连续且尚未实现 handoff 的 harness（只能走 `session-start`，见 §3.5）。

如果 profile 的 env 后来变成另一个 family/harness 或不可用，该成员从组内变为不可用，**不能自动把组内流量切到另一个 family/harness**。

### 3.2 profile 是账号事实源

- 不新增第二套凭证库。Smart Profile 只保存 **成员 profileId 的顺序与策略**，环境变量仍来自 daemon vault profile。
- 组成员由 daemon 按当前 vault 解析；某个成员在当前机器无凭据/运行时不可用时，只标记该成员不可用并说明原因。
- 同一个 Smart Profile 配置在不同机器上可能成员可用性不同，这是预期行为。

### 3.3 模型级别必须统一

组内会话选的是 tier，不是具体模型。对成员的选择必须满足：

- 成员必须真正支持该 tier。不能因为 profile 只有一个 primary model，就把它当作所有 tier 的映射然后静默降级。
- 没有成员支持当前 tier 时，组对当前 tier 不可用并明确报错；不能换成别的 tier，也不能换 top model/default。
- 同 tier 在不同成员上可以解析成不同具体模型（不同账号/网关的映射不同），但语义上必须是该 profile 的同一模型级别；UI 显示实际解析出的具体模型，供用户核对。
- 成员能力判断沿用各 family 的 tier 解析规则，但把“profile 不支持该 tier、回落到 primary”视为不支持，而不是可用。

### 3.4 稳定 ID 与显示

- 组 ID 稳定、不透明，例如 `happy-smart:<groupId>`；改名不影响会话 mode。
- 成员 profile ID 使用 vault 稳定 ID。
- 组内成员顺序是优先级，不是秘密；App 可以修改顺序并重新发布 vault。
- 具体 profile provider（`happy-profile:<profileId>`）仍然存在，用户可以直接选它；选中具体 profile 即“固定账号、退出智能组”。

### 3.5 其他 harness 的同 harness profile 切换

Smart Profile 值得覆盖的不只是 Happy runtime。目标形态是：**同一个 harness 的多个 profile/账号之间切换**，例如 Agy Work ↔ Agy Personal、Claude legacy A ↔ Claude legacy B。不同 harness 的会话/凭证边界不同，因此按能力分级，不假设都能无缝切换。

**已确认的首期范围（2026-12-31）：**

- Legacy runner 纳入 **Claude legacy、Codex legacy、Agy legacy** 三家；
- Cursor、OpenCode、Gemini 本轮不纳入；
- 三家 legacy 先支持 `session-start` Smart Profile；
- **Codex legacy 与 Agy legacy** 做 `live-preserving` 验证并接入首期；
- **Claude legacy** 的会话内实时切换先做 resume 验证（spike 已通过，见 §3.5.1），生产接入前仍需处理 `CLAUDE_CONFIG_DIR` 边界与回滚；
- legacy runner 首期不做 `failoverBeforeOutput`（回合内自动失败重试），先支持新消息边界切换和失败/手动处理；
- foreign harness（Claude Code / Codex CLI）不属于本次 legacy 三家范围，后续单独验证。

| 能力级别 | 含义 | 适用条件 |
|---|---|---|
| `live-preserving` | 会话中自动换 member，上下文连续 | harness adapter 能在另一个 profile 上创建/恢复等价的 provider session，并重放或继续同一上下文 |
| `live-handoff` | 会话中可换 member，但 provider 私有上下文重置并交接持久历史 | harness 不能跨 account 延续私有会话，但持久历史可读；依赖 provider 计划的 2b handoff |
| `session-start` | 只在启动/新建会话时按优先级和额度选择 member；会话内不自动换 member | 任何能按 profile 启动的 harness；用于 legacy runner 或上下文中断不可接受的 harness |
| `unsupported` | 不提供 Smart Profile | profile 无法解析、harness 无法指定账号，或切换行为未定义 |

**适配器契约（harness adapter）**：Smart Profile 选择策略不直接操作各 CLI，而是调用适配器：

```ts
interface SmartProfileHarnessAdapter {
    harness: string;
    capability: 'live-preserving' | 'live-handoff' | 'session-start';
    listProfiles(): MemberCapability[];            // family、tier、具体模型、可用性
    createSession(profileId, context): Promise<ProviderSession>;
    resumeSession?(profileId, sessionRef): Promise<ProviderSession>;
    switchMember?(agent, fromProfileId, toProfileId, context): Promise<SwitchOutcome>;
    detectActiveProfile?(): Promise<string | null>; // 某些 harness 有外部活动账号状态
}
```

`switchMember` 必须像 provider 2a 一样可回滚：

1. 刷新/验证目标 profile 的凭据（必要时刷新 OAuth token）；
2. 准备目标 profile 的会话（备份/预处理 harness 状态）；
3. 创建目标 provider session 并验证可运行；
4. 原子提交 active member 与 mode；
5. 提交后销毁旧 session；
6. 任何阶段失败都回滚到旧 member/旧 harness 状态，不留下混合账号上下文。

**各 harness 的现实边界：**

- **Happy runtime（claude / codex / grok）**：首选 `live-preserving`。provider session 由 Happy 管理，Base 持久记录可重放，不需要外部 harness 私有状态。
- **Foreign harness（`claude-code`、`codex-cli`）**：upstream 明确不把 foreign harness 放进 smart pool，原因是“外部分支的会话属于启动它的账号，切换账号会重放整个 transcript”。本地需要验证是否存在等价的 resume/迁移路径；在此之前按 `live-handoff`（2b 后）或 `session-start` 支持，不能宣称无缝。
- **Antigravity / Agy（ACP）**：**不能按“profile 专属会话目录”来排除**。本地 `gemini_dir` 实际按 `sessionKey = sessionTag` 生成（`profileAgyGeminiDir(happyHomeDir, sessionTag)`），不是按 profile；换 profile 时只是把目标账号 token 写入同一 session 的 `gemini_dir`，brain/session 数据目录不变。ACP initialize 也明确声明了 `loadSession` 与 `sessionCapabilities.resume`，且实测 Agy 1.6.6 对已有 session ID 的 `session/load` 与 `session/resume` 都成功；其中 `session/resume` 不重放历史消息，适合作为重启/换 profile 的恢复入口。
  - 当前 `runAcp` 只在权限/模型变化时原地 `setSessionConfigOption`（不重启）；profile 变化、取消后的 backend 重启、进程重启都直接 `session/new`，**没有调用 resume**，所以现在会丢会话上下文，但旧会话数据仍留在同一个 `gemini_dir` 中。
  - 因此 Agy 进入首期 **`live-preserving` 验证范围**：实现时保存 ACP session ID（backend/进程重启也要保留），在 backend 重启/换 profile 时优先 `session/resume`（不支持再考虑 `session/load` 且要抑制历史重放），验证失败可回滚到旧 member；需用两个真实 Agy 账号验证 token 切换后 resume 能继续上下文。
- **OpenCode / 通用 ACP**：本轮不纳入范围（用户明确不需要）。
- **Legacy direct runners（`runClaude`、`runCodex`、`runAcp`）**：首期纳入 Claude、Codex、Agy。它们不属于 Happy Harness provider 计划的 Agent API 会话：
  - 三家先支持 daemon/session 启动时的 `session-start`（按组选择 profile）；
  - Codex legacy 复用已有 `CODEX_HOME`/thread adoption 做 `live-preserving` 验证；
  - Agy legacy 用 ACP `session/resume` 做 `live-preserving` 验证；
  - Claude legacy 的双 profile resume spike 已通过（见 §3.5.1），可作为 live-preserving 候选；生产接入需处理 `CLAUDE_CONFIG_DIR` 不同、resume 失败回滚和真实会话验证；
  - 长期仍优先把可切换会话统一到 Happy Harness/Agent API，legacy adapter 不复制 provider session 系统；
  - Cursor、Gemini、OpenCode 本轮不纳入。

### 3.5.1 Spike 验证结果（2026-12-31）

都用隔离临时目录和真实已保存账号完成，不触碰运行中的生产会话：

- **Codex legacy：通过**
  - 在临时 `CODEX_HOME` 用账号 A 启动 codex app-server，创建 thread 并要求记住 `PINEAPPLE-42`。
  - 关闭 app-server，只把 `auth.json` 换成账号 B（保留同一 `CODEX_HOME` 和 thread 数据），启动新 app-server 并 `thread/resume` 同一 thread。
  - 问“刚才让你记住的 codeword 是什么”，回答 `PINEAPPLE-42`，turn 状态 `completed`。
  - 说明跨账号 thread resume 在 Codex app-server 侧可行；生产接入还需把 Smart Profile 选择/metadata/回滚接到 `runCodex` 现有 profile switch 路径，并用真实会话再验一次。
- **Claude legacy：通过（真实 profile 双向）**
  - 使用真实已保存 profile：`LLM Center(Claude)` ↔ `Claude`（OAuth），隔离同一 `CLAUDE_CONFIG_DIR`，通过 Claude Code CLI 2.1.311 的 `-p --resume` 测试。
  - 方向一 `LLM Center(Claude) → Claude`：首次记住 `MANGO-77`，换 profile 后以同一 session id resume，回答 `MANGO-77`。
  - 方向二 `Claude → LLM Center(Claude)`：同样得到 `MANGO-77`，session id 保持一致。
  - 说明同 `CLAUDE_CONFIG_DIR` 下跨 profile（含 OAuth ↔ Anthropic-compatible gateway）resume 可行。生产接入仍需验证并处理 `CLAUDE_CONFIG_DIR` 不同导致会话文件不可见的情况，以及 resume 失败回滚。
- **Agy legacy：通过（协议级，副本目录）**
  - 复制当前 Agy session 的 `gemini_dir`（按 sessionTag 共享，不是 profile 专属），保留 brain/session 数据，只把 token 换成另一个已保存 Agy 账号的 token。
  - ACP 初始化后用旧 session ID 调 `session/resume` 成功；发送问题“我上一条发给你的用户消息是什么”，回复与生产会话中实际最新用户消息一致（无需重放历史）。
  - 说明 Agy 跨账号 `session/resume` 可行；生产接入需要持久化 ACP session ID，并在 `replaceBackend`、取消后重启、CLI 进程重启时调用 `session/resume`，失败回滚。仍需在真实 runAcp + 双账号下验证 MCP 重连、权限/模型配置重新应用。

**同组模型 tier**：每个 harness 有自己的 tier 目录（Claude 的 `sonnet/opus/fable`、Codex 的 `sol/astra/...`、Agy 的模型别名等）；组只暴露该 harness 的公共 tier 集合。

## 4. 配置来源与同步

### 4.1 App 是 Smart Profile 配置源

App 设置新增一组显式实体，例如：

```ts
interface SmartProfileGroup {
    id: string;
    name: string;
    memberProfileIds: string[];   // 优先级顺序
    strategy: 'priority';         // 首期只有 priority；未来可加 usage 等
    enabled: boolean;
}
```

存入 App 的本地/账户设置，跟随现有 profile 设置一起管理。App 编辑器负责：

- 选择成员 profile；
- 展示可加入的 profile 及其 family，阻止跨 family 混合；
- 调整优先级顺序；
- 展示版本、可用性说明。

具体实现时，组配置与 profiles 一起进入现有 vault 发布流程：

- `VaultPayload` 增加可选 `smartProfiles` 字段（additive；旧 daemon 忽略未知字段）。
- `schema` 不破坏旧读取方；旧 App 不发该字段时 daemon 视为无 Smart Profile。
- daemon 解析后校验 group ID、成员 profileId、family 一致性；无效成员/重复成员剔除并给出不可用原因。
- 不新增 server 表或接口；仍使用现有 profile vault 的加密与签名发布链路。
- profile 的增删改同现有 vault 版本刷新；组配置变化也会产生新的 vault 版本，daemon 30 秒刷新/下次请求刷新后更新 provider 目录。

### 4.2 Provider 目录中的虚拟 provider

Provider 目录新增虚拟条目（草案）：

```ts
interface SmartProviderEntry {
    id: string;                         // happy-smart:<groupId>
    kind: 'smart_profile';
    name: string;
    harness: string;                    // 'happy' | 'claude-code' | 'codex-cli' | 'antigravity' | ...
    family: 'claude' | 'codex' | 'grok' | 'agy' | 'other';
    capability: 'live-preserving' | 'live-handoff' | 'session-start';
    compatibility: ProviderCompatibility;
    strategy: 'priority';
    members: Array<{
        profileId: string;
        providerId: string;             // happy-profile:<profileId>
        name: string;
        priority: number;
        available: boolean;
        unavailableReason?: string;
        tiers: string[];                // 该成员真正支持的 tier
        concreteModels?: Record<string, string>; // tier -> 具体模型（展示）
    }>;
    tiers: Array<{ id: string; label: string; defaultEffort?: string; supportedEfforts?: string[] }>;
    availability: { available: boolean; reason?: string };
    capabilities: Array<'smart-profile' | 'usage-gate' | 'route-switch' | 'context-handoff'>;
    legacyAliases?: string[];
}
```

虚拟 provider 只出现在新能力客户端目录里；legacy `happy` 条目不变。

## 5. 路由选择策略

### 5.1 选择输入

每次选择依据：

1. 组内成员顺序与启用状态；
2. 目标 tier；
3. 成员路由可用性（runtime 可解析、凭据存在/有效）；
4. daemon 持有的 profile 用量读取（现有 `providerUsage` 缓存 + live observation）；
5. 当前 session/agent 的 active member 与运行中失败状态。

### 5.2 首期策略：priority + usage-gated

首期只实现 `strategy: 'priority'`，规则：

- **在用户提交的新消息开始新回合时**，按成员优先级从头扫描：
  - 跳过不可用成员；
  - 跳过不支持当前 tier 的成员；
  - 跳过硬性额度耗尽/登录失效的成员；
  - 选第一个可用成员。
- **自动续跑、后台回合、同一回合内的继续**不做优先级重排，继续使用当前 active member（除非当前成员失败并触发 failover）。
- 当前成员因额度重置恢复后，下一个用户消息可以按优先级切回更高优先级成员；因为同家族切换保留上下文，不需要用户手动操作，也不产生 reset 通知。
- 不在用户消息到来前主动切成员；不在额度用到 80% 时提前切换，只有硬阻断才切，避免打断工作和浪费上下文。

### 5.3 什么算“不可用/被阻断”

- **硬性用量耗尽**：已有 usage window 达到 100%，且该窗口的 reset 时间尚未到；credits 明确标记耗尽（非 unlimited）。
- **运行时报错冷却**：provider 返回明确的额度耗尽/账号 token 耗尽错误时，标记该成员冷却到 `resetAt`（若没有则保守冷却并在下一条人类消息重新评估）。
- **登录失效**：凭据缺失、认证被拒绝、账号 sign-in 过期；需要用户修复 profile 后才会恢复。
- **未知不阻断**：API-key profile、无订阅用量、探针失败或读取过期的成员不当作 0%，也不当作耗尽；按优先级尝试，失败后再 failover。
- **过期读取**：如果记录了 resetAt 且已过，视为可用；如果 resetAt 还在未来则仍按阻断；没有 resetAt 的旧读数不永久阻断。
- **不因非配额错误切换**：网络错误、模型不存在、服务端 5xx 等不推进成员。

首期不计算“剩余额度排名”；后续可以增加 `strategy: 'usage'`（例如同优先级带内按剩余额度排序、带滞回与最低切换间隔），但不作为默认策略。

### 5.4 运行中失败 failover

遵循 upstream smart pool 的安全边界，但通过本地 provider 切换引擎实现：

- 仅对**明确的认证失败/额度耗尽**尝试下一个成员；不因通用网络错误换成员。
- 只有在**尚未产生任何可见模型输出、尚未执行工具副作用**时，才自动在同一回合重试下一个成员。
- 一旦已有可见输出或工具副作用，**绝不自动重放到另一个成员**，因为这会重复输出或重复 provider 副作用；把失败交给用户，由失败卡片显式选择。
- 单回合尝试成员数有界；全部失败时报告组耗尽，并列出成员原因/reset 时间。
- 同一用户消息不重复入 history；自动 failover 不生成第二条 user message。
- 兼容组内切换保留上下文；失败成员在尝试期间保持冷却状态。

### 5.5 人工操作与固定

- 选择 Smart Profile 组意味着“自动选择成员”。
- 在 provider/profile 选择器里直接选某个具体 profile，意味着固定该账号并退出 Smart Profile（会话 mode 变成该 profile provider）。
- 自动切换只发生在同一 Smart Profile 内；**绝不**因为组内全部耗尽而自动切到另一个组或另一个 family。
- 组全部耗尽或当前组不可用时，失败卡片可以展示组内成员状态；用户若要切到组外/跨 family，属于 provider 切换计划的显式切换（跨 family 需要 handoff）。

### 5.6 上下文与切换执行

Smart Profile 的成员切换全部经过 provider 切换计划的**兼容切换**路径：

- 同一 family、同一兼容类型 → 保留上下文，重建 provider session；
- 不触发 handoff、不写 context reset notice；
- 更新 agent route state 与 configuration 记录（before/after member、concrete model）；
- session 的 `providerId`（虚拟组 ID）与 `modelId`（tier）保持稳定；
- 外层 happy-agent 进程、会话 ID、日志、消息流不变。

如果组内某成员在切换时被发现已变成不兼容 family，则该成员直接标记不可用，不执行切换。

## 6. 协议与 Agent API

### 6.1 Mode 与 route 解析

- 新 App 发送 `mode.providerId = happy-smart:<groupId>`、`mode.modelId = <tier>`。
- daemon 校验组存在、tier 合法、至少一个成员可用，然后持久化 mode；内部解析出 concrete member/provider session。
- 返回给客户端的 mode 仍是组 ID + tier；另外返回/推送解析信息（新增可选字段，旧客户端忽略）：
  - active member profileId/providerId；
  - concrete model ID/标签；
  - 当前选择原因/状态（例如 `quota`、`priority`、`failover`、`manual`）。
- 提供读取当前 agent route resolution 的入口（bootstrap/agent detail/configuration 事件之一），保证新客户端在连接后能展示 active member，而不是等下一次消息才看见。

### 6.2 Configuration 与失败信息

- 成员变化产生 configuration service record，记录 provider group、member profile、tier、concrete model；字段沿用现有 `configuration`/`provider`/`account` 语义。
- 不需要重置 notice；用户可见提示只是“当前账号从 A 换成 B”。
- 组耗尽失败要包含：
  - group id/name；
  - tier；
  - 每个成员的 reason（`usage_limit` / `signin_missing` / `unavailable` / `tier_unsupported`）；
  - reset 时间（如可用）。
- 失败卡片可以继续复用现有 Agent API failure/switch 结构；跨 group/family 的 switch 走 provider 切换计划的 switch 接口与 handoff。

### 6.3 能力与旧客户端

- 新增 capability：`smart-profile`、`smart-profile.usage-gate`（以及已有的 `route-switch`、`context-handoff`）。
- 新 App 只在 daemon/CLI 声明能力且看到 `kind: smart_profile` 的 provider 时展示 Smart Profile 选项。
- 旧 App 不明白虚拟 provider ID：
  - 服务端模式下保留当前 active member 投影为 legacy `profileId/model/effort`，尽量让旧 App 读取与控制；
  - 旧 App 发送 `happy` + 与当前投影一致的 profile/model 时，daemon 保持当前 Smart Profile 路由（对齐 provider 切换计划的 legacy 投影规则）；
  - 旧 App 明确切换 profile 时，解析为具体 profile route，退出 Smart Profile（固定账号）；
  - 组内 member 变化时 legacy profileId 也更新，旧 App 下一次发送必须被视为同一路由变化而非重置（daemon 根据真实兼容性判断）。

### 6.4 用量数据与刷新

- Smart Profile 的选择使用 daemon 的 provider usage 缓存与 live observations；不因刷新用量而阻塞用户消息。
- App 的用量页面仍可触发刷新；daemon 继续作为单一探针/缓存所有者。
- 组内成员用量在 App 中按 profile 展示；可展示组的可用成员数/当前成员状态。
- 如果启用异步刷新，它只更新后续选择，不延迟当前回合；没有新读取时以 unknown 处理。

## 7. Adaptive Usage 升级与兼容

- 新的主路径是“选择 Smart Profile 组 + 选择 model tier”，不再把 `adaptiveUsage` 放在 model 列表里作为主入口。
- 旧 `adaptiveUsage` 作为 legacy model key 继续被 CLI 接受，保持原来的静态解析语义；不自动把旧会话改成 Smart Profile，避免无预警改变会话行为和迁移成本。
- 新 App 对 Happy Harness/Claude 会话不再展示 model-level Adaptive Usage；在配置了兼容 Smart Profile 时可以展示组选项（文案可说明这是 Adaptive Usage 的升级形式）。
- 老 App 仍看不到 Smart Profile，继续按 profile/model 工作；如果服务端当前 active member 是某个 profile，legacy 投影让老 App 能读取/继续。
- 已有会话、已有 mode 与新 mode 的对照：

| 场景 | 行为 |
|---|---|
| 旧会话 `providerId: happy`, model `adaptiveUsage` | 保持旧静态 model 解析 |
| 新会话选择 Smart Profile | `providerId: happy-smart:<group>`, `modelId: <tier>` |
| 旧 App 发送与当前投影一致的 `happy`+profile/model | 保持当前路由，不触发重置 |
| 旧 App 选择另一个 profile | 固定到该具体 profile route |
| 新 App 重新选择具体 profile | 固定具体 profile，退出智能组 |

## 8. UI

### 8.1 Provider/Profile 选择器

- 新会话与 composer 的 provider/account 选择器列出：
  - Smart Profile 组（虚拟 provider）；
  - 具体 profile（现有账号）。
- 选择 Smart Profile 后，model 选择器只显示该组支持的 tier；tier 的默认 effort 按 family 规则。
- 会话 header/composer 显示：组名 + tier + active member（含具体模型/用量状态）。自动切换后更新 active member，不显示上下文重置提示。
- 如果组不可用/无支持 tier，显示具体原因，不能选择后静默失败。

### 8.2 Smart Profile 设置

- 从 profile 设置页进入“Smart Profile / 账号组”管理：
  - 新建组：选择 family 后只允许加入同 family profile；
  - 拖动/排序成员优先级；
  - 查看每个成员的可用性、用量窗口、冷却/reset；
  - 删除成员/停用组；
  - 配置变化发布新 vault 版本。
- 不做跨 family 组；若未来支持，会作为独立显式特性设计。

### 8.3 失败与耗尽

- 组耗尽时展示组级失败，成员原因与 reset 时间。
- 可提供组外显式切换入口（如果 provider 切换及 handoff 已启用）；不自动切换。
- 旧会话/旧 CLI 隐藏 Smart Profile UI，保持现有选择器。

### 8.4 参考 Quotio 的账号/Profile 管理

Quotio（macOS 的 AI 账号/配额管理与本地代理配置工具）在账号管理上有值得借鉴的成熟做法，核心不是它的代理协议，而是：

- **按 provider 分组展示账号**：一个 provider 可折叠显示多个账号及数量；账号行显示来源、状态、计划、用量、问题；侧栏/分组显示需要处理的账号数。
- **账号身份与登录来源分离**：账号有稳定身份（provider + account key/email/label），下面可有多个登录来源（Keychain、原生 CLI 登录、本地 IDE、API key 等）；某个来源失败只影响该来源，不应把同账号或同 provider 其他账号一起标红（`AccountSettingsRowState` 的 per-account/per-source issue 处理）。
- **状态显式化**：`ready`、`cooling`、`error`、`unavailable`、`outdated`、`expired`、`disabled` 与 plan/额度并列展示，而不是只显示“正常/异常”。
- **能力声明**：账号行根据能力决定是否可 rename/delete/disable/edit/switch；例如只有 Antigravity 当前支持原生账号切换。
- **本地凭证与权限**：授权原生来源/Keychain 访问、扫描本地登录、分页读取多账号配置；不把密钥写进项目文件；敏感信息可隐藏。
- **切换过程事务化**：Antigravity 的账号切换会刷新过期 token、停止进程、备份数据库、注入目标凭据、重启目标、失败回滚，并同步机器身份；切换状态可观察。
- **路由概念映射**：公开的 Quotio/CLIProxyAPI 生态支持 Fill First（优先级）、Round Robin、额度冷却、模型 fallback；Smart Profile 的 priority + usage 阻断 + cooldown 与 Fill First 思路一致，但我们的切换发生在 harness/provider session 层，不引入中间 HTTP 代理，也不做跨 provider 自动 fallback。

本地落地建议：

1. **分组 UI 按 harness/provider 分组**：例如 Claude、Codex、Agy、Claude Code；每个 Smart Profile 组内成员按 priority 展示 active、可用、冷却、耗尽、登录失效、未授权。
2. **Profile/Account 元数据补齐**（不一定改变 vault 存储结构）：
   - 账号标识：profile 名、可选的 account key/email（敏感时隐藏）；
   - 来源：vault profile / native CLI login / API key；后续可支持同一账号多来源；
   - 状态：`ready | cooling | error | unavailable | expired | disabled`（由认证、用量、运行时探测推导）；
   - 能力：`switchable | disable | rename | edit | delete`；
   - 用量/计划/reset 时间；
   - 每个来源独立错误，UI 不把一个失败来源扩散成整组失败。
3. **组编辑器**：从同 harness 的 profile 中选择成员并排序；显示每个成员能否用于当前 tier/是否有可切换能力；disabled/unavailable 成员保留在列表中但不可被选中；组变更发布新 vault 版本。
4. **切换状态机与 Quotio 的备份/回滚结合**：对需要操作外部 harness 状态的 adapter（Agy、Claude Code、Codex CLI），先验证/刷新凭据，再备份或准备目标状态，切换后验证目标可用，失败回滚；不要一步替换配置文件后才发现失败。
5. **不照搬的部分**：不在 Smart Profile 内引入本地代理层；不做跨 harness/provider 自动 fallback；不把账号密钥复制到项目 `.env` 或工作区；不把 Quotio 的 IDE 数据库注入逻辑直接套到 ACP CLI 上，必须先验证会话数据归属与恢复语义。

## 9. 实施顺序与两套计划关系

Smart Profile 是 Happy Harness provider 切换计划的**上层消费者**，不替代 provider 计划；它只要求同家族兼容切换，不要求跨家族 handoff。

```text
Provider 阶段 1：目录 + mode 透传 + 虚拟 provider 结构预留
        ↓
Provider 阶段 2a：兼容切换引擎（同家族 profile/组切换、原子替换、配置事件）
        ↓
Smart Profile B1：harness-agnostic 组配置/vault 同步 + 控制面/选择策略 + adapter 契约
        ↓
Smart Profile B2：Happy runtime 的 priority + usage-gated 选择 + turn-boundary 切换 + failover
        ↓
Smart Profile B3（legacy 三家）：
  a) Claude/Codex/Agy 的 session-start 选择
  b) Codex legacy live-preserving（thread adopt/resume 验证）
  c) Agy legacy live-preserving（ACP session/resume + 双账号验证）
  d) Claude legacy 先做 resume 验证，通过后再接入实时切换
        ↓
共享 App UI + 账号管理（与 B2/B3 合并交付，不做两套）
        ↓
Provider 阶段 2b：跨家族不兼容切换 + handoff + read_agent_history
        ↓
Provider 阶段 4：foreign harness、subagent 切换、高级策略（如 usage 排名、Round Robin）
```

关键约束：

1. Provider 阶段 1 的 provider 类型/目录/mode 结构必须预留 `kind: smart_profile`、virtual members、tier resolution；否则 Smart Profile 需要二次改协议。
2. Smart Profile 不建在旧 profile 签名重置逻辑上；必须使用 Provider 2a 的兼容切换。
3. Provider 阶段 2 拆为 2a / 2b：Smart Profile 在 2a 之后即可跑通，不必等跨家族 handoff。
4. App 的 provider 选择器一次设计成同时支持具体 provider 与虚拟 Smart Profile，避免先做一版再重做。
5. 旧的跨 family profile 切换在 2b 前维持原有 legacy 行为；新 canonical 跨 family 切换明确不开放，避免产生没有 handoff 的静默重置。
6. 交叉依赖：Smart Profile 只需要 provider 切换计划的同家族兼容路径、configuration 事件、失败 switch 接口；组外 fallback/跨 family 才依赖 2b。
7. Legacy runner 的会话内切换不要绕过 adapter 直接改 profile：三家 `session-start` 可在 2b 前落地；Codex/Agy 的 `live-preserving` 走各自验证过的 resume/thread adopt 路径；Claude 在 resume 验证通过前不进入自动切换；legacy 的 `live-handoff`/跨 family 才依赖 2b。

## 10. 测试方案

### 10.1 策略单元测试

- priority 顺序扫描、tier 不支持跳过、成员不可用跳过；
- hard usage block（session/week/month 100% 且未 reset）、credits 明确耗尽；
- resetAt 过期后恢复；未知用量不被当作阻断；
- 人类消息重新评估、自动回合保持当前成员；
- 仅 typed auth/usage failure 触发 failover；网络/模型错误不触发；
- 可见输出/工具副作用后禁止自动重放；
- 全部成员耗尽返回成员原因与 reset；
- 不跨组/跨 family 自动切换；
- 手动选择具体 profile 退出组。

### 10.2 运行时与协议

- Vault 添加 `smartProfiles`：旧 daemon 忽略；新 daemon 解析；无效/跨 family/跨 harness 成员处理。
- Provider 目录发布虚拟 provider、harness、capability、tiers、members、可用性；不泄露密钥。
- Harness adapter 能力分级：`session-start` 不调用会话内切换；`live-handoff` 只在 2b 后启用；`live-preserving` 必须通过适配器恢复/重放验证。
- mode 持久化 group + tier；重启后 active member 或重新选择结果符合策略；session/context 保留。
- 成员切换产生 configuration 记录；失败/耗尽 response 形状。
- 旧 App/旧 CLI/旧会话兼容回归；legacy `adaptiveUsage` 语义不变。
- 与 Provider 2a 联合：同家族成员切换不触发 handoff/reset；context 连续。

### 10.3 集成/E2E

- 假 provider：Claude 组 A/B/C，模拟 A 100% → 用户消息切 B → A reset 后用户消息切回 A；检查 context 不重置、消息不重复。
- A 运行到一半额度耗尽：输出前自动 failover；输出后不重放并出现失败卡。
- 重启 daemon/会话后组配置/active member/metadata 恢复。
- Legacy 三家：`session-start` 按 group/priority 选择 Claude/Codex/Agy profile；未配置组时行为不变。
- Codex legacy：在两个真实账号间切换后 thread adopt/resume 成功，失败回滚不丢原 thread。
- Agy legacy：backend 重启/换 profile/进程重启使用 `session/resume` 保留上下文（必须双账号实机验证，失败回滚）；验证不通过时保持 `session-start`。
- Claude legacy：resume 验证覆盖不同 profile config dir/端点；验证通过才启用实时切换，否则保持 `session-start`。
- Legacy `failoverBeforeOutput` 不在首期承诺；失败/手动切换路径单独测试。
- 账号状态/分组：ready/cooling/error/expired/disabled、单来源问题不污染同组其他账号、组内 attention 计数。
- App web/iOS dev-loop：组选择器、tier 选择、active member 展示、组耗尽提示、设置页排序/成员编辑、按 harness 分组的账号管理视图。
- 旧 App 连接 Smart Profile 会话：读取/发送/固定账号不误触发上下文重置。

## 11. 风险与待定

- **profile tier 映射严格度**：把“仅 primary 回落”判为不支持某 tier 会改变现有 profile 的可用组；需要和现有 Claude/Codex tier/env 语义对齐，避免误伤 LLM Center 等自定义 profile。
- **用量新鲜度**：daemon 目前主要由 App 触发用量探针；组选择不能等待 30 秒探针，只能使用缓存/live/未知，必要时异步刷新。是否增加低频后台主动刷新待产品决策。
- **人类消息回切**：当前设计优先按顺序重扫，额度 reset 后会回到高优先级成员；若产生过多 provider session 重建，可加“至少停留 X 分钟/不切回除非当前阻断”的滞回策略。
- **当前 active member 的展示与旧客户端**：需要确定 bootstrap/route resolution 字段的具体形状，以及旧 App 投影在组切换时的稳定性。
- **`adaptiveUsage` 迁移**：保留旧 key 会导致 UI 出现“旧概念被隐藏但仍在旧 App/旧会话存在”的过渡期；是否提供一次性转换提示需产品确认。
- **usage 策略**：`strategy: 'usage'` 涉及剩余额度排序、滞回、未知读数、credits；首期不做，留接口。
- **cross-family 显式切换**：失败卡片的组外目标排序可以复用 Desktop 的 usage 排名思想，但必须等 Provider 2b 的 handoff 上线，不能提前给出会静默重置的入口。
- **本地 provider 用量类型**：Grok/OpenAI-compatible 暂无订阅 quota；这些组的未知用量按 priority + runtime failover 处理，不能伪装成 0%。
- **其他 harness 的上下文归属**：foreign harness 的会话可能属于账号/独立的会话目录；没有验证 resume/credential-swap 之前不能承诺 `live-preserving`。Agy 的 `gemini_dir` 是按 sessionTag 而非 profile 隔离，且 ACP resume 可用，但仍需验证双账号下 token 切换后的真实续聊。
- **Legacy runner 与 Happy Harness 双轨**：首期 Claude/Codex/Agy legacy 与 Happy Harness 同时存在。必须共享控制面/策略/UI，runner 只实现 adapter；Codex/Agy 的 live-preserving 验证不通过就降级为 session-start，不能为了范围承诺而假设上下文一定保留。
- **账号来源合并**：Quotio 式“同一账号多登录来源”会改变当前 profile 的单一凭证模型；首期只借鉴展示/状态/切换，不强行做账号身份合并，避免 vault 迁移风险。
