# Happy Agent 直连体验路径（`/v0`，暂不进入 channel）

**Status: closed / removed 2026-12-16.** `/dev/agent-direct`、`sources/sync/happyAgentDirect.ts`
和 Tauri Unix-socket 代理已在 `fc1392100`（Adopt happy-agent CLI harness and remove rig proxy）
删除。当前路线是 in-process `happy-agent` CLI harness，见 `happy-agent-harness.md`；以下内容仅作
历史调研参考。

> 目标不是把 `/v0` 接进 App 的会话通道，而是先有一条能跑通、能看见 Happy Agent
> 原生能力的体验路径。多 channel 机制延后；直连先单独存在，验证完能力再决定移植什么。

## 为什么需要一条单独的路径

legacy Happy sync 把一次对话当成一个 session：history 从 Happy server 或 daemon 的
`/lan` 读，元数据只有模型/权限/消息。Happy Agent 自己的 API 不是这个形状：

- `GET /v0/bootstrap/desktop`：一次拿到 health、projects、workspaces、bots、tasks、agents；
- `GET /v0/agents/:agentId/bootstrap`：agent + mode + context + usage + draft + pending；
- `GET /v0/agents/:agentId/messages`：按 **run** 分组的历史，含 reasoning、tool_call、
  presentation；
- 还有 `/v0/events/stream`（SSE）、`/v0/agents/:id/send`、questions、artifacts、tasks、
  workspaces 等。

这些在 legacy session 里没有一一对应物。直连页面先让人看到「Happy Agent 本身有什么」，
避免一边移植 UI 一边猜协议。

## 传输与安全边界

- Happy Agent 在 standalone 模式下只监听 **Unix domain socket**
  （默认 `~/.happy/agent/server.sock`），bearer token 在同目录 `token`（`0600`）。
- WebView 不能打开 Unix socket，所以桥只存在于 Tauri 的 Rust 侧：
  `packages/happy-app/src-tauri/src/happy_agent.rs`
  - `happy_agent_local_status`：返回 socket 路径、token 是否存在；
  - `happy_agent_local_request(method, path, body)`：Rust 持有 token，只接受 `/v0/...` 路径。
  - token 不返回给 JS，不打印。
- JS 侧：`sources/sync/happyAgentDirect.ts`，只负责路径、类型和把响应交回页面。
- 页面：`/dev/agent-direct`（`sources/app/(app)/dev/agent-direct.tsx`），Tauri 专用。
- 当前是**体验面**，不是产品通道：不参与 channel 选择、不写 session cache、不碰
  legacy sync；Rust 命令在 release build 中直接拒绝。
- 环境覆盖：`HAPPY_AGENT_HOME`、`HAPPY_AGENT_SOCKET`、`HAPPY_AGENT_TOKEN_FILE`，便于
  指向非默认安装。

## 已跑通的体验

2026-12-14，本机 Happy Agent 2026.11.9 / protocol 36：

- `/v0/bootstrap/desktop`：1 project、1 workspace、2 agents（项目 agent + Chief of Staff bot）。
- `/v0/agents/p5v18ajw2e9pug41r2fydbpx/bootstrap`：
  - mode：`deepseek / claude-code/default`，effort `medium`，permission `auto`；
  - context：81,054 / 1,000,000；
  - agent status：`idle`。
- `/v0/agents/p5v18ajw2e9pug41r2fydbpx/messages?limit=10&omitToolData=true`：
  5 个 run，共 10 条消息；reasoning/tool_call 都在原生 block 里。
- 同一个 agent 的 legacy server history 首次读要 ~34s（server 流式 body 慢）；本地
  `/v0` 是毫秒级。差别不是 UI，是数据面。
- 页面已在 Tauri dev 实测：连接卡、agent 列表、mode/context、按 run 分组的历史、Raw JSON
  都正常；发送输入与按钮已渲染（未对真实 agent 自动发送）。

## 页面做什么

- 连接状态：socket/token、daemon version、protocol、instance；
- 项目/工作区/agent 列表（含 bot、task；按 agent id 去重）；
- 选中 agent 后：
  - mode、context、pending 数量；
  - 按 run 分组的历史；
  - text / reasoning / tool_call 的简单渲染；
  - Raw JSON 开关，直接看 `/v0` 的完整响应，便于继续摸协议；
  - 发送框：显式点击才 `POST /v0/agents/:id/send`，用 bootstrap 的 mode，
    `delivery: "queue"`, `profile: null`；不会自动发送。
- 当前不做的：SSE 实时流、问题作答、artifacts、多 channel 接入。

## 下一步（已随直连路径关闭，以下仅保留历史）

1. `POST /v0/agents/:agentId/send`：用 bootstrap 的 mode 发一条，验证 queue/steer 和
   optimistic id。需要显式入口，默认不自动发送。
2. `GET /v0/events/stream`（SSE）：体验 run.started/boundary、tool 状态、usage 实时更新。
   这一步需要 Tauri 侧的流式桥（或 WebSocket 替代），不是现在的单次 request。
3. questions / permissions：`/v0/agents/:id/question` 的作答。
4. artifacts / tasks / workspaces：看哪些值得进 App，哪些只属于桌面。
5. 最后才讨论：这些能力是否要进入多 channel 抽象；当前不做。
