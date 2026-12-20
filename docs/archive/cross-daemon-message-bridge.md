# 跨 daemon 的会话消息桥（relay 中转）— 调研与设计

**状态：v1 已实现（2026-12-09）。** 现有 bridge 是单机总线（`docs/archive/claude-codex-message-bridge.md`），
本文把它联邦到多台 daemon，并保持 `list_peers` / `send_to_peer` 的语义透明。

实现落点：`packages/happy-cli/src/federation/`（identity、protocol、trust store、service、bridge RPC）、
`packages/happy-cli/src/bridge/{server,store,protocol,sendToPeer,federationClient}.ts`、
`daemon/lanServer.ts` 的 `/lan/federation/*`、`daemon/run.ts` 的 service 生命周期；App 侧是
`sources/sync/lan/{federationKeys,client}.ts`、`sync.ts` 的 `linkFederation/unlinkFederation/federationStatus`、
`machine/[id].tsx` 的 Daemon links。v1 的链接安装要求 account proof（老账户没有 `signPublicKey`
时拒绝，而不是退回 machine token）；离线 outbox、按会话 scope、App 消息镜像都不在 v1。

---

验证（2026-12-09）：CLI `src/federation` + `src/bridge` 51 tests 通过（含两 daemon + 假 relay 的
hello/roster/message/reply/event、签名/篡改/时间窗、防重复投递、远端回复关联）；App
`federationKeys` 与 CLI 共用同一密钥向量，channels 106 tests 通过；两端 typecheck、CLI
`build:bun` 通过。隔离 daemon 重启后 `/lan/federation/status` 为 200，machine detail 显示
“No other machines are paired”；`/lan/federation/link|unlink` 用真实 account proof 手工打通。
随后在隔离账户里起了第二台 demo daemon（`.dev-loop/cli-b`，独立 machineId/machineKey），
**手工写 trust.json 绕过 App 验证成功**：两台 daemon 经公网 relay hello/roster，两个 fake bridge
peer 互见，A→B 投递、B 的 turn_started 回传、`reply_to` 回复并把原消息标为 replied，全部走生产
bridge/daemon 路径。第二台机器随后作为真实 machine 出现在 App 里，App 的 Daemon links 又跑通了
unlink → link，双方 trust 变为 `active`（linkId 相同）。演示脚本：
`.dev-loop/federation-demo.mjs`。

**2026-12-14：用户在 clawbox-05 ↔ spark-21 的真实会话上完成 E2E，P5 通过。**

**2026-12-16：P4.1 完成。** 成功推送 roster 后清理陈旧 `lastError`；`linkView` 与 `status()`
共用 roster TTL 判断；`bridge/store.ts` 增加 7 天 TTL、2000 条上限和原子压缩（load/写入/
每分钟后台裁剪）；federation 入站增加按 peer tag 的固定窗口限流（request/hello/roster/
deliver/event，可测试注入），unlink 时清理窗口。测试：`src/bridge` + `src/federation` 10 files /
60 tests 通过（含 store TTL/压缩、rate limiter、服务端 deliver 429 与 lastError 清理）。
剩余 P4：per-session/per-link scope、离线 TTL outbox、诊断页（可选），以及 roster 目录路径
最小化（basename/scope 开关）。

## 0. 一句话

用 daemon 现有的 relay Ed25519 identity 当“daemon 公钥”，由 App 在用户操作下把两台 daemon 的
公钥互相钉住；两边的 bridge 通过 relay 已有的 `/r/<tag>/lan/...` 盲管道交换 roster 和消息信封，
消息用 daemon 公钥做 E2E 加密、daemon 私钥签名。模型侧仍然只有 `list_peers` 和
`send_to_peer(text, to?, reply_to?)`，不知道对端在另一台机器。

---

## 1. 现状（已验证）

### 1.1 本地 bridge

- 每个会话进程内有一个 `BridgeSessionAdapter`，以 **session tag** 为 `peerId` 注册到本机 bridge；
  `inboundUrl` 是会话自己的 loopback MCP HTTP 端口，token 决定谁可以投递
  （`packages/happy-cli/src/bridge/adapter.ts:22-34`、`server.ts:159-185`）。
- bridge 是一个 detached 进程，daemon 启动时确保它存在；它只监听 loopback HTTP 和 0600 Unix
  control socket（`bridge/start.ts`、`daemon/run.ts:280-314`）。
- 发送：`send_to_peer` → 本机 bridge `/send` → 查本机 registry → POST 目标
  `inboundUrl/bridge/turn`；目标 adapter 把消息作为**真实 user turn** 入队，并回报
  turn 生命周期（`bridge/server.ts:199-240,363-395`、`bridge/protocol.ts:33-50`）。
- 回复：`reply_to=<msgId>`，bridge 从本地消息库找出原消息的 `fromPeerId` 并路由；不需要成对 link。
- 消息库是本地 JSONL（`bridge/store.ts`），状态 `accepted → injected → running → replied/failed`。
- 总线范围被明确限定为**同一台主机**（`docs/archive/claude-codex-message-bridge.md:184,272`）。

### 1.2 daemon 身份、relay 与 LAN 鉴权

- **relay identity 已经是一把 daemon 公钥**：
  `seed = HKDF-SHA256(machineKey, info="happy-relay-v1")` → Ed25519 keypair；
  `tag = sha256(publicKey).hex.slice(0,32)`（`packages/happy-cli/src/daemon/relay/identity.ts:18-28`）。
  relay 注册时用它对 challenge 签名（`relay/relayClient.ts:395-401`）。
- App 已经能从 `machineKey` 算出同一个 tag（`packages/happy-app/sources/sync/lan/relayTag.ts:46-54`），
  因为 pairing 时 App 拿到的就是 machineKey。**daemon 公钥不需要新的分发渠道**。
- relay 是盲管道：`ALL /r/<tag>/<lan path>` 原样转发到该 daemon 的 LAN server，自己不做鉴权；
  `/machines` 目录只发布 tag、会话摘要和 reachable（`packages/happy-relay/src/relay.ts:482-553`）。
  **跨 daemon 的 `/lan/...` 请求今天就能过 relay，relay 零改动。**
- daemon LAN API 的信任根：
  - 传输凭据：machineKey challenge-response → 短期 bearer token（`daemon/lanServer.ts:648-708`）；
  - 动作/明文读取：account Ed25519 proof（`daemon/accountProof.ts`），daemon 只有 account 公钥。
- **不存在 daemon-to-daemon API、trusted peer、跨机 bridge 通道。** relay 的 `/daemon` 只用于注册，
  `/r/<tag>` 对客户端无鉴权；B 只接受持有 `machineKey_B` 或 account 签名的人。

### 1.3 App 侧可用的材料

- App 持有账户 secret、每台已配对机器的 machineKey、以及所有会话的 data key
  （`sources/sync/sync.ts:1155-1161,2889-3010`）。
- 会话列表已经是跨 daemon 合并的（`storage.ts:1201-1266`、`ActiveSessionsGroup.tsx:283-339`），
  机器只是 session 的属性和分组维度。
- App 没有 bridge API；bridge 的 peers/messages 只在本机 daemon 上。
- 机器详情页（`sources/app/(app)/machine/[id].tsx:449-586`）和 Settings→Machines
  （`SettingsView.tsx:297-351`）是放置“链接另一台 daemon”交互的现成位置。

### 1.4 现有实现的坑（联邦前必须先修）

- `/peers/register` 无鉴权，且**会无条件覆盖**同 peerId 的注册并换 token；本机任意进程可以抢注
  一个活会话的 peerId（`bridge/server.ts:159-164`、`registry.ts:22-30`）。联邦后这会放大成远端
  消息被本机恶意进程截获。
- `listBridgePeers` 和 `BridgeStore.asMessage` 只接受 claude/codex，Cursor/Gemini 注册了也看不见、
  bridge 重启后消息还会丢（`bridge/sendToPeer.ts:147`、`store.ts:123-124`）。
- bridge 的 `/send` 不幂等；adapter 去重只在进程内且只记 256 个 id（`bridge/dedupe.ts`）。
- 消息库无裁剪；远端消息会让两台的 JSONL 都增长。
- `formatBridgeTurnText` 现在声称对端是“this machine 上的会话”；跨机时必须改掉这句。

---

## 2. 推荐架构

### 2.1 职责边界（谁负责什么）

先把边界钉死：**App 只做链接和展示；daemon 做身份、信任、网络和联邦；relay 只做盲转发；
bridge 只做本机会话路由。** 运行时没有任何一条消息经过 App 或 server。

| 组件 | 拥有的状态 | 只做这些 | 明确不做 |
|---|---|---|---|
| **App** | 账户 secret、每台机器 machineKey、链接 UI 状态 | 用户确认链接；从 machineKey 派生双方公钥；通过已鉴权通道 install/unlink；查询/展示 link 状态 | 不转发消息；不存 bridge 消息；不做运行时鉴权；不依赖 server |
| **daemon A/B** | machineKey、relay/box key、`federation/trust.json`、nonce/rate 缓存、远端 roster 缓存 | 验 App 的链接授权；钉住对端公钥；签名/验签/加解密；发布/接收 roster；通过 relay 投递 message/event；把入站交给本机 bridge | 不解析 turn、不碰 adapter、不存消息正文（除瞬时解密外）、不替目标会话授权 |
| **relay** | daemon 连接、tag 目录、pending 请求 | 把 `/r/<tag>/<path>` 原样转给该 daemon；离线回 502；全局限速/超时；目录广播 | 不解析/存储联邦消息；不验签；不交换密钥；不保证顺序/重试；不是 mailbox |
| **bridge（每台机器）** | 本机 peer registry、消息库 JSONL、reply 关联、adapter token | 本机 `/send` 与 adapter 投递；`list_peers` 合并本机+远端 roster；远端消息交给 daemon；按 msgId 去重；回传 turn 事件 | 不读 machineKey/relay 配置；不验远端签名；不直接连 relay；不管理 trust |
| **server** | 会话/机器记录 | 保持现状 | 零改动，不参与 bridge |

#### daemon 的精确职责

1. **身份**：从 machineKey 派生 relay Ed25519（签名）和 bridge X25519（加密）；对外提供
   `GET /lan/federation/identity` 用于自检和 App 校验。
2. **信任**：实现 `/lan/federation/link` / `unlink` / `status`；校验 machine token + account proof；
   持久化 `{ peerTag, signPublicKey, boxPublicKey, machineId, relayUrl, scope, linkId }`。
3. **握手**：安装 trust 后向对端 `POST /lan/federation/hello`，用签名证明私钥持有；
   收到 hello 才把 link 标成 `active`，否则 `pending`。
4. **联邦协议**：所有 daemon→daemon 请求用发送方 relay key 签名；接收方按 trust record 验签，
   检查 ±60s 时间窗、一次性 nonce、body digest；消息正文用接收方 box key 加密。
5. **Roster**：每 5s 通过 bridge control socket 读本机 live peers，剥掉 pid/inboundUrl/threadId，
   变化或每 30s 推给 linked daemons；远端 roster 存 TTL（90s），过期视为离线。
6. **传输**：出站 `POST {peer.relayUrl}/r/{peer.tag}/lan/federation/*`；入站由 LAN server 接收；
   目标 daemon 离线（relay 502）时向 bridge 返回 `peer_offline`/`relay_unreachable`。
7. **桥接**：daemon→bridge 走 0600 control socket；bridge→daemon 走 loopback HTTP +
   `~/.happy/federation/bridge.token`（0600）。daemon 不在 bridge 里做任何会话判断。

#### relay 的精确职责

- 只保留现有能力：`/r/<tag>/<path>` 的 HTTP/WS 盲转发、body/header 透传、离线 502、
  超时 504、目录广播、全局限流。
- **本次零代码改动**。它看到的只有：daemon tag、请求路径、时间、大小；box 内正文不可见；
  它也无法冒充发送方（签名）或接收方（box）。
- 它不提供消息持久化、顺序、重试、在线状态以外的东西；`peer_offline` 是 relay 的 502 +
  daemon 的语义包装，不是 relay 的协议概念。

#### App 的精确职责

1. **链接交互**：Settings→Machines 或 machine detail 的 “Linked daemons”；选两台机器、
   确认 scope、显示 pending/active/partial/error；支持 unlink/retry。
2. **公钥交换**：App 已有两台机器的 machineKey，按与 daemon 相同的 HKDF 派生
   `signPublicKey` / `boxPublicKey`；把 `{machineId, tag, signPub, boxPub, relayUrl}` 装进
   对端的 link 请求。App **不导出私钥**，也不保存新的 daemon 私钥。
3. **授权**：link/unlink 走现有 LAN/relay 通道，带 machine token + account proof；
   这是“用户同意把这两台机器的会话总线连起来”的唯一入口。
4. **状态展示**：查两台 daemon 的 `/lan/federation/status`，展示 link、远端 peers 数、
   最近错误；会话列表仍是既有跨机器列表，不新增消息镜像。
5. **运行时不参与**：App 退出、离线、被卸载都不影响已建立的 link 和消息转发。

#### bridge 的精确职责

- 保留现有单机总线：registry、`/send`、adapter 投递、消息库、reply 关联、turn 事件。
- 新增**远端路由**：`/send` 解析 `<daemonTag>:<sessionTag>`，远端目标不再 `fetch` 本机
  `inboundUrl`，而是把 `{kind:'message', ...}` 交给 daemon 的 `/federation/outbound`。
- 新增**入站入口**：control socket `POST /federation/deliver`（已由 daemon 验签解密），
  建记录、按 msgId 去重、投本机 adapter；事件同理转发回 daemon。
- **不引入网络/加密代码**：bridge 不知道 relay URL、不持有 machineKey、不验远端签名。

#### daemon ↔ bridge 接口（固定）

| 方向 | 接口 | 认证 |
|---|---|---|
| daemon → bridge | `GET /peers`（control socket） | 0600 文件权限 |
| daemon → bridge | `POST /federation/deliver`（control socket） | 0600 文件权限 + daemon 已完成验签 |
| bridge → daemon | `GET /federation/peers`（loopback HTTP） | `bridge.token` 0600 |
| bridge → daemon | `POST /federation/outbound`（loopback HTTP） | `bridge.token` 0600 |

#### 信任链

1. **链接时**：App 是用户代理（account proof + machine token）→ daemon 钉住对端公钥。
2. **握手时**：两台 daemon 互验签名，确认公钥持有。
3. **运行时**：每条消息由发送 daemon 签名、由接收 daemon 验签；正文 box 加密；
   relay 只搬运。
4. **会话内**：消息进入目标会话后仍是普通 user turn，目标 agent 的权限/审批系统是最终边界。

### 2.2 daemon 身份

不新建密钥文件，直接复用并扩展 machineKey 派生：

- **签名**：现有 relay identity（Ed25519，info `happy-relay-v1`），relay 已用同一把公钥。
- **加密**：新增
  `seed = HKDF-SHA256(machineKey, info="happy-bridge-v1", 32)` →
  Curve25519 box keypair（用与 `libsodiumPublicKeyFromSecretKey` 相同的 SHA-512 派生，
  CLI `api/encryption.ts:55-58`，App 用 `crypto_box_seed_keypair`）。
- 对外记录：`{ machineId, tag, signPublicKey, boxPublicKey, name }`。
  App 对两台机器各算一份并互相安装；daemon 不需要向 App 导出私钥或公钥。

### 2.3 链接（App 交互）

1. 用户在 Settings→Machines 或 machine detail 选 “Link another daemon”，选另一台机器。
2. App 为两台机器生成同一个 `linkId`，分别调用目标 daemon 的
   `POST /lan/federation/link`（经 App 现有的 channel 选择：LAN 直连或 relay）。
   请求带 machine token + account proof（与 spawn/control 同级）。离线机器给出明确错误，可重试。
3. 每台 daemon 收到的是**对方**的 identity + `linkId` + scope + `relayUrl`，写入 trust store：
   `{ peerTag, signPublicKey, boxPublicKey, machineId, relayUrl, scope: 'all-peers', linkedAt, linkId, state: 'pending' }`。
4. 两端安装后，daemon 向对端 `POST /lan/federation/hello`，用自己私钥签 challenge；
   对端验签成功才把 link 标成 `active`。App 展示 `pending / active / partial / error`。
5. 一端失败可重试或单端解链；两端解链用 `/lan/federation/unlink`，删除 trust 和远端 roster。

- 不要求新增 server API；App 用现成的 LAN/relay 鉴权路径，服务器不可达也能配对。
- 同一账户下的机器才能互链（App 只能拿到已配对机器的 machineKey）。
- 老账户若没有 `signPublicKey`，link 仍可用 machine token 完成；account proof 是增强，
  不是新的信任根。

### 2.4 Roster 联邦（会话互相可见）

- daemon 每 5s 通过 bridge 0600 control socket 读一次 `GET /peers`，剥掉 `pid`/`inboundUrl`/
  `threadId`，只发布 `{peerId, agent, directory?}`。
- 变化或每 30s 向每个 linked daemon 发 `POST /lan/federation/roster`（签名+加密）：
  `{ generatedAt, daemon: identity, peers: [...] }`。
- 接收端校验链接、签名、时间窗口，写入 remote roster（TTL 90s；过期即视为离线）。
- bridge 的 `list_peers` 合并：
  - 本机 peer：原样 `peerId = <sessionTag>`（不破坏现有模型调用）；
  - 远端 peer：`peerId = <daemonTag>:<sessionTag>`，并带 `machine`/`directory` 供模型辨认。
- `send_to_peer(to=...)` 只把 `peerId` 当不透明地址：没有 `:` 前缀就是本机，反之解析 daemonTag。
  **模型不需要知道对端在哪台机器。**
- App 侧：会话列表本来就跨机器合并；machine detail 额外显示“Linked daemons / N remote peers”
  与 link 状态即可。v1 不做 App 的消息镜像面板。

### 2.5 消息信封与投递

远端发送时 bridge 生成 `msgId`（现有 UUID），并在本地消息库记下
`route: { kind: 'remote', daemonTag, peerId }`。daemon 负责把它封装成：

```jsonc
{
  "v": 1,
  "kind": "message",
  "msgId": "...",
  "from": { "machineId": "...", "daemonTag": "...", "peerId": "...", "agent": "claude", "directory": "..." },
  "to":   { "daemonTag": "...", "peerId": "..." },
  "replyTo": "...",              // 可选
  "text": "...",
  "sentAt": 1234567890,
  "signature": "base64(Ed25519(canonical))",
  "box": "base64(ephemeralPub || nonce || ciphertext)"  // 明文只出现在 box 内
}
```

- 目标地址：`POST {relayUrl}/r/<to.daemonTag>/lan/federation/deliver`。
- 签名覆盖 `v/kind/msgId/from/to/replyTo/sentAt/box`；接收端用 `from.daemonTag` 对应的
  trust record 验签。relay 无法伪造、篡改或重放到另一台（nonce/时间窗 + msgId 去重）。
- 接收 daemon：验签 → 解 box → 检查 `to.daemonTag` 是自己 → 通过 bridge control socket
  `POST /federation/deliver` 交给 bridge。
- bridge：按 `msgId` 查库；已存在则返回既有状态（幂等）。不存在则建记录
  `fromPeerId = "<A.tag>:<tagA>"`，解析本地 target；目标不在线返回 `peer_offline`。
  投递仍走现有 `deliverTurn`，adapter 入队逻辑完全不变。
- 注入文本：本地消息保持原文；远端消息的 header 改为
  “another session on machine <name>, linked to this machine by your user”，
  仍然让模型用 `send_to_peer(reply_to=<msgId>)` 回复。**不声称对端在同一台机器。**

### 2.6 turn 事件与回复

- B 的 bridge 收到 adapter 的 `turn_started/completed/failed` 时，如果消息来自远端，
  除了更新本地记录，还要把事件经 daemon → relay → A 的 `/lan/federation/event` 发回。
  A 按 `msgId` 更新发起端记录（`running/turnCompletedAt`）。
- B 的模型回复：`send_to_peer(reply_to=origMsgId)` → B bridge 找到原消息，
  目标是 `orig.fromPeerId`（远端 A 的 qualified peer）→ 生成新 `msgId`、`replyTo=origMsgId`，
  走同一条远端投递。A 收到后：
  - 新建一条来自 B 的消息记录并投给 A 的本机会话；
  - 在 A 的消息库里把 `origMsgId` 标为 `replied`。
- 两端的 `markReplied` 语义保持不变，只是消息库多了一个远端方向。

### 2.7 离线、重试与幂等

- relay 目标 daemon 不在线：relay 返回 502。v1 直接给模型 `peer_offline`（与本地离线一致），
  不引入服务端队列；后续可在 daemon 加 TTL outbox。
- 发送失败后用同一个 `msgId` 重试；接收端按 `msgId` 持久去重，避免重复 turn。
- bridge 的 `/send` 仍在本地生成 `msgId`；对远端，先在本地落盘再发，进程重启后可以恢复重试。
- 状态机在现有基础上加一个 `sent`（已交给 relay/对端 daemon），其余不变。

---

### 2.8 端到端时序

```
链接
  App ──(machine token + account proof)──> daemon A : link(B identity, linkId)
  App ──(machine token + account proof)──> daemon B : link(A identity, linkId)
  daemon A ──signed hello──> relay ──> daemon B
  daemon B ──signed hello──> relay ──> daemon A
  App ──status──> A/B                        显示 active

Roster（每 5s 检查，变化或 30s 推送）
  bridge A ──GET /peers(control)──> daemon A
  daemon A ──signed+boxed roster──> relay ──> daemon B : /lan/federation/roster
  bridge B ──GET /federation/peers(loopback)──> daemon B
  bridge B 的 list_peers 合并本机 + 远端（TTL 90s）

发送（模型无感知）
  model A ──send_to_peer(to="Btag:tagB")──> bridge A
  bridge A ──POST /federation/outbound(async)──> daemon A
  daemon A ──signed+boxed envelope──> relay ──> daemon B : /lan/federation/deliver
  daemon B 验签/解密 ──POST /federation/deliver(control)──> bridge B
  bridge B 按 msgId 去重 ──> adapter B（普通 user turn）
  bridge B ──turn events──> daemon B ──signed event──> relay ──> daemon A ──> bridge A

回复
  model B ──send_to_peer(reply_to=msgId)──> bridge B
  bridge B 查本地记录 → 目标是远端 A → 同一条 outbound 路径
  daemon A → bridge A 建新消息 + 把原 msgId 标 replied → adapter A
```

### 2.9 失败归属

| 故障 | 谁发现 | 行为 |
|---|---|---|
| App 退出/离线 | 无 | 已建立的 link、roster、消息继续工作 |
| relay 不可达 | 发送 daemon | 返回 `relay_unreachable`；roster 到 TTL 后远端 peers 从 `list_peers` 消失；本机总线不受影响 |
| 目标 daemon 离线 | relay（502）→ 发送 daemon | `send_to_peer` 返回 `peer_offline`；本机记录 `failed` 或可重试 |
| 目标 daemon 在线、bridge 未运行 | 目标 daemon | `/federation/deliver` 返回 `bridge_offline`；源端 `failed` |
| 目标 session 不在 bridge | bridge B | `unknown_target/peer_offline`，源端 `failed` |
| bridge 重启 | daemon 下一轮轮询 | 重新读 peers；消息库和 msgId 去重仍在，重试不产生第二个 turn |
| daemon 重启 | daemon 自己 | trust/roster 从磁盘恢复；bridge 不受影响；重新 hello/roster |
| 解链 | 两台 daemon | 删除 trust，后续请求 403；各自 roster 立即失效 |
| machineKey 轮换/重装 | hello/签名失败 | link 变 `error`，App 提示重新链接 |

## 3. 代码改动点

| 层 | 文件 | 改动 |
|---|---|---|
| CLI 身份 | `daemon/relay/identity.ts`（或新 `federation/identity.ts`） | 派生 box keypair；导出 sign/box public |
| CLI 信任 | 新 `federation/trustStore.ts` | `~/.happy/federation/trust.json`，link/unlink、scope、TTL |
| CLI 协议 | 新 `federation/protocol.ts` | 信封 zod schema、canonical 签名、box 加解密、nonce/时间窗 |
| CLI daemon | `daemon/lanServer.ts` | `/lan/federation/{link,unlink,status,roster,deliver,event}`；peer 签名中间件；account proof 动作 |
| CLI daemon | `daemon/run.ts` | 启动 federation service；读取 bridge peers；relay 出站；把入站交给 bridge control |
| CLI bridge | `bridge/control.ts` / `server.ts` | control socket 新增 `POST /federation/deliver`、`GET /peers`（已有） |
| CLI bridge | `bridge/server.ts` | `/send` 远端分流；`/peers` 合并 remote roster；事件转发；msgId 持久去重；reply 路由 |
| CLI bridge | `bridge/sendToPeer.ts` | 接受 qualified peerId；放开 cursor/gemini；`list_peers` 返回 `machine` |
| CLI bridge | `bridge/protocol.ts` | 远端 header 文案；本地/远端来源区分 |
| CLI bridge | `bridge/types.ts`、`store.ts` | `route/originDaemon/targetDaemon` 字段；持久化 loader 放开所有 agent |
| App | `sync/lan/*` | 新增 federation status/link/unlink 请求；复用 machine token + account proof |
| App | `machine/[id].tsx`、`SettingsView.tsx` | “Linked daemons” 分组、选择机器、link/unlink、状态 |
| App | 新 dev 页（可选） | 两台 daemon 的 link/roster/最近消息诊断 |
| relay/server | 无 | relay 现有 `/r/<tag>/lan/...` 已足够；server 零改动 |

---

## 4. 安全与正确性

**必须先修的本地问题**

1. `/peers/register`：拒绝覆盖一个仍存活 pid 的 peerId；`inboundUrl` 必须是 loopback；
   注册时记录 uid/pid，bridge 只接受同用户进程。
2. `/send` 幂等键：允许调用方带 `msgId`，bridge 先查库；adapter 去重扩容或改为 bridge 层持久化。
3. `list_peers`/store 的 agent 白名单去掉，否则跨机 Cursor/Gemini 不可见。

**跨机信任**

- 链接是用户动作，App 通过 machine token + account proof 安装；daemon 不信任消息里的
  `fromPeerId`，只信任签名对应的 trust record。
- 请求签名覆盖方法、路径、body digest、时间戳、nonce；60s 窗口 + 一次性 nonce。
  现有 account proof 的 bodyDigest 为空（`lanServer.ts:1118,1129`）是个前车之鉴。
- box 加密让 relay 看不到消息正文；relay 只能看到 tag/peerId/时间等元数据。
- 解链立即删除 trust；远端后续请求 403。grant 可加 `expiresAt`，机器换 key 后需重新 link。
- 限流：每 peer tag 的 roster/deliver 速率、消息大小（现有 32KB）、roster peer 数上限；
  relay 是无鉴权入口，daemon 必须自己挡。
- 循环：不转发“来自远端”的消息到第三台；reply 深度/速率限制保留为后续项。
- prompt 注入：远端文本仍是不可信内容；header 不声称用户已授权，权限系统仍是边界。

**数据**

- 远端消息会在两台 daemon 的 `messages.jsonl` 各存一份明文；需要 TTL/裁剪（现有本地库也没有）。
- 目录路径会随 roster 分享到对端；v1 默认分享，后续可只发 basename 或按 link scope 关闭。

---

## 5. 测试计划

- **单元**：CLI/App 的 HKDF、Ed25519/box 公钥向量一致；信封 canonical 签名/验签；
  link trust 的安装/删除；qualified peerId 解析；msgId 去重；过期 roster 过滤。
- **集成（本机两 daemon + 本地 relay）**：link → roster 双向可见 → A 发 B → B 回复 →
  A 收到回复且原消息 `replied` → turn 事件回传；bridge/daemon 重启后 trust/roster/消息恢复；
  unlink 后 403；伪造签名/重放/过期 nonce 被拒。
- **E2E（两台真机）**：clawbox ↔ spark-21 通过公网 relay，两个真实 Claude/Codex 会话
  `list_peers` 看到对方、`send_to_peer` 往返、`reply_to` 关联；relay 断线时本地总线不退化。
- **回归**：单机 bridge 工具调用不变；App 会话列表/发送路径不变；server 零改动。

---

## 6. 实施顺序

1. **P0 本地总线加固**：注册防抢注、msgId 幂等、agent 白名单、store 字段/裁剪。
2. **P1 身份与链接**：box key 派生、trust store、`/lan/federation/link|unlink|status`、
   App machine detail 的 Linked daemons UI。
3. **P2 roster**：daemon 轮询 bridge peers、签名 roster 推送、bridge `list_peers` 合并、
   qualified peerId。
4. **P3 消息**：签名+加密信封、relay 投递、bridge 远端路由、事件回传、回复关联、状态 `sent`。
5. **P4 韧性**：重试/离线 outbox、TTL 裁剪、限流、per-session scope、诊断页。
6. **P5 真机 E2E**：两台主机 + 公网 relay；再决定是否开放 LAN 直连（同一 `/lan/federation`
   路径，只是换 base URL，不需要新协议）。✅ 2026-12-14 用户实测通过。

**建议 feature flag**：`HAPPY_BRIDGE_FEDERATION=1` 控制 daemon 的 federation service；
关闭时 bridge 完全保持单机行为。

---

## 7. 需要拍板的选择

1. **信任根**：复用 machineKey 派生的 relay/box identity（推荐，零新密钥），还是为每台 daemon
   新建独立 keypair（App 交换原始公钥，daemon 不依赖 machineKey）。
2. **可见范围**：链接后默认共享全部在线 bridge peers（推荐 v1），还是必须按会话勾选。
3. **加密**：签名 + box E2E（推荐），还是只签名、依赖 relay TLS。
4. **App 深度**：只做 link/status（推荐 v1），还是同时做远端 peer/消息面板。
5. **离线语义**：v1 直接 `peer_offline`（推荐），还是 daemon 侧 TTL outbox 排队重试。

---

## 8. 明确不做

- 不改 happy-server；不让 server 成为 bridge 消息中转或 mailbox。
- 不让 App 成为运行时消息路由器（App 离线时链路不应断）。
- 不把 bridge 做成 A2A：A2A 是另一套 inbox/注入语义，模型侧不一致。
- 不开放“任意 daemon 读取任意会话历史”；跨机只复用 bridge 的 turn 注入，不传输历史、
  不交出 session data key。
- 不做多跳/联邦路由（A→B→C）；每条消息最多一跳 relay。
