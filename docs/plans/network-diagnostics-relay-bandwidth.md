# 弱网诊断与 Relay 带宽治理计划

**状态**：观测与前台恢复已落地（2026-12-30）；`/lan/sessions` 版本增量已实现并部署到本机与 2 台可达远端（2026-12-31），其余 3 台远端与 App 冷启后的 relay 总量复测待完成；LAN socket 生命周期与 egress 指标仍待实施。

## 背景

移动端弱网（基站信号弱、连接长期停滞）时，App 的主通道 RelayHub 会卡在重连/心跳无应答状态且长时间不恢复，而其他 App 网络正常；同时没有 WiFi 时 App 仍会尝试 LAN 通道。后台唤醒已有 fresh reset，但前台没有同级恢复，且缺少端侧可观测性。

## 已落地（本次提交）

### 1. LAN 可用性门控

- 新增 `networkAvailability.ts`：移动端仅在 `WIFI` / `ETHERNET`（或 NWPathMonitor 的 `wifi` / `wired`）时允许 LAN；`CELLULAR` / `VPN` / `NONE` 等不尝试 LAN。
- `useLanScanner` 在无本地网络时不扫描、不重试，并随 store 变化启动/停止；`DaemonConnections` / driver 在 LAN 不可用时不再提供目标或 socket。
- NWPathMonitor 与 `expo-network` 双路更新；切蜂窝时先更新 LAN 可用性，再 reconcile socket。

### 2. 前台弱网 fresh reset

- **RelayHub（主通道）**：`maintainConnection()` 接入 Sync 的 10s 前台 watchdog。
  - 连接已死但无 `onclose`；
  - 心跳无应答：ping 后独立 25s timer（不再等 15s 轮询导致最晚 ~60s）；
  - 重连失败/退避过长/握手卡死：清退避、关旧 socket、fail 所有 stream 后重新拨号；
  - 15s fresh reset 冷却，避免风暴；
  - 与后台唤醒 `probeAfterResume({force:true})` 共用 `reconnectNow()`。
- **apiSocket（备份 Server 通道）**：保留 10s 前台 watchdog、silent probe、errored/stale loop fresh reset，作为备份通道维护。
- RelayHub 增加 `forceReconnectNow()`，Sync 暴露 `forceRelayReconnect()`。

### 3. 端侧网络诊断（Developer Tools → Network Diagnostics）

- 新页面 `/dev/network`，展示：
  - Device network：AppState、Expo network、NWPathMonitor path、Native transport、最近网络变化与 resume；
  - Server socket：连接、reconnect/backoff、probe、watchdog、fresh reset 计数；
  - Relay hub：连接、socket、heartbeat / timeout timer、watchdog、fresh reset、reconnect attempts；
  - LAN channel：本地网络资格、sighting、published endpoints、daemon sockets；
  - Actions：Probe server、Force fresh reset (server)、Force fresh reset (relay hub)、Copy diagnostics、Clear trace；
  - Event trace：内存 ring（200 条）+ 最近 120 条展示，覆盖 app-state / network-state / native-path / lan-network / network-change / socket-* / relay-hub。
- `networkDiagnostics.ts` 提供事件记录/订阅；RelayHub 日志包装后也写入 trace。

### 4. NSURLSession / Native transport 验证

- 启动时 `iosNativeNetworkBootstrap` 先于 sync / socket.io 读取 MMKV 设置并调用 native `configure`；开发构建增加启动日志 `[ios-native-network] setting=... applied=...`。
- `applied=true` 时：
  - RelayHub / Server socket.io / LAN daemon WebSocket → `URLSessionWebSocketTask`；
  - HTTP 读取（`/lan/*`、`/machines` 等）→ RN `NSURLSession` + 自定义配置（`waitsForConnectivity`、60s request / 300s resource、每 host 6 连接）；
  - Metro 的 `/hot`、`/message` 保持 RN 原生 WebSocket。
- 模拟器重启实测：`setting=true applied=true`；重启后仅 1 条到 relay 443 的 established 连接，无大量 `CLOSE_WAIT` 残留。
- Network Diagnostics 新增 Native transport 行：`applied / configured / enabled / URLSession task sockets`。

## 现场诊断结果（2026-12-30，relay VPS `47.80.241.214`）

- 瞬时带宽约 0.37 Mbps in / 0.40 Mbps out；今日平均约 1.9 Mbps in / 1.5 Mbps out；relay 本身未被带宽打满。
- **`/lan/sessions` 是最大应用层流量**：今日 `/lan` 响应约 4.27 GB，其中 `/lan/sessions` 约 4.25 GB（约 9,700 次读取，单次 117 KB–747 KB，峰值曾到 1.76 MB）；六台机器各 1,200–1,800 次/日。
- **Egress 代理**：今日约 2.62 GB / 42,762 连接；主要去向是 chatgpt.com、storage.googleapis.com、api.anthropic.com。`54ac3471` 有 2,447 次 `ETIMEDOUT`。
- 当前 443 established socket 约 91 条；本机 debug HappyMac 存在约 31 条到 LAN daemon `55673` 的 TCP（多个本机地址、含 `CLOSE_WAIT`），release 为 5 条；本地 LAN 连接生命周期有残留嫌疑。

## `/lan/sessions` 版本增量与流量复测（2026-12-31）

- **实现**：CLI `4d30be63a` / App `f5fd49ab7`。`GET /lan/sessions` 保持全量并返回 `knownVersions: true`；新 App 发现能力后发 `POST /lan/sessions`，请求体 `{ known: { <alias>: { metadataVersion?, agentStateVersion? } } }`，响应保留完整 session row 列表（liveness/phase/revision/tombstones），但按 alias 与独立版本号省略未变化的 `metadata`/`agentState`。旧 App 仍走 GET 全量；旧 daemon 不支持时 App 继续 GET。App 上报全部已知 session 版本（含 imported rows）。
- **部署**：本地 daemon `0.14.0-4d30be63`（pid `39950`）；临时连接 CorpLink VPN 后升级 `10.158.0.8`（zw10g0525 / 1bb8fe62 / tag `cf727d16`，pid `3018085`）与 `10.158.0.91`（zw10g1068 / 216cbed4 / tag `aebd2eea`，pid `190955`），远端 source 已 pull 到 `4d30be63`；结束时 VPN 已恢复 disconnected。其余三台远端 `4cca6851`（192.168.5.87）、`15ccd27e`（192.168.6.21）、`21464b11`（192.168.10.249）当前无路由/SSH 通道，未部署（21464b11 的 LAN API 可从 10.158.0.8 访问，但 SSH 22 关闭）。
- **实测单次响应**：本机 direct/relay `115,270B → 6,158B`（-94.7%）；`cf727d16` direct `175,038B → 23,502B`（-86.6%）、relay `185,606B → 23,594B`（-87.3%）；`aebd2eea` direct/relay `1,774,206B → 85,504B`（-95.2%）。relay journal 在最新部署后已见 `6fe78192 POST 6158B`、`cf727d16 POST 23524B`。
- **基线/当前速率**：12-30 全天 `/lan/sessions` 13,860 次 / 6.12GB（12-29 为 11,526 次 / 4.90GB；计划原基线 12-30 20:53 约 9,700 次 / 4.25GB）；部署前最近窗口约 10.8–11.1 次/分钟、4.8–5.4MB/分钟。
- **待办**：冷启 Mac/iOS dev App（`sync`/client 单例需冷启）后复测 relay 实际总量；其余三台远端待可达后部署；App 改动尚未合并 `happy-cursor-ios`。
- **验证**：CLI typecheck + `lanSnapshot.test.ts`/`lanServer.test.ts` 135 passed（1 skipped），build 通过；App typecheck + 全量 174 files / 1737 tests passed（57 skipped）。

## 后续计划

### P0：削减 `/lan/sessions` 重复全量拉取

**状态（2026-12-31）**：版本增量协议已完成并部署到本机 + 2 台可达远端，实测单次响应下降 86.6%–95.2%；剩余三台远端部署与 App 冷启后的 relay 总量复测待完成（详见上节）。原计划项：

- 定位触发方与频率（每台机器 30–60 秒一次、单次数百 KB），区分 App roster 刷新、resume/reconnect、watchdog 等来源。
- 评估：
  - 条件请求（ETag / version）或增量 roster delta；
  - 只传目录层必要字段，避免每次传输完整 metadata/agentState；
  - 合并并发请求、去重同一 machine 的重复读取；
  - 明确失败/重连时的退避，避免弱网下放大流量。
- 验收：单机 `/lan/sessions` 日流量显著下降；弱网下首屏/恢复不回归。

### P1：Egress 错误与路由

- 排查 `54ac3471` 的 2,447 次 `ETIMEDOUT`（目标/路由/网络时机）。
- 给 egress 增加聚合指标（按 tag / target / route / 错误类型），避免只靠 journal 统计。

### P1：LAN socket 生命周期清理

- 排查 debug HappyMac 多条连到 `55673` 的 socket：是否按 session/socket 各自新建、旧地址切换后未关闭、CLOSE_WAIT 未回收。
- 目标：每 machine/route 复用单 socket，route 失效时主动关闭并清理；记录 live/closing 计数。

### P2：诊断与回收闭环

- 将 RelayHub / Server 的 fresh reset、带宽计数（可选）与 channel 选择结果关联展示；确认弱网恢复不再依赖后台唤醒。
- 真机验收：弱网下 RelayHub 恢复、无 WiFi 不尝试 LAN、Native transport 行显示 applied 且 task sockets 正常；必要时补充设备端手动重置与复制诊断流程。
