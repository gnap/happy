# Happy Harness Agent API / 执行 / 渲染 Parity 计划

**状态（2026-12-31）：Phase 0–5 在当前 AgentWire / Agent API 契约内完成并已收口，最新本机 CLI `0.14.0-4d30be63`（commit `4d30be63a`，本地 launchd daemon pid `39950`）已部署；可经当前 VPN 访问的远端 daemon（1bb8fe62 / 216cbed4，10.158.0.8 / .91）已升级到 `0.14.0-4d30be63`，其余活跃远端（4cca6851 / 15ccd27e / 21464b11）仍为旧构建；生产 relay 已运行 `0bd4353ed`；同期修复 ClaudeSession 在完整 assistant 工具调用缺少 stream_event 时与 MCP tool bridge 的死锁（见 §8 末条）。真实 Happy Harness 会话与本地 dev app 已复验 Agent API、后台进程、退出通知及 cmy85 消息加载。此前完成 Claude / Claude Agent SDK 扩展 C1–C4（provider 0.65、用量/限流、真实 claude-code SDK 对齐、Claude settings env 与子 Agent contextWindow；官方模型档位/目录暂缓）、profileId-first 跨 spawn/restart/message 解析，并修复 Happy Harness 本地发送失败无 UI 反馈（App `cb0935579`）、steering 位置/模型窗口/重启 profile/socket 重连/macOS 渲染等真实会话问题。此前已完成真实会话 4ae7f640 的模型显示/重复消息/过期行修复及 macOS 整条消息鼠标选择。已完成范围包括 rich output、streaming、runtime web/skills/media/Gen UI、MCP、goals/todos、artifact create、slash commands、Happy Harness 专用 ToolWords/ToolDetail/ToolFullPresentation 渲染与视觉/无障碍收尾；P1/P2 复核补齐 fold/group 结果例外、Agent API 历史分页、文件引用行/列跳转、附件加载/失败/重试状态、文件 diff 高亮/折叠/新文件列表、Gen UI 消息动作边界与纯待答问题会话展示；skills slash 目录、`read_skill` tool_call_request 预加载与 Composer 选择/发送闭环；官方 `/v0/config` 模型目录与 `PATCH /v0/config` 可配置子集、`POST /v0/agents/:id/compact` 完整响应、剩余 Agent 级 daemon 路由、后台 process registry、Claude/legacy Bash `run_in_background`、`TaskOutput`/`TaskStop`、`bash_output`/`kill_bash`、combined output 与隐藏退出自动通知；并修复 Agent API loading 超时回退与 main-thread / sidechain-only history 翻页回退。真实会话验证发现的 stale-row Agent API 别名 / 缓存与刷新性能 / 子 Agent 实际模型与降级色标 / macOS 右栏 Activity 高度问题已修复并合并。App 侧进一步完成 Agent API 首载 `limit=5` + 并行 bootstrap、Happy Harness 首载 legacy history defer、relay roster 在线 route 裁剪与 SQLite 诊断移出 init readiness，并同步远端 `91667e31f`（后台子 Agent 启动状态区分）；`wip/device-debug-cache` 与 `happy-cursor-ios` 已推送同步；随后继续完成冷启动启动期全量会话刷新延后、relay directory 重复推送去重、stale relay stream 裁剪、LAN/relay roster 并发与 relay directory 首帧 roster 快路径（App `82a253fd1`、`8041b739d`）；relay token 握手已移出首轮 roster 展示关键路径，直连 roster 的 revision/tombstone 确认延后到启动稳定后（15s）执行，逐机 relay socket 延后到 10s 启动窗口结束后打开。此后完成 LAN 不可达 published 地址探测收敛（`0ee8fd80d`）、Antigravity profile 复制 OAuth 链接（`7bb8faeb7`）与 daemon roster 稀疏 metadata 缺 path 崩溃修复（`1679684b7`）；`wip/device-debug-cache` 与 `happy-cursor-ios`（`d748ad806`）已合并推送。随后完成 iOS relay/网络层恢复（`d760d8c5c`，合并到 `happy-cursor-ios` `e93b921f1`）：RelayHub resume/网络移动强制重建与 accept timeout、DaemonConnections `reconnectAllNow`、native `NWPathMonitor` `onPathChange` 与路径快照移动检测、iOS native WebSocket 断连兜底、重建期 LAN 图标保持 connecting；HappyMac Debug 与 iOS 模拟器已验证。随后完成弱网恢复与网络诊断（`0ec0c942e`）、deferred snapshot 协商与 directory 去噪部署复测：本地 CLI `0.14.0-7af1c148` 已部署；19.8s 冷启动 trace 仅 1 次 `/machines` GET（38.4KB）且 0 次 dir nudge，逐机 deferred snapshot 已生效，剩余 `54ac3471` 仍收到约 182KB 全量 snapshot（疑似共享 tag / 非 CLI daemon `2026.11.9`）。2026-12-31 完成 `/lan/sessions` 版本增量（CLI `4d30be63a` / App `f5fd49ab7`）：本机与两台可达远端已部署，relay 实测单次响应由 115KB–1.77MB 降至 6–85KB（86.6%–95.2% 降幅）；其余三台远端待可达后部署，运行中的 App 需冷启后复测实际 relay 总量。当前剩余项、阻塞项与暂缓项见下方盘点。**

## 暂缓与明确不做（2026-12-28 用户指示）

- **Claude 模型档位 / 官方模型目录补充暂缓（2026-12-29 用户指示）**：C1–C4 的 Claude / Claude Agent SDK 扩展已按确认范围完成；官方 Claude 的 Fable/Opus/Sonnet/Haiku 档位、1M context/efforts 目录与 profile 契约调整暂不改动。
- **Gen UI 拆至独立计划（2026-12-30 用户指示）**：Gen UI（含 direct-chat 内嵌、artifact Gen UI，以及 `secret` / `cluster_secret` / `plugin` 等 action 与宿主表单）不再放在本 Happy Harness Agent API parity 计划内管理，见 `docs/plans/gen-ui.md`。该计划先评估效果价值、对现有应用架构的冲击以及相互之间的耦合关系，评估前不在本计划盘点范围内；当前已完成 v1 的 direct-chat 边界保持不变（只允许 `message` / `copy` / plain https `open`，其余动作继续禁用）。
- **Happy Cloud 强绑定特性暂缓（2026-12-29 用户指示）**：artifact update 及依赖 Happy Cloud/上游契约/账户密钥的扩展先不做；本轮先推进不依赖 Happy Cloud 的本地/自托管能力。

## 剩余计划与收口盘点（2026-12-31 更新）

**当前部署基线**：
- **App**：`wip/device-debug-cache` `f5fd49ab7` / `happy-cursor-ios` `9e597180c`；release 已包含 ShimmerText Unistyles 修复（`58abbf110`）、iOS AbortError/慢请求修复（`1b8e656be`）与 preview build 131，尚未合并 `f5fd49ab7`（`/lan/sessions` 版本增量 App 侧）。WIP 包含 Agent API 冷启动初页 `limit=5` + 并行 bootstrap、Happy Harness 首载 legacy history defer、relay roster 在线 route 裁剪与 late-LAN 竞争、SQLite 诊断移出 init readiness、首启 delta session list、启动全量刷新延后至 60s、relay directory 去重、stale relay stream 裁剪、LAN/relay roster 并发、relay directory 首帧 roster 快路径、启动期直连 relay roster 确认延后与逐机 relay socket 启动期延后、`91667e31f` 后台子 Agent 启动状态区分、`0ee8fd80d` LAN 不可达探测收敛、`7bb8faeb7` Antigravity OAuth 链接复制、`1679684b7` 稀疏 metadata 缺 path 崩溃修复、`d760d8c5c` relay/网络层恢复、`047b30fcd` deferred snapshot 协商、`0ec0c942e` 弱网恢复与网络诊断，以及 TestFlight build counter 10。
- **CLI / daemon**：本地 `happy-coder` checkout 在 `feature/cursor-agent` `4d30be63a` 并部署：本机 launchd daemon 为 `0.14.0-4d30be63`（pid `39950`），`/lan/ping` ok v1；经临时 CorpLink VPN 升级 `10.158.0.8`（zw10g0525 / 1bb8fe62 / tag cf727d16）与 `10.158.0.91`（zw10g1068 / 216cbed4 / tag aebd2eea）daemon 到 `0.14.0-4d30be63`（pid `3018085` / `190955`），远端 source 已 pull 到 `4d30be63`；其余活跃远端（4cca6851 / 15ccd27e / 21464b11）当前无 VPN/SSH 路由，仍为旧构建（App 最近上报 `0.14.0-48938d6e`）。生产 relay 远端 `relay.ts` 与 `0bd4353ed` 哈希一致并已运行。此前记录的 `0.14.0-7af1c148` / pid `69834`、`0.14.0-6b8da666` / pid `74325`、`0.14.0-304d72c5` / pid `3280249` 为旧基线。

以下保留本轮 Happy Harness parity 的收口盘点；已完成项作为验收记录。当前真正剩余项、阻塞项与暂缓项见下表。

### 当前真正剩余

| 项 | 状态 | 下一步 |
|---|---|---|
| image before/after diff | 阻塞于契约 | 官方 `@slopus/happy-agent-client@0.0.188` 的 `ToolPresentation` / fixtures 仍无 image comparison 类型；契约补充后再接渲染。 |
| artifact update | 阻塞于密钥/服务端契约 | 官方 `/v0/artifacts` 版本目录已定义，但本地 daemon/happy-server 只有 legacy `/v1/artifacts`，`dataEncryptionKey` 在 create 时固定，CLI 无 account 私钥无法重加密；Happy Cloud 强绑定特性按用户指示暂缓。 |
| Claude 模型档位 / 官方模型目录补充 | 暂缓 | C1–C4 已完成；官方 Claude 档位、1M context/efforts 目录与 profile 契约调整暂不改动。 |
| Desktop Task/Team 协作模型 | 范围外 | 不属于本轮 Happy Harness Agent API parity。 |
| 非 Happy Harness legacy harness 迁移 | 范围外 | 保持 legacy session protocol / reducer / renderer，不调用新 Agent API。 |
| `/lan/sessions` 版本增量与 relay 带宽 | 部分完成（本机 + 2 台可达远端已部署；App 冷启复测待做） | CLI `4d30be63a` / App `f5fd49ab7`：GET `/lan/sessions` 返回 `knownVersions: true`，App 后续 POST `{ known }` 返回完整 session row 列表并省略版本未变化的 metadata/agentState；旧 daemon 仍走 GET 全量。部署：本机 `0.14.0-4d30be63` pid `39950`；远端 `10.158.0.8`（zw10g0525 / 1bb8fe62 / cf727d16）pid `3018085`；远端 `10.158.0.91`（zw10g1068 / 216cbed4 / aebd2eea）pid `190955`。实测：本机 GET `115,270B` → POST `6,158B`（-94.7%）；cf727d16 relay `185,606B` → `23,594B`（-87.3%，direct `175,038B` → `23,502B`）；aebd2eea direct/relay `1,774,206B` → `85,504B`（-95.2%）。relay 日志在最新部署后已见 `6fe78192` `POST 6158B`、`cf727d16` `POST 23524B`。基线参考：12-30 全天 `/lan/sessions` 13,860 次 / 6.12GB（12-29 为 11,526 次 / 4.90GB）；当前复测约 10.8–11.1 次/分钟、4.8–5.4MB/分钟。下一步：冷启 Mac/iOS dev App 后复测实际 relay 总量；其余三台远端 `4cca6851`（192.168.5.87）、`15ccd27e`（192.168.6.21）、`21464b11`（192.168.10.249）待路由/SSH 可达后部署；App `f5fd49ab7` 尚未合并 `happy-cursor-ios`。 |
| 冷启动剩余观测：relay directory 重复 GET / 逐机 socket snapshot | 已复测（剩余 `54ac3471` 全量 snapshot 待排查） | LAN 不可达 published 地址探测已在 App `0ee8fd80d` 收敛。**实现并部署复测**：CLI `directoryRows` 不发布 volatile `observedAt`，relay `directorySession` 忽略旧 daemon `observedAt`（relay `0bd4353ed` 已部署）；LAN socket `?snapshot=deferred` + `{event:'snapshot', known}` 协商由 App `047b30fcd` 与 CLI `aba32eced` 双向兼容。本地 CLI 部署 `0.14.0-7af1c148`；远端活跃 CLI daemon 已是 `0.14.0-d0384f30`（含 snapshot/directory 优化）；19.8s 冷启动 trace：0 次 `dir` nudge、仅 1 次 `/machines` GET（38.4KB），逐机 deferred snapshot 生效（本地 LAN ~54.6KB initial，各远端 route 0.8–32.7KB）；剩余 `54ac3471` 收到约 182KB 全量 snapshot（known keys 仅 7，疑似共享 tag / 非 CLI daemon `2026.11.9`），下一步单独排查。 |

### 已完成验收记录

| 项 | 状态 | 说明 / 下一步 |
|---|---|---|
| iOS relay 后台恢复与网络切换 | 已完成（Debug HappyMac + iOS 模拟器验证） | App `d760d8c5c`（合并 `happy-cursor-ios` `e93b921f1`）：RelayHub 恢复/网络移动时本地强制重建 socket、重连重置 backoff、open 后未收到 `ok` 的 10s accept timeout；DaemonConnections `reconnectAllNow` 重建 live 连接、取消 retry backoff、丢弃旧网络 in-flight open 且不误伤地址健康；native iOS `NWPathMonitor` 发 `onPathChange`，JS 恢复时比较路径快照（蜂窝 `0.0.0.0` 也能识别）；iOS native WebSocket send 发现 task 消失即本地 close，close 事件丢失 1s 兜底；网络事件按状态去重避免吞掉 lost→regained；LAN socket 重建中显示 connecting。验证：HappyMac Debug 模拟 switched、forced resume、lost→regained 后 6 条 relay + 5 条 LAN 恢复，活跃会话 `lan=23/relay=8/server=2` 不变；iOS 模拟器重建并开启 native bridge，验证 forced resume、路径 handler、真实后台→前台恢复且无新崩溃，typecheck 与全量 App 测试通过。 |
| 远端 daemon 升级 / `main_thread` 服务端过滤验证 | 已完成（已部署验证） | clawbox-05（`4cca6851`）已从 `0.14.0-20ca2292` 升级到 `0.14.0-304d72c5` 并重启 daemon；daemon 日志已出现 `/lan/sessions/.../history?main_thread=1` 的 `mainThread=1` 请求并返回主线程历史；原卡死会话 `4ae7f640-...` 已重启为 generation 3（pid `3289274`，`owed` 清空，旧 pid `2702525` 退出，新进程加载 `0.14.0-304d72c5`）。App 侧超时回退 + server fallback 继续生效。 |
| Happy Harness 首载 / relay token / SQLite 启动性能收口 | 已完成 | Agent API 冷启动初页 `50→5` runs 且 bootstrap 与 messages 并行；Happy Harness 首载 legacy history 在 Agent API 未 settle 前 defer（60s cache 上限，unsupported/unavailable 立即 release）；启动 roster 只向在线/上次在线 relay route 发 challenge 并按 baseUrl 去重；SQLite 诊断/PASSIVE checkpoint 与迁移移出 init readiness。验证：App typecheck、`sources/sync` 106 files / 1061 tests passed；App commits `02dc7bd4f`、`702bcab6b`、`23c7d7fae`、`55bc2069f`，已合并至 `happy-cursor-ios` `d94f2e7b5`。 |
| LAN 不可达 published 探测收敛 | 已完成（Debug 真机复验） | App `0ee8fd80d`：published LAN 地址降级后不再作为 socket target；server 判离线的机器跳过 published LAN socket，active/mDNS/visible/outbox 仍可触发；机器 active 或新 mDNS sighting 会 rearm 候选；open 期间目标已删除/换址时忽略失败。Debug HappyMac 5 台 relay 机器冷启动：4 台可达 LAN 仍在 2.27s live、5 台 relay 在 11.8s live；4 台离线 old published 地址不再探测，`4015c7ef` 降级后停止重试；`sources/sync` 1070 tests passed（`daemonConnections` 3ms 用例单独重跑通过）。 |
| Dev-loop 缓存 fixture 行缺失，全量 Web 套件未收口 | 已完成（验证环境） | 重新执行 dev-loop 播种后 cache fixture 行正常出现；修复 checkout tab 长按后首次点击被吞（`onPressIn` 清除旧 long-press guard）、profile agent 菜单测试锚点对齐 `ContextActionMenu`（`profile-choice-menu-agy`）并让 web Metro 固定 IPv4 localhost；全量 Web 套件 108 passed / 16 skipped，App typecheck 通过。 |
| 真实 App 内 skills slash UI 验收 | 已完成（隔离真实会话） | dev-loop 现为隔离账户派生 dataKey CLI 凭证（`.dev-loop/cli-data/access.key`），LAN Agent API 可用；Playwright 真实 `happy-agent` 会话验收通过：`/` 面板显示 `dev-loop`（skill）、选择插入 `/dev-loop `、发送后 Agent API 收到 `tool_call_request(read_skill)` 并执行 `read_skill` 返回 `Skill: dev-loop`、mock 回复 `MOCK_REPLY_OK` 与折叠工具区 `View traces` 正常展示（截图 `.dev-loop/artifacts/happy-harness-slash-real-{palette,inserted,read}.png`）。 |
| 全量 iOS Maestro Happy Harness 回归 | 已完成（验证环境） | 在干净 dev-loop 数据库 + 新 account 上跑完 `happy-harness-{transcript,presentations,question,permission,subagent,paging,tool-detail}.yml`、`slash-commands-fixture.yml`、`profile-antigravity.yml`，全部通过；截图已复制到 `.dev-loop/artifacts/ios-*`。 |
| 官方 `POST /v0/agents/:id/slash-commands/:name` 直达路由 | 已完成 | daemon LAN 新增官方直达路由（URL-encoded name，202 + cursor 响应，absent/invalid/conflict 状态映射），session 进程 `HappyHarnessAgentApi` 按目录校验命令与 arguments/mode，`compaction` 走 compactor，skill 走 `read_skill` + 用户请求，`goal` 走本地命令；relay 通用 HTTP 转发已覆盖并有契约测试。 |
| 真实会话模型可见性（主会话与子 Agent 实际模型 + 降级颜色） | 已完成（已部署复验） | provider patch 从 Anthropic/Claude SDK/Chat Completions/Responses/Claude Code ACP 透传实际模型；CLI `startModel` 与 `model` 分离，`updateSubagentById({model})` 同步 agentState/log metadata/Agent API，主会话 turn-end usage 写 `model/model_key`，`create_agent` 结果返回实际模型；App 所有子 Agent 展示面统一 actual-first，alias（`opus` ↔ `claude-opus-4-8`）不标色、真实降级（`claude-opus-5-5` → `claude-opus-4-8`）用 warning 色 + Fallback；CLI `bc74e30f8`、App `a12eaa5ae`。当前本地 daemon/真实会话已部署 `0.14.0-324d9172` 并复验 `deepseek-flash`。 |
| macOS 右栏 Activity sidebar 底部被裁切 | 已完成 | 根因 `SessionInspector` 的 `flexBasis: width` 在 macOS 右栏外层卡片默认 column 容器中被当作高度 302pt，底部露出卡片背景、看起来像遮罩；外层卡片改 `flexDirection: row` 后列表铺满并可滚到卡片底部（App `901d1a94f`）；App typecheck 通过。 |
| Web 全量 dev-loop 套件的 diff 行高断言波动 | 已完成 | 非 wrap 模式下 `DiffText`/`DiffView` 的代码行显式锁定 `DIFF_LINE_HEIGHT`（20），避免浏览器字体度量把单行取整为 21px；inspector/diff 相关定向用例重复 3 轮通过，全量 Web 套件 109 passed / 17 skipped，App typecheck 通过。 |
| Happy Harness Compact / 自动 Compact / 上下文窗口 | 已完成（已部署复验） | `modelContext` 解析 `[1m]`/env/目录/75% fallback；metadata、turn-end usage、Agent API context 发布 1M 窗口；App 走 `/slash-commands/compact` 直达路由、回显 running/completed compaction row 并消除重复 pending 气泡；真实会话部署验证回复 `COMPACT_DEPLOY_OK`、usage/context 均为 `1000000`。 |
| 官方 `GET/PATCH /v0/config` 模型目录与可配置子集 | 已完成（已部署复验） | daemon LAN `GET /v0/config` 从 live happy-agent runtime 生成官方 `DaemonConfig`（`defaults`、`models` 的 `contextWindow`/`autoCompactWindow`、`providers.happy`），缓存回退；`selectHappyModelCode` 支持 concrete ID 与 `[1m]` 拼写。`PATCH /v0/config` 由 `HappyHarnessConfigPatchStore` 校验并合并可配置子集：`defaults`（校验 modelId/providerId/permissionMode）、`settings`、`theme`、`permissions`、`workspace`、`features`、`network`、`node.name`、已发布 provider 的 `enabled`；`api`/`mobileConnector`/`p2p`/`voice` 返回 409，未知/类型错误返回 400；成功响应返回最新 `{config}` 并发出 `config.updated` 事件。覆盖在进程内跨 profile runtime 重建保留。provider 登录/onboarding/instructions/cloud 配置仍不在本地 CLI 范围。 |
| 官方 `POST /v0/agents/:id/compact` 完整响应 | 已完成（已部署复验） | session 进程在 `beforeCompaction` 发出 running row 后聚合真实 run/message 快照，`compact` op 返回官方 `AgentCompactResponse`（`agent`、`run`、`message`、`profiles`、`slashCommands`），daemon 追加事件 `cursor`；响应与 SSE 使用同一 message id / run id。slash-command compaction 仍走非等待 202 启动路径；direct compact 等待到启动（5 分钟超时映射 504），并复用进行中的快照。 |
| 官方 daemon 剩余 Agent 级路由（read/archive/unarchive/reorder/subtask-reorder/activity/processes/usage/getAgent） | 已完成（已部署复验；Codex + Claude Bash process / 退出通知实测） | daemon LAN + session `HappyHarnessAgentApi` 新增并转发：`GET /v0/agents/:id`、`GET /v0/agents/:id/activity`、`GET /v0/agents/:id/usage`、`POST /v0/agents/:id/{read,archive,unarchive,reorder,subtask-reorder}`、`DELETE /v0/agents/:id/processes/:processId`。Agent snapshot 补齐官方字段（`archivedAt`、`createdAt`、`lastCursor`、`orderKey`、`processes`、`subagents` 计数、`titleStatus`、`unread`、`version`）；mutation 返回 AgentResponse 并发出带 `previousVersion`/`version`/`mutationId` 的 `agent.updated`。archive 通过 session abort 中止运行中的 turn，read 清 unread，reorder/subtask-reorder 生成 decimal order key；activity 返回子 Agent 完整快照与后台 process 列表；`backgroundProcesses.ts` registry 跟踪 Codex surface 中 yield 后仍运行的 `exec_command` session（运行/退出历史、按 agent 过滤、running 计数、bounded exited history），`DELETE /processes/:id` 通过共享 SIGTERM/SIGKILL stop 路径结束并返回 exited process，未知/错属 process 返回 404；process 生命周期发出 `process.started` / `process.exited` 与 `agent.updated` counts（`happy-wire` 增加 process known events）；Claude/legacy Bash 已支持 `run_in_background` 并在同一 process registry 跟踪：追加 `TaskOutput`/`TaskStop`（Claude）与 `bash_output`/`kill_bash`（legacy），输出缓存、完成等待、SIGTERM→SIGKILL stop 与 process.started/exited 均走共享后台进程路径；foreground 调用行为不变。process 退出时向 owning agent（主 Agent 或对应子 Agent）发送隐藏 user notice，包含 command、exit code、bounded combined output 与对应输出工具提示；`TaskOutput`/`bash_output` 增加 combined `output` 字段，Codex exec 保留 recent transcript 供退出通知使用。usage 返回 context + `{}`。**明确不在范围**：`POST /v0/agents` 创建/项目/workspace/bot/task/team/cloud、`GET /v0/bootstrap/desktop`、pull `/v0/events`、provider 登录/账户/onboarding/profile、live sessions、bridges、attachments/media/artifacts/surfaces/skills；App UI 仍走 legacy LAN session 生命周期，未迁移。 |
| iOS `turn-fold-baseline.yml` tool-only failure action 断言 | 已完成（原生验证） | 根因不是 failure 元数据，而是 fixture 固定 session id 导致失败 action 的本地持久化 `Retried` 状态跨运行残留；同时 module 级 `now` 在长 flow 中老化，使 `mixed-summary` live turn 被判定 settled。`useDemoMessages` 支持可选 sessionId，baseline fixture 每次 mount 使用新 session，并按 state 打开时刻平移时间戳（保持 duration）；原生 flow 全量通过。 |
| Claude / Claude Agent SDK 相关扩展（C1–C4） | 已完成（已部署复验；模型档位/目录暂缓） | C1 `400c19e2c`：`@slopus/happy-providers` 0.0.61→0.0.65 并迁移本地 patch。C2/C3 `147580f90`：provider usage/rate-limit 接入（main + `claude-code`/`codex-cli` 子 Agent `onAccountUsage` 经 Unix socket 上报；Claude OAuth usage/credits/window/plan、`retryAt` 与 403/404 10 分钟退避、API key/自定义 endpoint 不探测、socket 重连重放）；真实 `claude-code` Agent SDK 对齐（MCP Happy 工具、mid-turn steer 结果等待修复、权限 `auto`→`default` 映射、模型/effort 切换、真实模型/context 元数据，patch 更新 `@slopus/happy-providers+0.0.65.patch`）。C4 `9e91797a7`：Claude `settings.json` env 读取与优先级（profile env > settings env > 继承，`HAPPY_PROFILE_ENV_KEYS` 标记 profile 显式项），以及 `claude-code` 子 Agent `contextWindow`/`autoCompactWindow` 传播。官方 Claude 模型档位/目录调整暂缓。 |
| Happy Harness 本地发送失败反馈 | 已完成（App `cb0935579`） | 根因：有 Agent API 快照但 API 不可用时发送落入 Happy Harness transcript 不渲染的 legacy outbox；Agent API 发送失败时 store 直接回滚 optimistic pending。修复：有快照时发送始终走 Agent API 路径；离线无目标/无 active controller 时在 retained snapshot 保留 failed pending 并写缓存；失败消息保留相同 id/内容/附件/mode/profile/clientMetadata 供重试；UI 显示红色失败状态与 `Failed to send – tap to retry` 可点击重试，子 Agent 不再重复回填 draft。 |
| ProfileId-first（spawn / restart / message） | 已完成（App `91522d772` / CLI `aa74af5b0`） | App 将 `profileId` 作为 spawn/restart/message 一等字段；仅在 daemon 无法从已发布 vault 解析时发送 profile env，并显式标记 fallback 供 daemon 优先采用较新本地编辑。CLI 将 `profileId` 作为 spawn/restart 输入并广告 `profileIdResolution` 能力，所有 runner 与消息处理（Happy Harness/Claude/Codex/Cursor/ACP）优先从 daemon vault 解析 profile，vault 不可用时才使用 App fallback env；daemon restart 从 `HAPPY_INITIAL_PROFILE_ID` 恢复 vault profile。 |
| 真实会话 / 网络 / 渲染修补 | 已完成 | macOS 用户气泡按内容收缩、表格全高渲染（`bff2b50af`）；跨 App 缺失 user message 的 replacement window 修复（`cf39fca16`）；steering prompt 归位到进行中的 run 并切分后续 assistant segment（CLI `3de8854f6` + App 回归 `426183d48`）；`ANTHROPIC_MODEL` tier alias 解析与 GLM 5.3 1M context（`3de8854f6`）；Claude Code native binary 显式解析/glibc-musl 选择（`96c21835e`）；restart 恢复 `HAPPY_INITIAL_PROFILE_ID`（CLI `98fe22c9e` + App `2c2f1a56c`）；OAuth `claude-code` 子 Agent 清理父级 model alias（`20ca2292a`）；inactive window 不再 arm 45s socket reset 并静默探测健康（`78abc2f27`）；macOS 跑马灯改为 native clipped glyph copies + 清理 dev user timing 防内存膨胀（`29f0a8374`）。 |

### 下一步建议顺序

1. App 侧基线已同步：`wip/device-debug-cache` `f5fd49ab7` / `happy-cursor-ios` `9e597180c`；后续 UI/启动性能改动继续按 dev-loop 纪律验证并同步两分支；最新 `/lan/sessions` 版本增量 App 侧尚未合并 release，需冷启 dev App 复测。
2. 本地 CLI/daemon 已升级到 `0.14.0-4d30be63`（`4d30be63a`）；可达远端 `1bb8fe62` / `216cbed4` 已同步，其余三台远端待路由/SSH 可达后单独 pull/build/部署；现有 daemon-spawned 会话仍运行各自启动时的旧进程代码，需要时会话级重启才会加载新 CLI。
3. 已验证的远端 `main_thread=1` 过滤与 App 侧超时回退/server fallback 继续保留；iOS `turn-fold-baseline.yml` 测试债已清理，后续 UI 变更继续跑定向 Web/Maestro 回归。
4. 阻塞项继续等契约/密钥：image before/after diff 缺官方 presentation 字段，artifact update 需 daemon `/v0/artifacts` 版本 API + 密钥/存储方案（Happy Cloud 强绑定特性按 2026-12-29 指示暂缓）；暂缓项为 Claude 模型档位/官方目录补充；范围外项 Desktop Task/Team 与非 Happy Harness legacy harness 迁移保持不动。Gen UI 已拆至 `docs/plans/gen-ui.md`，不在本计划当前盘点范围内。

## 1. 范围与边界

本轮只对 **Happy Harness** 做新 Agent API、执行能力、渲染和 App 协作对齐：

- **在范围内**
  - `flavor: 'happy-agent'` 主会话。
  - Happy Harness 启动的子代理，包括它在内部调用的 Claude Code / Codex / Antigravity 等外部
    harness 子代理。入口仍是 Happy Harness，因此属于范围内。
  - Happy Harness 的 Agent API 消息/事件/运行模型、tool presentation、问题/草稿/slash/context、
    failure/compaction/configuration、流式 delta/partial、子代理控制、artifact/Gen UI/media/page
    输出。
  - Happy Harness 的专用 transcript/tool 渲染路径。
  - CLI/Harness 为支持上述能力而需要补的 runtime 工具与模块。

- **不在范围内**
  - 其他 harness 直接启动的 legacy 会话（Claude Code、Codex、Cursor、Gemini、ACP 等）：继续
    使用旧 session protocol、旧 reducer、旧渲染，不调用新 Agent API。
  - App 框架性页面与布局：Home/会话列表、侧栏、桌面 shell、Settings/Profiles/Provider 登录、
    权限与 profile 选择器、通用 composer 外观、attach sheet、Item/ItemGroup、用户/好友/语言/
    语音等页面。
  - 通用长按 overlay、全局滚动恢复等，除非 Happy Harness 新 transcript 本身必须且通过设计
    review。
  - 原生独有功能：Teams、Docs、Call、Plugins、Cloud onboarding、多账户 carousel、56pt
    connections rail。
  - `happy-server` 改动/部署、Grok、直接依赖不可用的 `@slopus/happy-agent-modules`。

## 2. 架构原则（已定）

1. **Happy Harness 专属入口**
   - 新 Agent API 与新渲染层都按会话 flavor/能力判断，只对 `happy-agent` 会话及其子代理启用。
   - 非 Happy Harness 会话不探测、不调用新路由；旧 `/lan/socket` 与旧 session protocol 保持
     原语义。

2. **Agent 模型按官方契约建立，先共享契约再改入口**
   - 共享协议位于 `packages/happy-wire/src/agentWire.ts`，对齐官方 iOS
     `MessageSchema` / `AgentWire` 消息契约；官方协议 fixtures 已复制到
     `packages/happy-wire/src/__fixtures__/protocolMessages/`。
   - 后续 daemon、relay、App 和 renderer 均以该共享模型为准，不在各端重新发明字段。

3. **新 API 为主路径，旧 session protocol 做兼容镜像**
   - Happy Harness 的事实来源仍是 daemon 本地的 happy-agent 存储。
   - 新 Agent API 通过 daemon-local 与 relay/LAN 的版本化路径提供；现有
     `/agentwire/v1/sessions/:id/events` 仅作为 legacy envelope 的 transport 兼容层保留。
   - Happy Harness 同时继续维护 legacy session envelope 镜像，用于：
     - 旧 App 读取；
     - server-only 历史与其他客户端的兼容读取；
     - 新 API 不可用（旧 daemon/旧 relay/断线）时 App 回退旧通道/旧渲染器。
   - 旧 session protocol 不承载新字段；新 App 在 Happy Harness 新 API 可用时使用新模型，不可用
     时完整回退旧路径。

4. **Happy Harness 专用渲染路径**
   - App 新增只看 `happy-agent` 的 transcript 渲染层：使用官方 `ToolWords` / `ToolDetail` /
     `ToolSections` / `Turns` / `ToolFullPresentation` 语义。
   - 旧共享 `ToolView` / `ChatList` 继续服务 legacy harness 与旧 daemon fallback，不再作为
     Happy Harness 新功能的主实现；新 Happy Harness 能力只在专用 renderer 中落地。
   - 新 renderer 不可用时回退旧 renderer，确保新旧 daemon/App 都能工作。

5. **遇到框架冲突先 review**
   - 若 Happy Harness 新交互必须改动共享框架（例如 composer 文本作答、header live status、
     question sheet、artifact 页面入口、附件选择器），先记录冲突、兼容影响和推荐方案，再决定
     是否实现 Happy Harness 专用包装层或改动共享组件。

## 3. 兼容矩阵

| 组合 | 行为 |
|---|---|
| 新 App + 新 daemon/relay + Happy Harness 会话 | 使用新 Agent API、新 Agent store 与 Happy Harness 专用 renderer |
| 新 App + 旧 daemon/relay | 能力协商失败，回退 `/agentwire/v1`/旧 socket 与旧 renderer；不破坏会话 |
| 新 App + 新 daemon/relay + 非 Happy Harness 会话 | 完全不启用新 API/新 renderer，走 legacy session protocol |
| 旧 App + 新 daemon/relay + Happy Harness 会话 | 读取 legacy session envelope 镜像；旧渲染继续可用 |
| Happy Harness 子代理（含外部子 harness） | 隶属 Happy Harness，通过新 API 子代理/run 事件表示；不单独成为 legacy 会话迁移 |
| Happy Harness 会话离线/relay 不可达 | daemon local store 为事实来源；App 保留已有历史并回退 legacy 镜像/通道 |

## 4. 当前 Gap Board（只列 Happy Harness 范围内）

| 优先级 | 领域 | 当前差距 | 目标阶段 | 状态 |
|---|---|---|---|---|
| P0 | 协议契约 | 官方 AgentWire MessageSchema / presentations / block 约束未共享建模 | Phase 0 | 已完成（`agentWire.ts` + 官方 fixtures） |
| P0 | 协议通道 | 现有 `/agentwire/v1/sessions/:id/events` 只转发 legacy `update`/`ephemeral`，没有官方 `/v0/agents` bootstrap/messages/send/abort/question/draft/slash/context 与 run/message/block/delta 事件 | Phase 1/3 | 已完成：`/v0/health`、`GET /v0/config` 模型目录、`/v0/agents/:id/{bootstrap,messages,send,abort,question,question/:qid/answer,draft,mode,compact 完整响应,slash-commands/:name,messages/:mid/retry,messages/:mid/switch}`、`/v0/events/stream`、daemon/relay 转发、App client/store/controller 与 Happy Harness 写入切换（legacy fallback 保留） |
| P0 | 协议模型 | 官方 Agent API 实体与事件共享契约（Agent/Run/Bootstrap/MessagesResponse/Question/Draft/SlashCommand/Context/Event） | Phase 1 | 已完成共享契约（`agentWire.ts`） |
| P0 | 协议模型 | 客户端/daemon 实际消费这些实体与事件；runs/delta/partial/subagent/question 流 | Phase 1–4 | 已完成（当前契约）：CLI 从 legacy envelope 产生 run/message/delta/partial/tool/compaction/failure/subagent/context/draft 事件，`/v0/health` 声明 `messagePartials`；partial 为带 seq 的节流全量快照，run 携带 usage/cost/duration/contextUsage，子代理发 `agent.created` 与父级 subagents 计数；历史投影保留 usage 与附件 bytes；App store 以 seq 去重并幂等应用 partial/delta |
| P0 | 渲染 | Happy Harness 没有专用 renderer；当前共享 `ToolView`/`ChatList` 用 tool name + raw input 近似 | Phase 2 | 已完成 v1：Agent API adapter + 专用 `HappyHarnessChatList`，SessionView 按 happy-agent/API 可用性切换，旧 renderer fallback |
| P0 | 渲染 | tool row/card/detail 的官方 `ToolWords`/`ToolDetail`/`ToolFullPresentation` 语义仅在共享 legacy 渲染里零散补丁 | Phase 2 | 已完成：专用 `toolWords` / `toolDetail` 语义模型、ToolWords 行（typed cards 共用）与 ToolDetail/Header 屏幕；untyped/MCP/runtime tool 不再回退 legacy `ToolView`/`ToolFullView` |
| P1 | 渲染 | turn/run 折叠与 tool section 例外（media/artifact/gen_ui/file_diff/question/delegation/compaction）不完整 | Phase 2 | 已完成：run/turn summary、tool section 折叠/live 单行、settled turn trace fold、question/agent_spawn/opaque/file 常显、tool-only 保留最后实际调用（不留 section 汇总）、iOS 中间 assistant 文本折叠、Desktop 保留 prose；media/artifact/gen_ui 独立成行且 closed 保留，page/preview 独立成行（Desktop 保留、iOS closed 折叠）；`View traces` opened 取消分组逐条显示；file_diff 按既定统一折叠策略参与 section |
| P1 | 渲染 | 11 种 typed presentation（另 2 种 retired opaque）缺完整视图；file_diff/exploration/search/media/exec/background terminal/agent_spawn 等 | Phase 2/4 | 已完成 v1：11 种 known presentation 专用卡片/详情 + retired opaque blocks；CLI tool presentation 合成、file diff hunks/文件跳转、media 图片/视频/音频与 tree 布局、compiled Gen UI（grid/plot/box 布局、button variants、image source）、artifact/page 打开与 search/terminal 详情已接；trace toggle 显示 run token 总数 |
| P1 | 协作 | question lifecycle（pending/answer/cancel、自由文本/required/context、提交中/失败重试）缺失 | Phase 3 | 已完成：AskUserQuestion/普通工具 approval 映射 AgentWireQuestion；official nested answer route + flat compatibility；required 校验、context、owner 隔离（main/child）、cancel/error retry、pendingQuestionId SSE、App question/permission card；会话尚无消息但已有 pending question 时也挂载新 renderer 显示 question card |
| P1 | 协作 | draft/slash/context/mode 更新、子代理 follow-up/steer/abort/permission 缺失 | Phase 3 | 已完成：shared draft LWW GET/PUT + debounce collaboration + mode selector sync；slash/context/mode bootstrap/GET + SSE；子代理按 id/query 读取/写入、follow-up/steer/abort、owner-scoped question/permission、retained child agent 上下文；App 子代理 composer、pending steering bubble、官方失败 retry/switch |
| P1 | 运行态 | failure typed taxonomy/recovery、compaction/config/service、live phase、运行中 delta/partial 语义不完整 | Phase 1–4 | 已完成 v1：failure typed 映射与 retry/switch Agent API、compaction/configuration/service 行、context 更新、live phase、partial 快照与 delta 幂等恢复、run usage/cost/duration/contextUsage、子代理 created/status 计数已接；官方 desktop 独立 Task/Team 协作模型不在本轮 |
| P1 | 输出 | artifact / Gen UI / page 输出的新模型与渲染缺失 | Phase 4 | 已完成 v1（当前契约）：compiled Gen UI document 解析/交互（box equal/wrap/divide/grow、grid columns align/header/density/divide、plot line/area/bar/donut、button variants、image source、retired opaque）；消息内嵌 Gen UI 仅允许 `message`/`copy`/plain `https` `open`，secret/cluster_secret/plugin/tool/未知动作禁用并标记 disabled（对应官方 message embed 无 artifact/file 权限）；artifact 元数据与现有本地 artifact 路由打开、page 展示/打开；独立 artifact 列表/内容页及 secret/plugin 专属表单按范围/契约不在本轮 |
| P2 | 输出 | media/video/audio、媒体网格、动态附件 outbox/下载状态、image before/after diff、文件 diff 高亮/折叠/行链接 | Phase 4 | 已完成 v1（当前契约）：media 图片/视频/音频（时长、内联 data、源文件打开）、columns/tree 布局；pending 消息/附件显示 sending（spinner/时间图标），附件 bytes 在 optimistic/echo/历史投影中保留，加密附件引用保留 `ref`；附件图片与文件卡片显示 loading/failed/downloaded 状态并支持 retry/重新打开，非图片附件按需下载；`path:line[:column]`、行范围与 `#L` 引用保留行列并打开文件行模式、头部显示 `path:line[:column]`、按 20pt 行高提前两行滚动；file diff 支持语法着色、单 hunk 隐藏 `@@`、tool/detail 头去重、新文件列表模式、400/600 行折叠与 `Show N more lines`（不切开 change block），文件行/hunks/omitted；image before/after diff 在当前 AgentWire 契约无字段，暂不实现 |
| P1/P2 | Harness 能力 | MCP、skills/slash、goals/tasks、web search/fetch、artifact/media/Gen UI 等 runtime 工具面低于官方 | Phase 5 | 已完成 v1（当前契约）：runtime tools `web_search`/`web_fetch`/`load_skill`/`present_files`/`show_page`/`gen_ui` + structured result presentation；MCP runtime 支持 workspace/user 配置、stdio/Streamable HTTP/SSE、占位符展开、`mcp__server__tool`、超时隔离与 close；`/goal` 生命周期 + goal tools + activeGoal mirror；`TodoWrite` 更新 agentState.todos；`create_artifact` 用 account box public key 加密并写入 `/v1/artifacts`；slash 元数据发布 `compact`/`goal` 与已安装 skills（`kind: skill`）；App 从 Agent API bootstrap 读取目录，无参命令选择即执行，带参命令插入 `/name `，skill 发送附带 `tool_call_request`（`read_skill`），CLI 在推理前执行并兼容纯文本 `/skill args`；artifact update 需要 CLI 不持有的 account 私钥，Gen UI secret/plugin 表单需要官方 artifact/host/server 能力，当前契约下暂不支持 |
| P1 | 后台进程 / 工具 | Happy Harness 缺少官方后台进程生命周期、process 事件与完成通知 | Phase 5 | 已完成（已部署复验）：`backgroundProcesses.ts` registry（Codex `exec_command`、Claude/legacy Bash `run_in_background`、running/exited 历史、按 agent 过滤、版本链、API stop）；`TaskOutput`/`TaskStop` 与 `bash_output`/`kill_bash` 输出/等待/stop；activity 与 Agent `processes.running`；`process.started`/`process.exited` 与 `agent.updated`；`TaskOutput`/`bash_output` combined `output`、Codex transcript 保留；进程退出向主/子 Agent 发送隐藏 user notice（command/exit code/bounded output/输出工具提示），真实会话验证通知送达模型且不污染可见消息投影 |
| P2 | 上下文 | Happy Harness 会话历史/滚动/共享框架整合等若影响专用 renderer 再处理；框架本身不默认改 | Phase 4/6 | 已完成 v1：Agent API `messages` 使用现有 `before=<oldestRunId>&limit` 加载早期 run，store 维护 `hasMore/loadingOlder/olderError`，refresh/reconnect 保留已加载旧页；主会话与子代理 `HappyHarnessChatList` 顶部提供 onEndReached 自动加载与 `Load older`/`Retry` 控件，旧页 prepend 不改写 live 状态；共享框架页面本身未改 |

## 5. 阶段与验收

### Phase 0：契约与基线（本次完成）
- 落盘本计划与 Gap Board。
- 新增 `packages/happy-wire/src/agentWire.ts`：官方 Agent API 消息/块/11 种已知 presentation/
  unknown presentation fallback/legacy block/review/compaction/configuration 等 Zod 契约与类型。
- 复制官方 `ProtocolMessages` 30 valid + 9 invalid fixtures 到
  `packages/happy-wire/src/__fixtures__/protocolMessages/`。
- 新增 `agentWire.test.ts`，全部 valid 通过、全部 invalid 在官方 `invalidAt` 路径失败。
- 记录 legacy 回归门禁（见 §7）。

### Phase 1：Happy Harness Agent API 基础通道
- daemon 新增 Happy Harness 专用 Agent API endpoint（bootstrap/messages/send/abort/question/
  draft/slash/models/context）与 SSE 事件模型（run/message/delta/partial/question/draft/context/
  task/artifact）。
- relay/LAN 以版本化路径转发；旧 `/agentwire/v1` 与 `/lan/socket` 不变；server 不改。
- Happy Harness 保留 legacy session envelope 镜像。
- App 增加 Happy Harness Agent API client/store，只对 happy-agent 会话启用；写入/读取先切换，
  渲染先回退旧 renderer，逐步切换。
- 验收：新 API 读写/SSE 重连/能力回退；旧 App/旧 daemon 正常；非 Happy Harness 会话零请求
  到新路由。

### Phase 2：Happy Harness 专用 Renderer v1
- 基于官方契约实现消息块（text/reasoning/file/image/tool_call_request/tool_call）渲染与
  ToolWords/ToolDetail/ToolFullPresentation 基础路径。
- 实现 runs/turn fold/tool sections 及官方例外规则。
- 接入 live/compaction/failure 基础展示；新 API 不可用时回退旧 renderer。
- 验收：Happy Harness fixture Web/iOS 双端渲染；旧 session fixture 输出不变。

### Phase 3：协作与运行生命周期
- 对齐 question lifecycle/表单/错误重试/作答协作。
- 对齐 draft/slash/context/mode、子代理控制、blocked steering/retry/live phase。
- 共享 composer/header/sheet 如需改动，先完成设计冲突 review。

### Phase 4：Rich output 与完整 presentation
- 完整覆盖 11 种已知 presentation 及 retired opaque blocks。
- 落地 file diff/file viewer 语义、media/video/audio、artifact/Gen UI/page 输出、截图/文件链接、
  附件与 outbox 状态等 Happy Harness 输出能力。

### Phase 5：Harness runtime 能力补齐
- 按实际需求补 runtime 工具/模块：MCP、skills/slash、goals/tasks、web operations、artifacts、
  media/Gen UI 等；外部子 harness 继续通过 Happy Harness 入口。
- 每个能力都走同一套 Agent API 契约 + 专用 renderer + fixtures。

### Phase 6：Happy Harness 范围内视觉收尾
- 只处理 Happy Harness transcript/tool/question/failure/compaction/rich output 视觉。
- 通用 App 布局不进入本轮；发现设计冲突时单独 review。

## 6. 需要 review 的设计冲突点（不阻塞 Phase 0/1）

1. **Agent API 通道与 server session channel 的并存**：新 App 的 Happy Harness 会话优先走
   daemon Agent API（LAN/relay）；旧 App/旧 daemon/离线历史继续用 legacy 镜像。Phase 1 需验证
   跨设备切链、历史分页、离线缓存和 server-only 列表不出现双写/重复行。
2. **Happy Harness 卡片/展开模型与旧 compact 设置**：新 renderer 采用官方 Happy Agent UI 的
   card/expand 语义，不直接复用旧的 `compactToolCalls` Appearance 设置；legacy harness 保持
   原设置与旧 renderer。
3. **问题表单/composer 作答**：新问题 UI 可能需要共享 composer 的文本拦截/置底 banner；默认
   先做 Happy Harness 专用 wrapper，若必须改共享组件先 review。
4. **Chat header live phase / Compose / 停止/恢复栏**：若属于 Happy Harness 执行状态渲染，
   优先在 Happy Harness 内容区域实现；需要改共享 header 时单独 review。
5. **Artifact / Gen UI 页面入口**：Happy Harness 输出内的 artifact/Gen UI 渲染在范围；独立
   artifacts 列表/编辑器页面是否改版不在本轮，遇入口冲突再 review。

## 7. Legacy 回归门禁

每次改动必须保持：

- `packages/happy-wire`：`src/messages.test.ts`、`src/sessionProtocol.test.ts`、
  `src/agentWire.test.ts` 全通过。
- CLI/relay：legacy session protocol、`/lan/socket`、`/agentwire/v1` 旧客户端测试不回归。
- App：legacy harness 的 tool/chat tests 与 dev-loop 流程不回归：
  - `packages/happy-app/sources/components/tools/**` 现有单测；
  - `e2e/dev-loop/smoke.test.ts` 既有用例；
  - `.maestro/*.yml` 已有用例；
  - `happy-agent-live.test.ts` 在凭据可用时保持 New API/旧镜像双路径通过。
- 新 Agent API 只对 `happy-agent` 会话开放；任何 non-happy-agent 会话出现新 API 请求视为回归。

## 8. 进度记录

- 2026-12-27：Phase 0 完成：新增 `happy-wire/agentWire` 契约、官方 39 个协议消息 fixtures
  与 conformance tests；写入本计划。未修改 App UI/legacy harness。
- 2026-12-27：Phase 1 共享 API 契约部分完成：`agentWire.ts` 补充官方 Agent/Run/
  Bootstrap/MessagesResponse/Question/Draft/SlashCommand/Context/Health/Event 模型与 Zod
  schema，新增事件解析与单测（happy-wire 31 tests passing）。daemon/relay/App 端点与状态路径
  待下一步实现。

- 2026-12-27：Phase 1 CLI/daemon/relay 基础通道落地：
  - CLI `HappyHarnessAgentApi` 提供 `bootstrap`/`messages`（cursor/limit/omitToolData）/`send`/`abort`，历史由
    legacy session log 投影，写入通过 session 的 legacy 入站/outbox/log 路径镜像，不丢失旧 App 兼容。
  - 新增 `/v0/events/stream` SSE：happy-agent 专属事件、全局游标、`Last-Event-ID` 有界回放、
    `agentId` 过滤；CLI 运行时从 envelope 产生 `run.started/finished`、`message.created/updated/delta`、
    `agent.updated` 与 compaction/failure 事件。
  - relay 增加独立流式路径 `/r/<tag>/v0/events/stream` 与 `agent-api-sse` 能力协商；旧 relay/旧 daemon
    均返回结构化 501，legacy `/agentwire/v1`、`/lan/socket`、relay `/lan/...` 不变。
  - App 新增 `sources/sync/agentApi/{client,store,stream}.ts`：v0 client（401 刷新一次、契约校验、
    unsupported 分类）、per-session store/event reducer、SSE 重连客户端；仅对 happy-agent 会话构造，
    尚未接入 sync/renderer。CLI 相关 160 passed/1 skipped、relay 40 tests、App 37 tests 与 CLI/App typecheck 通过
    （CLI 只有未跟踪 `src/trash/inspect-lan.ts` 的既有报错）。

- 2026-12-27：Phase 1 App Sync 影子接入与事件游标闭环：
  - daemon 在 bootstrap/messages 响应中附带读取前的事件游标（先取游标再投影历史，避免读取期间事件被跳过）；
    `/v0/events/stream` 支持 `Last-Event-ID: 0` 起的窗口回放。
  - App 新增 `AgentApiSessionController` / `AgentApiSessions`：按 visible/retained happy-agent target 管理 v0
    snapshot + SSE + store，target 变化关闭旧连接，unsupported/暂时不可用进入 cooldown 并触发 reconcile 重试。
  - `Sync.reconcileAgentWireStreams`、后台恢复、网络切换、删除会话和 stop 生命周期同步管理新 API 控制器；
    新控制器只写独立 store，不修改 legacy reducer/renderer，其他 harness 无请求。
  - App typecheck 与 `sources/sync` 全量 95 files / 990 tests 通过；Agent API + legacy AgentWire 定向 41 tests 通过；CLI 相关 161 passed / 1 skipped。

- 2026-12-27：Phase 2 专用 renderer v1 首版落地：
  - 新增 `components/happyHarness/adapter.ts`：把 AgentWire runs/messages/blocks 转为展示行，支持 user/agent 文本、
    reasoning、tool_call 分组、compaction/configuration/failure agent-event、turn summary 与 live run。
  - 新增 `components/happyHarness/HappyHarnessChatList.tsx` 与 `hooks/useHappyHarnessAgentApi.ts`：独立消费
    Agent API store，renderer 仅对 `flavor: happy-agent` 且 API available 生效；未读取到 snapshot 或存在 pending
    permission/question/failure 时回退 legacy ChatList，其他 harness 完全不受影响。
  - 工具详情路由在 legacy message 找不到时按 Agent API adapter 查找同一个 tool message，继续复用
    `ToolFullView`/`CompactionFullView`。
  - 新增 `/dev/happy-harness-transcript` fixture、Playwright case `Happy Harness transcript renders Agent API runs,
    grouped tools and the live turn`（通过，Web 截图 `.dev-loop/artifacts/happy-harness-transcript-{collapsed,tools}.png`）
    与 Maestro flow `.maestro/happy-harness-transcript.yml`（iOS 通过，截图
    `.dev-loop/artifacts/ios-happy-harness-transcript-{collapsed,tools}.png`）。
  - App full unit suite：150 files passed / 1 skipped，1545 tests passed / 57 skipped；App typecheck 通过。
  - 说明：`ToolView`/`MessageView` 作为叶子视觉原语复用；官方 `ToolWords`/`ToolDetail`/`ToolFullPresentation`
    的完全独立实现与 11 种 typed presentation 仍在 Phase 2/4 继续替换。

- 2026-12-27：Phase 2 turn trace fold 对齐：
  - `adapter.ts` 支持 settled run 的 trace 折叠：`View traces · N tools`、默认隐藏 tool section、
    iOS 折叠中间 assistant prose（保留最终答案）、tool-only run 保留最后步骤、`create_agent` 例外不折叠；
    Desktop/Web 保留 prose 仅折叠 trace。
  - `HappyHarnessChatList` 增加 `TraceToggle` 与 per-run disclosure 状态，展开后恢复 tool section 并可继续
    展开工具详情。
  - Web Playwright 与 Maestro flow 改为先验证 `agent-turn-traces` 折叠，再展开 traces/tool section；两端均通过
    （截图 `happy-harness-transcript-{collapsed,traces,tools}.png` 与 `ios-happy-harness-transcript-{collapsed,traces,tools}.png`）。
  - App full unit suite：150 files passed / 1 skipped，1546 tests passed / 57 skipped；App typecheck 通过。

- 2026-12-27：Phase 2 typed presentation 卡片首版：
  - `adapter.ts` 保留 tool_call 的 `presentation`，新增 `findHappyHarnessMessage` 让折叠后的 tool detail 路由仍能解析
    真实工具消息；detail route 对 supported presentation 使用专用 detail/header，否则回退 `ToolFullView`。
  - 新增 `HappyHarnessPresentation.tsx`：为 11 种 known presentation（exploration/exec_command/
    background_terminal_interaction/file_diff/search/agent_spawn/media/gen_ui/artifact/page/user_input）
    提供结构化卡片与展开详情；unknown future type 回退普通工具行。
  - `agent_spawn` 卡片直达子代理路由；file_diff 展示文件统计与展开 hunks；search 展示 sources；
    media 展示双列/单列文件卡片；gen_ui 展示文本元素预览；user_input 展示问题与答案。
  - 新增 `/dev/happy-harness-transcript?presentations=1` fixture、Playwright presentation case 与 Maestro
    `happy-harness-presentations.yml`；Web/iOS 均通过，截图 `.dev-loop/artifacts/happy-harness-presentations.png` 与
    `.dev-loop/artifacts/ios-happy-harness-presentations-{top,middle,bottom}.png`。
  - App unit suite：150 files passed / 1 skipped，1547 tests passed / 57 skipped；typecheck 通过。

- 2026-12-27：Phase 2 renderer v1 收尾：
  - `adapter.ts` 支持 `tool_call_request` block、agent 内联 `image` block（转 media presentation）、inline media 渲染，
    以及 `user_input`/`agent_spawn` question/delegation 折叠例外；detail route 仍能解析被折叠的 tool message。
  - `HappyHarnessChatList` 接入 failure card actions（Retry / Switch to composer model / New chat、shared failure
    resolution、prompt 附件重发）；SessionView 仅在 pending permission/question 时回退 legacy renderer，失败卡片由新
    renderer 处理。
  - 验证结果：App typecheck 通过；full unit suite 150 files passed / 1 skipped，1548 tests passed / 57 skipped；
    Web 定向 3 cases（turn fold/presentations/failure）通过；iOS Maestro
    `happy-harness-transcript.yml` 与 `happy-harness-presentations.yml` 2/2 通过。

- 2026-12-27：Phase 3 question lifecycle 首版：
  - happy-wire bootstrap 增加 additive `questions`，新增 question answer payload schema。
  - CLI `HappyAgentPermissionHandler` 把 AskUserQuestion 映射为 AgentWireQuestion，提供 pending 查询与
    answerQuestion，复用 BasePermissionHandler 的 permission-result/agentState 更新；新增
    `POST /v0/agents/:id/question` 与 daemon/session socket 转发。
  - Happy Harness producer 发出 `question.created`/`question.updated` 与 `agent.updated.pendingQuestionId`；bootstrap
    同时返回 pending question id/列表。
  - App Agent API client/store/controller 支持 answerQuestion；新增专用 `HappyHarnessQuestionCard`（单选/多选/自由文本/
    提交中/错误重试），并在新 renderer 的视觉底部渲染 pending question；SessionView 只在非 question 的 legacy
    approval 或无 Agent API question 时回退旧卡片。
  - 验证：App typecheck；Agent API client/store tests 23 passed；Web 4 个 Happy Harness cases（含 question card）通过；
    iOS `happy-harness-question.yml` 通过（截图 `.dev-loop/artifacts/ios-happy-harness-question.png`）；CLI touched
    8 test files 173 passed / 1 skipped。

- 2026-12-27：Phase 3 工具 approval 接入 Agent API question：
  - AgentWireQuestion 增加 optional permission metadata；CLI 将普通工具审批映射为 Allow / Allow for session / Allow all edits /
    Allow everything / Deny choices，Agent API answerQuestion 复用 permission handler 的 decision/mode 语义。
  - App question card 根据 permission metadata 使用现有本地化按钮文案、隐藏自由文本输入，并在 Allow all edits/
    Allow everything 时更新会话权限模式；SessionView 仅在 legacy request 尚无对应 Agent API pending question 时回退旧卡片。
  - 新增 `?permission=1` fixture、Playwright permission case、`happy-harness-permission.yml`；Web 5 个 Happy
    Harness cases 通过；iOS `happy-harness-permission.yml` 通过（截图
    `.dev-loop/artifacts/ios-happy-harness-permission.png`）。

- 2026-12-27：Phase 3 运行态与基础协作补充：
  - App store 过滤子代理（agentId 非主 agent）的 run/message/question 事件，避免子代理 live 输出混入主 transcript；
    `agent.created/updated` 仍维护 subagents 列表。
  - Happy Harness renderer 的 live turn 标签按 official live phase 计算：pending question → awaiting answer、
    running wait tool → waiting、running tool → calling tools、fresh text → working、否则 thinking。
  - `sessionAbort` 在 happy-agent Agent API available 时优先调用 `/v0/agents/:id/abort`，失败/旧 daemon 自动回退 legacy abort RPC。
  - CLI Agent API bootstrap 增加 slashCommands（`/compact`）与基于最近 inference token 的 approximate context usage；
    contextWindow 从 curated model 元数据读取。
  - 验证：App typecheck；full unit suite 1551 passed / 57 skipped；Web Happy Harness 5 cases 通过；CLI 4 个相关
    测试文件 130 passed / 1 skipped；iOS `happy-harness-transcript.yml` 回归通过。

- 2026-12-27：Phase 3 子代理 transcript 接入 Agent API：
  - CLI `/v0/agents/:id/bootstrap|messages?subagent=<id>` 支持读取 Happy Harness 子代理流；legacy log 投影按
    subagent metadata 过滤，并生成与 live producer 一致的 `turn:<subagent>:<turn>` run id。
  - App Agent API client/controller 增加 subagent query 支持；新增 `useHappyHarnessSubagentAgentApiState`
    controller 生命周期 hook；子代理 screen 在 API available 时用新 `HappyHarnessChatList` 渲染（legacy 路径保留 fallback），
    tool detail route 携带 `subagent` 查询并在子代理 store 中解析消息。子代理 live 事件不再混入主 transcript。
  - 验证：App typecheck；App full unit 1552 passed / 57 skipped；happy-wire 35 tests；CLI 相关 4 文件 131 passed /
    1 skipped；Web Happy Harness 5 cases 回归通过。
- 2026-12-27：Phase 3 协作与运行生命周期里程碑整批完成：
  - Agent API 扩展到 official 路由：`GET/PUT /v0/agents/:id/draft`、`GET /mode`、`GET /question`、`POST /question/:questionId/answer`（保留 flat `/question` 兼容）、`POST /messages/:messageId/{retry,switch}`、`POST /compact`；daemon 支持 `?subagent=` 与读取父 bootstrap 后按子 agent id 直接寻址，SSE 支持子 agent id 订阅；relay 通用代理无需改动。
  - CLI `HappyHarnessAgentApi`/event producer/runner：shared draft LWW 与 `agent.draft.updated`、context `agent.context.updated`、pending user message/`acceptedMessageIds`/subagent-addressed user events、子 agent retained Agent Base 实例与 follow-up/steer/abort/owner-scoped question/permission、subagent log mirror、`AskUserQuestion` context、required 校验、rewrite retry/switch shared helper；子代理 `canSendMessages=true`（resume 支持）。
  - App Agent API client/store/controller：official answer path with flat fallback、draft/mode/pendingQuestion/retry/switch/compact、subagent query on all mutations、pending steering state（`message.created pending` → `run.started acceptedMessageIds` 迁移到 run）、LWW draft reducer、失败不把 session 标成 unavailable。
  - App 写入/协作切换：happy-agent API available 时 `sync.sendMessage` 走 Agent API（mode/profile/env/failure metadata 保留，legacy fallback 保留），失败保留 failed pending 并可重试（后续离线/不可用路径修复见 2026-12-29 本地发送失败反馈条目）；SessionView 用 `useHappyHarnessDraftSync` 双向同步 draft/mode（本地输入优先、远端较新才采纳）；子代理 screen 新增 `HappyHarnessSubagentComposer`（follow-up/steer + stop）与新 renderer；failure card 优先走 Agent API retry/switch；pending steering 行渲染在 transcript 底部。
  - 协议/UI：AgentWireQuestion 增加 context/autoResolveAt/createdAt/answeredAt/version 与 draft/mode/send response schemas；question card 渲染 context；新增 `/dev/happy-harness-subagent` fixture、`happy-harness-subagent.yml`、Playwright subagent case。
  - 验证：App typecheck；App full unit 1558 passed / 57 skipped；Web Happy Harness 7 cases 通过（`.dev-loop/artifacts/happy-harness-subagent.png`）；iOS `happy-harness-subagent.yml` 通过（`.dev-loop/artifacts/ios-happy-harness-subagent{,-sent}.png`）；CLI 11 个相关测试文件 213 passed / 1 skipped（含 runHappyAgent integration 15 tests，覆盖 subagent follow-up 与 draft LWW）；happy-wire 35 passed；relay 40 passed。
- 2026-12-27：daemon 重启 + App 实机刷新验证：
  - 重启 launchd daemon 后验证发现 daemon↔session socket 将 AgentApiResponse 二次包装；修复后 bootstrap/messages/draft/mode/question/SSE 返回正确，CLI `378bd71fa`。
  - 在 HappyMac App 实际重载并打开 `cmxrkc7a0j4d8012ab3mh5fdw` 会话时，发现 macOS React Native bundle 缺少全局 `ReadableStream`（Expo streaming fetch 报错）以及 SSE 旧 attempt 取消后会覆盖新连接；App 增加按需 `web-streams-polyfill` 和 attempt generation guard，`860a74136`。
  - 实机 App 验证：Agent API availability=`available`、streamState=`live`、bootstrap agent `dc64b042…` idle/canSendMessages、28 runs、mode deepseek-flash/medium/auto、slash compact、cursor 0、无 pending question/legacy request，`usesHappyHarnessRenderer=true`。
- 2026-12-27：Phase 4 rich output / presentation v1：
  - CLI 新增 `happy-agent/toolPresentations.ts`：按 tool name + args + result 合成 11 种 AgentWire presentation（exploration/exec_command/background_terminal_interaction/file_diff/search/agent_spawn/media/gen_ui/artifact/page/user_input），支持 apply_patch/unified/edit/write diff、media header/尺寸/时长/data、create_agent 元信息、显式 presentation 与未知工具回退；event producer 在 tool-call start/end 附带 presentation，历史投影 `enrichRunPresentations` 补齐旧 run。
  - App 新增 `HappyHarnessGenUi.tsx`：解析官方 compiled `genuiRender:1` document（box/grid/scroll/switch/text/icon/pill/button/press/bar/marker/spark/plot/code/image）与 legacy flat fixture，支持 message/open/copy 动作、深度/循环保护与 opaque fallback。
  - `HappyHarnessPresentation.tsx` 深化：file_diff 文件列表 + `DiffText` hunks + omitted files/lines + 源文件跳转；media 图片/视频/音频播放与时长、内联 base64 data、网格布局；exec/background terminal 输出；search 来源链接；artifact 标题/meta/本地 artifact 打开；page URL/打开；compiled Gen UI；retired `ui`/`action`/`quick_replies` opaque block。
  - 协议/App 流式：`agentApi/stream.ts` 增加 attempt generation guard，修复取消旧连接后重试覆盖新连接；HappyMac/App 增加按需 `web-streams-polyfill`，修复 macOS RN bundle 缺少全局 `ReadableStream`。
  - fixture 与测试：`/dev/happy-harness-transcript` 增加 media inline PNG/WAV、compiled Gen UI、retired blocks 与 detail 链接；新增 retired opaque adapter 单测、toolPresentations 8 tests、SSE attempt guard 测试；Web Happy Harness 8 cases 通过（`.dev-loop/artifacts/happy-harness-presentation-{gen-ui,diff}-detail.png`）；iOS `happy-harness-presentations.yml` 与其余 4 个 Happy Harness Maestro flows 全部通过（`.dev-loop/artifacts/ios-happy-harness-presentation-gen-ui-detail.png`、`ios-happy-harness-presentations-{bottom,media,middle,top}.png`）。
  - 验证：App typecheck 通过；App full unit 150 files passed / 1 skipped，1560 passed / 57 skipped；CLI happy-agent + lanServer targeted 23 + 263 passed / 2 skipped。
- 2026-12-27：Phase 4 rich output / presentation 深化里程碑完成（当前 AgentWire 契约内）：
  - 事件与投影：CLI `agentApiEvents` 为 assistant 文本流生成带 `seq` 的节流 `message.partial` 全量快照，`/v0/health` 声明 `messagePartials`；文本/工具更新使用单调 per-message seq；`turn-end` 把 usage/costUsd/durationMs/contextUsage 写入 run；新增 `onSubagentCreated` / `onSubagentUpdated` 发出 `agent.created`、子代理 `agent.updated` 与父级 `subagents {total,running}`；`runHappyAgent` 接入子代理创建/状态事件；happy-wire 历史投影保留 turn-end usage 与附件 inline data；用户文件 block 在 optimistic/echo/投影中保留 data。
  - App store：`AgentApiSessionState` 增加 per-message 事件 seq，`message.partial` 只接受更新快照，delta 对已包含 chunk/重复 seq 幂等，partial 可修复 delta gap；新增 partial gap/stale/redelivery 3 tests。
  - App 渲染：`TraceToggle` 支持 `totalTokens`，Happy Harness trace row 从 run usage（flat legacy 与 provider/model breakdown 两种形状）累计 token 总数；pending 消息/附件通过 `outboxStatus="sending"` 显示发送中状态（附件 spinner）；`HappyHarnessPresentation` 新增 media tree 布局（element/text/item、grid-template-columns、基础 CSS 子集）并修复 RN 文本节点包裹；`HappyHarnessGenUi` 扩展 box/grid/press/button/image props，新增 react-native-svg plot（line/area/bar/donut、轴/刻度/图例/donut center）。
  - fixture/tests：`/dev/happy-harness-transcript` 增加 run usage（1.4k tokens）、pending attachment fixture、Gen UI grid+plot、`detail=media_tree` 与 dev detail 按钮；Web Happy Harness 9 cases 通过（含 pending attachment、media tree、Gen UI plot；截图 `happy-harness-presentation-gen-ui-detail.png`、`happy-harness-presentation-media-tree-detail.png`、`happy-harness-pending-attachment.png`）；iOS `happy-harness-presentations.yml` 及全部其余 4 个 Happy Harness Maestro flows 通过（截图 `ios-happy-harness-presentation-{gen-ui,media-tree}-detail.png`）。
  - 验证：App typecheck；App full unit 150 files passed / 1 skipped，1563 passed / 57 skipped；happy-wire 35 passed；CLI 4 个相关文件 151 passed / 1 skipped（agentApiEvents 9、agentApi 10、runHappyAgent integration 15、lanServer 118+1 skipped）。
- 2026-12-28：Phase 5 runtime 工具 v1（web / skills / media / page / Gen UI）：
  - 新增 CLI `happy-agent/runtimeTools.ts`：
    - `web_search`：公开网页结果解析（Bing HTML、搜索重定向解包、来源标题/URL/snippet、limit 1–10、结构化 sources 进入 search presentation）；
    - `web_fetch`：http(s) 公共地址校验（阻止 localhost/私网/链接本地/凭据 URL、重定向逐跳校验、超时与响应大小限制）、HTML 标题/正文提取、结构化 finalUrl/title/text/source；
    - `load_skill`：复用 installed skills 发现，列出或按名称读取 SKILL.md（64KB 上限、脱敏路径安全）；
    - `present_files`：读取本地图片/视频/音频/文档，图片头解析尺寸，内联 data（8MB 上限）、source path、可选 columns/tree 布局，生成已通过 AgentWire schema 的 media presentation；
    - `show_page`：校验并展示 http(s) 页面 URL/title/display；
    - `gen_ui`：校验 compiled `genuiRender:1` document 并输出 gen_ui presentation。
  - `HappyHarnessAgentApiEventProducer.onToolResult`：使用 Agent Base 的 structured `outcome.result.data` 重新合成 presentation 并发 `message.updated`，不污染 legacy envelope/旧客户端；`present_files` fallback、media 布局、PDF/text document kind 兼容历史投影。
  - `runHappyAgent` 注册 runtime tools 到所有 Happy Harness 工具面，system prompt 增加 web/skills/present_files/show_page/gen_ui 使用指引。
  - 验证：`runtimeTools.test.ts` 5 tests（mock fetch HTML/search/private URL、skill load、media bytes/layout/schema、show_page/gen_ui）+ `toolPresentations.test.ts` 9、`agentApiEvents.test.ts` 10、`agentApi.test.ts` 10、`runHappyAgent.integration.test.ts` 15、`systemPrompt.test.ts`、`tools.test.ts` 10、`platformTools.test.ts` 7、`lanServer.test.ts` 118+1 skipped；9 个 CLI 相关测试文件 188 passed / 1 skipped。
- 2026-12-28：Phase 5 MCP runtime 里程碑：
  - 新增 CLI `happy-agent/mcpTools.ts`：发现 `happyHomeDir/mcp.json`、`~/.cursor/mcp.json`、workspace `.cursor/mcp.json`、workspace `.mcp.json`（用户→workspace 覆盖）；解析 stdio（command/args/env/cwd）与 Streamable HTTP/SSE（url/headers）配置；展开 `${workspaceFolder}` / `${workspaceRoot}` / `${env:VAR}`；跳过 legacy local Happy MCP 重复注册；限制 server/tool 数量并为每个 server 设置连接超时，单 server 失败隔离。
  - 通过 `@modelcontextprotocol/sdk` Client 暴露 `mcp__<server>__<tool>` tools：JSON Schema → TypeBox Unsafe parameters，文本/图片/audio/resource/resource_link/structuredContent 转 LLM blocks，工具调用继承 Happy permission policy（默认 shell 审批），支持 `close()` 清理连接。
  - `runHappyAgent` 启动时连接 MCP 并注册到所有 Happy Harness 工具面，shutdown finally 关闭；`toolPolicy` 将 runtime read/presentation tools 归入 read，MCP 工具保持受控 shell 审批。
  - 验证：`mcpTools.test.ts` 3 tests（配置解析/占位符/merge/skip、stdio echo MCP server 真实 handshake/list/call、broken server 隔离）、`toolPolicy.test.ts` 10；11 个 CLI 相关测试文件 201 passed / 1 skipped。
- 2026-12-28：Phase 5 runtime 收尾（goals / todos / artifact create / slash commands）：
  - 新增 CLI `happy-agent/goals.ts`：`/goal <objective>`、`/goal show|status`、`/goal clear`、`/goal done|met|complete`、`/goal fail [reason]` 解析与 activeGoal/prompt 生成；`runHappyAgent` 本地处理 /goal、把 `goal-status` envelope 与 `agentState.activeGoal` 镜像，system prompt 注入 pending goal 指引与 `complete_goal` 工具；Agent API 将 goal-status 映射为 `agent.updated.activeGoal`；`/compact` 与 `/goal` 发布到 session metadata slashCommands 与 Agent API bootstrap slashCommands。
  - runtime tools 增加 goal bridge tools（get_goal/set_goal/complete_goal/clear_goal）、`TodoWrite`（更新 agentState.todos，兼容 App TodoView）与 `create_artifact`（`artifactTools.ts`：生成 per-artifact AES key、`encryptWithDataKey` 加密 header/body、`libsodiumEncryptForPublicKey` 包裹到 account public key、POST `/v1/artifacts`、返回 artifact presentation 数据）；runtime read/write 权限表同步更新；toolPresentations 解析 JSON 文本结果以保留历史 artifact/search presentation。
  - `runHappyAgent` 注册 runtime：todos/artifact bridges、shutdown 清理 MCP；integration 覆盖 /goal arm/model prompt/resolve/clear 与 slash metadata；artifact bridge 单测验证密钥包裹、header/body 解密与 HTTP 请求。
  - 验证：goals 2、artifact 2、runtimeTools 7、toolPolicy 10、agentApiEvents 11、runHappyAgent integration 16 等 CLI 相关测试全通过（详见最终回归）；App 侧沿用既有 artifact 路由与 TodoView，无新增 UI 改动。
- 2026-12-28：Phase 6 Happy Harness 视觉/无障碍收尾 v1：
  - 修复 typed presentation card 外层 Pressable 包裹内部媒体播放/打开/操作按钮导致的 Web 嵌套 button 错误：卡片改为 View + header-only Pressable（testID 保持在卡片容器），并补 failed 状态红色边框/图标/标题与 accessibilityLabel/busy 状态。
  - 媒体卡片 detail 行补充像素尺寸（如 1280×720）；file diff 文件行 accessibilityLabel 带路径；question 选项使用 radio/checkbox role、label 与 selected/disabled 状态；tool section toggle 补 accessibilityLabel；Gen UI plot 补 accessibilityRole/image + summary label。
  - dev-loop 验证：Web Happy Harness 9 cases 通过（新增断言播放音频后无 nested button warning；截图 `.dev-loop/artifacts/happy-harness-presentations.png` 无红色错误 toast）；iOS `happy-harness-presentations.yml` 与 `happy-harness-question.yml` 通过，截图更新到 `.dev-loop/artifacts/ios-happy-harness-*`；App typecheck 通过；App full unit 150 files passed / 1 skipped，1563 passed / 57 skipped。

- 2026-12-28：Phase 2 专用 ToolWords / ToolDetail / ToolFullPresentation 里程碑：
  - 新增 App `components/happyHarness/toolWords.ts`：官方 ToolWords 纯语义（verb/subject/mono/glyph/added/deleted/spoken），覆盖 typed presentation、内置 ToolSummary、plan progress、skill、MCP 身份、terminal input、wait subject、文件/命令 fallback，以及可打开的 workspace 文件；typed presentation cards/headers 共用同一套 ToolWords 并显示 diff 统计。
  - 新增 `components/happyHarness/toolDetail.ts`：官方 ToolDetail 纯模型（kind/toolName/status/sections），按 presentation 或工具参数构建 terminal、file change diff（hunks/unified patch 或 old/new pair）、operations、fields（值分类/深度 JSON/字段排序）、code/text/checklist/links/questions/error、错误提取、结果正文解析与 review；另实现 `happyHarnessToolFullTitle` / `happyHarnessToolFullOutcome` 的 ToolFullPresentation 语义。
  - 新增 `HappyHarnessToolRow.tsx`、`HappyHarnessToolHeader.tsx`、`HappyHarnessToolDetail.tsx`、`HappyHarnessToolGlyph.tsx`：untyped/MCP/runtime Happy Harness 工具调用在 transcript 使用专用 ToolWords 行（运行 spinner/clock glyph、失败颜色、elevated 标记、diff 计数、长按复制、文件打开按钮、深链详情），详情路由使用专用 ToolDetail screen（header card/kind/name/status pill、sections、lazy full-content、review、错误盒）与 ToolFullPresentation 标题；legacy `ToolView`/`ToolFullView` 仅继续服务非 Happy Harness 会话与旧 daemon fallback。
  - adapter 为 Agent API tool leaves 标记 `agentApi` 并保留 `elevated`/`review`；message detail route 对 Happy Harness untyped tool 切到新 header/detail，typed presentation 保持专用 rich detail；新增 `tools.activity.*` 与 `tools.detail.*` 文案覆盖全部 10 个 locale，`TranslationStructure` 支持递归本地化键。
  - fixture/tests：新增 `/dev/happy-harness-tool-detail`（plan/MCP/terminal/edit/read/review）与 dev index 入口；新增 `toolWords.test.ts` 16、`toolDetail.test.ts` 12、adapter review 测试；Web Happy Harness 10 cases 通过（新增 ToolWords 行断言与 ToolDetail 全 section 断言，截图 `happy-harness-tool-detail-{plan,mcp,terminal,edit,read,review}.png`）；新增 iOS `happy-harness-tool-detail.yml` 并回归 `happy-harness-{transcript,presentations,question,permission}.yml` 全部通过（截图 `ios-happy-harness-tool-detail-{plan,mcp,terminal,edit,review}.png`）。
  - 验证：App typecheck 通过；App full unit 152 files passed / 1 skipped，1592 passed / 57 skipped；iOS Maestro 5 个 Happy Harness flows 通过。当前 AgentWire 契约无字段的 image before/after diff、artifact update（需 CLI 不持有的 account 私钥）与官方 Desktop 独立 Task/Team 协作模型仍按既有边界未实现。

- 2026-12-28：P1/P2 复核补齐（fold/group 例外 + Agent API 历史分页）：
  - 渲染 fold/group：Happy Harness adapter 将 media/artifact/gen_ui/page/preview、agent_spawn/user_input、opaque block、file 设为独立行并打断普通 tool section；closed settled turn 按官方 iOS/Desktop 保留 media/artifact/gen_ui（Desktop/Web 另保留 page/preview），question/agent_spawn/opaque/file 常显；`View traces` opened 取消分组逐条显示；tool-only closed 仅保留最后一个实际 tool 调用（不再显示 section 汇总），trace 控制插在保留步骤前；`file_diff` 维持既定统一折叠。
  - 历史分页：App `AgentApiSessionStore` 增加 `hasMore/loadingOlder/olderError`，新增 `loadOlder()`（daemon 已支持 `before=<oldestRunId>&limit`），`refreshMessages` 合并最新窗口并保留已加载旧页与 live 消息，分页错误留在 transcript 可重试且不把整会话标为 unavailable；`AgentApiSessionController.loadOlder()`；主会话与子代理 `HappyHarnessChatList` 顶部接入 onEndReached 与 `Load older` / `Retry` 页脚（沿用既有 `session.loadOlder` / `common.retry` 文案）。
  - fixture/tests：新增 `/dev/happy-harness-paging`（主会话与子代理共用的 Agent API state 形状；失败页 Retry 后 prepend older run）与 `happy-harness-paging.yml`；adapter 新增结果例外/opened ungroup/tool-only last-call/question-delegation 测试；store 新增 older-before request、refresh 保留旧页、失败重试 3 tests；更新既有 Web/Maestro transcript/presentations flows 以验证 opened 无 section 汇总。
  - 验证：App typecheck 通过；App full unit 152 files passed / 1 skipped，1598 passed / 57 skipped；Web Happy Harness 11 cases 通过（新增 history paging；截图 `happy-harness-history-paging.png`、更新 `happy-harness-transcript-*`/`happy-harness-presentations.png`）；iOS `happy-harness-{transcript,presentations,paging,subagent,question,permission,tool-detail}.yml` 全部通过（截图 `ios-happy-harness-paging-{before,older}.png` 等）。

- 2026-12-28：P2 输出细节补齐（文件行链接 + 附件加载/失败/重试状态）：
  - 文件行链接：新增 `utils/sessionFileLinks.ts`（`path:line[:column]`、行范围、`path#Lline[-Lline]` 解析、`headerPath`、`displayMode`、`scrollOffset`），`filePathSpans` 返回完整引用且保持 `filePathFromInlineCode` 兼容；`MarkdownView`/`MessageView` 将 line/column 带入 `sessionFileHref` 路由，Happy Harness 所有文件打开入口统一解析引用；`file.tsx` 读取 `line/column`，头部显示 `path:line[:column]`，请求行优先于 diff 强制文件模式，`useFileLineScroll` 按 20pt 行高与 40pt 上留白滚动到请求行（与 iOS `FileViewer.scrollOffset` 一致）。
  - 附件下载状态：`useAttachmentImage` 增加 `retry` 并抽出 `loadAttachmentBytes`；新增 `useAttachmentDownload` 状态机（idle/downloading/downloaded/failed）与 `presentAttachmentBytes`（Web 保存/原生分享）；`FileView` 图片显示 spinner/失败覆盖层/Retry/状态文案，非图片文档显示下载按钮、下载中/失败/已下载状态并可重试打开；Agent API 用户文件块保留 attachment `ref`（`MessageFile.ref`），`AttachmentFileCard` 对无内联 bytes 的用户附件按需下载并显示失败重试；新增下载状态文案覆盖全部 10 个 locale。
  - fixture/tests：新增 `/dev/file-viewer?line=750&column=12` 与 dev index 入口、messages-demo 行引用、tools2 attachment sessionId；新增 `useAttachmentDownload.test.ts` 3、`sessionFileLinks.test.ts` 7，扩展 `filePathSpans.test.ts` 5、adapter 14；Web 目标 17 cases 通过（含 markdown 行链接、行滚动偏移 14956、附件失败/重试；截图 `file-viewer-line-focus.png`、`file-attachments.png`）；iOS `file-viewer-fixture.yml`（新增行聚焦）与新增 `file-attachment-states.yml` 通过（截图 `.dev-loop/artifacts/ios-file-viewer-line-focus.png`、`ios-tool-views-file-attachments.png`）。
  - 验证：App typecheck 通过；App full unit 154 files passed / 1 skipped，1611 passed / 57 skipped。另：现有 `tool-views.yml` 在中文模拟器因既有 "Wrote" 文本断言先失败，未作为本里程碑验收，附件状态由独立 `file-attachment-states.yml` 覆盖。

- 2026-12-28：剩余 P1/P2 复核（file diff 高亮/折叠、Gen UI 动作边界、纯待答问题会话）：
  - App `DiffText` 扩展：可选语法着色（按 file path/extension 映射语言，复用 SimpleSyntaxHighlighter tokenizer/theme colors）、`collapseAfter` 折叠（`selectVisibleDiffLines` 保持 change block 不被切开，最多 snap 200 行，附 `Show N more lines` 按钮并支持 `session.showMoreLines` 10 locale）、单 hunk 隐藏 `@@`、tool/detail 头去重、新文件 listing（无 +/- 标记与 hunk 条）；Happy Harness file_diff 卡片/详情与 ToolDetail 文件卡启用 400 行折叠，file viewer diff 启用 600 行折叠与语法色，SessionInspector 既有行为保持。
  - App 新增 `diffLanguage.ts`、`selectVisibleDiffLines` 及单测（`diffLanguage.test.ts` 1、`annotateDiff.test.ts` 新增 3）；新增 `/dev/diff-text` fixture 与 dev index 入口及 Web/iOS 验收（折叠前后 row 数、show more 文案、单 hunk 开关、new file listing、语法色截图 `.dev-loop/artifacts/diff-text-fixture.png`、`ios-diff-text-fixture.png`）。
  - Gen UI 消息动作边界：新增 `genUiActions.ts` 纯规则，消息内嵌 Gen UI 只允许 `message`（需 session）、`copy`、plain `https` `open`；`secret`/`cluster_secret`/`plugin`/`tool`/未知动作禁用并标记 accessibility disabled，避免点击无动作/打开非 https URL；新增 3 个纯单测。
  - SessionView：`hasTranscriptContent` 计入 pending Happy Harness question，避免只有待答问题、尚无消息的会话落入 EmptyMessages 而隐藏 question card。
  - 复核结论：当前 AgentWire 契约无 image before/after diff 字段、CLI 不持有 account 私钥无法 artifact update；官方 Desktop 独立 Task/Team 模型不在本轮；官方 skills slash 目录/`/v0/agents/:id/slash-commands/:name`/`tool_call_request` 预加载与 Gen UI secret/plugin 表单需共享 composer/契约 review，暂不冒充完成；本轮其余 P1/P2 新发现均已补齐。
  - 验证：App typecheck；App full unit 156 files passed / 1 skipped，1618 passed / 57 skipped；Web 定向 17 cases 通过（Happy Harness 全部、diff fixture、file viewer/line focus、附件、markdown 行链接、inspector diff）；iOS `file-viewer-fixture.yml` 通过（含行聚焦与 DiffText fixture，截图 `ios-diff-text-fixture.png`）。


- 2026-12-28：skills slash 基础交互里程碑（官方目录 + composer + Agent API/CLI 执行闭环）：
  - CLI `happy-agent/slashCommands.ts`：`happyHarnessBuiltinSlashCommands()` 发布 `compact`（kind `compaction`）与 `goal`；`discoverHappyHarnessSlashCommands()` 复用 installed skills 发现，映射为 `kind: 'skill'`、`hasArguments: true`；`runHappyAgent` 在 bootstrap slash 目录和 metadata slashCommands 中发布并合并 skills；新增 `read_skill` runtime tool（保留 `load_skill` 兼容）并加入 READ_TOOLS。
  - Agent API / 共享 wire：`UserMessage` send content 支持 `tool_call_request`（name/arguments），`happyUserInputBlocks` 转发给 Agent Base 在推理前执行；`agentApiEvents` 与 happy-wire `agentWireProjection` 保留 `tool_call_request` 块；纯文本 `/skill args` 在 CLI handler 侧仍会补 `read_skill` 请求，避免旧客户端/直接文本路径失效；无文件/工具请求时保持 plain-text content，防止重复存储。
  - App：新增 `sync/agentApi/slashCommands.ts`（解析 `/name [args]`、规范化 skill 发送文本、生成 `read_skill` tool request）与纯 `slashCommandItems.ts`；`suggestionCommands` 在 Happy Harness 下优先读取 bootstrap slash 目录（legacy metadata fallback 不变），无参命令标 `runOnSelect`；`AgentInput` 选择无参命令立即触发 `onSuggestionRun`，带参命令插入 `/name `；`SessionView.sendComposerText` 在发送时附加 tool request 并保留失败回填；Agent API store 乐观 pending 消息保留 tool_call_request；`toolWords`/`toolDetail` 将 `read_skill` 按 skill 展示。
  - fixture/tests：新增 `/dev/slash-commands` 与 dev index 入口、`command-suggestion-*` 稳定锚点、`suggestionCommands.test.ts`；扩展 slash/store/CLI 单测与 `runHappyAgent.integration.test.ts`（skill slash 触发 `read_skill` 并读取 SKILL.md）。Web 定向 slash 测试通过（截图 `slash-command-palette.png`、`slash-command-skill-inserted.png`）；iOS `slash-commands-fixture.yml` 通过（截图 `ios-slash-command-palette.png`、`ios-slash-command-compact-ran.png`、`ios-slash-command-skill-inserted.png`）。全 Web 套件已修复既有 checkout tab / session info 的 action menu 断言并通过对应定向用例；后续在既有 dev-loop 缓存 fixture 行未出现在当前列表处停止，目标 slash 用例与核心路径均通过。
  - Gen UI 动作边界补充：官方消息内嵌 Gen UI 的 `secret`/`cluster_secret`/`plugin` 分别对应 Happy Agent 凭证/secret vault 表单、Happy Cloud endpoint/SSH/git/env secret 表单、plugin setup 页面，均依赖当前契约未提供的 artifact/host/server 能力，因此消息嵌入中保持禁用；`message`/`copy`/plain `https` `open` 保持可用。
  - 验证：CLI 全量 vitest 203 files passed / 3 skipped（1750 passed / 15 skipped）；App typecheck 与 full unit 158 files passed / 1 skipped（1623 passed / 57 skipped）；happy-wire 两仓各 36 passed。

- 2026-12-28：本地部署与真实会话验证（skills slash）：
  - CLI 重新构建为 `0.14.0-cd001af0` 并部署到 `/Users/gnap/Projects/happy-coder/packages/happy-cli/dist/index.bun.mjs`；launchd `system/com.happy-cli.daemon` 运行新构建（pid 97902，control 55672 / LAN 55673，`daemon.state.json` `startedWithCliVersion=0.14.0-cd001af0`）。
  - 通过 `daemon restart-session` 重启真实 Happy Harness 会话 `cmxrkc7a0j4d8012ab3mh5fdw`（tag `73f3482a`，新 PID 98135，session log version `0.14.0-cd001af0`）；LAN Agent API bootstrap 返回 slash 目录 `compact`、`goal`、`dev-loop`（`kind: skill`）。
  - 通过 LAN Agent API `/v0/agents/:id/send` 发送带 `tool_call_request`（`read_skill`）的 `/dev-loop` 消息并轮询 `/messages`：run completed，tool call `read_skill` completed，assistant 返回 `HAPPY_SKILL_OK`。
  - 部署排障：发现并清除了因误触发 Homebrew 0.13.0 CLI 产生的临时 daemon；launchd 重新接管并确认旧会话 18384 被新进程 98135 替换。

- 2026-12-28：dev-loop / 全量 Web 套件收口：
  - 重新播种 dev-loop 后 `happy-dev-cache-{claude,codex}` 行恢复；全量套件继续暴露两个问题并修复：
    - `WorktreeTabStrip` 的长按 action menu 关闭后，残留的 120ms long-press guard 会吞掉紧接着的下一次 tab 点击；改为在 `onPressIn` 清除旧 guard（tab 与 `+` 均处理），重复 5 次 checkout-tab 用例全部通过。
    - Antigravity profile 的 action menu 测试仍使用旧的 `profile-agent-agy` 锚点；对齐统一 `ContextActionMenu` 的 `profile-choice-menu-agy`，并同步 `profile-antigravity.yml`。
  - dev-loop web Metro 启动补上 `NODE_OPTIONS=--dns-result-order=ipv4first` 与 `REACT_NATIVE_PACKAGER_HOSTNAME=127.0.0.1`，避免 Node 26 将 `--host localhost` 绑定到 `::1` 而循环等待 127.0.0.1:8082 超时。
  - 验证：`node scripts/dev-loop.mjs --keep` 全量 Web 套件 **108 passed / 16 skipped**（3.9m，cache fixture 4 个用例全通过）；重复 checkout tab 5/5；App `yarn typecheck` 通过；`scripts/dev-loop.mjs` syntax check 通过。
  - 下一项：真实 App 内 skills slash UI 验收（当前机器无法脚本化 HappyMac 原生 UI，需人工/原生自动化）与 iOS Maestro Happy Harness 回归。

- 2026-12-28：iOS Maestro Happy Harness 回归收口：
  - 发现本地 `.dev-loop` 服务端遗留了 17 个不可解密旧会话和 2 个旧机器记录（旧账号/密钥残留），App 启动后显示持续的 "Session/Machine encryption not found" 错误 toast，在 iOS 上覆盖 Settings 底部的 Developer Tools 行导致 Maestro 点击落到 toast 上；重置 `.dev-loop/server` 与 `.dev-loop/account.json` 并重新播种后 toast 消失。
  - 重跑 `node scripts/ios-sim-loop.mjs`（新账户、重装 app、Metro 8083）；随后在 Happy Dev Loop (iOS 27.2, `BB6EC539-7C2A-43EF-84CA-FC5E7489823B`) 上顺序运行并通过：
    - `happy-harness-transcript.yml`
    - `happy-harness-presentations.yml`
    - `happy-harness-question.yml`
    - `happy-harness-permission.yml`
    - `happy-harness-subagent.yml`
    - `happy-harness-paging.yml`
    - `happy-harness-tool-detail.yml`
    - `slash-commands-fixture.yml`
    - `profile-antigravity.yml`（同时验证 `profile-choice-menu-agy` 锚点修复）
  - 截图已复制到 `.dev-loop/artifacts/ios-*`（transcript collapsed/traces/tools、presentations、question、permission、subagent、paging、tool-detail、slash-command、profile-antigravity）。

- 2026-12-28：真实 App 内 skills slash UI 验收（隔离 dataKey dev-loop）：
  - `scripts/dev-loop-data-key.mjs` 从隔离 `.dev-loop/account.json` 的 32 字节账户 seed 派生 dataKey CLI 凭证（账户 content box 公钥、账号 Ed25519 公钥、持久 machineKey），由 `scripts/dev-loop.mjs` 自动写入 `.dev-loop/cli-data/access.key`；隔离 daemon 可以正常启用 LAN/Agent API（`LAN auth requires dataKey credentials` 消除）。
  - `scripts/happy-agent-e2e.mjs` 默认使用 `.dev-loop/cli-data`，支持从隔离账户自动补 dataKey 凭证、`HAPPY_DEV_LOOP_CLI_BUNDLE` 指定实际 CLI bundle、`OPENAI_COMPATIBLE_*` mock provider、临时 workspace 复制项目 `dev-loop` skill，并支持 `HAPPY_DEV_LOOP_HAPPY_AGENT_SPEC` 指定 Playwright spec。
  - 新增 `packages/happy-app/e2e/dev-loop/happy-agent-slash.test.ts`：以 `channelPriority: ['lan','server']` 打开真实 `happy-agent` 会话，`/` 面板出现 `command-suggestion-dev-loop`，选择后 composer 变为 `/dev-loop `，发送后 Agent API `/messages` 记录 user `tool_call_request(read_skill)`、执行 `read_skill` 返回 `Skill: dev-loop`，mock 回复 `MOCK_REPLY_OK`，并展开折叠的 `View traces` 验证工具行显示 `dev-loop`。
  - 验证：隔离 dev-loop 下该 Playwright 用例通过（2.0s；截图 `.dev-loop/artifacts/happy-harness-slash-real-palette.png`、`happy-harness-slash-real-inserted.png`、`happy-harness-slash-real-read.png`）；随后归档隔离会话、停止隔离 daemon/web/server/mock 并清理临时 workspace，未触碰主 daemon。

- 2026-12-28：官方 `POST /v0/agents/:id/slash-commands/:name` 直达路由：
  - CLI `daemon/agentApiTypes.ts` 增加 `invokeSlashCommand` 请求；`daemon/lanServer.ts` 新增 `/v0/agents/:agentId/slash-commands/:name`，解析 URL-encoded 名称、捕获事件 cursor，返回 202 JSON（`agent`/`profiles`/`slashCommands`/`command`/`cursor`），并映射 `absent→404`、`invalid→400`、`conflict→409`。
  - CLI `happy-agent/agentApi.ts` 实现 `invokeSlashCommand`：校验 invocation body（`mode` 结构、`arguments` 字符串/上限、`mutationId`），按当前 slash catalog 校验命令与 `hasArguments`；`compaction` 调 `compact`，skill 通过 `deliverUserMessage` 构造 `/name args` + `read_skill` tool call request（复用现有执行链路），其他命令（如 `/goal`）构造对应斜杠文本，响应返回最新 agent 快照与目录。
  - 测试：`agentApi.test.ts` 覆盖 compact/skill/goal 直达调用、参数与 mode 校验、未知命令与响应形状；`lanServer.test.ts` 覆盖 URL-encoded 名称转发、202+cursor、404/409 映射；`happy-relay/src/relay.test.ts` 覆盖经 relay 通用 HTTP 桥转发 POST slash route。CLI `yarn typecheck` 通过；CLI 3 个测试文件 132 passed / 1 skipped；relay 41 passed。

- 2026-12-28：真实 Happy Harness 会话验证问题修复（`wip/device-debug-cache` / `happy-cursor-ios`）：
  - stale row id：旧 row id 在 server delete/recreate 后仍指向已退役 id，Agent API 404 回退 legacy renderer、daemon history 被判定 absent 导致 channel 误落 server。App Agent API 寻址改走 daemon 可解析别名（`daemonTag/sessionUid/serverSessionId`），daemon 路由统一 `daemonSessionIdForRow` 并把回执映射回 row id。
  - 渲染对齐：补 agent 身份行与 trace 入口、不再单列 trace row；保留 iOS 全部 prose；工具统一为 compact 行，`agent_spawn` 用紧凑 delegated 行，移除 presentation 卡片/分组切换造成的样式闪动。
  - Agent API 缓存：MMKV 快照缓存支持冷启动先渲染；pending 乐观 user message 跨控制器重建保留、进入 run 后移除；流式写入防抖 1.2s + 最长 15s 落盘，后台/停止/HMR 立即 flush；打开会话与回前台会刷新快照；daemon cursor 与缓存一致时跳过 messages，不一致时只拉最新 5 runs 合并并保留旧历史，同时移除冗余 health RTT 与初始化阶段重复 refresh。Debug 实测 cursor 一致打开约 107ms，cursor 变化时请求只有 `bootstrap` + `messages?limit=5` + SSE。
  - 验证：App typecheck；App full unit 161 files / 1643 tests passed；Debug reload / 冷缓存 / 刷新 / 切走落盘实测；已合并到 `happy-cursor-ios` 并推送 `wip/device-debug-cache` 与 `happy-cursor-ios`。

- 2026-12-28：Happy Harness 子 Agent 实际模型可见性：
  - provider patch 透传实际服务模型：Anthropic/Claude 从 `message_start.message.model`、Claude Agent SDK init/assistant、Chat Completions `chunk.model`、Responses `response.model`、Claude Code ACP `session_model_update`，统一产出 `session_model` 事件。
  - CLI：`create_agent` 仅将选择模型写入 `startModel`，收到 provider 实际模型后通过 `updateSubagentById({ model })` 更新 agentState/日志 metadata/Agent API；`create_agent` 结果返回实际模型；主会话 turn-end usage 写入 `model/model_key`。
  - App：新增共享 alias 规则（`opus` ↔ `claude-opus-4-8` 不标降级，`claude-opus-5-5` → `claude-opus-4-8` 标降级）；`HappyHarnessDelegatedRow`、activity rail、agents 列表、子 Agent 详情统一显示实际模型并以 warning 色标记降级；主会话 header mismatch 也复用 alias 规则。
  - 验证：CLI typecheck + `runHappyAgent.integration` 20 / mapper 18 通过；App typecheck + full unit 1645 passed；Web dev-loop 定向 `subagent`/presentations/activity-rail 通过。


- 2026-12-28：diff 行高波动收口：
  - `DiffText` 与 `DiffView` 在非 wrap 模式下对代码行显式使用共享 `DIFF_LINE_HEIGHT`（20），不再依赖浏览器字体度量取整；hunk band 保持 32，wrap 模式保持自适应行高。
  - 验证：App typecheck；inspector/diff 相关 5 个定向用例 `--repeat-each=3` 共 15 passed；全量 Web dev-loop `109 passed / 17 skipped`。

- 2026-12-28：模型可见性收尾与 macOS 右栏遮挡修复：
  - 确认截图中的“遮蔽”是 macOS 右栏外层卡片默认 column 布局把 `SessionInspector` 的 `flexBasis: width` 当成高度；改为 `flexDirection: row` 后右栏 Activity 列表铺满卡片高度（`901d1a94f`），并保留 iOS bottom safe-area inset 修复。
  - 模型可见性经 `a12eaa5ae` 合并到 `happy-cursor-ios`；CLI `bc74e30f8` 已提交/推送 `feature/cursor-agent`，三个分支已推送（`wip/device-debug-cache` `901d1a94f`、`happy-cursor-ios` `73f8efb59`、`feature/cursor-agent` `bc74e30f8`）。远端/本地 daemon 尚未 rebuild/restart，真实会话模型可见性待部署复验。
  - 验证：App typecheck + full unit 1645 passed；CLI typecheck + integration/mapper 38 passed；Web dev-loop 定向 subagent/presentations/activity-rail 3 passed；全量 Web 套件仍有既有 diff-row 20/21 断言波动。

- 2026-12-28：Happy Harness Compact 命令 / 自动 Compact / 上下文窗口收口：
  - CLI 新增 `happy-agent/modelContext.ts`：`deepseek-flash[1m]` 等 `[...]` opt-in 后缀解析为真实窗口（1M），支持 `CLAUDE_CODE_MAX_CONTEXT_TOKENS` 显式上限；自动压缩阈值按 `CLAUDE_CODE_AUTO_COMPACT_WINDOW`（当前 profile 900000）→ 模型目录 `autoCompactWindow` → 窗口 75% 的顺序解析。`DeepSeekRuntime` 保留 `contextModelFor` 记录 provider 归一化前的原始模型名（`deepseek-flash[1m]`），不再因去掉后缀误判为 200k。
  - CLI runner：metadata `models[].contextTokens`、turn-end usage `context_window_tokens`、Agent API `context.contextWindow` 统一发布主/子 Agent 窗口；自动 Compact 使用主/子 Agent 各自阈值；Compaction 完成后立即发布 `agent.context.updated` 的估算新上下文；`/compact` 走 send 路径时也会产生用户消息回显并进入 standalone compaction run（App 端改走官方 `/slash-commands/:name` 直达路由，不再额外插入 `/compact` 用户气泡）。
  - CLI 身份修复：local-first 会话 adopted 服务端会话后，`HappyHarnessAgentApiEventProducer` / `HappyHarnessAgentApi` 动态读取当前 `session.sessionId`，避免 Agent API 事件 agentId 仍为 local-first uid 而被 App store 丢弃。
  - App：Agent API client/store/controller 支持 `invokeSlashCommand`；SessionView 对非 skill slash 命令走官方直达路由，context meter 优先使用 Agent API `bootstrap.context.contextWindow/contextTokens` 与 token 显示；修复 HTTP `/send` 响应晚于 SSE 接受事件时把已进入 run 的用户消息重新塞回 pending 导致双气泡的问题。
  - 验证：CLI typecheck + modelContext/harnessEnv/agentApi/agentApiEvents/mapper/runHappyAgent.integration 共 87 passed；App typecheck + full unit 162 files / 1647 passed（57 skipped）；Web 全量 dev-loop 109 passed / 17 skipped，最终定向 compaction/slash 3 passed（截图 `turnfold-baseline-web-compaction.png`、`compaction-detail-web-*.png`）；真实隔离 dev-loop + mock OpenAI-compatible provider E2E 2 passed（手动 `/compact` + 950k 自动 compact，上下文窗口 1M、running/completed 回显、无重复用户气泡；截图 `happy-harness-compact-manual-web.png`、`happy-harness-compact-running-web.png`、`happy-harness-compact-auto-web.png`）；iOS Maestro `compaction-detail.yml`、`compaction-row.yml` 通过（截图 `.dev-loop/artifacts/ios-compaction-detail.png`、`ios-compaction-row.png`）。`turn-fold-baseline.yml` 在既有 `agent-failure-action-tool-only-error` 断言处失败，未触及本轮 compaction 分支，改用聚焦 flow 验证 compaction row/detail。

- 2026-12-28：部署 Compact/上下文窗口 CLI 到本地 launchd daemon 并复验真实会话：
  - 通过终止旧 daemon 进程让 launchd `com.happy-cli.daemon` 自动拉起新构建，`daemon.state.json` 记录 `startedWithCliVersion=0.14.0-324d9172`（pid 13782，control 55672 / LAN 55673）。
  - `daemon restart-session cmxrkc7a0j4d8012ab3mh5fdw` 重启真实 Happy Harness 会话（新 pid 13938，tag `73f3482a-a40f-490b-b3b3-eded1e89bc4b`）；日志确认 CLI/daemon 均为 `0.14.0-324d9172`。
  - 通过 LAN Agent API 验证 restarted 会话：bootstrap 返回 `compact:compaction`/`goal`/`dev-loop`，发送验证 prompt 后 run completed、回复 `COMPACT_DEPLOY_OK`，usage `context_window_tokens=1000000`、`contextWindow=1000000`、`model=deepseek-flash`，证明 `deepseek-flash[1m]` 窗口在新会话进程正确解析并发布。

- 2026-12-28：`GET /v0/config` 模型目录与 `POST /v0/agents/:id/compact` 官方响应：
  - CLI 新增 `happy-agent/daemonConfig.ts`：`emptyHappyHarnessDaemonConfig()` 与 `buildHappyHarnessDaemonConfig(runtime)` 按官方 `DaemonConfig` 形状发布当前 profile 的 `defaults`、`models`（resolved concrete model id 为 key，含 `contextWindow`/`autoCompactWindow`/`efforts`/`defaultEffort`/`serviceTierOptions`）和 `providers.happy`；`runHappyAgent` 将 `getConfig` 接到 Agent API `config` op。`modelTiers.selectHappyModelCode` 能识别官方 client 从目录选择的 concrete model id 以及 `deepseek-flash[1m]` 等 context 拼写。
  - daemon `lanServer.ts` 新增需 bearer token 的 `GET /v0/config`（支持 `?agentId=` 选中 happy-agent profile；无参数选首个 live happy-agent；失败时回退最后成功目录，冷启动回退合法 disabled 空目录）；`daemon/agentApiTypes.ts` 增加 `config` op。
  - CLI `runHappyAgent.ts` 在 `beforeCompaction` 发出 running envelope 后取出 `HappyHarnessAgentApiEventProducer.compactionResponse(compactionId)` 快照，通过 waiter/active snapshot 解析 `compact` op；slash-command `/compact` 走 `startCompaction` 保持 202 非等待语义。`agentApi.ts` 的 `compact` op 返回官方 `AgentCompactResponse`（`agent`/`run`/`message`/`profiles`/`slashCommands`），daemon `/compact` 追加事件 `cursor`，响应与 SSE 共用同一 message id/run id；超时映射 `504`。
  - 测试：CLI build/typecheck 通过；Happy Harness 全量测试 31 files / 199 passed（1 skipped），另跑 `lanServer` 等定向 5 files / 156 passed；`runHappyAgent.integration` 24 passed（覆盖 `config` 200k 默认窗口与 150k 自动 compact 阈值映射、direct `compact` 响应与 SSE id 一致）。实现提交时未部署/重启本地 daemon；部署复验见下条。

- 2026-12-29：部署 `/v0/config` 模型目录与 `/compact` 官方响应 CLI 并复验真实会话：
  - 重新构建 CLI `0.14.0-2699754e`（`packages/happy-cli/dist/index.bun.mjs`），通过终止旧 daemon 进程让 launchd `com.happy-cli.daemon` 自动拉起新进程（pid 31531）；`daemon restart-session cmxrkc7a0j4d8012ab3mh5fdw`（generation 25）重启真实 Happy Harness 会话，新 pid 31682（tag `73f3482a-a40f-490b-b3b3-eded1e89bc4b`）。
  - 通过 LAN Agent API 认证复验：未认证 `GET /v0/config` 返回 401；`GET /v0/config` 与显式 `?agentId=cmxr...` 均返回官方 `{config}`，`defaults={providerId:'happy', modelId:'deepseek-flash', effort:'medium', permissionMode:'auto'}`，`models['deepseek-flash']={name:'deepseek-flash[1m]', contextWindow:1000000, autoCompactWindow:900000, defaultEffort:'medium', efforts:[off,minimal,low,medium,high,xhigh,max]}`，`providers.happy` enabled 且 type=`openai_compatible`。
  - `POST /v0/agents/cmxrkc7a0j4d8012ab3mh5fdw/compact` 返回 200，包含 `agent`/`cursor`/`message`/`profiles`/`run`/`slashCommands`；`agent.status=working`，`cursor` 为字符串，`run={id:'turn:eknxw2ub0hxu18tnppt48ygv', status:'running', reason:null, endedAt:null, usage:{}, costUsd:null}`，`message={id:'compaction:ch76bqqpk8baud9r7rjt34xx', role:'service', runId:'turn:eknxw2ub0hxu18tnppt48ygv', block:{trigger:'manual', status:'running', tokensBefore:18065}}`；响应 message id 在 `/messages` 投影中可见，随后 compaction 状态 completed（`18065 → 4133`，run status completed）。
  - 验证用临时脚本已删除；未改动 happy-server、stable Metro 或无关会话。

- 2026-12-29：剩余官方 Agent 级 daemon 路由与 `PATCH /v0/config` 范围确认及实现：
  - 范围确认：实现官方 client 的 Agent 级读/变更/活动/usage/process-stop 路由与 `PATCH /v0/config` 可配置子集；明确排除 `POST /v0/agents`、项目/workspace/bot/task/team/cloud、desktop bootstrap、pull `/v0/events`、provider 登录/账户/onboarding/profile、live sessions、bridges、attachments/media/artifacts/surfaces/skills。
  - CLI daemon：新增 `GET /v0/agents/:id`、`GET /v0/agents/:id/activity`、`GET /v0/agents/:id/usage`、`POST /v0/agents/:id/{read,archive,unarchive,reorder,subtask-reorder}`、`DELETE /v0/agents/:id/processes/:processId`、`PATCH /v0/config`；在 Agent responses 注入 `lastCursor`，activity 响应注入子 Agent `lastCursor` 并学习子 Agent owner（含 activity 读取）。relay 通用 HTTP bridge 覆盖 GET/POST/PATCH/DELETE 新路径，无需改 relay 生产代码。
  - CLI session `HappyHarnessAgentApi`：新增官方 Agent snapshot 字段与进程内版本链；read/archive/unarchive/reorder/subtask-reorder 在 `agentOverrides` 上按 LWW/版本 bump 合并并发出 `agent.updated`（含 previousVersion/version/mutationId/changes/updatedAt）；archive abort 运行中 turn；decimal order key 用于 reorder/subtask-reorder；activity 返回子 Agent 快照与 processes callback（当前 runner 为空列表，未知 process 映射 404）；usage 返回 context + `{}`。
  - CLI `daemonConfig`：`HappyHarnessConfigPatchStore` 校验/合并 `defaults`、`settings`、`theme`、`permissions`、`workspace`、`features`、`network`、`node.name`、已发布 provider enabled；`api`/`mobileConnector`/`p2p`/`voice` 拒绝为 409，非法输入 400；覆盖跨 runtime 重建保留；成功发 `config.updated`（`happy-wire` 增加 `config.updated` known event）；`GET /v0/config` 与 PATCH 共享 store。
  - 测试：CLI `src/happy-agent` + `src/daemon` 全量 66 files / 613 passed（14 skipped），目标 `agentApiEvents`/`daemonConfig`/`agentApi`/`lanServer`/`runHappyAgent.integration` 5 files / 180 passed（1 skipped）；`happy-wire` 36 passed；relay `bun test` 66 passed（239 expect）；CLI `tsc --noEmit` + build 通过。CLI commit `67346f1ba` 已推送 `feature/cursor-agent`；随后完成部署复验并修复 socket `conflict` reason，见下条。

- 2026-12-29：部署剩余 Agent 级路由与 `PATCH /v0/config` 并复验真实会话：
  - 先部署 `0.14.0-67346f1b` 复验时发现 session socket 转发的 `reason` allowlist 缺少 `conflict`，导致不支持的 PATCH 字段返回 `502` 而非 `409`；修复 `unixSocketServer.ts` 并增加测试（`unixSocketServer.test.ts` 12 passed），提交 `ba2c27960` 并推送 `feature/cursor-agent`。
  - 重新构建 `0.14.0-ba2c2796`，launchd 自动拉起新 daemon（pid 50877，`startedWithCliVersion=0.14.0-ba2c2796`）；`daemon restart-session cmxrkc7a0j4d8012ab3mh5fdw`（generation 27）重启真实 Happy Harness 会话（pid 51125，tag `73f3482a-a40f-490b-b3b3-eded1e89bc4b`）。
  - LAN Agent API + SSE 实测通过：`GET /v0/agents/:id` 返回完整官方字段（version/orderKey/archivedAt/lastCursor/createdAt/processes/subagents/slashCommands/profiles）；activity 返回 `subagents=0`、`processes=0`；usage 返回 `context=null`（重启后尚无 inference）+ `usage={}`；read 返回 unread null 且 version bump；reorder 返回 orderKey `5`；subtask-reorder 在主会话无子 Agent 时以 main fallback 验证返回 subtaskOrderKey `5`；archive/unarchive 返回 archivedAt 并 GET 反映/清除；未知 process DELETE 返回 404；SSE 收到 5 个 `agent.updated` 与 2 个 `config.updated`；末次 bootstrap 200。
  - `PATCH /v0/config` 实测：settings/theme/defaults/provider enabled 切换写入并可由 GET 读回，恢复后回到原值；非法 modelId 返回 400；unsupported voice 返回 409。验证脚本已删除，未改动 server/stable Metro/无关会话。

- 2026-12-29：后台 process registry 与 activity processes 填充：
  - 新增 CLI `happy-agent/backgroundProcesses.ts`：`HappyHarnessProcessRegistry` 实现官方 `BackgroundProcess` 形状（`id`/`agentId`/`command`/`status`/`exitCode`/`version`/`startedAt`/`endedAt`），支持 Agent Base internal id → Agent API id 映射、按 agent 过滤、newest-first 排序、running count、bounded exited history、幂等 exit/stop（SIGTERM→SIGKILL 由 tools shared stop helper 完成）、未知/错属 process 报错。
  - `tools.ts` Codex `exec_command`：yield 后仍运行的 session 注册为后台 process（foreground/已退出命令不注册）；child close/error 记录 exitCode/endedAt 并 settle registry；`kill_session` 与 API stop 共用 stop helper；`write_stdin`/poll 结果不受影响。
  - `runHappyAgent.ts`：registry 挂入 main/child agent id 映射与 Agent API；`getProcesses` 填充 `GET /v0/agents/:id/activity`、Agent snapshot `processes.running` 计数；`stopProcess` 走真实 registry；启动/退出发 `process.started`/`process.exited`（并更新 `agent.updated` processes 计数）；`happy-wire` 增加 `process.started`/`process.updated`/`process.exited` known events。
  - 测试：新增 `backgroundProcesses.test.ts`（生命周期/过滤/stop/版本/事件/cap）、扩展 `tools.test.ts`（Codex yielded exec session 注册与 stop）、`agentApiEvents.test.ts`（process event schema）、`runHappyAgent.integration.test.ts`（Codex runtime 真实 tool → getActivity processes → stopProcess → exited/计数）；CLI `src/happy-agent` + `src/daemon` 全量 67 files / 618 passed（14 skipped），目标 5 files / 70 passed；`happy-wire` 36 passed；CLI typecheck/build 通过。CLI commit `66d904324` 已推送 `feature/cursor-agent`；尚未部署到本地运行 daemon（当前 deployed `0.14.0-ba2c2796`）。

- 2026-12-29：部署后台 process registry CLI 并复验：
  - 重新构建 `0.14.0-66d90432`；launchd 自动拉起新 daemon（pid 29614，`startedWithCliVersion=0.14.0-66d90432`），`daemon restart-session cmxrkc7a0j4d8012ab3mh5fdw`（generation 28）重启真实会话（pid 29704）。
  - 真实会话 LAN Agent API 复验：bootstrap 200；`GET /v0/agents/:id` agent version/processes `{running:0}`/slashCommands 正常；`GET activity` `subagents=0`、`processes=0`；未知 process DELETE 返回 404。当前真实会话 profile 为 `openai_compatible`（Claude tool surface，无 `exec_command`），因此进程运行态验证使用隔离 dev-loop + 同版本 bundle 的 Codex-surface 临时会话完成。
  - 隔离 Codex process registry 实测：以 `CODEX_API_KEY`/`OPENAI_BASE_URL`/`CODEX_MODEL=gpt-6.2-sol` 启动临时 happy-agent（providerType codex），通过 Agent API send 发送 `tool_call_request(exec_command, cmd=printf registry-ready; sleep 30, yield_time_ms=200)`：`GET activity` 观察到 running process（id `1`、agentId 为 session id、startedAt、version `1798501617135-0001`），Agent snapshot `processes.running=1`；`DELETE /processes/1` 返回 exited（version `1798501617369-0002`、exitCode null、endedAt `1798501617369`），activity 保留 exited 行、`processes.running=0`；SSE 收到 `process.started` 1 次、`process.exited` 1 次。
  - 清理：临时会话已 archive，隔离 daemon、临时 workspace 和隔离 dev-loop server 已停止/删除；临时验证脚本已删除，stable daemon/session 保持运行，未触碰稳定 Metro。

- 2026-12-29：扩展 Claude/legacy Bash 后台执行与 process 支持：
  - `tools.ts` 新增共享 `createBackgroundBashManager`：`run_in_background` 命令以 detached bash 启动，缓存 stdout/stderr（bounded）、跟踪退出码/endedAt、通过共享 registry 发 process.started/exited，并支持 stop（SIGTERM→SIGKILL）；foreground `Bash`/`bash` 行为保持不变。
  - Claude surface：`Bash` 增加 `run_in_background` 参数，返回 `backgroundTaskId`/`process_id`/`status`；新增官方 `TaskOutput`（可选 block/timeout 等待输出）与 `TaskStop` 工具。legacy surface：`bash` 增加 `run_in_background`，新增 `bash_output`/`kill_bash` 工具。`toolPolicy` 将 `TaskOutput`/`bash_output` 归为 read，`TaskStop`/`kill_bash` 仍走 shell 权限。
  - `runHappyAgent.integration.test.ts` 增加 Claude surface 真实工具链路：`tool_call_request(Bash run_in_background)` → activity running process → agent running count 1 → stopProcess → exited/0；工具单测覆盖 Claude/legacy 后台启动、输出读取、TaskStop/kill_bash 与 registry 状态。
  - 测试：CLI `src/happy-agent` + `src/daemon` 全量 67 files / 621 passed（14 skipped）；目标 tools/integration/policy 测试通过；`happy-wire` 36 passed（本轮未改 wire）；CLI typecheck/build 通过。CLI commit `8a64c4ced` 已推送 `feature/cursor-agent`；尚未部署（当前运行 daemon 为 `0.14.0-66d90432`）。

- 2026-12-29：部署 Claude/legacy Bash 后台支持并复验真实会话：
  - 重新构建 `0.14.0-8a64c4ce`；launchd 自动拉起新 daemon（pid 41095，`startedWithCliVersion=0.14.0-8a64c4ce`），`daemon restart-session cmxrkc7a0j4d8012ab3mh5fdw`（generation 29）重启真实会话（pid 41176）。
  - 真实会话（profile `deepseek-flash` / Claude surface）复验：通过 Agent API send 发送 `tool_call_request(Bash, command=printf claude-bg-live; sleep 30, run_in_background=true)`；`GET activity` 出现 running process（id `ragzkzlyp296m671wmwj7yxf`、agentId 为 session id、startedAt `1798504178349`、running version `1798504178349-0001`）；Agent `processes.running=1`；`DELETE /processes/:id` 返回 exited（version `1798504178368-0002`、exitCode null、endedAt `1798504178368`），activity 保留 exited 行、Agent `processes.running=0`；SSE 收到 `process.started` 1 次、`process.exited` 1 次；最终 Agent status `idle`、bootstrap 200。无残留 `claude-bg-live` 进程，临时脚本已删除。
  - legacy surface 的 `run_in_background`/`bash_output`/`kill_bash` 由工具单测覆盖；当前真实会话为 Claude surface。CLI commit `8a64c4ced` 已推送 `feature/cursor-agent`。

- 2026-12-29：后台进程退出自动通知与更完整的输出交互：
  - `backgroundProcesses.ts` registry `started()` 增加 `readOutput` 快照回调；进程退出时读取 stdout/stderr 并作为第 4 个参数传给 `onExited`，保持退出事件/版本链/幂等 exit 行为不变。
  - `runHappyAgent.ts` 在 `processRegistry.onExited` 后调用 `notifyBackgroundProcessExit`：跳过正在退出的 session；生成含 `Background process <id> exited with code ...`、`Command:`、`Output:`（combined stdout/stderr，最多 4000 chars，空输出显示 `[no output]`）和 surface 对应输出工具提示（Claude `TaskOutput`、legacy `bash_output`、Codex `write_stdin`）的隐藏 user message（`metadata: { hideFromUser: true, backgroundProcessId }`），按 process owner 发给主 Agent 或对应子 Agent。
  - `tools.ts`：共享 background Bash manager 的 snapshot 增加 combined `output` 字段（stdout + `[stderr]` 段），`TaskOutput`/`bash_output` schema 与 `toLLM` 使用该字段；Codex exec session 保留 recent transcript（最多 256k chars）用于退出通知，即使 poll 已 drain 当前 output 也仍可读取。
  - 测试：`backgroundProcesses.test.ts` 覆盖退出输出快照；`tools.test.ts` 覆盖 `TaskOutput`/`bash_output` 的 combined `output`；`runHappyAgent.integration.test.ts` 增加真实 Claude surface 后台命令退出自动通知用例（隐藏 user message 含 command/exit code/output/TaskOutput 提示，activity 记录 exited）。全量 `src/happy-agent` + `src/daemon` 67 files / 622 passed（14 skipped）；断言补充后定向 `tools`/`backgroundProcesses`/`runHappyAgent.integration` 3 files / 42 passed；CLI typecheck/build 通过。CLI commit `bd7cdd6cc` 已推送 `feature/cursor-agent`；尚未部署（当前运行 daemon 为 `0.14.0-8a64c4ce`）。

- 2026-12-29：部署后台进程退出通知 CLI 并复验真实会话：
  - 重新构建 `0.14.0-bd7cdd6c`；通过终止旧 daemon 进程让 launchd 自动拉起新 daemon（pid 55240，`startedWithCliVersion=0.14.0-bd7cdd6c`）；`daemon restart-session cmxrkc7a0j4d8012ab3mh5fdw` 接受 generation 30，真实 Happy Harness 会话新 pid 55302（tag `73f3482a-a40f-490b-b3b3-eded1e89bc4b`）。
  - 真实会话（Claude surface）通过 LAN Agent API 复验：`GET /v0/agents/:id` 返回 status `idle`、`processes.running=0`、`archivedAt=null`；发送 `tool_call_request(Bash, command="printf live-bg-notice-...; exit 0", run_in_background=true)` 后 activity 出现 process（id `dannfo7nmek5kbwzmx6cl5jo`、startedAt `1798507451531`、version `1798507452242-0002`、status `exited`、exitCode `0`、endedAt `1798507452242`）；最终 Agent `processes.running=0`、status `idle`。
  - 通知验真：Agent API `/messages` 投影未暴露额外隐藏 user 气泡（原 send 请求仍是该 run 唯一 user message），但模型随后在同一 run 的 reasoning 中写出“User just informs background process exited”，并回复包含准确 process id、`live-bg-notice-...` 输出与 `exited exit 0`，确认隐藏退出通知已送达模型且未污染用户可见消息投影。验证脚本已删除，未触碰 server/stable Metro/无关会话。

- 2026-12-29：修复 iOS `turn-fold-baseline.yml` 测试债：
  - 根因 1：`useDemoMessages` 固定使用 `demo-messages-session`，失败操作按 session/message 持久化在模拟器 App 数据中；重复运行 flow 时 `tool-only-error` 已处于 `Retried`，因此 action 按钮按设计消失，触发旧断言失败。`useDemoMessages` 支持可选 sessionId，`turn-fold-baseline.tsx` 每次 mount 生成新的 fixture session，隔离已持久化的 failure resolution。
  - 根因 2：fixture 的 `now` 是 module 级时间戳，长原生 flow 复用同一 JS bundle 数分钟后，`mixed-summary` 的 live turn 因静默超时被判定 settled，`tool-section-summary` 不出现。fixture 按 state 打开时刻平移所有消息/tool/compaction 时间戳并保持 duration，同时用 `fixtureNow` 构造 session metadata/updatedAt/thinkingAt。
  - 验证：`yarn typecheck` 通过；Web dev-loop 全量 109 passed / 19 skipped（含 turn fold baseline、tool-only、mixed-summary）；iOS Maestro `.maestro/turn-fold-baseline.yml` 全流程通过（含所有 fixture，至 outside-failure retried），22 张截图复制到 `.dev-loop/artifacts/turnfold-baseline-ios-*.png`。临时 dev-loop server/web/Metro-8083 已清理，stable Metro 8081 未触碰。

- 2026-12-29：真实会话 4ae7f640 收口修复（模型显示、重复消息/过期行、路径预填、macOS 选择）：
  - 主 Agent 显示实际模型：CLI `runHappyAgent` 将 provider 实际回报模型写入 Agent API context，App `SessionView`/Session Info 优先使用 Agent API run usage/context；profile tier 别名（如 `opus`）不标红，具体模型降级保留 warning 色（App `6b4da90b7`、CLI `6e358fb9c`）。确认 4ae7f640 的 `opus` 来自 profile 配置别名，实际 usage 为 `GLM-5.3-FP8`，不是子 Agent 污染。
  - 会话行与 Agent API 历史：daemon roster 导入的 server 行不再误标为 daemon origin；full refresh 只保留 local-first 行；有响应的机器按完整 roster 清理 stale daemon 行（2 分钟宽限）；CLI `routeIncomingMessage` 用 `body.localKey` 回补缺失 wire `localId` 并对日志去重；`happy-wire` 历史投影按 message id 去重，App `dedupeAgentWireRuns` 在加载/刷新/翻页时跨 run 去重并丢弃空 `standalone:pending`（App `6b4da90b7`、CLI `6e358fb9c`）。Debug/Release 缓存验证：4ae7f640 不再出现重复 user message 或 standalone pending run。
  - 路径预填：new-session route param 只初始化一次，用户编辑 workspace path 不被覆写；App/CLI 对 `~`、`$HOME`、`${HOME}` 统一展开，CLI daemon 启动、工具与 sandbox 路径使用同一绝对目录；显示回 `~` 只在目录边界替换（App `6b4da90b7`、CLI `6e358fb9c`）。
  - macOS 鼠标选择：`@/utils/platform` macOS compat 补齐 `usesMouseTextSelection`；`MarkdownView` 在 macOS 使用单个原生 `EnrichedMarkdownText`（无自定义 options/mermaid/svg/math 块时），支持跨段落/列表/代码块连续拖选，Debug 与 Release 均使用该路径（App `0591a5c6b`）。
  - 验证与部署：App typecheck + full unit `1662 passed`；CLI typecheck + userPath/runHappyAgent.integration/ApiSession 相关 `58 passed`；happy-wire projection `6 passed`；happy-wire 与 CLI bundle 重建为 `0.14.0-6e358fb9`，本地 launchd daemon 重启为 pid `82633`（CLI version `0.14.0-6e358fb9`，HTTP 55672）；HappyMac Release 重建并替换 `/Applications/HappyMac.app`（bundle 含新标记，Release pid `88163` 启动后无 JS 异常）；`wip/device-debug-cache`、`happy-cursor-ios`（`0ad7f3c60`）、`feature/cursor-agent` 均已推送。

- 2026-12-29：复核剩余阻塞/暂缓项（对照官方 `@slopus/happy-agent-client@0.0.188` 与本地实现）：
  - image before/after diff：官方 `ToolPresentation` union 仍无 image comparison/diff 类型（仅文本 `file_diff` 与 `media`），protocol fixtures 无相关字段；保持阻塞于契约，未改代码。
  - artifact update：官方 client 已定义 `/v0/artifacts` 版本目录与 `updateArtifact` / `saveArtifactSecretAction`，但 happy-cli daemon 与 happy-server 均无 `/v0/artifacts`、`/v0/secrets`、`/v0/cluster/secrets`、`/v0/plugins` 路由；happy-server legacy `/v1/artifacts` update 只接收加密 header/body + expected version 且 `dataEncryptionKey` 在 create 时固定，CLI 无 account 私钥无法重加密既有 artifact；按 2026-12-29 用户指示 Happy Cloud 强绑定特性暂缓，未改代码。
  - Gen UI secret/cluster_secret/plugin：官方 README 明确 direct-chat message embed 只启用 `message`/`copy`/plain https `open`，与现有 `genUiActionEnabled` 一致；artifact `secret` action、cluster secret catalog、plugin install/capabilities 依赖本地 daemon/server 尚无的能力面；保持禁用/暂缓，未改代码。
  - Claude/Claude Agent SDK 扩展当时按 2026-12-28 用户指示暂缓（随后 2026-12-29 完成 C1–C4，见下方条目）；Desktop Task/Team 与 legacy harness 迁移维持范围外。未发现可在不新增契约/服务端/密钥能力的前提下直接解锁的剩余项。

- 2026-12-29：Claude / Claude Agent SDK 扩展 C1–C4 完成并部署：
  - C1 `400c19e2c`：升级 `@slopus/happy-providers` 0.0.65，重放并迁移 `patches/@slopus+happy-providers+0.0.65.patch`（保留实际模型透传、reasoning null 防护、Codex auth symlink、模型兼容性、Claude OAuth refresh 生命周期保护等本地补丁），补 root `zod` 解决 hoisted ACP SDK 解析。
  - C2/C3 `147580f90`：CLI `providerUsage` 接入 Claude `fetchClaudeProviderUsage`（usage endpoint + inference header fallback）、credits/exhausted/plan 映射、`retryAt`/拒绝退避、API key/自定义 endpoint 不探测；daemon Unix socket 汇总并重放 provider usage；主 Happy Harness provider 与 `claude-code`/`codex-cli` 子 Agent `onAccountUsage` 全部接入。真实 `claude-code` Agent SDK 对齐验证覆盖 MCP Happy 工具、mid-turn steering（修复 SDK 首条 result 提前结束 ACP prompt）、权限模式映射（`auto`→`default`，修复 Claude Code auto safety check 拒绝 MCP 工具）、模型/effort 切换与真实模型/context 元数据；更新 provider patch。
  - C4 `9e91797a7`：新增 `claudeSettingsEnv.ts` 读取 `CLAUDE_CONFIG_DIR`/`~/.claude/settings.json` 的 string env（1MB 上限、非法文件忽略），按 profile env > settings env > 继承环境合并，并用 `HAPPY_PROFILE_ENV_KEYS` 标记 profile 显式项、profile 切换同步更新 marker、`create_agent` 显式传 child profile keys；非 Claude profile 不读取；`foreignHarnesses` 保留模型 `contextWindow`，`claude-code` 子 Agent 的 `contextWindow`/`autoCompactWindow` 按模型窗口发布并在 follow-up 模型切换时更新。
  - 验证：CLI typecheck/build 通过；C2/C3 单元测试 62 passed，真实 Claude Code Agent SDK 3 个集成用例通过；C4 单元测试 33 passed、集成测试 5 passed（含 3 个真实 Claude Code 用例，100 万 contextWindow 断言）；本地 daemon bundle 重建为 `0.14.0-9e91797a` 并由 launchd 拉起 pid `7147`，现有会话 PID 保持不变。CLI 提交仅在 `feature/cursor-agent` 本地（ahead 3，未推送）。

- 2026-12-29：Happy Harness 本地发送失败反馈修复（App `cb0935579`）：
  - 根因：有 Agent API 快照但 availability 为 `unavailable`（daemon 离线/网络断开）时，`sync.sendMessage` 回落到 legacy outbox；Happy Harness transcript 只渲染 Agent API state，旧 optimistic 消息不可见且 composer 被清空；同时 `AgentApiSessionStore.send` 失败时直接删除 optimistic pending，既没有失败气泡也没有重试入口。
  - 修复：Happy Harness 存在 Agent API 快照时发送统一走 Agent API（包括 unavailable/无 active controller）；无目标时立即在 retained snapshot 记录失败 pending，有目标时用 detached store 发送并在失败时保留状态；失败 pending 写 `localSend { status, error }`，随 snapshot/cache/controller 重建保留；重试复用相同消息 id、内容/附件、mode/profile/clientMetadata；`MessageView` 对失败消息显示红色警告与 `Failed to send – tap to retry` 并可点击重试；子 Agent 失败时不再把文本重复回填到 composer。
  - 验证：App typecheck；`sources/sync` 1044 tests passed；Agent API + Happy Harness 单测 116 passed；新增 fixture `?failed=1` 与 Playwright 用例通过，截图 `.dev-loop/artifacts/happy-harness-failed-send.png`；全量 dev-loop 曾有一个无关的 `jump back with the round button` 用例偶发失败，单独重跑通过；隔离 dev-loop 服务已停止。App 提交已推送 `origin/wip/device-debug-cache` 并合并推送 `origin/happy-cursor-ios`（`12afcdb09` / `761638d6f`）。

- 2026-12-29：真实会话 / 网络 / 渲染收口修复（App `bff2b50af`、`cf39fca16`、`426183d48`、`78abc2f27`、`2c2f1a56c`、`29f0a8374`；CLI `3de8854f6`、`96c21835e`、`98fe22c9e`、`20ca2292a`）：
  - 渲染：macOS 用户气泡按内容宽度收缩，表格保持 RN table renderer 且表头可换行不再被行高截断（`bff2b50af`）；macOS 跑马灯改为 native-animated clipped glyph copies，避免逐帧 Reanimated/Fabric commit，并每 30s 清理 React dev user timing 防止 Debug 会话内存持续增长/卡顿（`29f0a8374`）。
  - 会话与网络：daemon tail/replacement 读不再过滤已持有消息，修复跨 App 发送的 user message 消失（`cf39fca16`）；仅真正 background 转换挂起 App，inactive overlay 不再触发 45s socket reset，静默 socket 强制重连前先健康探测（`78abc2f27`）。
  - Happy Harness steering 与模型：Agent Base message acceptance 与 Agent API message id 关联，mid-turn steering 消息归位到当前 run 并切分后续 assistant segment（live 与 legacy log projection），补充 App store/adapter 顺序回归测试（CLI `3de8854f6`、App `426183d48`）；`ANTHROPIC_MODEL` 的 tier alias 按 profile `ANTHROPIC_DEFAULT_<TIER>_MODEL` 解析，GLM 5.3 裸别名同样识别 1M 窗口（`3de8854f6`）。
  - Claude 子 Agent 与 profile：显式解析原生 Claude Code binary，并在 `process.report` 缺 `glibcVersionRuntime` 时按磁盘 dynamic loader 判断 glibc/musl（`96c21835e`）；OAuth `claude-code` 子 Agent 清除继承的父级 model-selection env，避免主会话 proxy alias 被 OAuth account 拒绝（`20ca2292a`）；App restart 环境携带 `HAPPY_INITIAL_PROFILE_ID`，daemon 从 caller env 恢复 vault profile（`2c2f1a56c` + `98fe22c9e`）。

- 2026-12-29：profileId-first 改造完成并验证（App `91522d772` / CLI `aa74af5b0`）：
  - App 在 spawn/restart/message metadata 写入 `profileId` 一等字段；只有 daemon 无法从已发布 vault 解析 profile 时才发送该 profile 环境变量，并以 fallback 标记让 daemon 优先采用较新本地编辑。
  - CLI 将 `profileId` 作为 spawn/restart 输入并广告 `profileIdResolution` 能力；所有 runner 与消息处理（Happy Harness、Claude、Codex、Cursor、ACP）优先用 daemon vault 解析 profile，vault 不可用时保持 App env fallback；daemon restart 通过 `HAPPY_INITIAL_PROFILE_ID` 恢复 profile，避免重启后显示 no profile。
  - 验证：CLI 补充 `fetchSessionProfileMeta`/`lanServer`/`runHappyAgent.integration` 覆盖，App 补充 control/profileVault/相关 integration 覆盖；隔离本地 daemon 验证正常，随后本地 daemon 部署最新 CLI。

- 2026-12-29：修复 dev app Agent API loading 卡住与 sidechain-only history 翻页污染：
  - 根因（`cmy85d1wmqq1n012asmv850jn` / App row `4ae7f640-...`）：daemon 日志 tail 149 条中 148 条为 subagent sidechain、仅 1 条 ready event；App 主 transcript 过滤后为空。旧 daemon 不支持 main-thread 过滤，App 又因 daemon 读取返回“成功”而不回退 server；同时 Happy Harness 模式等待慢 relay Agent API snapshot（实测约 24s），期间显示 loading。
  - App：`happyHarnessTranscriptMode` 支持 `loadingTimedOut`，SessionView 等待 Agent API snapshot 超过 `HAPPY_HARNESS_TRANSCRIPT_LOADING_TIMEOUT_MS`（2s）后回退 legacy transcript，snapshot 到达后恢复 Agent API 视图；Happy Harness 主会话 LAN 读默认带 `main_thread=1`（子 Agent 读继续独立使用 `subagent=`）；若旧 daemon 仍返回仅 sidechain 的页面且 server 有历史，App 将本次 daemon 读视为 absent 并在同一 tick 回退 server。
  - CLI：LAN `/lan/sessions/:id/history` 与 `/lan/tags/:tag/history` 接受 `main_thread`/`mainThread` 并转发至 `readSessionLogPage({ mainThread: true })`，在页预算前过滤 subagent 流；`lanServer.test.ts` 与 `sessionLog.test.ts` 覆盖。
  - 验证：App typecheck + full unit 166 files / 1678 passed（57 skipped），定向 4 files / 35 passed；CLI `lanServer.test.ts` + `sessionLog.test.ts` 165 passed（1 skipped），build 通过；CLI commit `1c646e897`、App commit `5c31d8b76`。本地 daemon 已重建部署 `0.14.0-1c646e89`（pid 41940）；远端 daemon `4cca6851` 若仍为旧版则由 App server fallback 兜底，后续需同步升级以启用服务端 main-thread 过滤。

- 2026-12-29：优化 Agent API relay 首载延迟（App `02dc7bd4f`）：
  - 实测 `4ae7f640`（远端机器 `4cca6851`，relay `/r/c3f0d020591f5ee8bc5c1e98d9d3fe0f`）：bootstrap 约 0.13–0.3s（3.1KB）；`messages?limit=5` 196KB、下载+解析约 1–2.7s；`limit=10` 468KB、约 4–6s；`limit=20/50` 返回全部 13 runs、1.1–1.95MB、约 13–16s。token 握手约 1.3s（共享 credential 缓存去重）。
  - App：`AgentApiSessionStore` 冷启动初始页从 `limit: 50` 改为 `limit: 5`（新增导出常量 `AGENT_API_INITIAL_MESSAGES_LIMIT`），旧 run 继续通过 `loadOlder()` 加载；无缓存快照时 `bootstrap` 与最新 runs 页并行发出，避免串行多等一个 relay RTT。缓存快照刷新、cursor 一致跳过 messages、overlap 合并逻辑保持不变。
  - 测试：更新 store mock URL 并新增冷启动回归（bootstrap 未返回前已发出 `messages?limit=5`，且不请求 `limit=50`，保留 `hasMore`）；`sources/sync/agentApi` 9 files / 65 passed；`yarn typecheck` 通过。
  - Dev app 复验：重载 Debug HappyMac（确认 bundle 含 `AGENT_API_INITIAL_MESSAGES_LIMIT=5`），清空该 session Agent API 缓存后通过真实 relay 冷启动两次，均得到 `availability=available`、`runs=5`、`hasMore=true`。采样 1：relay token 握手 8.9s（冷连接慢）+ bootstrap 0.75s / `messages?limit=5` 3.37s 并行，约 12.45s 后 snapshot 就绪；采样 2：token 0.04s + bootstrap 6.25s / `messages?limit=5` 6.10s 并行，`lastSyncedAt` 相对触发为 6.64s（并行等待主要来自 relay 首字节波动；期间 legacy 150 条消息 decrypt 阻塞 JS 会使轮询观察到更晚）。对比旧 `limit=50` 单页 1.1–1.95MB / 13–16s，冷启动不再等待完整投影。复验后已再次重载清理运行时探针，缓存保留 5 runs 快照。

- 2026-12-29：诊断并修复 ClaudeSession / MCP tool bridge 死锁并部署 daemon（CLI `304d72c55`）：
  - 诊断：clawbox-05 上 `cmy85d1wmqq1n012asmv850jn`（sessionUid `4ae7f640-...`，进程 `2702525`）的 main agent SQLite 停在 record 511（用户“看下进展”），之后无 assistant/tool block；`owed` 为 inference，20:44/21:38/21:53 的 send/steering 消息全部滞留在 durable queue。Claude Code 子进程 `2726735` 持续每 30s 输出 `tool_progress` heartbeat，显示它从约 20:31 起一直等待 `mcp__rig__Bash` 工具 `call_c588af70da4a4c19a08f06ae` 的结果；父进程从未记录该 tool call，也没有 Bash 子进程，确认是子进程等 MCP 结果、父进程等 provider stream 结束的互锁。
  - 修复：更新 `patches/@slopus+happy-providers+0.0.65.patch` 的 ClaudeSession——当完整 `assistant` 消息包含未通过 `stream_event` 下发的 tool_use（或 content_block_stop 丢失）时，补发 text/toolcall 事件、注册 tool bridge、写入 `lastQueryToolCalls` 并以 `done(state: "tool_call")` 结束当前推理，让 AgentBase 执行工具并 resolve MCP bridge；新增 `handledToolCallIds` / `seenAssistantMessageIds` 防重复处理并在 closeActiveQuery 清理。`providerPatches.test.ts` 增加无 stream_event 的完整 assistant Bash 调用回归用例。
  - 验证：CLI typecheck 通过；provider patch 测试 4 passed；本地与 clawbox 的 bundle 均重建为 `0.14.0-304d72c5`。本地 launchd daemon 重启为 pid `49165`；clawbox-05 daemon 重启为 pid `3280249`。随后在 clawbox 执行重启卡死会话 `4ae7f640-...`：generation 3 accepted，新进程 pid `3289274`、状态 running、加载 `0.14.0-304d72c5`，旧 pid `2702525` 退出，Agent SQLite 的 `owed` 已清空；重启前滞留的 3 条 durable queue 消息仍在队列中（20:44 send / 21:38 steering / 21:53 steering），等待后续新消息或人工处理。远端部署前把旧补丁的 ClaudeSession 还原为 pristine 0.0.65 后由 `ensure-provider-patches` 重新应用刷新后的 patch。

- 2026-12-29：排查并修复 Happy Harness 首载时 legacy history 并发阻塞（App `702bcab6b`）：
  - 根因：`onSessionVisible` 同时触发 Agent API controller 与 legacy `fetchMessages`；远端旧 daemon 忽略 `main_thread=1`，legacy 页返回 149–150 条加密条目，App 在 fallback 判断前已执行 HTTP 读取 + JS 线程 decrypt/normalize（实测曾占 4.5s 并阻塞轮询/渲染），与首屏 Agent API snapshot 争抢 relay 与 JS。即使最终 `daemonReadNeedsServerFallback` 判为 absent，这部分成本已经支付。
  - 修复：新增 `agentApi/legacyReadGate.ts`。仅对 `happy-agent` + 有 Agent API target + 尚无 bootstrap snapshot + 无 legacy interaction 的冷启动 defer legacy history 读取；有 legacy 缓存窗口时最长等 Agent API settle 60s（`onAvailability` 在 available/unsupported/unavailable 时立即 release），无缓存时保留 2s transcript fallback 超时；hide/delete/stop 时 cancel。纯决策与 deferral 队列均补单测，其他 harness 始终直接读取。
  - 验证：`yarn typecheck` 通过；`sources/sync` 105 files / 1057 tests passed。重载 Debug HappyMac 清空 Agent API 缓存后复验：日志顺序为 `legacy history read deferred (legacy-cached, 60000ms)` → `[agent-api] availability=available` → `legacy history read released` → `fetchMessages starting`，Agent API 就绪前无 legacy fetch/decrypt；本次 snapshot `lastSyncedAt` 相对触发约 8.66s（token 握手 6.2s + bootstrap 与 `messages?limit=5` 并行约 2.2s）。此前 15s 上限在 token 慢到 17.8s 时会提前放行 legacy，故将缓存等待上限提高到 60s（覆盖 controller 自身请求超时）；复验后已重载清理运行时探针。

- 2026-12-29：排查并收敛 relay token 握手首载 fan-out（App `23c7d7fae`）：
  - 排查：启动时 `fetchSessions` 的 background roster 调用 `fetchSessionListFromDaemons`，把所有历史 `relayEndpoints`（实测 16–17 条，relay directory 当前仅 6 台在线）都并发 `getLanCredential`。每个握手需串行 `POST /lan/challenge` + `POST /lan/session` 两次 relay 请求；离线 tag 还会产生 502。实测 warm 单独握手 388ms；16 路并发时目标 `c3f0` 888ms→总计 2.22s（含 10 个 502）；只保留目录内 6 台时总计 829ms。冷启动带 trace 采样中 16 个 challenge 同时启动、约 2.1s 返回，目标 token 约 2.4s；另有 `sessionCacheDB` 首次迁移单条 SQL 9.9s、部分远端 daemon relay 响应偶发 7–16s 的独立抖动。
  - 修复：`relayDirectory` 每次 authoritative 更新时把在线 machineId 持久化到 MMKV（`relay-directory-machines-v1`）；`fetchSessionListFromDaemons` 优先用当前 relay directory，冷启动时用上次在线集合，均不可用时回退全部存储 route；`selectRelayRosterEndpoints` 同时按 baseUrl 去重（避免克隆 machine 共享 tag 重复查询），新机器上线时触发一次 roster 刷新。新增 `relayRoster.ts` 与 persistence 单测。
  - 验证：`yarn typecheck` 通过；`sources/sync` 106 files / 1061 tests passed。Dev app 重载并建立持久化 hint 后，冷启动 trace 只发 6 个 relay `/lan/challenge`（不再请求 10 个离线 tag），离线 502 fan-out 消失；实际 token 阶段仍受 relay 首字节/远端 daemon 响应波动（最近一次目标 `c3f0` challenge 2.76s + session 0.3s，随后 bootstrap/messages 7.9s；warm 单次仍约 0.4s），但已不再由 App 侧 stale route 并发排队放大。验证后已回滚临时 tracing 并重载 dev app 清理运行时状态。

- 2026-12-29：排查启动期 `sessionCacheDB` 9.9s 阻塞（App `55bc2069f`）：
  - 根因：在 Debug `DevSettings.reload()` 下，Hermes `globalThis` 不保留（实测 marker 丢失），上一轮 JS context 打开的原生 expo-sqlite 连接未被关闭；新 context 再 `openDatabaseAsync` 出第二条连接，文件锁/WAL 争用使 `execAsync(schema)` 从冷启动的 ~370ms 升到 2.3s、`PRAGMA wal_checkpoint(PASSIVE)` 诊断阻塞 8.5s、后台迁移语句达到 3–10s。日志中 `beats 0/40` 是事件循环被启动期工作挤占/heartbeat timer 饥饿，不代表 SQLite 线程自身执行了全部时间。真实进程冷启动没有该问题：重新启动 Debug HappyMac 实测 open 87ms、schema 368ms、full init 455ms，诊断/迁移后台分别 326ms/374ms。
  - 修复：`_doInitialize` 在 schema 完成后立即置 `initialized` 并记录 `full init took`，把 sqlite 页数/版本/PASSIVE checkpoint 诊断移到后台并通过 `StatementQueue` 串行执行；`runBackgroundMigration` 的 `PRAGMA user_version` 也改走队列，避免与后台诊断/其他语句并发。Debug 重载 full init 从 11.6s 降到约 2.7–3.0s（剩余 schema exec 2.3s 仍是旧原生连接争用，属 Debug reload 残留问题）。
  - 验证：`yarn typecheck` 通过；`sources/sync` 106 files / 1061 tests passed；临时 tracing 已移除并准备重载 dev app 清理运行态。

- 2026-12-29：评估 Debug reload 旧 SQLite 连接清理方案（不改代码）：
  - 实测：`DevSettings.reload()` 后 4s/9s/19s 检查进程 fd，始终只有一组 `happy_message_cache_v2.db`（db/wal/shm），没有连接数累积；旧 runtime 的 MMKV 心跳在 reload 后停止，旧 sync timer 未继续运行。
  - native 侧确认：macOS 侧 expo-sqlite `SQLiteModule` 用 `cachedDatabases` 按 path/options 复用 `NativeDatabase`（`useNewConnection=false` 默认），`OnDestroy` 仅在模块销毁时关闭；`closeAsync` 受 refCount 影响。reload 时旧 JS wrapper 可能抬高 refCount，但进程内仍只有一条 SQLite 连接。
  - 清理实验：reload 前主动 `db.closeAsync()` 返回成功，但下一次 reload 仍为 init 约 2.7s、后台诊断/checkpoint 语句约 8.6s，未改善；同一 runtime 空闲时手动 close+reopen 的 open/schema/checkpoint 均 1ms，单独 PASSIVE checkpoint 16ms，说明不存在残余锁；reload 启动慢是启动期 JS/native 事件循环饱和与旧 runtime 销毁争用，不是旧 SQLite 连接泄漏。
  - 结论：无需为 Debug reload 增加 native/JS 清理钩子；native expo-sqlite 已复用同一连接，且清理无法改善启动耗时。冷启动 profiling/验收继续以完整 relaunch 进程（dev-loop 的 stopApp/launch 语义）为准；当前把诊断/迁移移出 init readiness 的修复仍保留（完整重启 full init 455ms，reload 约 2.7s）。


- 2026-12-30：更新本地 CLI 并部署 demo（launchd daemon）：
  - `happy-coder` pull `feature/cursor-agent` 到 `6b8da6661`（含 `c3f5cec38` profileId-first、`c72ba542c` provider usage/claude-code 对齐、`37d8b2689` Claude settings env、`304d72c55` Claude tool-call unblock、`35a811e85` Claude stream final usage、`6b8da6661` 后台子 Agent 启动状态）。
  - 构建前从 Yarn 缓存恢复 pristine `@slopus/happy-providers@0.0.65`，由 `ensure-provider-patches` 应用刷新后的 11 个 file sections；`bun run build` 通过，`BUILD_VERSION=0.14.0-6b8da666`；定向 `providerPatches.test.ts` + `toolPresentations.test.ts` 15 passed。
  - 通过 SIGTERM 旧 daemon pid `41940` 让 launchd 自动拉起新 daemon：pid `74325`，`startedWithCliVersion=0.14.0-6b8da666`，`/lan/ping` 200；现有会话进程保持运行（需会话重启才切换到新进程代码）。未触碰 happy-server 与 clawbox-05。

- 2026-12-30：继续冷启动耗时项排查（App `01a30dd24`）：
  - 根因 1：`fetchSessions` 在 `#init` 的 cached key restore 完成前就构造请求（request GET `?limit=200` 无 `changedSince`），首启即使有会话列表缓存也会拉取并解密全量列表（实测 120 sessions / 1646KB）；restore 实际只晚约 30–40ms（151 keys）。现在请求前等待 `sessionKeyRestore`，首启自动走 `changedSince` delta：实测 5–26 sessions / 100–355KB，`#init ready sessions` 从约 4.3s 降到约 2.87s。
  - 根因 2：`#init` 的 `Promise.all` 在约 3s 已 resolve，但 20s timeoutPromise 的定时器未清理，20s 时仍会误打 `ready timeout reached` 并再次 `applyReady()`；现在 ready 完成后清理 timer。
  - 根因 3：首次请求若走全量（无 cached keys），10s cleanup 会再次做全量拉取；现在记录成功的 full fetch 为 `lastFullRefreshAt`，仅当首次请求为 delta 时才保留 10s 全量清理。验证：fresh Debug HappyMac 冷启动 `fetchSessions GET ...changedSince=...` → page 5 sessions/100KB，无 20s ready timeout 日志；`sources/sync` 106 files / 1061 tests passed，typecheck 通过。
  - 剩余观察：daemon roster `listSessionsOverLan` 仍需约 7s（relay 查询本地机器 4015c7ef 的 120-session full roster 单路 6.6s，而 LAN socket 约 2.3s 才 live）；后续可评估 LAN/relay roster 并发或优先使用 LAN socket，不影响本次已验证的 session-list delta 优化。

- 2026-12-30：优化 daemon roster 的 LAN/relay 并发（App `fb5c74c9b`）：
  - 根因：冷启动 roster 在 LAN socket 尚未 live 时启动，`listSessionsOverLan` 只能向 relay 查询本地机器 `4015c7ef`；该机器 full roster 经 relay 返回耗时约 6.6s（5 台合计约 7.2s），而 LAN socket 在 ~2.3s 才 live。
  - 修复：`fetchSessionListFromDaemons` 在初始 `lanAddresses` 为空且存在 relay 时启动 `waitForHeldLanAddresses()`（监听 `daemonSockets`，最多 3s）；`listSessionsOverLan` 为每个 relay 同时竞速 late live LAN 地址，首个成功答案胜出并忽略慢 relay 结果；已由 relay 回答的机器不会在 late LAN 到达后再发请求。补充 3 个 roster race 单测。
  - 验证：`yarn typecheck` 通过；定向 roster/paging/relay 25 passed；`sources/sync` 106 files / 1064 tests passed。fresh Debug HappyMac 冷启动：relay directory 2.07s → LAN socket live 2.11s → roster state 4.37s（此前同口径约 7.7–11s），`4015c7ef` 日志显示 `reports 26 session(s) via lan`。

- 2026-12-30：继续冷启动耗时项排查（App `82a253fd1`）：
  - 根因 1：`#init` 在启动 10s 时固定触发 full session refresh 做 stale cache cleanup。实测 fresh Debug HappyMac 在 10.08s 发出 `GET /v2/sessions?limit=200`，13.68s 取回 120 sessions / 1646KB 并整批解密 apply，正好落在用户打开首个会话的窗口内。现延后到 60s：该下载不参与首屏，先让初始列表和首个会话 settle。fresh 复验：首次仍走 `changedSince` delta（107ms 请求、2.84s 返回 20 sessions/309KB），full cleanup 推迟到 60.19s 才发出。
  - 根因 2：relay 会随 session 状态带版本号推送 directory，即使 App 关心的机器/身份/在线状态没有变化也反复回传；原逻辑每次重新 `applyRelayDirectory`、`reconcileDaemonSockets` 并打日志，冷启动前十几秒出现多次相同的 5-machine 记录，还触发 storage/channel derived 重算。现在对 directory 按 App 实际消费的事实做签名（机器 id/tag、vaultKey、reachable、session 身份/origin/isAlive/restartingSince），忽略 heartbeat/observed 时间戳，相同推送直接跳过。fresh 复验：13s 内 directory 日志从多次降为 1 次；62s 内总计 3 次（语义变化）。
  - 根因 3：server machine 记录里仍保留离线机器的 published relay route，而 relay 实际 directory 不持有它们；`relayDriver` 的 `carrying` 对 published 端点仍为真，导致 4 台 stale 机器在冷启动期间反复打开失败的 relay stream（日志每几秒 `could not open the relay connection` / `relay stream ... did not open`）。现在 `reconcileDaemonSockets` 对 relay route 以当前 directory 为准，首个 directory 到达前使用上次持久化的在线集合；无历史集合时才回退尝试 published 端点。fresh 复验中 stale relay stream 失败日志为 0。
  - 根因 4：`listSessionsOverLan` 原先 `await discoverMachines()` 并完成所有 LAN 请求后才开始 relay roster，mDNS settle 与 LAN RTT 全部串行排在 5 路 relay token 握手之前。现在 LAN 发现/hold 地址读取与 relay 请求并发启动，每台机器的 LAN、late-LAN 与 relay 各自竞速并只接受首个成功答案；非 relay 机器仍按原顺序返回。新增 2 个 roster 单测锁定“discovery 未完成时 relay 已发出”和“browsed LAN 胜过永不返回的 relay”。
  - 验证：`yarn typecheck` 通过；`sessionChannel.roster.test.ts` 11 passed；`sources/sync` 106 files / 1066 tests 通过（其中 `daemonConnections.test.ts` 的 3ms 定时断言在整轮运行偶发超时，单独重跑 3 次均 21 passed）。临时 log tracing 已移除，准备重载清理运行态。

- 2026-12-30：排查 roster relay token 握手关键路径（App `8041b739d`）：
  - 实测拆分（fresh Debug HappyMac，5 台 relay 机器）：5 路 `/lan/challenge` 同时发出、~383ms 全部返回；`/lan/session` 多数 ~87–105ms、2 台慢路 ~1.08s，token 总计 476–1526ms；真正的剩余大头是每台 `/lan/sessions` 全量 roster 传输，耗时 1003–3222ms（46/32-session 机器最慢，含 refreshDaemonVersions/identity 并发与网络抖动），首轮 roster 总耗时约 4.1–4.7s。因此约 3s 并非纯 token 握手，而是 token + 全量 roster HTTP 串行叠加。
  - 关键发现：relay hub 的 directory 在 ~547ms 已经携带每台 daemon 发布的完整 session summaries（`sessionSummaries()` 与 `/lan/sessions` 同形，实测总数 165 条）；直接对每台 relay 做 challenge+roster 是重复取同一份数据。
  - 修复：新增 `rosterAnswersFromRelayDirectory`（跳过未发布 sessions 的旧 daemon、过滤已删除 session、按 endpoint 补 baseUrl）；`fetchSessionListFromDaemons` 并发启动原有 LAN/relay 直连读取，同时 `waitForRelayDirectory` 等待首个非空 directory，收到后立即 `applyDaemonRosterAnswers` 应用首轮 roster，再等待直连答案确认 revision/tombstone 并应用。directory 若晚于直连答案则跳过，避免回写旧状态。
  - 验证：`yarn typecheck` 通过；`sources/sync` 106 files / 1068 tests passed；新增 `relayRoster` 2 个 directory roster 单测。Fresh trace：directory 547ms → directory roster applied 656ms（165 summaries），而直连 relay task 在 1529–4136ms 才完成；临时 tracing 已移除，重新启动 Debug HappyMac 确认 `__tokenTrace`/`__timedLogs` 为空。直连 roster 仍后台运行以确认 revision/tombstone，但已不在首轮展示关键路径。

- 2026-12-30：延后启动期直连 roster 的 revision/tombstone 确认（App `2e3580d88`）：
  - 背景：上一步 directory 首帧 roster 已把首轮展示提前到 ~0.66s，但 `listSessionsOverLan` 仍在启动同时向 5 台 relay 发 token 握手与 `/lan/sessions` 全量请求（直连任务约 1.5–4.1s 完成）；`refreshDaemonVersions` 从 directory apply 和 relay socket live 仍会触发 `/lan/identity`，占用启动期 relay。
  - 修复：`fetchSessionListFromDaemons` 拆分 LAN 直连与 relay 直连——LAN discovery/roster 立即执行且不等待 relay；启动 10s 窗口内先等待 relay directory（2.5s 宽限），应用 directory roster（`refreshVersions: false`），covered 机器的直连 relay 确认改为 10s 后合并去抖的 `confirmRelayRoster`（读取当时 live route，确认 revision/tombstone 并刷新版本）；directory 未覆盖的机器仍立即直连。启动窗口内 relay socket live 也暂缓版本 identity 检查并落到同一延迟确认，LAN socket 版本检查保持即时。新增 `relayRosterConfirmTimer` 并在 `stopBackgroundWork` 清理；启动窗口后/周期 roster 行为保持不变。
  - 验证：临时 request tracing 显示冷启动前 ~9.9s 没有任何 relay `/lan/*` HTTP 请求，只有本地 LAN challenge/session/identity；~9.95s 后 5 路 relay `/lan/challenge` → `/lan/session` → `/lan/sessions` 按计划启动。`yarn typecheck` 通过；`sources/sync` 106 files / 1068 tests passed；临时 tracing 已移除，重新启动 Debug HappyMac 确认 `__tokenTrace`/`__timedLogs` 为空。

- 2026-12-30：排查并延后启动期 relay hub / per-machine stream 流量（App `176185019`）：
  - 实测（临时 instrument `fetchWithTimeout`、`RelayHub.send/onmessage`、`openLanSocket`、`reconcileDaemonSockets`）：启动 0.3s 即向 5 台 relay 机器发 `/lan/challenge`（5 个 HTTPS POST，417–503ms 完成），随后经 hub 打开 5 条 `/lan/socket` stream + probe；daemon 打开 socket 时 `getSnapshot()` 会发送每台机器的完整 session state，前 10s hub `msg` 合计约 **356–463KB**（单流最大 ~222KB）。另有 5 次 `/machines` directory GET（每次 32.8KB，10s 内约 165KB，由 daemon heartbeat 引起的 directory etag 变化触发；App 按语义签名去重后多无实际 apply）。
  - 修复：`reconcileDaemonSockets` 在启动 10s settle window 内暂缓逐机 relay socket（不发起 challenge/open/probe，也不接收 daemon snapshot），保留立即打开的例外：当前可见会话所属机器、有待发 outbox 的机器、server channel 被禁用/断开或已有 relay socket 的机器；LAN socket 与 AgentWire/Agent API 不受影响。10s 后通过 `relaySocketsSettleTimer` 触发一次 reconcile 打开全部 relay socket。为避免 10s 同时爆发，直连 relay roster revision/tombstone 确认从 10s 调整到 15s（`RELAY_ROSTER_CONFIRM_DELAY_MS`）。`stopBackgroundWork` 清理新 timer。
  - 验证：临时 trace 中启动前 10s 的 relay socket challenge 为 0、hub `msg` 为 0；~9.98s 后 5 路 relay challenge 与 ~10.09–10.2s open，确认任务顺延。`yarn typecheck` 通过；`sources/sync` 106 files / 1068 tests passed；临时 tracing 已移除，重新启动 Debug HappyMac 确认 `__startupTrace`/`__tokenTrace`/`__timedLogs` 为空。
  - 剩余观察：启动首 10s 仍有 4 台远端机器的 published LAN socket challenge（各等 10s 超时）及 5 次 `/machines` directory GET（~165KB，多由 heartbeat 触发）；前者是 LAN 探测策略，后者需 relay 侧提供语义版本或无噪声 directory 才能进一步省掉。

- 2026-12-30：ClaudeSession 工具流 final usage 与后台子 Agent 状态收口（CLI `35a811e85`、`6b8da6661`；App `91667e31f`）：
  - Claude Code `--include-partial-messages` 下 assistant 消息按 content block 逐条到达且 usage 非最终值；此前在 tool_use assistant 消息处提前 done 会触发 empty-response 重试。现在等待 `message_delta`/`message_stop` 取最终 usage 收尾；无 stream_event 或丢 `content_block_stop` 时补齐 toolcall 事件，并补回归测试（streamed/无 stream/缺 stop）。
  - 后台 `create_agent(background=true)` 结果改为 `started in background` 并携带 `background` 标记；App delegated row 在等待子 Agent 状态时显示运行中而非已完成，Agent API bootstrap 子 Agent 行可兜底缺失行；补齐相关测试。
  - 验证：CLI provider patch + tool presentation 15 passed；App Happy Harness/subagents 68 passed；clawbox 卡死会话重启后工具调用恢复执行，5 台 relay/4 台 LAN 机器冷启动会话正常。

- 2026-12-30：Debug HappyMac 会话列表崩溃修复（App `1679684b7`）：
  - Debug 上出现 fatal：`Cannot read property 'split' of undefined`（`SessionsList` → `getSessionName`）。根因：daemon roster 在会话 directory 尚未知时合成 metadata `{ host: '', machineId }`，`metadata.path` 为 `undefined`，`getSessionName` 直接 split。
  - 修复：`getSessionName`/`getSessionSubtitle` 对缺失/空 path 兜底 `status.unknown`；daemon roster 合成 metadata 写 `path: summary.directory ?? ''`；增加稀疏 metadata 回归测试。
  - 验证：App typecheck 通过；`sessionUtils.test.ts` 6 passed；全量 sync 1076 项中已知 3ms 用例偶发一次、单独重跑 22 passed；Debug HappyMac 清除 LogBox 后无新 fatal，坏 metadata 行数为 0。

- 2026-12-30：Antigravity profile OAuth 链接复制（App `7bb8faeb7`）：
  - Google 登录等待状态下保留 `agyLoginStart` 返回的授权 URL，新增 `Copy OAuth link` 按钮（`testID=agy-copy-login-link`），点击写入剪贴板并切换为 `Copied`；补齐所有语言翻译。
  - 验证：App typecheck 通过；已合并推送 `wip/device-debug-cache` 与 `happy-cursor-ios`。

- 2026-12-30：部署最新 CLI 并复测 network/snapshot 与 directory 流量（CLI `0.14.0-7af1c148`）：
  - 本地构建 `feature/cursor-agent` `7af1c148e` 并部署：SIGTERM 旧 daemon pid `74325` 由 launchd 拉起 pid `69834`，`startedWithCliVersion=0.14.0-7af1c148`，`/lan/ping` ok v1。修复构建期问题：构建前将未跟踪 `packages/happy-cli/src/trash/` 临时移出，避免 TS 误编译；`@slopus/happy-providers` patch 已是最新，构建成功。
  - 远端核验：生产 relay `/opt/happy-relay/src/relay.ts` SHA256 与本地 `0bd4353ed` 一致并运行中（自 15:12）；App machine metadata 显示活跃远端 CLI daemon `4cca6851`、`15ccd27e`、`1bb8fe62`、`216cbed4`、`21464b11` 均为 `0.14.0-d0384f30`（已包含 `aba32eced` snapshot/directory 优化）。远端仅缺 `7af1c148`（Antigravity ACP auth 修复，不影响本次流量）；当前无远端 VPN/SSH 路由，未做重复远端部署。
  - network 诊断复验：Debug HappyMac 重载最新 WIP，`networkDiagnostics` 可读取（lanNetworkAvailable=true、relay connected、relayLive=6、lanLive=1、事件 trace 正常；macOS nativePath/nativeNetwork 为 null 属平台预期）。采样时 Debug app server socket 处于 connecting/websocket timeout 重连，relay 正常，记录为观察项。
  - snapshot/directory 复测（19.8s trace，本地 `0.14.0-7af1c148` + 远端 d038 + relay 0bd）：0 次 `dir` nudge，仅 1 次 `/machines` GET（38,400B / 61ms，之前 5–6 次约 165–197KB）；各 route 均先发 deferred snapshot 请求：本地 LAN initial 约 54.6KB，relay `6fe78192` 0.8KB、`cf727d16` 0.9KB、`7a3960a4` 1.1KB、`aebd2eea` 3.1KB、`c3f0d020` 32.7KB（含真实 update）；仅 `54ac3471` 仍收到约 182KB/17 帧（known keys 7，疑似共享 tag / 非 CLI daemon `2026.11.9`）仍为剩余大头。
  - 临时 trace 已移除，Debug HappyMac 重载确认 `__trafficTrace`/`__machinesDebug`/`__networkDiagnosticsNow` 为空；工作区无新增已跟踪改动。

- 2026-12-31：`/lan/sessions` 版本增量实现、部署与 relay 流量复测（CLI `4d30be63a`、App `f5fd49ab7`）：
  - 协议：`GET /lan/sessions` 保持全量并新增 `knownVersions: true`；新 App 发现能力后发 `POST /lan/sessions`，body 为 `{ known: { <session alias>: { metadataVersion?, agentStateVersion? } } }`，响应仍返回完整 session row 列表（liveness/phase/revision/tombstones），但按 alias（happySessionId/serverSessionId/sessionUid/tag）和独立版本号省略未变化的 `metadata`/`agentState`。旧 App 不探测、仍走 GET；遇到旧 daemon（无能力标记）App 继续 GET，不产生无用 POST。App 上报全量已知 session 版本（不按 metadata.machineId 过滤，覆盖 imported rows）；deferred LAN socket snapshot 复用同一版本映射。
  - 部署：本地重建为 `0.14.0-4d30be63`，通过 `/stop` 让 launchd 拉起 pid `39950`，`/lan/ping` 200。临时连接 CorpLink VPN（split）后升级 `10.158.0.8`（zw10g0525 / 1bb8fe62 / tag cf727d16，source pull 到 `4d30be63`，daemon pid `3018085`）与 `10.158.0.91`（zw10g1068 / 216cbed4 / tag aebd2eea，source pull 到 `4d30be63`，daemon pid `190955`）；部署结束已断开 VPN。其余三台远端 `4cca6851`（192.168.5.87）、`15ccd27e`（192.168.6.21）、`21464b11`（192.168.10.249）当前无路由/SSH 通道，未部署。
  - 实测：本机 direct/relay GET `115,270B` → POST `6,158B`（94.7%）；`10.158.0.8` direct `175,038B` → `23,502B`（86.6%）、relay `185,606B` → `23,594B`（87.3%）；`10.158.0.91` direct/relay `1,774,206B` → `85,504B`（95.2%）。relay journal 已记录实际 POST `6fe78192` `6158B`、`cf727d16` `23524B`（reload 前旧 App 曾为 `171KB`）。基线：12-30 全天 `/lan/sessions` 13,860 次 / 6.12GB（12-29 11,526 次 / 4.90GB）；部署前最近窗口约 10.8–11.1 次/min、4.8–5.4MB/min。
  - 验证：CLI `yarn typecheck` + `lanSnapshot.test.ts`/`lanServer.test.ts` 135 passed（1 skipped），build 通过；App `yarn typecheck` + 全量测试 174 files / 1737 tests passed（57 skipped）。App 运行中的 `sync`/client 模块需冷启后生效；`happy-cursor-ios` 尚未合并 `f5fd49ab7`。
