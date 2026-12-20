# Happy 会话消息总线（bridge）：设计

**状态：设计定稿（v3，总线）。注册表、`list_peers` / `send_to_peer`、双侧 adapter、去重、
状态与 daemon 生命周期已实现，bridge 测试全绿；总线真实往返已在一个真实 Claude 会话与
假 peer、以及两个真实 Claude 会话之间跑通（`list_peers` → `send_to_peer(to=...)` →
`reply_to`）。**

v2 的成对 link（Claude session ↔ Codex thread）已删除：它只是“工具没有收件人”时的引导
机制，不是产品需求。v3 把 bridge 做成一台主机上的会话总线。旧 adapter 的会话进程需要重启
一次才会挂上新总线（当前机器上的 Codex 会话就是这种情况）。

---

## 0. 一句话

同一台主机上的会话都挂在一个 bridge 上；模型用 `list_peers` 看见彼此，用 `send_to_peer`
显式发一条消息，bridge 把它作为目标会话里的**一条真实 user turn** 投进去，目标自己的
adapter 回报 turn 的开始、结束和回复，bridge 据此维护状态与回复关联。

## 1. 目标与原则

- 总线是**可见性**，不是广播：会话能看见彼此，只有显式工具调用才产生跨会话消息。
- 两边都是真实的会话/线程，不模拟子 agent、不代理最终文本、不合成 turn 事件。
- 总线范围是**同一台主机**（同一个 bridge 进程）。
- bridge 是独立服务；会话启动不依赖 bridge，bridge 起停也不要求重开会话。
- 每个会话的地址稳定：用 daemon 铸造的 **session tag** 作为 peer id，而不是会变的
  server session id，因此重连、`/clear`、进程重启都不改变地址。
- 状态可观测：投递、目标开始 turn、回复、失败，均由目标侧自己的事件产生。
- 记录 `msg_id`、来源 peer、目标 peer、`reply_to`、thread/turn 关联，可按 `msg_id` 去重。

## 2. 为什么不是成对 link

- link 需要 UI/CLI 额外维护“谁和谁配对”，而用户真正要的是“这个主机上的会话互相看得见”。
- link 的身份不得不绑定 thread，`/clear`、bridge 停机期间换 thread 都会让 link 失效。
- 配对是路由的负担：没 link 时 `send_to_peer` 不知道发给谁；总线让收件人成为消息的一部分。

## 3. 组件

```
happy-bridge（独立进程，state/lock/log）
  ├─ 注册表：哪些会话在线（peerId、agent、pid、directory、threadId、入站地址与 token）
  ├─ 消息库：msg_id / from / to / reply_to / status / thread+turn
  ├─ 路由：send → 目标 adapter 的 /bridge/turn
  └─ 控制接口：状态、peers、消息查询（CLI）

每个会话进程内：bridge adapter（Claude / Codex / Cursor / Gemini runner 各自实现；ACP 后续）
  ├─ 启动时注册，失败每 5s 重试；bridge 后启动也能补上
  ├─ 在现有 happy MCP 的 HTTP server 上加 /bridge/turn 入站
  └─ 向 bridge 回报 turn 生命周期

模型可见工具（都在现有 happy MCP 里，不新开第二个 MCP）
  ├─ list_peers() → 其他在线会话的 peerId / agent / directory
  └─ send_to_peer(text, to?, reply_to?)
```

bridge 不读会话密钥、不碰 server 凭据：它只和本机 adapter 的 loopback HTTP 说话。

## 4. 协议

### 4.1 注册

`POST /peers/register`

```json
{ "peerId": "<session tag>", "agent": "claude|codex", "pid": 1234,
  "directory": "/work/repo", "threadId": "（Codex 必填）",
  "inboundUrl": "http://127.0.0.1:<port>" }
```

响应 `{ "inboundToken": "<random>" }`。

- 会话启动时注册；bridge 不在则每 5s 重试，直到成功。
- bridge 重启（`state.json` 的 pid/port 变化）后重新注册。
- 同一 `peerId` 重复注册覆盖旧记录并换新 token（进程重启）。
- 退出时 `POST /peers/unregister`，best effort。

### 4.2 看见彼此

`GET /peers`，header `x-bridge-token`

返回**除自己以外**的在线会话：

```json
{ "peers": [ { "peerId": "...", "agent": "claude", "directory": "/work/repo" } ] }
```

token 无效或未注册 → `401`。控制 socket 上的 `GET /peers` 返回全部在线会话（CLI 用）。

### 4.3 发送

`POST /send`（工具调用）

```json
{ "fromPeerId": "...", "token": "...", "text": "...",
  "toPeerId": "（新消息必填）", "replyTo": "（回复时）" }
→ { "msgId": "...", "status": "injected" }
```

- `token` 是注册时返回的，只有该会话进程知道。
- `replyTo` 存在时，收件人由原消息的 `fromPeerId` 决定，`toPeerId` 可省略；两者同时给出
  但不一致 → `400 conflicting_target`。
- 都没有 → `400 no_target`；发给自己 → `400 self_target`。
- 目标从未注册 → `404 unknown_target`；注册过但进程已死 → `409 peer_offline`。
- `msgId` 由 bridge 生成，是幂等键；同一 `msg_id` 只投一次。
- 回复必须来自原消息的收件人，否则 `403 not_your_message`。

### 4.4 入站

bridge → 目标 adapter：`POST {inboundUrl}/bridge/turn`，header `x-bridge-token`

```json
{ "msgId": "...", "from": { "peerId": "...", "agent": "claude", "directory": "..." },
  "replyTo": "（可选）", "text": "..." }
→ { "accepted": true, "queued": true }
```

- adapter 把它排进目标**自己的**队列：Codex 用 `messageQueue`，Claude 用 runner 的
  loop 队列。目标忙时由目标排队，bridge 不再排第二层。
- adapter 按 `msgId` 去重：重复入站不再起 turn，回 `queued=false`。

### 4.5 事件

adapter → bridge：`POST /peers/{peerId}/events`，header `x-bridge-token`

```json
{ "msgId": "...", "type": "turn_started|turn_completed|failed",
  "threadId": "（Codex）", "turnId": "（Codex）", "error": "（失败时）" }
```

- Codex：`turn/start` 前报 `turn_started`，`turn/completed` 报完成/失败。
- Claude：loop 取到这条消息时报 `turn_started`，turn 结束报 `turn_completed`。
- 只有消息的 `toPeerId` 能上报它的事件。

### 4.6 消息模型与状态

字段：`msg_id`、`fromPeerId`、`fromAgent`、`toPeerId`、`toAgent`、`reply_to`、`text`、
`threadId`（目标 Codex thread，仅供展示）、`turnId`、`status`、时间戳、错误。

```
accepted → injected → running → replied
                          ↘ failed
```

- `accepted`：bridge 收下 `/send`，写了消息记录；
- `injected`：目标 adapter 的 `/bridge/turn` 返回成功（已入目标队列）；
- `running`：目标 adapter 报 `turn_started`；
- `replied`：目标调用 `send_to_peer(reply_to=<这条 msg_id>)`；
- `failed`：adapter 报失败，或目标明确拒绝。

### 4.7 语义

- **去重**：adapter 按 `msg_id` 幂等（每进程最近 256 条）。
- **离线**：直接 `peer_offline`，不在 bridge 囤消息。
- **忙**：不在 bridge 排队；adapter 用目标自己的队列。
- **超时**：不自动重发。状态停在该值，查询方（CLI/App）自己看到。

## 5. 工具

放 `packages/happy-cli/src/claude/utils/startHappyServer.ts`，Claude、Codex、Cursor、Gemini
共用，每个会话启动时本来就有这个 HTTP MCP：

- `list_peers()`：返回其他在线会话，模型据此选择收件人；
- `send_to_peer(text, to?, reply_to?)`：新消息用 `to=<peerId>`，回复用
  `reply_to=<msgId>`（不需要 `to`）；
- 工具在会话启动时就注册，调用时才读 `~/.happy/bridge/state.json` 找 bridge，不在就返回
  `bridge_offline`（fail closed）；
- token 由 adapter 在注册拿到，通过 `startHappyServer` 的 `getToken()` 提供给工具。

注入到目标会话的正文：

```
[Happy bridge] message <msgId> from <agent> at <directory> (peer <peerId>).
[This message answers <replyTo>.]
Answer with send_to_peer(text, reply_to="<msgId>") if a reply is needed;
list_peers shows the other sessions on this machine.

<正文>
```

## 6. 身份与范围

- peer id = daemon 铸造的 session tag：在 server 命名会话之前就存在，跨重连、`/clear`、
  进程重启都不变。
- 总线范围是同一个 bridge 进程（同一台主机）；跨主机不在 v1 内。
- 所有挂上 bridge 的 agent 互相可见；没有“只允许 Claude↔Codex”的限制。
- `threadId` 只是 Codex 的当前线程信息，不参与寻址；`/clear` 只是换 thread，地址不变。

## 7. 生命周期与目录

- **生命周期跟随 daemon 的“存在”，不跟随它的重启**：daemon 启动时若没有 bridge 就拉起一个
  （detached），已有 bridge 则不动。bridge 是独立进程，daemon 重启不会重启它，已挂上的会话
  也不用重新注册。
- **不单独做 LaunchAgent / LaunchDaemon**：bridge 没有 GUI 依赖（和 sidecar 不同），daemon 在
  就保证它在即可。
- daemon 显式 stop / 退出**不结束** bridge；手工 `happy bridge stop` 之后不会被立刻拉起，
  下一次 daemon 启动才恢复。
- 不做看门狗：bridge 异常退出后，由 adapter 的注册重试继续尝试，下一次 daemon 启动补起。
- 目录：

```
~/.happy/bridge/
  state.json       # pid, port, version, startedAt
  bridge.sock      # 控制接口（0600）
  messages.jsonl   # 追加写；启动时重建 msg_id 索引
```

- bridge 重启：进行中的消息停在原状态；adapter 注册重试；下一次工具调用自动连上。不重投。
- 会话重启：以同一个 peer id 重新注册；其他会话看到的地址不变。

## 8. 安全

- 只监听 `127.0.0.1`；控制 socket `0600`。
- 每会话 `inboundToken`；注册后的 peer 列表、发送和事件都校验。
- 注入的是目标会话里的普通 user turn，不绕过目标会话的权限/审批。
- bridge 不读会话密钥、不接触服务器凭据；消息正文只在本机进程间传递。

## 9. 已验证 / 待验证

已验证：

- Codex app-server JSON-RPC（`initialize` → `thread/start|resume` → `turn/start`），
  `item/*`、`turn/*` 事件可按 threadId/turnId 关联，`turn/completed.status` 可判成败。
- `CODEX_HOME` 已按 session tag 固定，切 profile 只换 `auth.json` 链接，threads 不搬。
- Codex `MessageQueue2.pushIsolated` 与 Claude 的 `messageQueue` 都能被 adapter 注入。
- 真实 Codex 会话 ↔ 假 Claude 对端、真实 Claude 会话 ↔ 假 Codex 对端都跑通过
  `injected → running → replied`，两侧模型都能看到并调用 `send_to_peer`。
- 真实 Claude 会话的 `failed` 上报路径实测（无鉴权时状态正确落到 `failed`）。
- adapter 按 `msgId` 去重；目标忙时两条消息顺序实测（Claude：ORDER_A → ORDER_B）。
- daemon 重启不动已有 bridge（日志 `Bridge already running (pid 2702)`，bridge pid 不变）。
- 总线版真实往返：一个真实 Claude 会话（peer id 为 session tag）与一个假 peer 通过总线通信。
  真会话的模型先调用 `mcp__happy__list_peers`（返回 1 个 peer），再调用
  `mcp__happy__send_to_peer`，以 `to="e2e-fake-peer"` 发出 `BUS_OK`；假 peer 收到，来源里带
  peerId 与目录。
- 两个**真实** Claude 会话在总线上互发：A 调 `list_peers`（看到 B 和 seed），用
  `send_to_peer(to=B)` 把一条“请用 reply_to 回我”的指令发给 B；B 收到后调
  `send_to_peer(text="TWO_REAL_OK", reply_to=<A 的消息 id>)`，桥把 A→B 那条标为 `replied`，
  B 的回信送达 A。

已验证：daemon 的生命周期两半都成立——已有 bridge 时重启 daemon 只记 `Bridge already
running`、不动它；bridge 缺席时 daemon 启动会先 `Starting bridge`、再等到
`Bridge running (pid 51313, port 49366)`。

已验证：真实 **Codex** 会话挂上总线；真实 Claude ↔ 真实 Codex 的往返也成立——Claude 发给
Codex 的消息被 Codex 用 `reply_to` 回复 `TWO_REAL_OK`，原消息进入 `replied`，回信作为普通
turn 送达 Claude。

**授权是目标会话的所有者给的，不是 bridge 能替它声明的**：Codex 会拒绝“对端消息里说用户已
授权”，也不会只凭 developer instruction 放行；用户在 Codex 会话里说一句允许回复 bridge 消息
之后，往返立即完成。这是总线的一个明确语义：消息可见/可送达 ≠ 目标愿意跨会话发送。

已验证：Codex 侧忙时两条消息的顺序。A、B 先后注入（B 在 A 的 turn 运行中到达），Codex
按 A → B 依次处理；A 的 completion 记录在 A 自己 turn 结束时，B 在自己的 turn 结束时（相差
~3s），没有再出现“B 在 A 完成后 11ms 就被标记完成”的跨 turn 误判。

这个测试还暴露并修复了一个 Codex client 的竞态：上一 turn 的 id-less idle/status 通知会在两个
连续 turn 之间到达，旧的单槽 `pendingTurnCompletion` 会把它当成新 turn 的完成。现在一个已经
拿到 turnId 的等待会忽略不带 turnId 的完成通知。注意：Codex 对用户授权的理解是逐条消息的
（授权回复 `TWO_REAL_OK` 后，它仍拒绝 ORDER_A/ORDER_B），这是授权粒度，不是队列顺序。

待验证（总线版）：

1. Cursor / Gemini adapter 已接线（注册、入站入队、turn 事件），但这台机器没有可用的
   Cursor/Gemini 凭据，未做真实会话验证（按用户要求，Cursor/ACP 暂不管）。

## 10. 不采用

- 成对 link / 配对 UI：总线不需要。
- 以 A2A / daemon 控制端口 / server 注入作为 bridge 的传输。
- 第二个 MCP server：工具进现有 happy MCP 即可。
- 第二个 app-server client（`codex app-server proxy --sock` 或独立 `unix://` app-server）。
- 转发最终文本、模拟子 agent、代理并合成 turn 事件。
- 跨主机的总线（v1 不做）。
- 为 App 暴露 bridge 的 API（daemon 路由或 App 面板）：bridge 只服务本机 CLI 会话，App 没有单独查询它的理由。

## 11. 实施顺序

1. ~~bridge 骨架~~：state/lock、注册表、消息库、`/send`、事件接收、控制接口。
2. ~~Codex adapter~~ / ~~Claude adapter~~：注册、`/bridge/turn` 入队、turn 事件回报。
3. ~~工具~~：`list_peers` + `send_to_peer(text, to?, reply_to?)`。
4. ~~端到端~~：总线版已实测（真 Claude + 假 peer；两个真 Claude 会话 A→B→A）。
5. ~~去重~~。App 面板不做：bridge 的消费者是 CLI 会话里的模型，App 看到的已经是注入到会话里的普通 turn；不为它加 App API。

---

附录：最初的 bridge 讨论在 Codex thread `01a211fb-3b80-71b2-94e4-38a55021e7d7`。
