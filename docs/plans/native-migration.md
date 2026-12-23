# Native client migration — consolidated plan

> 2026-12-23 更新：并行落地了正式 macOS target `packages/happy-macos`（SwiftUI/AppKit host + Expo 55 / RN 0.83 / react-native-macos，共享 `happy-app/sources` + 适配层），与现有 Tauri 桌面并列为两个 macOS 目标；主 App 的 iOS/web/Tauri 仍留在 SDK 57 / RN 0.86。下面的 no-go 结论仍适用于用原生 UI 取代 iOS/Tauri 主客户端，详见 `packages/happy-macos/README.md`。

状态：**整合版（2026-12-18），当前决策仍为 no-go now / deferred**。本文把之前的四份调研与决策
合并为一份可执行的 plan：

- 原 `docs/archive/batch-d-native-migration.md`（go/no-go 决策）
- 原 `docs/archive/native-performance-migration.md`（性能评估、spike 与两轨 gate）
- 原 `docs/archive/native-channel-port.md`（通道层 native 移植设计）
- 原 `docs/archive/mac-distribution.md`（Mac 原生分发与 AppKit 路线）

原文归档在 `docs/archive/`，仅供追溯；本文为目标决策与执行入口。

## 1. 当前决策（no-go now）

**继续保持 RN（iOS/web）+ Tauri（Mac）作为产品客户端，暂不启动原生迁移。** 这是一次带明确
re-open trigger 的延期，不是永久放弃：

1. **尚未测到 RN 的产品级性能失败**。已知冷启动 jank 主要来自 cache/watermark/JS 批量更新，
   不是 list 渲染上限。
2. **原生迁移的大头不是 UI，而是我们的核心语义**：约 18k 行 app sync/state TS，加上 channel
   layer、local-first alias rows、daemon registrar/outbox、LAN/relay 路由、presence、activity
   rail、profiles/environment 等，上游 native 都没有。
3. **两套 native UI + RN 过渡期成本高**：iOS UIKit + Mac AppKit + RN/web 同时维护，feature
   drift 风险大；现有统一视觉移植正在缩小可见差距。
4. **Hybrid 不是捷径**：RN shell + native transcript island 只对聊天列表有意义，Mac 仍无法
   共用；native shell 嵌入 RN 则重新引入双运行时复杂度，不应作为第一步。

### Re-open triggers（满足任意一条再启动 native UI）

1. Track 1 后，真实设备上仍出现影响用户的 frame-budget 失败（streaming while scrolling、
   长历史 fling、流式中切会话），且有 frame 数据证据。
2. 出现 RN/Tauri 无法提供的 native-only 能力需求：Live Activities、Apple Pencil、后台音频/通话、
   AppKit 多窗口/菜单栏等，并有明确产品要求。
3. Channel core 已抽成可移植模块：纯 resolver + transport drivers + shared fixtures 已落地，
   native 移植变成有界工作而非重写 entangled call sites。
4. 有明确 owner 和多月预算做 iOS-first second client，且 RN 仍保留为 fallback。

## 2. 已做过的事实与 spike 结论

### 2.1 原生客户端技术可达

上游 `packages/happy-ios` 包含 UIKit iOS target 和独立 AppKit `HappyMac` target，共享
`HappyClientKit`（账号、加密、SQLite、sync、reducer、UI models）。之前 spike 已：

- 构建 voice-free 的 iOS chat harness 和完整 native dev app；
- 构建 Mac AppKit `HappyMac`（裁剪暂不用的 UI package）；
- 让 native dev app 连到隔离 server/account，列出我们的 CLI 创建的 session、打开为 online、
  显示 machine/path，并从 native composer 发消息到 CLI。

这证明 **server read/list/send 协议兼容**，但不证明我们的差异化能力能低成本加进去。

### 2.2 性能基线尚未证明必须 native

Track 0 自动化已建好（`performance-automation.md`）：

- web：`node scripts/dev-loop.mjs --perf`
- iOS：`node scripts/ios-sim-loop.mjs --perf`
- dev-only Frame Probe + Hermes profile；
- 首个 2000-message fixture 结果：2,000-message session 打开约 402–521 ms，热窗口 hydration
  9–173 ms；cold SQLite init 1287 ms；已知 jank 在 cache watermark/JS 更新路径，先做列表与
  render-path 优化比直接 native 更划算。

### 2.3 备选方案与两轨 gate

| 方案 | 含义 | 性能 | 成本/风险 |
| --- | --- | --- | --- |
| A. Native clients as base | 以 UIKit/AppKit + `HappyClientKit` 为产品，移植 channel/local-first/grouping/rail/profile | 最好 | 两套 UI、周期长、feature drift、Mac parity |
| B. Native islands inside RN | RN 壳替换 chat/session list/composer 为 native view | 对热列表有帮助，非完整 native 体验 | 两套实现、Mac 不适用、bridge 复杂度 |
| C. RN performance first | recycling list、virtualization、startup/cache、测量 | 未知，可能足够 | 成本最低，有上限 |
| D. WebView/native hybrid shell | native shell 嵌入 RN 或反向 | 混合 | 双运行时，最高复杂度，不先做 |

推荐路径（若重新启动）：

- **Track 0 / Track 1**：先把 RN baseline 量出来，换 `@shopify/flash-list` /
  `@legendapp/list`，审计 render path，再测量；
- **Track 2**：构建 `packages/happy-ios` spike，验证协议和首个差异化能力；
- **Decision gate**：若 RN 优化已消除主要差距，继续 RN；若 native 明显胜出且协议/能力可达，
  从 iOS-first 启动 Option A。不要先做 Mac AppKit parity。

## 3. Native channel layer 设计（关键路径）

关键路径是把 `sources/sync/channels` + `sources/sync/lan` 的模型移植到 Swift，而不是先重画 UI。

### 3.1 需要移植的模型

- 输入：server machines、LAN sightings、relay directory、per-machine LAN/relay endpoints、
  candidate health、per-machine socket 状态、account socket、channel priority、session identity
  (`id/sessionUid/serverSessionId/daemonTag/machine/path/worktree`)。
- 输出：`SessionReach`、`channelAvailability`、每个 operation（read/send/restart/identity/
  listSessions/archive/delete/spawn/stop/exec）的通道选择、ordered endpoints、socket target、
  选择原因。
- 规则：reachability 是 observation 不是 claim；不能承载某操作的 channel 不提供候选；
  port priority / pin / forced route 的优先级；refusal 是答案；read 不重建状态。

### 3.2 Native seams 与缺口

上游已有：

- `HTTPTransport`、`WebSocketConnector`、`AgentTransport`
- `AccountSession.Dependencies`（注入 transport/connector 给 `HappyAPI`、realtime、sync）
- `AgentConnections`（多 computer、每 computer 独立 transport/stream）

但 `HappyAPI` 绑定一个 account `serverURL`，`AccountSession` 只有一个 server Socket.IO
connection；我们的模型按 session/machine 路由且有每 machine LAN/relay socket，因此需要
`ChannelRouter` 以上层，而不是单 HTTP transport wrapper。

### 3.3 推荐模块与阶段

Swift module `HappyChannels`：

```text
ChannelKind        server | lan | relay
ChannelDriver      protocol (link, session, machine, capable, supports,
                   endpoints, hubTarget, socketTarget, accepts)
ChannelRouter      owns drivers, priority, candidate health; resolves
                   reach and per-operation endpoints
ChannelHTTPTransport  implements HTTPTransport; asks router for endpoint
ChannelSocketPool  holds per-machine LAN/relay sockets; feeds presence/live frames
```

Native store 还要补：`sessionUid`、`serverSessionId`、`daemonTag`、`localFirst`、LAN endpoints/
sightings、relay directory、candidate health（可只放内存）、channel priority setting。

移植顺序：

1. Pure resolver + fixtures（types/resolve/health/candidates，table-driven tests，无网络）
2. HTTP routing（`ChannelHTTPTransport`；通过 isolated server、LAN daemon、relay 验证 list/read/send）
3. Sockets（`ChannelSocketPool` for LAN/relay；account server Socket.IO 保留；live frames 进入 store/reducer）
4. Local-first aliases（uid/serverSessionId/localFirst、pending rows、adoption、registrar replay——最大 store 变更）
5. UI（activity rail、channel badges、project/host grouping、info pages 读取 resolver 输出）

Open decisions（来自原调研）：legacy channels vs 上游 AgentConnection；socket ownership；
server socket 保持 account 级；Mac App Store mDNS multicast entitlement。

## 4. Mac 原生与分发

- 长期目标：AppKit `HappyMac`，不是 Designed for iPad，也不是 Catalyst；与 iOS 共享
  `HappyClientKit`。
- 保底：在 AppKit parity 覆盖用户依赖的附件、rich markdown/diff、model/permission controls、
  files 之前，Tauri 继续作为 Mac 客户端。
- 分发选择在开始前拍板一个：
  - App Store + universal purchase：Mac App Store；需要处理 RevenueCat/StoreKit、sandbox 和
    multicast entitlement (`com.apple.developer.networking.multicast`)。
  - 直接下载：Developer ID + notarization，更新用 Sparkle 2（EdDSA appcast）或等价方案，
    订阅走 web/license。
- 不把“iOS app on Mac”当产品方向，只是 stopgap。

## 5. 若重新启动：仓库与迁移顺序

- 保留两个客户端在同一仓库：
  - `packages/happy-app`：现有 Expo/RN（web + fallback iOS/Mac）
  - `packages/happy-ios`：pin 上游版本，加入 iOS UIKit + Mac AppKit
  - `packages/happy-wire`：TS/Swift 共用 wire fixtures，防止客户端漂移
- 先做 shared client core（`HappyClientKit`）：channel/local-first/presence/wake/outbox 的 Swift
  实现与 protocol fixtures；iOS 和 Mac 共用，不要长两套 core。
- iOS-first 内部 beta，保留 RN fallback；Mac AppKit 在 iOS 内部稳定后做 parity；Web 继续 RN。
- 不要从 native shell 嵌入 RN 起步，不要并行先做 Mac UI。

## 6. 静态素材与验证记录

- native renders：`.dev-loop/artifacts/upstream-native/`（markdown/tools/live/long/home 等）
- Mac debug lane 与截图：见归档原文 `../archive/native-performance-migration.md` 的 Mac debug
  段（`HAPPY_MAC_SCREENSHOT`、ephemeral keychain、截图路径）
- 原始四份文档归档：
  - [`../archive/native-performance-migration.md`](../archive/native-performance-migration.md)
  - [`../archive/native-channel-port.md`](../archive/native-channel-port.md)
  - [`../archive/mac-distribution.md`](../archive/mac-distribution.md)
  - [`../archive/batch-d-native-migration.md`](../archive/batch-d-native-migration.md)

## 7. 当前下一步

当前不启动 native 实现；只有在 re-open trigger 满足后，按上面的 Track 0/1/2 gate 和
`HappyChannels` 五阶段顺序启动。当前 App 仍以 RN/Tauri 为主，视觉对拍见
`docs/plans/visual-reaudit.md`。
