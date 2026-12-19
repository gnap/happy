# 守护进程与本地服务生命周期规划

状态：**Phase 0–3 已实现（2026-12-19）。** 已落地 sidecar 重启隔离、daemon 会话 stdio
解耦、bridge protocol 版本判断、合并 `happy services serve`（bridge + memory + SSH agent +
session HTTP proxy / named routes）、`memory.sock` 会话直连、pending spool、OS 单元安装/启停
与重启测试；已在本机以系统 LaunchDaemon `com.happy-cli.services` 部署（`UserName=gnap` /
`GroupName=staff`，含 `HAPPY_RELAY_URL`），原 `gui/501` LaunchAgent 已移除。后续部署需以 root
重新执行 `sudo happy services install` 更新 unit。

已拍板：
1. **bridge / memory 合并为一个本地服务进程**（`happy services serve`），使用独立 OS 服务单元
   （macOS LaunchDaemon，Linux systemd user service），不依赖 daemon 进程托管。
2. memory 请求由**会话携带 `MemoryScopeInput`**，memory 服务不反向查询 daemon 会话注册表。
3. memory 写入使用**本地 pending spool** 保证 Git 失败/服务重启时不丢。

原剩余风险已处理：session 本地 HTTP 代理和 named route listener 已迁移到 local services；
代理端口持久化到 `~/.happy/services/proxy.port`，daemon 重启不会关闭会话正在使用的代理端口；
services 使用独立的 egress-only relay client（daemon 不再占用 egress lanes）并通过
`services.sock` 接收/恢复 daemon 的 proxy route 镜像。

目标：把 daemon、本地 services（bridge + memory）、sidecar 和会话进程的职责与生命周期拆清楚。
任何服务重启都不应终止或破坏正在运行的 agent 会话；会话只需要通过可重连的客户端访问服务。

## 1. 现状盘点

### 1.1 当前进程与所有权

| 进程 | 启动/托管 | 持有状态 | 会话如何访问 | 重启影响 |
| --- | --- | --- | --- | --- |
| daemon | macOS LaunchDaemon（开发机）；Linux systemd user service | 会话注册表/生命周期、spawn、LAN/relay、控制 HTTP、unix socket hub、profile vault client、sidecar hub、SSH agent、**MemoryService（内存内）** | 会话连 `~/.happy/daemon.sock`；App/CLI 走控制 HTTP/LAN | 会话通常继续运行并重连，但 memory 服务随 daemon 一起死；daemon 退出会切断会话 stdout/stderr pipe；LAN/控制面短暂中断 |
| bridge | daemon 启动时 detached spawn；`~/.happy/bridge` 锁/state/socket/消息库 | session 注册表、消息状态 | 会话 adapter 直连 bridge HTTP；MCP 工具调用 `send_to_peer` | 会话不重启；adapter 5s 重试注册；进行中消息可能停在旧状态 |
| memory（当前） | **daemon 进程内的 `MemoryService`**，懒加载 `~/.happy/memory.git` | journal/snapshot、scope 缓存、`knownHead`/pending 状态 | 会话通过 `daemon.sock` 的 `memory-request` 间接访问 | **随 daemon 一起重启**；未 flush 的 scope 物化/写入丢失；进行中的 memory 请求失败；会话本身不重启 |
| sidecar | LaunchAgent `gui/$UID`，RunAtLoad/KeepAlive | 无业务状态；只做 GUI/keychain 环境下的 spawn/回传 | sidecar 主动 dial `~/.happy/sidecar.sock` 到 daemon | daemon 重启时 sidecar 重连；**当前 sidecar 收到 SIGTERM/SIGINT/SIGHUP 会主动 SIGTERM 它 spawn 的所有会话**，sidecar 更新/重启会误伤 GUI 会话 |
| session | daemon 或 sidecar detached spawn | 会话自己的 agent 状态/日志 | 连 `daemon.sock`、bridge、memory（规划中）、自己的 MCP HTTP | 会话是叶子进程，任何服务重启都不应杀它 |

### 1.2 已确认的重启风险

1. **sidecar 重启会杀会话**
   - `sidecarClient.ts` spawn 时用 `detached: true`，注释明确说会话应 outlive sidecar，
     但 `shutdown()` 又遍历 `children` 发送 `SIGTERM`。`installSidecar` 的
     `bootout/bootstrap` 和 LaunchAgent 重启都会触发。
2. **daemon 退出会关闭会话 stdout/stderr pipe**
   - daemon 通过 `spawnHappyCLI(..., { detached: true, stdio: ['ignore','pipe','pipe'] })`
     持有会话输出，用于日志和早期错误诊断；daemon 重启后 pipe 读端消失，会话写日志可能遇到
     EPIPE/SIGPIPE 或静默失败。会话日志应写文件或 ignore，不应依赖 daemon 存活。
3. **memory 生命周期绑在 daemon**
   - memory 是 daemon 内部对象：daemon 重启既中断 memory 请求，也丢掉内存中尚未落 Git 的
     scope 物化与 pending flush。
4. **bridge 版本比较过于严格**
   - daemon 每次升级 `BUILD_VERSION` 时 `ensureBridgeRunning` 发现 bridge 版本不同就
     `stopBridge()` 再启动。新 CLI 部署触发 daemon 重启时会顺带重启 bridge，造成会话
     adapter 重注册空窗。应按协议/能力版本判断，而不是完整构建 hash。
5. **bridge 只有 daemon 启动时 ensure，没有运行期健康恢复**
   - bridge 崩溃后，daemon 运行期间不会拉起；只能等下一次 daemon 启动或手工 `happy bridge start`。
   - memory 提取成独立进程后也会遇到同样问题。

## 2. 目标架构

### 2.1 角色划分

- **daemon = 控制面**：会话注册/生命周期、spawn/stop/archive、LAN/relay/federation、控制
  API、sidecar hub、session IPC、SSH agent（后续可以考虑并入本地服务）。不拥有 memory/bridge
  的业务状态。
- **local services = 一个本地服务进程**（`happy services serve`），内部包含两个模块：
  - **bridge**：peer 注册、本机消息路由、去重、消息状态；
  - **memory**：唯一写者写 `~/.happy/memory.git`，scope 解析/物化、journal/snapshot、merge、
    撤回审计、订阅事件。
  - 合并原因：两者都是无 GUI 依赖、同用户、低吞吐的本地服务，共用一套 OS unit、lock/state/log
    和优雅重启逻辑，减少常驻进程数量；任何服务重启或整体重启都不影响会话。
- **sidecar = GUI 启动代理**：macOS `gui/$UID` LaunchAgent；只提供 Aqua/keychain 环境和
  spawn 能力，不拥有会话生命周期，不 kill 会话。依赖 GUI 登录域，不能和 local services 合并。
- **session = 叶子进程**：只通过可重连的客户端与服务通信；服务重启只体现为短暂请求失败/重试，
  不导致会话退出。

### 2.2 本地服务进程与 OS 托管

**一个进程，两个模块，两个监听面：**

- 入口：`happy services serve`（保留 `happy bridge start-sync` / `happy memory serve` 作为开发
  调试用的单模块入口或参数）。
- 内部控制：
  - bridge 模块继续使用 `~/.happy/bridge/state.json`、`bridge.sock`、loopback TCP API 和
    `messages.jsonl`，使现有会话 adapter / CLI / federation 兼容；
  - memory 模块使用 `~/.happy/memory.sock`，数据仍在 `~/.happy/memory.git`，运行时文件放
    `~/.happy/memory/`（锁、pending spool、日志、state）；
  - 统一 `~/.happy/services/state.json`：pid、version、protocol/capability、startedAt、各模块
    状态；每个模块仍有独立协议版本，便于诊断。
- 进程锁：`~/.happy/services/services.lock`（O_EXCL pid 锁）；单实例同时承载 bridge + memory。
- 关闭/重启：收到 SIGTERM 时先停止接受新连接，bridge 停止接收/清理，memory drain/flush pending，
  然后释放锁和 state；**绝不向任何会话发信号**。
- 故障隔离：
  - 模块初始化/运行异常分别记录日志并上报 state；不因一个模块短暂错误杀死整个进程；
  - 若模块无法恢复，OS unit 重启整个 local services；bridge adapter 重连、memory 客户端重试，
    会话不重启；
  - memory 的 Git I/O 目前是同步/小批量请求，若后续成为延迟来源再考虑 worker/异步化，不先拆
    进程。

**OS 服务单元（已定）：**

- **macOS**：独立 LaunchDaemon（`UserName=gnap`/`GroupName=staff` 系统域，`RunAtLoad` +
  `KeepAlive`，`AbandonProcessGroup=true`，带 `HAPPY_HOME_DIR`/`HAPPY_PROJECT_ROOT`/`PATH` 等
  环境，不含 provider 凭据，独立日志）：
  - `com.happy-cli.services` → `bun <dist>/index.bun.mjs services serve`
- **Linux**：systemd user service `happy-services.service`，`Restart=always`、
  `KillMode=process`，启用 linger；与 `happy-daemon.service` 同层。
- **sidecar**：仍为 macOS LaunchAgent（`gui/$UID`），不改为 LaunchDaemon。
- 安装/升级：
  - `happy daemon install` / 新增 `happy services install` 统一生成并安装 daemon、services、
    sidecar（按平台）的 unit/spec；
  - 部署新 CLI 后由显式 `happy services restart`（或 runbook 的
    `launchctl kickstart -k com.happy-cli.services` / `systemctl --user restart happy-services`）
    触发整体优雅重启；
  - **daemon 启动和重启不再停止、重启、替换 services**，只做只读状态检查；部署顺序：
    先部署新 daemon/CLI 构建，再重启 services unit；
  - dev/未安装 unit 的隔离环境允许手工 `happy services serve`；daemon 不把它当子进程管理，
    也不在退出时停止它。

## 3. memory 模块设计（local services 内）

### 3.1 存储与持久性

- 继续使用 `~/.happy/memory.git` 作为 journal/snapshot 的 Git 仓库；新增
  `~/.happy/memory/` 存 lock/state/log/pending，不把运行时文件放进 Git 树。
- 单写者：memory 模块是 Git 仓库唯一写者；daemon/会话/CLI 不直接写仓库。
- 重启恢复：启动时从 `refs/happy/global` 读 journal 重建；snapshot 仅作派生视图。
- durability（本地 pending spool）：
  - 新增 `~/.happy/memory/pending.jsonl`（0600）；每个写入在返回前先写入该文件（append+fsync）；
  - 之后尝试提交到 Git；提交成功后用原子替换/truncate 清理 pending；
  - 启动时读取 Git journal + pending entries，用 `mergeMemoryJournals` 去重/合并/重排 revision
    后重建 store，并重试 flush；重放幂等，避免“已提交但 pending 未清”产生重复；
  - `happy memory status` / verify 暴露 pending 数量与最后一次 flush 错误，便于调试。
- 服务整体重启时 memory 模块按上述流程恢复，不丢已确认写入。

### 3.2 客户端与协议

- Unix socket：`~/.happy/memory.sock`（0600），JSON-lines request/response：
  - 复用现有 `MemoryRpcRequest`（preamble/context/search/remember/retract）和
    `MemoryRpcResult` 语义；
  - 请求信封带明确 scope 输入（`MemoryScopeInput`）；scope resolver 仍在 memory 模块内执行，
    行为与今天一致；
  - 可选 `subscribe` 流：memory 模块在 revision 变化时推送 `{t:'memory.changed', revision}`，
    daemon 订阅后再转发到 LAN socket；daemon 重连时重新订阅并从 graph/status 读当前 revision。
- 会话 `createDaemonMemoryBridge` 改为 `createMemoryServiceBridge`，直连 `memory.sock`；
  请求可自动重试/重连，memory 不可用时工具返回明确 unavailable/retry 错误，不抛崩会话。
- **兼容旧会话**：升级前已启动的会话仍会向 `daemon.sock` 发 `memory-request`。daemon 保留该
  路由并转发给 memory 模块（或临时维持代理），直到这些会话自然重启。新会话直连 memory 服务。
- daemon 的调试/App 面（`/memory/status`、`/memory/graph`、`/memory/entities`、`/v0/memory/*`）
  改为向 memory 模块查询/转发；CLI `happy memory` 优先连 `memory.sock`，离线回退仍可读本地仓库。

### 3.3 重启语义

- 优雅重启 local services：先停止接受新请求 → bridge 关闭监听/清理 → memory flush pending →
  关闭 socket/state/释放锁 → 新实例启动；
- 会话 memory 工具调用在窗口期返回可重试错误，bridge adapter 在 5s 内重新注册，不触发会话重启；
- 异常崩溃：OS unit KeepAlive/Restart 拉起；已落 Git 或 pending 的事实不丢；会话请求短暂失败后重试；
- 不杀会话：local services / memory 不保存会话 PID 列表，不做任何会话 signal。

## 4. bridge / sidecar / daemon 的协同修正

### 4.1 bridge 模块

- 归属 local services 进程，沿用 `~/.happy/bridge` state/lock/socket/messages，保持现有 CLI、
  adapter、federation 兼容。
- 不再按 `BUILD_VERSION` 替换：protocol/capability 兼容就保留运行中的 services；升级通过显式
  `happy services restart` 完成；state 同时写 `services/state.json` 供健康检查。
- 会话 adapter 保持 5s 重连/重注册；bridge 重启期间进行中消息不重投、状态保留原值。
- 手工 `happy bridge stop` 的语义保留为停止 bridge 模块（或整个 services 视 OS unit 策略）；
  文档需明确避免让 systemd/launchd 立刻拉起造成混乱（建议由 services unit 统一启停）。

### 4.2 sidecar

- **立即修正**：去掉 `sidecarClient.ts` shutdown 时对 `children` 的 SIGTERM；sidecar 退出只
  关闭 socket/停止心跳，会话保持运行。
- sidecar 的 `children` 只用于存活期间的 `exit` 事件转发；daemon 仍按 PID 直接 signal
  （sessionScope 或 `process.kill`），sidecar 重启后不依赖旧 map。
- daemon 重启：sidecar 自动重连 `sidecar.sock`；GUI 会话不重启；sidecar 在 daemon 缺席期间
  保持会话存活。
- sidecar 更新/重启：新实例重新 dial，daemon presence 从旧连接切换；旧会话继续运行；
  旧 sidecar spawn 的进程由 daemon heartbeat/PID 检查接管存活追踪。

### 4.3 daemon 会话 spawn 与重启隔离

- daemon spawn 会话不再把 stdout/stderr 作为 pipe 挂在 daemon 生命周期上：
  - 改为写每会话日志文件（或 `ignore`），daemon 只读取日志文件尾部诊断启动失败；
  - 保持 `detached: true`，Linux scope 模式维持 systemd scope；
  - launchd plist `AbandonProcessGroup=true`、systemd `KillMode=process` 保持。
- daemon shutdown 继续不向会话发 SIGTERM；只停止自己的监听、hub、代理并退出。
- 检查所有 daemon 持有的会话相关句柄（ChildProcess、pipe、socket）都不会因 daemon 退出而
  破坏会话；会话重连 `daemon.sock` 后重新注册。

## 5. 重启矩阵（验收标准）

| 重启对象 | 会话进程 | 其他服务 | 允许的短暂影响 |
| --- | --- | --- | --- |
| daemon | 不杀、不断输出/日志能力；自动重连 `daemon.sock` 重新注册 | local services / sidecar 均不动 | 控制 HTTP/LAN/relay 短暂不可用 |
| local services（bridge + memory） | 不杀；bridge adapter 重注册、memory 请求重试 | daemon / sidecar 不动 | bridge 消息投递、memory 请求短暂失败；不重投、不丢已确认写入 |
| sidecar | 不杀；继续运行且不被 SIGTERM | daemon / local services 不动 | GUI 新会话 spawn 暂不可用；presence 短暂离线 |
| 单会话重启 | 其他会话/服务不受影响 | 正常 | 目标会话恢复/重建 |

## 6. 实施顺序

1. **Phase 0 安全修复**
   - sidecar shutdown 不杀 children；补测试（或进程级冒烟）验证 sidecar 退出后子进程存活。
   - daemon spawn 会话去掉 stdout/stderr pipe 依赖，改为日志文件/ignore。
   - bridge/memory 版本判断从 BUILD_VERSION 改为 protocol/capability；清理现有替换逻辑。
2. **Phase 1 服务框架与合并入口**
   - 抽公共 service helper：lock/state/socket/lifecycle/health/status/log；
   - 新增 `happy services serve`，把 bridge 模块先装进来并回归现有测试；提供
     `happy services status|start|stop|restart`；旧 `happy bridge` 入口保留兼容；
   - OS unit 安装器（macOS LaunchDaemon `com.happy-cli.services` / Linux systemd
     `happy-services.service`）。
3. **Phase 2 memory 模块提取**
   - 在 `happy services serve` 内加入 memory 模块与 `memory.sock` 协议，迁移 memory RPC/scope
     resolver；会话携带 scope 并直连 `memory.sock`；
   - daemon 保留旧 `memory-request` 转发兼容；LAN/control/v0 路由改为访问 memory 模块；
   - `memory.changed` 订阅链路；实现 pending spool 及重启恢复测试。
4. **Phase 3 部署与重启矩阵验证**
   - 重启矩阵测试（隔离 home / fake session 或真实会话冒烟）；
   - 部署 runbook 更新：daemon 重启、services 升级、sidecar 重启分别怎么操作与验证；
   - 评估是否把 SSH agent 等其它本地服务也并入 `happy services`（它同样存在 daemon 重启后
     `SSH_AUTH_SOCK` 失效的问题）。

## 7. 已确认决策

1. **进程合并**：bridge 与 memory 合并为一个 `happy services serve` 进程，共用一套 OS unit；
   sidecar 因 GUI/keychain 登录域限制保持独立。
2. **服务托管**：独立 OS 服务单元（macOS LaunchDaemon / Linux systemd user service）。
3. **memory scope 传递**：会话在请求中携带自身 `MemoryScopeInput`；memory 不依赖 daemon。
4. **memory durability**：本地 pending spool；Git 失败/服务重启时不丢写入。

下一步按 Phase 0 → Phase 1 → Phase 2 → Phase 3 实施。
