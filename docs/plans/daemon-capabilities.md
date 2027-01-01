# 机器能力提供方与会话需求协议：前置设计

状态：**草案 / 前置设计（2027-01-01）；Phase 0–2 已实现，Phase 3（CLIProxyAPI 管理面）未实现。**
已实现：统一能力注册表与机器快照（`/lan/capabilities`、roster 附带）、GUI sidecar provider 适配、
会话需求/激活视图、以需求为准的 spawn/restart 能力预检与结构化拒绝、App 单重启动作及能力错误展示。
外部 CLI 代理的调研与架构结论见
[`external-cli-multi-account-research.md`](./external-cli-multi-account-research.md)。

## 1. 问题

当前 GUI 能力已经有一部分实现，但它是按单点需求硬编码出来的：

- 会话元数据/生命周期记录只有 `requiresDesktop?: boolean`；
- daemon 在 spawn 时根据它选择 `SidecarHub`（GUI 登录域里的 LaunchAgent）或自己直接 spawn；
- 机器 roster 只投影一个 `desktop: { required, available }`；
- App 在重启弹窗里固定提供两个选项：普通重启、`Restart in desktop session`；
- sidecar 的控制协议只有 GUI 专用的 spawn/signal，能力声明还是 `{ gui, keychain }` 两个字段。

结果是，**能力提供方声明什么、会话需要什么、当前进程实际激活了什么** 三件事没有被分开：

- 机器支持 GUI，不等于这个会话运行在 GUI 域；
- 会话需要 GUI，不应该由 App 在重启时再猜一次“要不要去桌面会话”；
- daemon 满足不了需求时，应该在动作上明确报错，而不是给用户两个可能失败的选择；
- 未来会有其他能力，但并不是每一种“机器能力”都该成为会话需求。

同时，CLIProxyAPI 属于另一类机器能力：它由 App 直接管理、供外部 CLI 工具使用，**不是**
会话运行所需的环境。它不能套进“会话要求 → 重启满足”的流程。

本设计要建立一套通用的：

> **能力提供方（daemon / 机器侧） ↔ 能力需求方（会话 / App）声明协议**

## 2. 目标与非目标

### 2.1 目标

1. 用统一的模型表达：机器有哪些能力、由谁提供、当前是否可用；会话声明哪些能力是必需
   的；某个会话进程实际在哪个提供方上激活。
2. 会话可以查询所在机器的能力状态，并把自己的需要声明成持久需求。
3. 重启由需求驱动：daemon 在重启时选择满足需求的提供方并启动进程。App 不再让用户选择
   “普通重启 / 在 GUI 里重启”。
4. 需求无法被机器满足时，daemon 返回结构化错误；不允许静默降级到直接 spawn。
5. 支持“机器服务型能力”，例如 CLIProxyAPI：由 App 通过 daemon 管理，但不参与会话需求的
   满足与重启。
6. 未声明能力的普通会话、其他 harness、Agent API 通道、历史同步等既有行为完全不变。

### 2.2 非目标

- 本设计不实现 CLIProxyAPI 的 fork、选号或协议转换（见调研文档）。
- 不改变 `happy-server`，不要求服务端存储能力状态或密钥。
- 不改变 Agent API 通道选择、历史同步、消息路由；能力不是通道可用性的一部分。
- 不做通用远端能力调度/跨机器迁移；能力属于会话所在的那台机器。
- 不新增用户必须理解的 provider 选择 UI。

## 3. 角色与职责

### 3.1 机器能力提供方

提供方是能声明并提供某种能力的进程/组件：

| 提供方 | 典型能力 | 说明 |
| --- | --- | --- |
| GUI sidecar（macOS LaunchAgent，`gui/$UID`） | `gui` | 在 Aqua 登录域内，能触达桌面与登录 keychain；负责在该域内 spawn 会话 |
| daemon 自己 | 例如本机文件/进程能力 | 普通会话默认的直接 spawn 就可以视为 daemon 提供 |
| daemon 管理的本地服务 | `cli-proxy` 等 machine service | 独立服务生命周期，由 daemon 监督，App 管理配置 |

提供方只声明事实（我提供什么、当前是否可用、限制是什么）和执行被分派的操作。它不保存
会话需求，也不决定某个会话该不该重启。

### 3.2 daemon：注册表与编排者

daemon 是单机上的权威：

- 收集提供方的实时注册与心跳，维护机器能力快照（machine capability snapshot）；
- 保存会话的**需求声明**（desired requirements）；
- 在创建/重启会话时根据需求选择提供方，记录实际**激活**（activation）；
- 对所有无法满足的情况给出唯一、可解释的错误；
- 管理机器服务型能力的生命周期和配置入口。

daemon 本地状态是权威；能力清单、配置、API key 不依赖 `happy-server`。

### 3.3 会话：需求方

会话声明它需要什么能力才能正确运行。声明是持久事实，不随某个进程实例消失。会话可以查询
机器能力快照，也可以查询自己的需求和激活状态；它不能让 daemon 绕过需求直接把自己 spawn
在别处，也不能自己选择具体提供方。

**需求命名能力，不命名提供方。** 会话说的是“我需要 GUI”，不是“我需要
`sidecar:gui:501`”。

### 3.4 App：展示与管理界面

- 展示会话的需求、机器可用性、当前激活是否满足，以及简单的差异原因；
- 对会话只提供一个符合需求的重启动作，把选择交给 daemon；
- 对机器服务型能力（CLIProxyAPI）提供直接管理界面：状态、端口、API key、代理配置、地址
  复制等。它不是这些能力的“需求方”。

### 3.5 外部工具

Claude Code、Codex CLI、Gemini CLI、OpenCode 等只消费代理服务暴露的 API。它们不是能力
协议里的 consumer，不声明 Happy 能力需求。

## 4. 三个核心事实，不能混为一谈

| 概念 | 回答的问题 | 权威来源 | 生命周期 |
| --- | --- | --- | --- |
| `capability`（能力声明/可用性） | 这台机器现在能不能提供？ | 提供方注册 + daemon 快照 | 实时，提供方断开即不可用 |
| `requirement`（会话需求） | 这个会话必须满足什么才能正确运行？ | 会话声明，daemon 持久化 | 跨重启保持，直到显式修改 |
| `activation`（激活事实） | 这个会话进程实际由谁提供、满足到什么程度？ | daemon 的 spawn 记录 + 会话注册确认 | 属于某一次进程代/generation |

由这三者推导出展示和动作，而不是把布尔值塞进会话元数据：

| 需求 | 机器可用性 | 当前激活 | 结论 | 需要动作 |
| --- | --- | --- | --- | --- |
| 未声明 | — | — | 无要求，保持现有行为 | 无 |
| `gui` | 可用 | 由 GUI provider 激活 | `satisfied` | 无 |
| `gui` | 可用 | 直接由 daemon spawn（或旧 provider） | `needs_restart` | 重启一次，daemon 选 GUI provider |
| `gui` | 不可用：没有 sidecar/未登录 | 任意 | `unsatisfied` | 不可重启满足，展示原因和错误 |
| `gui` | 未知/快照未到达 | 任意 | `unknown` | 不假设可用，动作以 daemon 判定为准 |
| 未知能力或版本不支持 | — | — | `unsupported` | 只影响声明了该需求的会话 |

关键约束：

- **`needs_restart` 不是错误，但也不能自动假装满足**。检测到不满足时只标记并允许单次重启，
  不因为机器有能力就立刻杀掉正在运行的会话。
- **重启不是“切换模式”**。会话需求不变时，普通重启和进入 GUI 是同一个动作；只是 daemon
  根据需求选择了不同提供方。
- 没有声明需求的会话，机器即使有 GUI 也不受影响，不显示 GUI 需求状态。

## 5. 能力与需求的数据模型

以下是协议语义，不限定传输编码：

```ts
type CapabilityKind = 'session-runtime' | 'machine-service';

type CapabilityDescriptor = {
    id: string;                 // 'gui', 'cli-proxy', ...
    version: number;            // 能力语义版本，需求必须可被支持
    kind: CapabilityKind;
};

type ProviderRegistration = {
    providerId: string;         // 'sidecar:gui:501', 'service:cli-proxy'
    providerKind: 'sidecar' | 'managed-service' | 'daemon';
    scope?: { uid?: number; domain?: 'aqua' | 'system' };
    capabilities: Array<{
        id: string;
        version: number;
        state: 'available' | 'unavailable';
        attributes?: Record<string, unknown>;
        reason?: CapabilityReason;
    }>;
    lease: { lastSeenAt: number; expiresAt: number };
};

type CapabilityReason = {
    code: string;               // 'no-session', 'keychain-locked', 'not-installed', ...
    message: string;            // 可展示的诊断
    retryable?: boolean;
};

type SessionRequirement = {
    capability: string;         // 能力 id，不是 provider id
    version?: number;           // 最低语义版本
    options?: Record<string, unknown>;
};

type Activation = {
    capability: string;
    providerId: string;
    generation: number;
    state: 'active' | 'missing' | 'unknown';
    evidence: 'spawn' | 'registration' | 'environment';
    reason?: CapabilityReason;
};
```

### 5.1 两类能力的边界

**`session-runtime`**：改变会话进程在哪个环境/域运行，或会话运行中必须依赖的环境条件。
它参与需求声明、满足判定和重启：

- 当前只有 `gui`。
- 未来如果有其他运行环境能力，也遵守同样协议。

**`machine-service`**：机器上的一个服务/资源，有独立生命周期，由 App 或 daemon 管理配置，
通常被外部工具消费或供其他组件使用，而不是某个会话进程的运行条件：

- `cli-proxy` 是第一个例子。
- **不能成为 `SessionRequirement`**；不会出现在会话的“需要重启以满足”状态里；服务不可用时
  不阻塞会话创建/重启，也不影响 Agent API 通道。
- 可以出现在机器能力快照中，有独立的状态与操作（见第 9 节）。

如果将来某个 machine service 确实成为某会话运行的必要条件，应由 daemon 显式建模为一个新的
`session-runtime` 能力或由 provider 内部依赖处理，不能隐式把服务状态投射成会话需求。

### 5.2 需求声明从哪里来

- 会话创建或重启请求可以携带 `requirements: SessionRequirement[]`；daemon 持久化到会话的
  生命周期/元数据记录中，重启默认沿用。
- 需求的业务来源可以是被启动 agent/harness 的元数据、会话类型或用户显式设置；这是上层产品
  策略，不改变协议。**App 不临时传一个 provider 选择参数**。
- 若需改变已有会话的需求，通过明确的“更新需求”操作写入并让状态变为 `needs_restart`；需求
  变更本身不隐式重启进程。
- 兼容旧字段 `requiresDesktop: true`：在边界适配为 `{ capability: 'gui', version: 1 }`，
  新写入以 `requirements` 为唯一事实来源；过渡期内派生旧字段时必须保证二者一致，不能各自
  维护一份。

## 6. 协议面

### 6.1 查询：会话和 App 看同一份事实

daemon 暴露统一的能力快照（传输复用现有控制面：会话 socket / control HTTP / LAN/relay，
不依赖 server 存储）：

```ts
type MachineCapabilitySnapshot = {
    revision: number;
    capabilities: Array<{
        ...CapabilityDescriptor;
        state: 'available' | 'unavailable' | 'unknown';
        providers: Array<{
            providerId: string;
            providerKind: string;
            state: 'available' | 'unavailable';
            reason?: CapabilityReason;
            attributes?: Record<string, unknown>;
        }>;
        reason?: CapabilityReason;
    }>;
};
```

会话侧查询除了机器快照，还能得到自己的：

```ts
type SessionCapabilityView = {
    requirements: SessionRequirement[];
    activations: Activation[];
    status: 'satisfied' | 'needs_restart' | 'unsatisfied' | 'unsupported' | 'unknown';
    missing: Array<{ capability: string; reason: CapabilityReason }>;
};
```

规则：

- 查询结果用于显示和决定“是否需要重启”；**不是预留**。真正重启时 daemon 必须再次校验，
  因为用户可能在这期间注销、sidecar 掉线或服务停止。
- 快照只包含元数据和状态，不包含凭据、token、API key 明文等秘密。
- 旧客户端可以忽略新增字段；未知能力出现在快照里不应破坏旧客户端。
- 没有声明需求的会话不需要为能力状态付出任何通道/渲染成本。

### 6.2 创建与重启：daemon 决定提供方

创建或重启会话的请求可以带：

```ts
type SpawnIntent = {
    sessionId?: string;
    requirements: SessionRequirement[];
    // 现有 generation / profile / sandbox 等参数保持
};
```

daemon 处理顺序：

1. 读取最终需求（新请求覆盖或沿用已持久化需求）。
2. 对每个 `session-runtime` 需求查找可用提供方：
   - 能力不存在或不支持所需版本 → `capability_unsupported`；
   - 没有可用提供方 → `capability_unavailable`，不替换旧进程；
   - 有多个提供方时按 daemon 内确定的策略选择，**调用方不指定 provider**。
3. 需要重启时先记录新的 generation/want，再停止旧进程、通过选中提供方 spawn；
   spawn 记录写入所用 `providerId` 和已激活的能力。
4. 新进程注册后，daemon 用 spawn 事实与环境证据确认 activation，并对外更新快照/会话状态。
5. 提供方在已接受请求之后掉线：不得回退成 daemon 直接 spawn；本次尝试以能力错误结束并保持
   需求不变，App 展示 daemon 返回的错误，允许重试。

现有控制结果中的 `refused` / `failed` / `scheduled` / `starting` / `running` 阶段语义继续
适用；能力失败在 `refused` 或 `failed` 的 reason 中给出结构化原因，而不是一个新布尔值。

### 6.3 会话需求错误模型

```ts
type CapabilityError = {
    code: 'capability_unavailable' | 'capability_unsupported';
    capability: string;
    reason: 'no_provider' | 'provider_lost' | 'provider_not_ready'
        | 'version_unsupported' | 'activation_missing';
    message: string;            // 人类可读，例如无桌面登录/未安装/keychain 锁定
    retryable: boolean;
    action?: 'login' | 'install' | 'retry'; // 建议动作，不是自动行为
};
```

- App 不再用“本地看到不可用”作为最终拒绝依据；即使展示上已知道不可用，点击重启仍由
  daemon 返回错误，避免缓存/别名导致的状态不一致。
- 满足不了就是错误：不提供“直接重启试试”的备选项，不自动把需求降级为普通会话。
- 错误只影响声明了该能力的会话；不能因此影响这台机器上的其他会话或 Agent API。

## 7. 提供方注册协议

GUI sidecar 已经在 `sidecar.sock` 上有一份专用协议（hello/ping/spawn/signal）。将其泛化为
**能力提供方通道**，而不是继续增加 `gui` 专用字段：

```ts
type ProviderFrame =
    | { t: 'hello'; protocol: 2; providerId: string; providerKind: string;
        scope?: { uid?: number; domain?: string };
        capabilities: Array<CapabilityAdvertisement> }
    | { t: 'update'; capabilities: Array<CapabilityAdvertisement> }
    | { t: 'ping' } | { t: 'pong'; at: number }
    | { t: 'invoke'; invocationId: string; capability: string;
        operation: string; args: unknown }
    | { t: 'result'; invocationId: string; ok: true; value: unknown }
    | { t: 'result'; invocationId: string; ok: false; error: CapabilityError };
```

语义：

- 注册包含身份、作用域、能力声明与可用状态；心跳/租约是实时事实。提供方断开或租约过期后，
  快照立即标为 `unavailable`，但**不改变任何会话的需求**。
- `operation` 由能力定义命名空间（例如 GUI 的 `spawnSession` / `signalSession`），协议只
  标准化信封、超时和错误；不要把所有能力硬塞进一个通用的 spawn RPC。
- GUI sidecar 的存在仍然是 `gui` 提供方；其 keychain 状态可以是指标/属性，未来是否需要独立
  能力另行定义（见未决问题）。
- 提供方协议在 daemon 本地 socket 上进行，权限沿用用户级限制（0600）；daemon 重启时提供方
  重连，不要求重启已运行会话。
- CLIProxyAPI 这类 machine service 可以复用注册/心跳与状态模型，但它的管理操作不走会话需求
  的 spawn/invoke 路径，而是 daemon 自己的管理 API（见下节）。

## 8. App 行为变化（以 GUI 为例）

### 8.1 展示

- 会话声明了 `gui` 需求时，展示 GUI 需求标识；根据统一状态显示：
  - `satisfied`：正常；
  - `needs_restart`：提示当前需要重启到 GUI 环境；
  - `unsatisfied`：显示不可用原因（例如机器没有桌面登录/sidecar 未运行）；
  - `unknown`：不假称可用或不可用。
- 没有声明需求的会话不展示需求标识。机器有 GUI 不代表所有会话都显示它。

### 8.2 重启

- 移除“普通重启 + 在桌面会话重启”二选一弹窗。
- 只有一个“重启会话”动作。点击后只发送会话 id、期望 generation 等；需求由 daemon 读取。
- 旧会话如果是直接 spawn 但声明了 `gui`，重启时 daemon 自动选择 GUI provider；不需要用户
  知道 sidecar 这个概念。
- daemon 返回能力错误时按错误展示，不自动给出另一个“普通重启”按钮作为绕过。

### 8.3 非 GUI 会话

未声明 `gui` 的会话：spawn 路径、重启弹窗之外的行为、Agent API 通道、历史同步全部不变；
即使 sidecar 不存在也不产生新的阻塞或提示。

## 9. 机器服务能力：以 CLIProxyAPI 为例

### 9.1 定位

CLIProxyAPI 声明为 `machine-service` 能力：

```ts
{
    id: 'cli-proxy',
    version: 1,
    kind: 'machine-service',
    providerId: 'service:cli-proxy',
    providerKind: 'managed-service'
}
```

- 不属于任何会话的 `requirements`；没有 `needs_restart` 状态。
- daemon 监督其生命周期与配置；App 通过 daemon 控制面直接管理；外部 CLI 消费其 API。
- 代理崩溃、停用或改端口不影响会话进程和 Agent API，不触发重启提示；最多影响经代理的外部
  工具请求，并由代理/工具返回明确错误。

### 9.2 管理面

daemon 为 machine-service 提供独立的管理操作（概念形状）：

```ts
type ManagedServiceView = {
    id: string;
    status: 'not-installed' | 'stopped' | 'starting' | 'ready' | 'error';
    version?: string;
    baseUrl?: string;           // 本机工具使用的地址，例如 http://127.0.0.1:8317
    listen?: { host: '127.0.0.1' | string; port: number };
    apiKeys: Array<{ id: string; label: string; createdAt: number }>; // 永远不含 secret
    smartProfileBindings?: unknown;   // 绑定关系摘要，不含凭据
    lastError?: CapabilityReason;
};
```

操作至少覆盖：

- 查看状态、版本、监听配置与可复制的 `baseUrl`；
- 启用/停用/重启；
- 修改监听端口/地址（默认仅 loopback；非 loopback 必须显式确认并提示风险）；
- 创建 API key（创建响应一次性返回明文）、撤销 key、修改标签；之后任何查询只返回元数据；
- 复制地址/配置片段（App 展示 daemon 返回的地址，不自己构造）。

这些信息经现有 daemon 控制面提供给 App，**不写入/依赖 happy-server**；密钥只在创建时经
已认证控制通道下发一次，日志与快照中始终 redact。

### 9.3 与会话/策略的关系

- 外部工具的 base URL/client key 注入（环境变量、工具配置等）是 daemon 的启动/配置路径，
  不是 `SessionRequirement`；代理启用与否不改变会话满足状态。
- Smart Profile 策略仍由 daemon 拥有；CLIProxyAPI 执行被指定的账户与协议转换。代理不得自行
  绕开策略做最终选号（具体机制见调研文档）。
- CLIProxyAPI 的管理界面属于“机器/服务管理”，不放在会话的需求/重启 UI 里。

## 10. 隔离、兼容与实现切片

### 10.1 不变量

1. 能力解析/重启路径不得进入 Agent API 通道选择、历史读取或消息路由逻辑。
2. 没有能力需求的会话行为保持不变；提供方缺席不影响它们。
3. 不因为机器能力存在就自动改变已有会话的运行域。
4. 声明了需求而无法满足时只返回错误，绝不静默回退到 daemon 直接 spawn。
5. 不修改/部署 `happy-server`；App 通过已有 daemon 控制面和 LAN/relay 读写这些状态。
6. 机器服务能力不参与会话需求与重启。

### 10.2 实施顺序

**Phase 0：契约**
- 定义能力/提供方/需求/激活/错误类型与快照；
- 写清旧 `requiresDesktop` → `gui` 需求的适配边界。

**Phase 1：daemon 注册表与查询**
- 把 `sidecarHub` 的能力声明适配成 provider 注册（先保持现有 spawn/signal 帧也可）；
- daemon 输出机器能力快照与会话需求/激活视图；
- 保持旧 spawn 路径行为不变，先用于只读展示与测试。

**Phase 2：需求驱动重启**
- 会话创建/重启接受 requirements 并持久化；daemon 依据需求选择 provider，记录激活；
- 能力不可用时返回结构化错误，绝不直接 spawn；
- App 改为单重启动作，移除两种重启选项和本地最终裁决；更新需求标识与错误展示；
- 迁移旧 `requiresDesktop` 记录并验证普通会话回归。

**Phase 3：机器服务能力与 CLIProxyAPI**
- 在快照/管理面加入 `machine-service` 类型；
- 实现 daemon 管理的 CLIProxyAPI 生命周期与配置接口；
- App 增加服务管理 UI（端口、key、配置、地址复制、状态/错误）；
- 按调研文档接入 Smart Profile 策略。此阶段不改会话需求语义。

### 10.3 验收要点

- 一台有 GUI sidecar 的机器上：声明 `gui` 的会话由 sidecar 启动，状态 `satisfied`；无需求
  会话仍由 daemon 直接启动，无 GUI 标识。
- 该会话被直接 spawn/从旧版本恢复时显示 `needs_restart`；单次重启后自动走 GUI provider。
- 无桌面登录/sidecar 掉线时，声明 `gui` 的会话重启得到明确错误，不生成第二个“普通重启”
  选项、不静默直接 spawn；其他会话正常。
- 没有声明 GUI 的会话和 harness 在 sidecar 不存在时行为不变。
- CLIProxyAPI 停用/崩溃/修改端口后，会话与 Agent API 不受影响；App 能看到服务状态、复制
  地址、创建和撤销 key，且任何状态查询都不泄露 key 明文。
- 不依赖 happy-server 的新字段或迁移。

## 11. 未决问题

1. 会话需求的上层来源：由 harness/agent 元数据自动声明，还是用户创建会话时显式选择；两者
   同时存在时以谁为准？
2. keychain 是 `gui` 的属性、还是独立 `session-runtime` 能力；GUI provider 可用但 keychain
   锁定时错误和需求如何表达。
3. 多个 provider 同时满足同一能力时的选择策略与用户可见性（目前 GUI 每用户域只有一个
   sidecar，暂不暴露选择）。
4. 需求变更的 UX：只影响下次重启，还是提供显式的“应用并重启”；本设计默认前者。
5. CLIProxyAPI 的凭据/刷新所有权、插件回调与 Smart Profile 的最终集成边界，见调研文档的
   未决问题。
