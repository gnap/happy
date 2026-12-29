# 会话创建通道独立化：daemon 本地创建、通道 sink 与 server 追平

状态：核心闭环已落地（2026-12-18），隔离环境与本地 E2E 已验证；远端 f7fb 兼容验证按用户决定暂缓。

这不是“本地优先启动模式”。确定的架构是：**创建是 daemon 本地的可复制事务；LAN / relay / server
是彼此独立的 sink/transport；server 是可延迟追平的 registrar。** 下文沿用的“local-first”措辞
指这个架构下的本地创建路径，不是另一套启动模式。

## 兼容范围

- **支持范围与验证范围**：Claude、Codex、happy-agent、Antigravity（`agy acp`）。我们的日常使用就是这些（Claude、Codex、Antigravity，加上 Happy Harness）。
- **不在支持范围**：generic ACP、Cursor、Gemini。不关心它们是否兼容，不承诺兼容性，也不列为后续待办；代码路径保留，但不为它们增加验证成本或阻塞发布。
- **兼容底线**：server API/schema 不变；旧 daemon 不设置 `HAPPY_LOCAL_FIRST=1` 时新 CLI 仍走
  server-first；旧 CLI / 旧 App 不要求支持 alias 行旁路；server 恢复后按 tag 幂等注册并按
  `sessionUid` 合并，不产生重复行、不分裂历史；新 daemon + 旧 session 继续正常。
- 本地创建只改变**创建/首启关键路径**，server 仍是可延迟追平的 registrar/sink，不是删除 server
  通道。

## 目标与背景

新会话创建原先卡在 server 通道：CLI 启动必须先 `POST ${serverUrl}/v1/sessions` 才能拿到
server id、seq、metadata 版本和 App 可解的会话密钥。f7fb 曾死在这一步——`getaddrinfo ETIMEOUT`
不在 `NETWORK_ERROR_CODES`，错误被直接抛出而不是进入离线路径；旧 daemon 也没有 `/lan/spawn`，
App 的 LAN/relay spawn 404 后回落到 server RPC，一并卡住。

通道层已有大部分地基：

- daemon lifecycle log 允许只有 tag 的 `created`；`sessionSummaries()` 列出没有 server id 的
  pending 行；relay directory 接受 tag-only 行；LAN 已有 `/lan/tags/:tag/history`。
- `sessionUid` 是客户端拥有、write-once、随 metadata/roster/relay 发布的公共身份；LAN summary
  已携带账户 key 包裹的会话密钥；App 的 daemon session list 已按 `happySessionId ?? sessionUid ??
  tag` 保存 pending 行。
- `accepted` spawn 结果、`expectAccepted` 和 `spawnRequestCache` 已存在。

目标是 server 完全不可达时 daemon 仍能在 LAN/relay 下创建、显示、读取并继续使用会话；server
恢复后幂等注册，App 按 `sessionUid` 合并。与 `docs/archive/p2p-roadmap.md`（已归档）的“客户端拥有身份、server
降为 registrar、创建是可复制日志事件”一致。

## 架构决定

1. **身份**
   - `tag`：CLI/daemon 私有地址；session log / outbox / 幂等键；`/lan/tags/:tag/*` 地址。
   - `sessionUid`：公共、稳定、write-once；本地优先行的 App `Session.id` / storage key，也是
     LAN roster 的 alias。
   - `serverSessionId`：server 通道属性；本地优先行可为空，server 记录到达后按 uid 合并到已有
     alias 行，不重键 live store。
   - `wireId`：daemon 为 tracked session 定的稳定地址；server-created 用 server id，local-first
     用 `sessionUid`。LAN 广播/socket/control/send/history 统一用 wireId，daemon 将
     `wireId`/`sessionUid`/`tag`/`serverSessionId` 解析到同一行。
2. **密钥**：复用按 tag 持久化的内容密钥（`session-key-<sha256(tag)>`）与账户公钥包裹的 DEK；
   LAN summary/history/roster 与 accepted spawn 使用同一把密钥。daemon 在 spawn 前 mint/读取并
   持久化，子进程必须复用同一规范 key，不能让旧版 Claude 全局 key 文件覆盖。App 用
   `decryptEncryptionKey` 注册到 alias id。
3. **spawn**：App 在 LAN 与 server RPC 上请求 `expectAccepted`；daemon 在进程存在后立即返回
   `{type:'accepted', ref, tag, sessionUid, generation, phase, ...row facts, dataEncryptionKey}`。
   `accepted` 不再被 App 当作错误，App 直接用返回的行事实创建/seed 行。
4. **server 零改动**：`POST /v1/sessions` 已按 `(accountId, tag)` 幂等，存加密
   metadata/agentState 和 wrapped DEK；离线期间 create payload 留在本地，server 恢复后由 daemon
   registrar 重放。`sessionUid` 只在加密 metadata 内，server 不感知。
5. **离线可用度**：包含发送/控制，不只读。

## 已实现的关键机制

### 网络与创建事务

- `ETIMEOUT` / `EAI_AGAIN` / cause 链归入网络错误，`getOrCreateSession` 返回 null，daemon 启动的
  runner 进入本地创建路径而不是直接抛出。
- `api/sessionCreateRecord.ts` 在首次网络调用前落盘 tag/uid、加密 metadata/state、
  account-wrapped DEK、localId；成功或缓存 binding 时标记 `serverSessionId`。
- `daemon/sessionRegistrar.ts` 用 daemon 的 credentials 重放 create 和 outbox（均带幂等键），
  即使会话进程已死也能注册；成功后回写 `serverSessionId`/seq。

### CLI / daemon

- daemon 身份 rails：Session / TrackedSession / PersistedSession / PendingSpawnSpec 携带
  `sessionUid` / `serverSessionId` / `localFirst` / `wireId`；webhook、hello 接受无 server id；
  summary/roster 发布 uid/localFirst/serverSessionId；`resolveTrackedSession` 统一解析
  uid/tag/server id。
- `HAPPY_LOCAL_FIRST=1` 由 daemon 注入子进程；`runClaude` 无 cached binding 时用
  `loadLocalSession` + `offlineSessionStub` 立即启动，后台等待/重试 server create 并在
  `serverAnswer` 到达后 adoption 到真实 `ApiSessionClient`；Codex、Gemini、Cursor、ACP 复用
  `setupOfflineReconnection`/stub 的本地优先路径。
- `offlineSessionStub` 支持 alias 身份、metadata/agentState 镜像与版本、LAN 用户消息投递去重、
  RPC handlers、presence、tag log/outbox；adoption 后迁移 handlers/监听并保持 same tag/uid。
- daemon `sessionStateSink` 在 adoption 前把加密 metadata/agentState 用 server version 写入
  session-scoped socket；`sessionMirrorPersistence` 按 tag 落盘密文镜像并在 daemon 重启时回灌。
- accepted spawn 返回基本行事实（directory、agent、machineId、createdAt、homeDir、projectPath、
  branchName、isWorktree、profileId）与 checkout facts，且提前 mint/wrap 会话密钥
  （`b377aa578`、`2869a3701`）。
- UID 操作：stop/delete/archive/restart 接受 uid/tag/server id；删除/归档清理 create record
  与 mirror，并处理 in-flight create 的 tombstone 竞态。

### 密钥一致性修复（2026-12-18）

隔离复现“点 `+` 新会话变 `unknown`”发现并修复了密钥分叉：

- 根因：Claude 子进程的旧 `readClaudeSessionEncryptionKey()` 优先读取全局 `claude-session-key`，
  拿到上一个会话的旧 key，并把它作为 `existingEncryptionKey` 传给 `resolveSessionEncryption`；
  后者此前是 `existingKey ?? readSessionKey(tag)`，覆盖了 daemon 在 spawn 前写入的规范
  `session-key-<hash>`。App 解开的 accepted key 与子进程实际加密 key 不同，metadata 解密返回
  `null`，`handleUpdate` 把 metadata 擦成 `null`，会话显示为 `unknown`。
- 修复（`f74aec038`）：`resolveSessionEncryption` 改为规范 tag key 优先
  （`readSessionKey(tag) ?? existingKey ?? new`）；Claude 读取顺序改为规范 key → 旧版按 tag
  key → 全局 key 仅显式 resume 兜底；新会话不再写全局共享 key 文件。
- App 防御（`422dec2af`）：metadata 帧解密失败时保留已有 metadata 与 metadataVersion，不再把
  行擦成 `null`。

### App

- alias 读模型：`applyDaemonSessionRecords` 接受无 `happySessionId` 的 roster 行；`applySessions`
  按 `sessionUid` 把 server 记录折入 alias 行；server socket 帧、activity、channel、server seq、
  git status、拉取/删除/RPC/发送先做 `serverId → rowId` 解析。
- `carryChannelAction` 统一通道 carry，spawn 不再等待 server；accepted 结果直接 seed 行并注册
  wrapped key（`c7c750eb6`、`6a5c333f7`、`0cb88a272`），随后 roster/update-session 就地升级
  metadata/agentState。
- 兄弟/新建 chat：`buildSiblingSpawnOptions` 复制 checkout grouping 字段与
  permission/model/max/thinking/serviceTier/profile/sandboxIsolation seed；App 在 accepted 后
  立即出现选中 tab 与正确名称，不再等待 server 往返（`d6eebc365`、`7bfdc64d0`）。
- LAN 401 时 `withLanCredential` invalidate 并重试一次；403 不重试。

### Channel 层（合并自 channel-layer-handoff，2026-12-18）

- 通道判断统一在 `sources/sync/channels/`：driver contract、candidate health、`carryOperation`、
  `readRoute` 与每 machine socket；调用方描述 operation，不直接拼地址。规则：reachability 是
  观测不是声明；不能承载某操作的 channel 不提供候选；pin/forced route 优先；refusal 是答案；
  read 不重建状态。
- 发送路径 `flushOutbox` 已统一到 `channels/ops.ts` 的 `sendBatch`（`ops.test.ts` 覆盖顺序与
  各通道结果）；队列层是否还需单独 harness 测试按需补，不再列为架构缺口。
- `channel-layer-handoff.md` 的其余唯一待办已并入本文“仍未完成”。

## 数据/协议形状

```ts
// CLI Session
{ id: wireId, tag, sessionUid?, serverSessionId?, localFirst?, seq,
  metadata, metadataVersion, agentState, agentStateVersion, encryptionKey, encryptionVariant }

// unix hello / HTTP /session-started
{ sessionId: wireId, sessionUid?, sessionTag, serverSessionId?, localFirst?, pid, metadata, presence }

// spawn accepted
{ type: 'accepted', ref: sessionUid, tag, sessionUid, generation, phase: 'Starting',
  directory?, agent?, machineId?, createdAt?, homeDir?, projectPath?, branchName?,
  isWorktree?, profileId?, dataEncryptionKey? }

// LAN summary
{ localFirst: true, tag, sessionUid, serverSessionId?, directory, agent, isAlive,
  metadataVersion?, metadata?, dataEncryptionKey?, phase, generation, ... }

// App local-first row
{ id: sessionUid, sessionUid, daemonTag: tag, serverSessionId?: serverId,
  seq: 0 /* unknown */, origin: 'daemon', metadata, ... }
```

顺序：local-first 行按 uid 可见 → roster/accepted 带 wrapped DEK → App 读 alias/tag history、
发送/控制 → CLI adoption 写 `serverSessionId`/seq → server 记录按 uid 合并到同一行 → server 帧
按 `serverSessionId` 解析，LAN 帧保持 wireId。

## 失败与边界

- **DNS ETIMEOUT/EAI_AGAIN**：网络错误返回 null，进入本地创建/重试路径。
- **旧 daemon**：LAN `/lan/spawn` 404 → server fallback；server 也不可达时给出明确提示并保持可
  重试。
- **accepted 与 grace**：accepted 立即返回；daemon 仍用 pending grace 清理未注册的 spawn，
  roster phase/reason 可解释。
- **server 返回同 tag 已有 id**：adopt 该 id；App 按 uid 合并到 alias 行或已有 server 行。
- **adoption 前消息**：stub 写 tag log + outbox；真实 client 接管后 drain；server 按 localId 去重。
- **App 重启**：alias 行保存 `serverSessionId`/`daemonTag`/wrapped key；roster/server 重新填充。
- **daemon 重启**：local-first 行/pending spec 持久化，不依赖内存 alias。
- **seq/window 合并**：LAN 保持 `(site, n)` axis；adoption 后 server seq 写到 alias 行，
  `serverAxisSeq` 防止跨轴比较；消息按 identity/localId 去重。
- **metadata/agentState adoption**：按版本合并；无法解密的帧保留已知 metadata，不擦成
  unknown。
- **删除/归档**：按 uid/tag/server id 解析；已归档会话不再写镜像。
- **多进程/多机**：同 tag 两个进程仍可能竞争 adopt；server tag 幂等避免重复会话，但重复子进程
  仍是既有 daemon 风险。

## 验证记录

- **单测**：
  - CLI：network codes / nested cause、`loadLocalSession`、stub、reconnect、alias 解析、
    sessionCreateRecord、registrar、roster、lanServer 等通过。
  - 2026-12-18 覆盖四 runner local-first 单测：Claude、Codex、happy-agent、Antigravity（`agy`）
    共 33 tests passed（`52ea677af`、`67478485a`、`ffc5ec1dd`）。
  - App：channel/roster/reconcile 相关测试通过；sibling seed/config 测试通过。
- **隔离 E2E**：
  - server-blocked local-first happy-agent：创建、LAN WebSocket 发送/回复/历史、恢复 server 后
    registrar replay + adoption，单行不重复；重启 daemon 后 session 自动重新注册且上下文保留。
  - 旧 App 风格 blocking spawn（不带 `expectAccepted`）：server 可达时返回旧响应形状，daemon
    行与 server session 对齐。
  - relay-only：经公网 relay 的 challenge/token、roster、tag/uid history、LAN socket 发送。
  - 兄弟新建 chat（2026-12-18，隔离 web + 独立 daemon）：`+` 通过 LAN 创建，accepted seed 后
    metadata v2 解密正常，新 tab 出现在 checkout tab strip 并选中；源会话改为 Accept Edits /
    Adaptive Usage / Vault Profile A 后，新会话继承 `acceptEdits` / `adaptiveUsage` /
    `vault-profile-a`；无新增 `unknown` 行。

## 仍未完成

- f7fb（clawbox-05）的 server 阻断 E2E（需要远端构建/重启，用户决定暂缓）。
- App 已多轮发版，当前兼容性正常；旧 App 真机包/残余兼容问题先放放，按需观察，不作为当前待办。
- 远端机器上的旧 daemon 升级与新构建部署（按需单独进行）。
- 既有遗留：服务器上其它测试 inactive 会话清理（2026-12-29 已清理本地 daemon 的 51 条 `/tmp` 测试会话残留；`/list` 剩余测试行 0；服务器可解密路径中无测试会话，路径未知的 inactive 行因缺少对应 key 暂不盲目删除）。
- Channel 层遗留（合并自 `docs/archive/channel-layer-handoff.md`）：
  - LAN 上的 machine data key：已完成（CLI `7b1d52067`、App `ca5fd0aa9`）：`/lan/machine` 用 account proof 返回账户公钥包裹的 machine key 与加密 machine records；App `ensureMachineIdentityFromLan` 启动时本地 bootstrap；`/lan/rpc`、`/lan/machine/metadata` 走 machine token + account proof；machineRPC / machine metadata 现在可由 LAN channel 承载。
  - daemon server registration 偶发 `ERR_CANCELED`：已完成（`361c3c2ca`）：命名自身的 60s abort bound，区分自身超时与外部取消；网络错误仍进入 offline/minimal machine path。
  - LAN TLS：deferred。
  - account proof 与 machine-key proof 的 header 命名空间：当前 App/CLI 均使用
    `x-happy-proof-*` 且测试按此覆盖；旧 handoff 记录的冲突需在旧客户端兼容确认后再决定是否
    改用独立 `x-happy-account-proof-*`，暂不列为待办。
  - `Failed to get git status` toast：已核对，当前无用户侧 toast 路径；`54264ea9e` 后 `git status` 读取失败只记录 `console.error` 并清空旧状态，不再作为待办。

## 2026-12-29 收尾补记

- **git 工作树计数**：CLI `ApiSessionClient` 在连接时启动 `WorktreeStatusWatcher`，60s 定期刷新并响应 edit/Bash 等工具结果；单飞 + 2s debounce + 15s 最小间隔，慢读期间多次触发合并为一个 pending follow-up；读取结果通过 `metadata.gitStatus` 发布，`updateMetadata` 立即 LAN mirror `update-session`，server ack 后更新版本，App `applyPublishedGitStatus` 实时消费；不再由 App 常规轮询。对应 CLI commit `471ae8d29`。
- **归档行重启清理**：daemon 启动恢复 `stoppedSessions` 时跳过 `archivedSessionIds` 中的行，避免清理过的测试会话在重启后复活；本地测试残留清理后可持久保持干净。对应 CLI commit `dfa7386e2`；daemon 已部署 `0.14.0-dfa7386e`，`/list` 测试路径行 0。

## 发布/回滚

1. server 零改动；先发 CLI/daemon，再发 App。
2. `HAPPY_LOCAL_FIRST=1` 只是 daemon 给子进程的能力通告/调试开关（旧 daemon 不设置时自然走
   server-first 兼容路径），不是用户功能开关，也不应作为长期架构开关。目标是 daemon 负责会话
   生命周期、各通道物化正交、基于日志事务保证最终一致：通道不可用时仍能创建/更新会话，恢复后
   追平；身份与 server 等通道解耦，一次请求即可确认创建，CLI Agent 的启动与状态作为后续更新。
3. 旧 daemon 仍 server-only；旧 App 仍只在 server 注册后显示会话。
4. 回滚：不依赖某个用户开关；旧 daemon 不设置 `HAPPY_LOCAL_FIRST` 时自然走 server-first 兼容
   路径。已产生的 alias 行保留，server 记录按 uid 合并；无 server schema 迁移。

## 风险与开放问题

- App 曾把 `Session.id` 当 server id 的地方很多，新增路径必须继续走 `rowIdForWireId` /
  `serverIdForRow`。
- stub → 真实 client 的 RPC handler 重挂、metadata/agentState 版本合并、outbox 字节一致已有
  单测，但新增 runner 需保持覆盖。
- 本地优先期间 daemon 不能解密 metadata/agentState，只转发密文；adoption 后版本优先级需保持
  一致。
- 密钥分发依赖账户 key 包裹；从未与 server 在线配对过的设备仍无法读。
