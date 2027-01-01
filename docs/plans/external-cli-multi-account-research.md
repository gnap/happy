# 外部 CLI 多账号接入调研：Quotio / CLIProxyAPI 与 Smart Profile

状态：**调研结论存档（2027-01-01），未实现。** 配套前置设计见
[`daemon-capabilities.md`](./daemon-capabilities.md)。

目标：让 Claude Code、Codex CLI、Gemini CLI、OpenCode 等外部工具使用 Happy 管理的多个账号，
并由机器上的 daemon 侧执行类似 Smart Profile 的账号选择策略。这里的接入对象是 **外部 CLI
工具**，不是 Happy 的 `create_agent` / 子代理能力。

## 1. 结论

1. **Quotio 是控制面 UI，不是代理本体。** 它是 macOS SwiftUI 菜单栏应用，负责管理账户配额、
   写各 CLI 的工具配置，并启动/管理 CLIProxyAPI。代理能力来自 CLIProxyAPI。
2. **CLIProxyAPI 是可复用的代理执行层。** Go 实现、MIT 许可，本身提供多协议入口、OAuth/API
   Key 账户、token 刷新、多账号路由、协议转换、流式转发和管理 API。
3. **它原生的路由策略不等于 Smart Profile。** 它缺少剩余配额排序、未知用量阻止选择、人工/自动
   模式区分、harness/profile/tier 语义、共享用量文档、按客户端绑定等语义。只配置它的
   round-robin / fill-first / priority 不能满足 Smart Profile 的策略。
4. **不能把 Go 代理移植成 TypeScript。** 协议面（Anthropic/OpenAI/Gemini）、流式转发、OAuth
   刷新、上游兼容细节和插件 ABI 都是持续维护成本。已确认方向是 **fork / vendor CLIProxyAPI，
   作为 daemon 管理的 Go 服务运行**，而不是重写。
5. **策略与执行分离。** daemon 拥有 Smart Profile 策略、账户/用量状态和选择结果；CLIProxyAPI
   负责实际凭据使用、协议转换、流式传输、刷新与请求路由。代理不能自行绕过 daemon 的策略做
   最终选号。
6. **CLIProxyAPI 是机器服务型能力（machine service），不是会话运行环境要求。** 它由 App 通过
   daemon 直接管理（端口、API key、代理配置、地址复制、启停与健康状态）；会话不需要也不能把它
   声明成自己的必需能力。接入外部工具所需的 base URL/key/环境配置是另一条配置注入路径。

## 2. Quotio 与 CLIProxyAPI 的分工

| 维度 | Quotio | CLIProxyAPI |
| --- | --- | --- |
| 形态 | macOS SwiftUI 控制 App | 独立 Go 二进制 / 本地 HTTP 代理 |
| 职责 | 配额展示、账户管理 UI、启动代理、写 CLI 配置 | 实际代理、协议转换、凭据刷新、请求路由 |
| 对外协议 | 无（仅本机控制） | OpenAI Chat / Responses、Anthropic Messages、Gemini 等 |
| 默认监听 | — | `127.0.0.1:8317` |
| 管理面 | 通过 Management API 管理代理 | 管理 API（含 `/v0/management`） |
| 扩展性 | 主要围绕 UI 和 provider fetcher | C ABI 插件、模型路由/请求拦截/前端鉴权/调度扩展点 |

Quotio 的做法说明了两点：

- 代理应该是独立本地服务，而不是嵌在移动 App 里的 SDK。
- 控制面需要有查看账户、配额、当前路由和修改配置的界面；Happy 侧对应的是 App 通过 daemon
  提供的管理面。

## 3. CLIProxyAPI 的能力与边界

### 3.1 已具备

- **多协议入口**：Anthropic `/v1/messages`（含 `count_tokens`）、OpenAI Chat Completions /
  Responses、Gemini 系列 API，可作为多数外部 CLI 的兼容端点。
- **账户与刷新**：OAuth 登录与 API key 账户，代理内刷新 token。
- **多账号路由**：round-robin、fill-first、带权重策略，以及优先级、会话亲和、冷却/重试、
  模型别名/前缀、排除模型等配置。
- **管理 API**：账户、配置、运行时状态的查询与管理。
- **插件扩展**：C ABI 插件覆盖模型路由、请求拦截、前端鉴权、调度等点；适合在 fork 中接
  daemon 的选号策略，而不是继续加原生路由模式。

### 3.2 与 Smart Profile 的 gap

Happy 当前 Smart Profile（`packages/happy-cli/src/smartProfile/selection.ts`）的语义：

- 按 harness 提供内置 Smart Profile，成员是该 harness 兼容的 vault profiles；
- 硬性阻止：缺失/不可用/不兼容、tier 不支持、用量耗尽；
- **没有已知用量的成员被 `usage_unknown` 阻止，不做猜测性选号**；
- 人工回合选择剩余配额最高的成员（取各窗口最小剩余比例，已过 reset 的窗口视为刷新）；
- 自动/后台回合在当前成员仍可用时保持当前成员，只在被阻止时重新排序；
- 用量来自官方探针、共享 relay 文档/租约、最近用户偏好，有 TTL 与 stale 规则；
- 选择结果绑定 harness、profile、model tier 和回合类型。

CLIProxyAPI 原生策略缺少的正是这些：

| 需求 | CLIProxyAPI 原生 | Smart Profile |
| --- | --- | --- |
| 选号依据 | 轮询、权重、优先级、冷却 | 剩余配额最小窗口、未知用量阻止 |
| 回合语义 | 请求级 | 区分 human / auto，auto 保持当前 |
| harness/profile/tier | 无 Happy 语义 | 一等概念 |
| 用量来源 | 代理观察到的请求/账户信息 | 官方探针 + 共享 relay + 本地缓存 |
| 客户端绑定 | 基本是全局账户池 | 需要按客户端/工具会话绑定策略 |
| 失败与阻塞原因 | 路由层重试/冷却 | 可解释的 blocked reason |

CLIProxyAPI 社区有“把客户端 key 绑定到上游账户”的设想（如 issue #6850），但这不是已交付的
通用能力，也不能代替 Happy 自己的策略定义。

### 3.3 不能直接用的原因

- 把选择交给代理原生路由，会让两个策略引擎同时存在，App 展示的 Smart Profile、用量和实际
  选号可能不一致。
- 代理自己刷新并写回 OAuth token 时，与 daemon/vault 共享同一份凭据会出现双写与并发刷新。
- 若只在 App 层生成静态配置切换账户，无法处理流式请求中途的速率限制、token 刷新和回合间
  自动切换，也绕不开用户正在使用的外部 CLI。

## 4. 建议架构：daemon 策略 + Go 代理服务

```text
App ──daemon 控制面──▶ daemon
                         ├─ Smart Profile：策略、成员、用量、选号
                         ├─ account vault：凭据与刷新所有权
                         └─ cli-proxy 服务管理：启停、配置、key、健康
                                      │
                                      ▼
                              CLIProxyAPI (Go)
                        协议转换 / 流式 / 上游请求
                                      ▲
                                      │ base URL + client API key
                    Claude Code / Codex CLI / Gemini CLI / OpenCode ...
```

### 4.1 职责

- **daemon**：Smart Profile 策略与选择、账户池与用量、客户端 key、代理配置与生命周期。
- **CLIProxyAPI**：协议兼容、流式转发、请求执行、上游错误归一化、用量观察；账户选择使用
  daemon 给出的结果，不在内部另做最终决策。
- **App**：通过 daemon 管理代理服务（端口、API key、启停、地址复制、Smart Profile 绑定），
  查看状态和错误；不直接连本机代理端口。
- **外部 CLI**：只看见一个本地兼容 API 和分配给它的 key。

### 4.2 接入方式

优先顺序：

1. **fork / vendor CLIProxyAPI，以 daemon 管理的本机服务运行。**
   - 固定上游版本，记录差异集；构建产物随 Happy 发布或由 daemon 安装校验。
   - 通过 Unix socket / loopback 与 daemon 通信，配置由 daemon 生成，不手写散落配置文件。
   - 账户强制选择通过 fork 的扩展点（插件或原生 `model_router` 钩子）回调 daemon；若不可行，
     再考虑由 daemon 在请求前同步写入单账户上下文，但必须保证不覆盖用户其他账户状态。
2. **不采用**：完全依赖 CLIProxyAPI 原生路由；把 Go 代理重写成 TypeScript；由 App 静态改
   各 CLI 配置来切账户。

### 4.3 必须处理的工程问题

- **凭据单写者**：OAuth token 的读取、刷新、写回只能有一个所有者；否则 proxy 与 daemon/vault
  会互相覆盖。初步倾向 daemon/vault 拥有账户记录，代理通过 IPC 获取/刷新，刷新结果回写同一
  来源；需和 proxy 现有刷新逻辑对齐后再定。
- **选号时延**：每个请求回调 daemon 会增加延迟。需要本地预选/租约或短 TTL 缓存，但必须满足
  “未知用量不选”和“blocked 可解释”；不能退化成过期缓存猜测。
- **用量闭环**：代理看到的上游 usage、限流/401/403、cooldown 需要回传 daemon，供后续选择；
  但 Smart Profile 的官方探针/共享 relay 仍是权威用量来源，代理观察值是补充信号。
- **客户端 key 与绑定**：每个外部工具/会话一个可由 App 创建、撤销、复制的 key；key 绑定到
  Smart Profile 与可选 tier/策略。key 明文只在创建时返回一次，daemon 本地保存摘要/密文。
- **Loopback 安全**：默认只监听 `127.0.0.1`；非 loopback 暴露必须显式开启并提示风险。Unix
  socket 用于 daemon 通信，文件权限 0600。
- **生命周期**：代理崩溃/升级不终止会话，外部 CLI 得到明确的连接错误并可重试；daemon 重启时
  服务继续运行或由 OS 服务单元接管；不能与 daemon 生命周期强绑定到“daemon 退出就杀代理”。
- **跨平台与打包**：macOS/Linux 优先；代理二进制体积、签名/公证、Linux 架构产物、离线安装与
  版本校验需单列。
- **隔离**：代理不可用不影响不使用代理的会话、hermes/Smart Profile 之外的 harness，也不影响
  Happy 自身的 Agent API 通道。它只影响经代理的外部工具请求。

## 5. 与能力协议的关系

CLIProxyAPI 是 **机器服务能力**：

- 有提供方（daemon 监督的 `cli-proxy` 服务）、状态（installed/running/ready/error）、配置
  （端口、监听地址、key 元数据、Smart Profile 绑定）、管理操作（启停、改端口、增删 key）。
- **不是 session requirement**：会话不需要“需要代理”才能运行，也不应在代理不可用时进入等待
  重启状态。App 是它的管理者，外部 CLI 是它的流量消费者。
- 通用“机器能力提供方 ↔ 会话需求”的声明协议见配套设计文档；本能力只使用其中的 provider
  注册/状态/管理面，不进入会话需求的满足与重启流程。

## 6. 未决问题

1. CLIProxyAPI fork 的改动边界：只加 daemon 选号插件，还是同时替换凭据刷新/用量采集？
2. 上游 token 刷新与 daemon/vault 的所有权划分，以及请求失败时的冷却状态以谁为准。
3. 按客户端 key 绑定到 Smart Profile 后，“当前 profile”是以回合、请求还是工具进程为单位保持。
4. 是否需要支持从手机 App 直接访问机器上的代理地址；默认只承诺本机地址复制与配置管理。
5. 是否允许同一台机器同时运行未接管的用户自建 CLIProxyAPI，以及端口冲突/发现的处理。
