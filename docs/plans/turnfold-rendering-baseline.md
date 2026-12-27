# TurnFold 渲染验收基准（iOS / Desktop）

**状态：2026-12-26 已建立可重复 fixture、Web/Desktop Playwright 断言、iOS Maestro flow 与双端截图。
同日完成 trace 控制对齐：双端统一为 `View traces` / `Hide traces` + `N tools`（无障碍名
`View traces, N tools`），附着到 turn 的首个可见 agent 行；iOS 移除 `Worked for` 折叠头，
改用共享 trace 控制并补上 settled status 行（`Completed in …` + copy）。
随后补齐 tool-only last-step anchor：无最终回答时，双端 closed 都保留最后一条 tool/task step，
trace 控制挂在它之前，其余工具仍折叠；展开恢复完整工具运行。
同日决定并对齐 iOS 中间 assistant 文本：iOS 遵循官方 iOS，closed 折叠中间回复、只保留最终
回答（trace 控制因此落在最终回答前）；Web/Desktop 遵循官方 Desktop，保留全部 agent 回复。
另决定 `file_diff` 与其他工具一起折叠：对齐官方 Desktop 与官方 iOS 默认 grouped 模式，
当前 App 没有 ungrouped 模式，不单独把 Edit 留在 closed 视图里。
并补齐 Desktop trace 控制的 token 总数统计（`N tools · X tokens`），数据来自 turn-end
usage rollup；iOS 按官方 iOS `TraceLayout` 保持 `View traces · N tools`，不显示 token。
随后对齐 failure 与 tool section 汇总：服务 `Error:` 事件渲染为保留的 failure 卡片，折叠时
不消失；结束的多调用 tool run 增加 `kinds · duration` 汇总行（如 `Edit · Read · 1s`）。
再完成严格 grouped / live 单行语义：grouped 的 live run 只显示最新调用，ended 多调用 run 只
显示汇总行；用户通过 View traces 打开的 settled turn 按官方 opened 语义取消分组，所有调用
逐条显示。
随后映射 failure 卡片动作：默认 `Retry`（重发失败 turn 的起始 prompt），context 溢出显示
`New chat`（带原 prompt 与 machine/path 跳转 `/new`），动作后卡片记录 `Retried` / `Handled`，
并将 resolution 持久化到本机 MMKV。
另加入官方 iOS 同形的 Appearance › Group Tool Calls 开关（默认开）：关闭后不再生成
tool section，running 显示每次调用；iOS closed 保留 file_diff/编辑类 result 并在最终回答前
放置 trace 控制；Web/Desktop 保持官方 Desktop 的 closed 折叠策略，但运行中/展开后逐条显示。
其余差异仍按后续排期；本文既是当前验收基准，也是后续对齐官方 `TurnFold` 的差异清单。**

相关文档：`docs/plans/happy-harness-parity.md`、`docs/upstream-visual-reference.md`、
`docs/desktop-ui-style-port.md`、`docs/plans/visual-reaudit.md`。

## 1. 上游语义基线（source of truth）

官方 Desktop 源码快照：`apps/happy-desktop`（`slopus/happy-desktop` `e00522d6`）。
官方 iOS 参考源码：`.dev-loop/reference/happy-upstream/packages/happy-ios`（`slopus/happy` `d57625f3`）。

### 1.1 官方 iOS `TurnFold` + `ToolSections`

实现：`.dev-loop/reference/happy-upstream/packages/happy-ios/Sources/HappyCore/Agents/Turns.swift`；
测试：`Tests/HappyCoreTests/AgentTurnsTests.swift`、`ToolSectionsTests.swift`、
`HostedAgentTurnsTests.swift`；UI plan：`Sources/HappyUI/Agents/ChatTurnPlans.swift`。

- 只处理已结束（存在 `TurnEnd`）的 turn；运行中 turn、没有 `TurnEnd` 的 turn、没有可折叠步骤的
  纯回答保持原样。
- 默认折叠（closed）保留：
  - user / collaborator / own / failure / trace / unreadable / actionResult / answered question；
  - `tool.isResult`（`file_diff`、`media`、`artifact`、`gen_ui`）；
  - 最终 agent 回答（`anchor = finalAgent`）；没有回答时取最后一个 step。
- closed 隐藏中间 `.agent` 文本、`.section` 与普通 tool；`Trace` 控制插在 anchor 之前。
  上游测试顺序：`["u", "t2", "r:trace", "a2", "r:status"]`。
- 展开（open）显示全部步骤，`Trace` 控制插在第一个 `holdsTrace` 位置（agent/tool/section/
  collaborator/own）之前；上游测试顺序：`["u", "r:trace", "t1", "a", "t2", "r:status"]`。
  已展开的 turn 不再做 tool section 分组，每个调用单行显示。
- 无最终回答的 tool-only turn：closed 保留最后一个 step，`Trace` 在它之前，failure 保留，
  顺序为 `["u", "r:trace", "t2", "f", "r:status"]`。
- `TraceLayout`：`View traces` / `Hide traces` + 工具数量（`N tools`），accessibility 文案
  `View traces, N tools`。
- `TurnStatusLayout`：`Completed in 12s`（`in` 与数字间为 NBSP）；只有 completed /
  compaction 显示 copy；aborted / error 不复制。状态紧跟 step 时保留 `afterStep` 间距。
- `ToolSections.group`：连续单行 tool 合成一个 section，记录 live 与 duration；多个非 live
  成员才显示汇总；`media` / `artifact` / `gen_ui` / `page` / `preview` 独立成行并打断 section；
  `file_diff` 可参与 section。`MediaRuns` 将连续同列图片合成 grid。
- 问题卡：已回答的问题保持填写后的样子，不被折叠。

### 1.2 官方 Desktop `ConversationTraceFolding`

实现：`apps/happy-desktop/packages/happy-desktop-state/src/happyAgent/happyAgentConversationProject.ts`；
UI：`packages/happy-desktop-ui/src/ConversationTraceFolding.test.tsx`、
`ConversationEntryView.tsx`、`AgentTraceRow.tsx`、`TurnSummary.tsx`。

- closed 只折叠“工作”，不折叠“agent 说过的内容”：注释明确
  `it hides the work, never what the agent said: every reply the turn wrote stays`，
  所有非空 agent message 保留且按原顺序显示。
- 保留 turnStatus、delegation、anchor（final agent / delegation / last activity）、非 agent
  message、request、invalidMessage、agentMessage activity、media / gen_ui / artifact / preview /
  page 类型的 tool、非 informational notice；隐藏普通 tool activity 与步骤。
- `file_diff` 在 Desktop 被当作普通 step 折叠；这是与官方 iOS ungrouped 快照的差异（见 1.3）。
- trace 控制挂在 turn 的首个 agent-owned 行（author header / `metaAccessory`），不是独立的
  turn-start 行；一个 turn 只显示一个 author header。
- `AgentTraceRow variant="meta"`：`View traces` / `Hide traces` + `N tools · X tokens`。
- `TurnSummary`：`Completed in 12s` / `Steered after 1s`，只在完成/compaction 提供最终答案 copy。
- 展开后保留所有 agent 回复，并在首个 agent-owned 行显示 `Hide traces`；打开/关闭要求保持
  滚动锚点，且折叠后不留下底部空白。

### 1.3 上游快照内部差异（按平台产品选择处理）

1. **中间 assistant 文本**（**已决定，2026-12-26**）：官方 iOS `TurnFold` 默认隐藏中间
   `.agent`，只留最终回答；官方 Desktop 当前源码保留每一条 agent 回复。当前 App 按平台分别
   跟随：iOS 折叠，Web/Desktop 保留。
2. **file edit 折叠**（**已决定，2026-12-26**）：官方 iOS ungrouped 保留 `file_diff`
   （`tool.isResult`），官方 iOS grouped / `HostedAgentTurnsTests` 会把它折叠；官方 Desktop
   明确把 `file_diff` 当 step 折叠。当前 App 采用**统一折叠**：对齐官方 Desktop 与官方 iOS
   默认 grouped（`groupsToolCalls` 默认 true）；只有未来增加 iOS ungrouped 模式时才需要让
   `file_diff` 独立保留。
3. **trace 控制位置**：iOS closed 在最终回答前，open 在首个 step 前；Desktop 跟随首个
   agent-owned 行的 meta。当前 App 以“首个可见 agent 行”统一实现，并随 iOS prose 折叠
   自然得到与官方 iOS closed 一致的 answer-anchor。

## 2. 当前 App 验收 fixture

页面：`packages/happy-app/sources/app/(app)/dev/turn-fold-baseline.tsx`。
入口：`Developer Tools` 的 `dev-turn-fold-baseline`、`dev-turn-fold-tool-only`、
`dev-turn-fold-running`、`dev-turn-fold-context-failure`；Web 也可直接访问
`/dev/turn-fold-baseline?state=...`。

fixture 把上游 `AgentTurnsTests` 的条目形状映射到当前 session envelope：

| case | 内容 | 固定预期 |
|---|---|---|
| `settled`（默认） | `Fix the failing cache test.` → Bash `npm test` → 中间文本 `Looking at the cache first.` → Edit `Cache.swift` → Read `CacheTests.swift` → 最终回答 `The cache test passes now.` → completed 12s | closed/ open / 顺序 / 折叠范围 / status / copy；Edit（file_diff）在 closed 随工具折叠，open 恢复 |
| `tool-only` | `Run the checks.` → Bash + Read → `Error: test runner crashed` → completed 4s，无最终回答 | closed 保留最后的 Read step 与 failure 卡片，Bash 隐藏；open 恢复两者并显示 `Bash · Read` 汇总；failure 卡片提供 `Retry`，点击后记录 `Retried`；无可复制文本 |
| `context-failure` | `Rewrite the entire repository.` → `Error: This conversation is too long …` → completed 4s | failure 卡片提供 `New chat`，点击后记录 `Handled`；不显示 trace 控制 |
| `running` | `Run the tests while I watch.` → 已结束的 Bash+Read run → 文本 `Running the suite now.` → 正在运行的 Bash + Read run | 不折叠；ended run 显示 `Bash · Read` 汇总；live run 只显示最新调用 `Read Cache.swift`；live line 保留 |
| `plain` | `Is CI green?` → 单条回答 → completed 4s，无工具 | 无 trace 控制 |

- settled 的 ready row 为 5s 前，prompt 为 17s 前，因此 `Completed in 12s` 稳定且超过
  `TURN_END_GRACE_MS`。
- tool 调用带稳定 `callId`（`baseline-t1` / `baseline-t2` / `baseline-t3` 等），Web 与 Maestro
  都按 testID 断言，不依赖正文语言。
- 当前 native 模拟器是 zh-Hans 环境，所以 iOS 截图里 `View traces` / `3 tools` /
  `Completed in 12s` 显示为 `查看过程` / `3 个工具` / `已完成，用时 12s`；testID 与行为不受
  locale 影响。
- 当前 trace 控制预期：settled 显示 `3 tools`，tool-only 显示 `2 tools`，running / plain
  没有 trace 控制；Web/Desktop 挂在 `Claude` identity 行，iOS 使用独立 trace 行。
  fixture 的 turn-end ready 带 usage：settled = `2000 + 400 + 1000 = 3.4k tokens`，
  tool-only = `2000 + 100 = 2.1k tokens`；Web/Desktop 在工具数后追加 `· 3.4k tokens` /
  `· 2.1k tokens`，iOS 保持官方工具数文案。
  closed 时位于首个可见 agent 行上方：Web/Desktop 该行是中间 assistant prose；iOS 因
  closed 隐藏中间 prose，该行就是最终回答（与官方 iOS 的 answer-anchor 一致）。open 后
  移到新的首个可见 agent 行（tool-first 时为首个 tool 行）上方。

## 3. 自动化与截图

### Web / Desktop 布局（Playwright）

`packages/happy-app/e2e/dev-loop/smoke.test.ts`：

- `turn fold baseline matches the settled-turn rendering contract`
  - 断言 `turn-summary` = 1 且 `Completed in 12s`，copy 按钮存在；
  - 断言 `agent-turn-row` = 1、`View traces` = 1、`3 tools` 与 `3.4k tokens` 可见、
    无障碍名为 `View traces, 3 tools · 3.4k tokens`、默认 hover 前 meta opacity 0 /
    hover 后 1；
  - 断言 prompt / identity / 中间文本 / 最终回答 / summary 的纵向顺序；
  - 断言 closed 下三个 tool 行不渲染且 Web/Desktop 仍显示中间文本（`baseline-inspect`）；
    open 后 `tool-call-baseline-t1/2/3` 与 `tool-run` 可见，因为 opened turn 取消分组，
    `tool-section-summary` 不存在（t2/t3 逐条显示），且 identity/控制行移到首个 tool 行上方，
    顺序为 `identity < t1 < 中间文本 < t2 < t3 < 最终回答`；再次折叠只隐藏 tool，Web/Desktop
    正文仍在。
- `turn fold baseline keeps tool-only and running turns from collapsing`
  - `tool-only`：`Completed in 4s`、无 copy、`2 tools` / `2.1k tokens` 与
    `View traces, 2 tools · 2.1k tokens`；closed 保留最后一步 `Read`
    （`tool-call-tool-only-read`）在 trace 控制下方、隐藏较早的 Bash，failure 卡片
    （`agent-failure-tool-only-error`）在 Read 下方保持可见并提供 `Retry`；open 后 Bash 与
    Read 都恢复，opened turn 无 `tool-section-summary`，failure 仍在；点击 `Retry` 后 fixture
    记录 `retry:tool-only-error:Run the checks.`，卡片变为 `Retried` 且按钮消失；
  - `running`：`live-turn-summary` 可见、无 `turn-summary` / `View traces`；较早的
    Bash+Read run 只显示 `tool-section-summary`（`Bash · Read`），`Running the suite now.`
    可见；当前 live run 只显示最新调用 `tool-call-running-live-read`，较早的
    Bash/Read 调用不渲染；
  - `plain`：`Completed in 4s`、identity row 存在但无 trace 控制。
- `turn fold failure actions map context overflow to New chat`
  - 打开 `?state=context-failure`，failure 卡片动作文案为 `New chat`；
  - 点击后 fixture 记录 `newChat:context-error:Rewrite the entire repository.`，卡片显示
    `Handled` 且按钮消失；截图 `turnfold-baseline-web-context-failure.png`。

截图（`.dev-loop/artifacts/`）：

- `turnfold-baseline-web-closed.png` — settled closed（hover 后显示 `View traces`、
  `3 tools · 3.4k tokens` 与时间）
- `turnfold-baseline-web-open.png` — settled open（Bash / 中间文本 / Edit+Read / 最终回答）
- `turnfold-baseline-web-tool-only-closed.png` / `turnfold-baseline-web-tool-only-open.png`
- `turnfold-baseline-web-running.png`
- `turnfold-baseline-web-context-failure.png`

### 原生 iOS（Maestro）

`packages/happy-app/.maestro/turn-fold-baseline.yml`：

- settled closed：`agent-turn-traces` / label / count 与 `turn-summary` 可见，最终回答可见，
  中间文本与 `tool-call-baseline-t1` 不可见；`agent-turn-traces-tokens` 不存在（对齐官方
  iOS 不显示 token）→ 截图；
- 点击 `agent-turn-traces`：t1/t2/t3、中间文本与最终回答全部可见，`tool-section-summary`
  不存在（opened 不分组），label/count 仍在 → 截图；
- 再次点击：工具行与中间文本重新隐藏 → 截图；
- 返回 Developer Tools 进入 tool-only：断言 prompt、trace count、`turn-summary`、最后的
  Read step 与 failure 卡片可见、较早的 Bash 隐藏 → 截图；点击 trace 控制后两者都可见，
  仍无 `tool-section-summary`，failure 仍可见 → 截图；点击 `Retry` 后断言 `Retried`
  出现、按钮消失 → 截图；
- 进入 running：`live-turn-summary` 与 `tool-section-summary` 可见，较早的
  Bash/Read 调用隐藏，live run 只显示最新 `tool-call-running-live-read`，且
  `agent-turn-traces` 不存在 → 截图；
- 进入 context-failure：断言 failure 卡片与 `New chat` 动作可见 → 截图；点击后断言
  `Handled` 出现、按钮消失 → 截图。

截图（`.dev-loop/artifacts/`）：

- `turnfold-baseline-ios-closed.png` / `turnfold-baseline-ios-closed-again.png`
- `turnfold-baseline-ios-open.png`
- `turnfold-baseline-ios-tool-only.png` / `turnfold-baseline-ios-tool-only-open.png` /
  `turnfold-baseline-ios-tool-only-retried.png`
- `turnfold-baseline-ios-running.png`
- `turnfold-baseline-ios-context-failure.png` /
  `turnfold-baseline-ios-context-failure-handled.png`

参考旧截图仍保留：

- `desktop-settled-turn.png` — 官方 Desktop 实际 settled turn（`Completed in 3m 7s`）
- `native-ios-session.png` — 官方旧/pre-migration iOS 简单回复（不是 TurnFold 新设计证据）

复现命令：

```bash
# Web / Desktop
node scripts/dev-loop.mjs --keep
cd packages/happy-app
HAPPY_DEV_LOOP_ACCOUNT=../../.dev-loop/account.json \
HAPPY_DEV_LOOP_ARTIFACTS=../../.dev-loop/artifacts \
npx playwright test -c playwright.dev-loop.config.ts e2e/dev-loop/smoke.test.ts \
  -g "turn fold baseline"

# Native iOS
node scripts/ios-sim-loop.mjs
cd packages/happy-app
APP_ID=$(plutil -extract CFBundleIdentifier raw ../../.dev-loop/ios-build/Happydev.app/Info.plist)
JAVA_HOME="/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home" \
PATH="$JAVA_HOME/bin:$PATH" \
../../.dev-loop/tools/maestro/bin/maestro test \
  --device 625876D4-1ACF-486E-A0E7-A85E48F76486 -e "APP_ID=$APP_ID" \
  .maestro/turn-fold-baseline.yml
```

## 4. 当前 App 基准 vs 官方目标

下表的“当前 App”是本次验收基准记录的实际行为（不是理想目标）：

| 维度 | 官方 iOS | 官方 Desktop | 当前 App Web/Desktop | 当前 App iOS | 结论 |
|---|---|---|---|---|---|
| closed 隐藏 tool work | 是 | 是 | 是 | 是 | 一致 |
| closed 中间 assistant 文本 | **隐藏**（只留最终回答） | **保留全部回复** | 保留全部回复 | 隐藏（只留最终回答） | 已按平台决定并对齐（iOS 跟官方 iOS，Web/Desktop 跟官方 Desktop） |
| file edit 折叠 | ungrouped 保留；grouped 折叠 | 折叠 | 折叠（含 Edit/file_diff） | grouped 折叠；ungrouped 保留编辑类 result | 默认 grouped 对齐；Appearance › Group Tool Calls 关闭后 iOS 按上游 `tool.isResult` 保留，Desktop 保持折叠 |
| Group tool calls | 默认开，可关闭；关闭后每调用一行 | 参考实现无设置，按内容折叠 | 默认开；关闭后不会生成 tool-run 汇总，running/open 逐条显示 | 同左；closed ungrouped 保留 file_diff 并把 trace 放在最终回答/最后 step 之前 | 已实现并双端验证 |
| trace 控制文案 | `View traces` + `N tools` | `View traces` + `N tools · X tokens` | `View traces` + `N tools · X tokens` | `View traces` + `N tools` | 双端按官方差异对齐（Desktop token 来自 turn-end usage rollup） |
| trace 控制位置（closed） | 最终回答之前 | 首个 agent-owned 行 meta | 首个可见 agent-owned 行上方（中间 prose 保留） | 最终回答之前（中间 prose 折叠后首个可见行即最终回答） | 双端均已对齐 |
| trace 控制位置（open） | 首个 step 之前 | 首个 agent-owned 行 | 首个可见 agent-owned 行上方（tool-first 时即首个 tool 前） | 同左 | tool-first 场景对齐 |
| author/identity 行 | 新设计不在每个普通 turn 前画 identity | 每 turn 一个 author header，控制附着其上 | identity 行移到首个可见 agent 行正上方；仍是独立行，未并入 message 结构 | 普通 prompt 无 identity 行；仅 injected turn 保留 origin 行 | Desktop 视觉位置对齐，DOM 结构仍有差异 |
| 状态行 + copy | `Completed in 12s` + copy | `Completed in 12s` + copy | `Completed in 12s` + copy | `Completed in 12s` + copy（新增） | 已对齐（iOS 本轮随 trace 控制移除 `Worked for` 后补齐） |
| tool-only turn | 保留最后 step + trace + status | 保留 last activity/child，不伪造回答 | 最后一条 tool/task step 保留在 trace 控制下方，其余 token 折叠；展开恢复整组 | 同左 | 已对齐 last-step anchor |
| failure 保留与动作 | failure 永不折叠并在 status 前保留；retryable 在 composer 仍用失败模型时显示 Retry，换到另一模型显示 `Switch to <model> and continue`，context too long 显示 New chat；动作后显示 Retried/Switched/Handled | 同上，Retry 走 daemon `retryFailedTurn`，Switch 走 `switchAndContinue`，New chat 打开新会话 | failure 卡片保留；即使原始 prompt 不在加载窗口内也保留 Retry/Switch 动作；默认 `Retry` 走 session RPC `retryFailedTurn`（CLI 写入 metadata 后用 system nudge 继续原失败 turn，不产生第二条用户气泡），composer 已换模型时显示 `Switch to <model> and continue` 并走 session RPC `switchAndContinue`（CLI 更新当前模型、写入共享 metadata 后用 system nudge 继续原 turn），context 溢出显示 `New chat` 并带 prompt/machine/path 跳转 `/new`；旧 CLI 对 Retry/Switch 回退到重发起始 prompt + 消息 meta；动作后本地缓存并显示 `Retried`/`Switched to X`/`Handled` | 同左 | 已映射 retry/switch/new-chat 与共享分辨率；Happy Harness 走 `retryFailedTurn` / `switchAndContinue` / `failureResolution` RPC，legacy session protocol 没有这些 RPC/resolution envelope，回退为按当前 composer 模型重发 prompt |
| tool compact 行 | 单行 verb + subject + glyph；运行中 spinner 替换 glyph；长按 copy subject；file_diff 带 +/− 行数；view_image/media 行下显示图片 | 同左，ActivityRow 展示 verb/subject 与 diff stats | tool compact 行渲染本地化 verb（Read/Edit/Explore/Bash/Spawned…）+ subject（路径/命令/pattern），shell 命令用 mono，Edit/MultiEdit/Write/apply_patch/CodexPatch/GeminiPatch 显示 `+N` / `−N`；运行中 spinner 占据 glyph 槽且不再重复显示 trailing 状态；denied/canceled/tool-use-error 显示 `Stopped`（spawn 含 `Task`/`Agent` 为 `Stopped spawning`），Task/Agent 正常态显示 `Spawning/Spawned` + `input.description` subject（不因 `input.model` 覆盖成模型名），Happy Harness `create_task`/`create_bot` 使用 humanize 名称而非 spawn 动词，terminal input 显示 `Typing/Typed` + typed input subject（如 `Typed y`），`wait`/`wait_until` 显示 `Waiting/Waited` 且以 clock glyph 代替 spinner、subject 按参数显示 `for 30 seconds`/`until <at>`，WebSearch/WebFetch 显示 `Searching/Searched`、`Fetching/Fetched`；无已知标题/描述的工具行先按官方 ToolSummary 映射字段取 subject（如 send_agent_message 的 explanation），无映射时用官方 humanize 名称作 verb/subject（如 `Send agent message`、`Explored List tasks`），不再显示 `snake_case`；MCP 行 Web/Desktop 用 `server · tool`，iOS 用 `MCP: ...`；长按触发共享 hold/copy overlay 复制 subject；任意带结构化 image payload 的 compact 行下内联预览 base64 图片（含 view_image / imagegen） | 同左 | 已对齐主体 verb/subject、diff stats、运行中 glyph、stopped/terminal-input/wait/web 动词与 clock glyph、wait subject、unknown tool humanize、长按 copy 与 media 预览；未覆盖全部 presentation 类型 |
| tool section 汇总 | grouped：live 显示最新 call；ended 显示 kinds + duration；opened 逐条显示 | grouped 可选：live 最新 call / ended 汇总 `Read 4 · Edit 2 · …` | grouped live 只渲染最新调用；ended 多调用 run 只渲染 `kinds · duration` 汇总行；kind 名称覆盖 Read/Edit/Explore/Bash/Searched/Fetched/Typed/Waited/Spawned 并复用本地化 verb key；opened settled turn 不分组，逐条渲染 | 同左 | 已对齐严格 grouped / live / opened 语义与本地化 kind |
| running turn | 不折叠，显示工作；wait 显示 Waiting、question 显示等待回答 | 同左 | 不折叠，tool 可见 + live line；running wait / question 分别显示 Waiting / Waiting for your answer | 同左 | 已对齐等待/提问相位 |
| compaction 行 | 活动行显示 Compacting/Compacted context 与 token 区间；点击进入 Before/After 详情；standalone manual compaction 后接 summary | 同左，`ActivityRow` 展示 token 主体并可展开 failure reason | 按 `compactionId` 原地更新的左对齐 activity 行：funnel-outline 图标（失败改为 alert + error 色），`Compacting context` / `Compacted context` / `Compaction cancelled` / `Compaction failed` + `from 249k tokens` / `249k → 5.3k tokens` + failure detail；点击进入 `CompactionFullView` 详情（状态 / Before / After / failure）；独立 manual compaction 后接 `Worked for 27s` | 同左 | 文案、token 格式、状态原地更新、左对齐 tool 行、图标与详情页对齐 |
| answered question | 永不折叠；已回答问题保持填写后的表单尺寸与选项勾选，只读，保留 Choose one / Choose any 规则 | grouped 下可折叠为单行 evidence；展开保留 request | 保留 `AskUserQuestion` / `request_user_input` / `ask_user_question` / `create_agent` / pending approval；request_user_input 支持官方嵌套 `input.questions` 结构；已回答问题渲染只读完整表单：规则文案、选项、已选 radio/checkbox 与禁用 Submit | 同左 | 已对齐 answered 表单外观与三种 question 工具名共用卡片/保留规则 |
| pending permission | 展示待决策 input body；ExitPlanMode 提供 Yes / allow all edits / allow everything / deny | 同左 | pending 时展示 input view（plan/diff 等）；ExitPlanMode 四按钮含 allow everything（bypassPermissions），Yes 传 default mode | 同左 | 已对齐 |
| TodoWrite / ExitPlanMode 详情 | TodoView 清单 / ExitPlan 计划 markdown | 同左 | 点击 compact 行进入详情页渲染 Todo 清单（完成删除线/进行中/待办）或 Plan markdown，不再回退 raw JSON | 同左 | 已对齐 |
| Task tracker / wakeup 详情 | TaskCreate/TaskUpdate 状态清单 / ScheduleWakeup 倒计时 | 同左 | TaskTracker 展示 `#id` + 状态图标/颜色，ScheduleWakeup 展示倒计时；Task/Agent 失败显示 error outcome | 同左 | 已对齐 |
| MCP 详情 | server·tool 标题、参数、capped result rows | 同左 | MCPFullView 展示标题、Arguments、最多 5 行 Output + more 计数、error box | 同左 | 已对齐 |
| Skill 详情 | skill 名 + 参数 | 同左 | SkillView 标准详情边距，显示 skill 名与完整 args | 同左 | 已对齐 |
| 工具详情路径 | 标题/详情按 session root 相对路径 | 同左 | 消息详情页把 session metadata 传给 `ToolHeader` / `ToolFullView`，Read/Edit 等路径按 session root 解析 | 同左 | 已对齐 |
| 工具详情标题 | shell control label / terminal 命令 / provider 显式 title / knownTools 回退 | 同左 | `ToolHeader` 按官方优先级显示标题，terminal 与 shell control 不重复显示 subtitle；未知工具用 humanize 名称、MCP 用 `MCP: ...` | 同左 | 已对齐 |
| shell control 详情 | 终端面板显示 shell 控制 label（Stopping/Reading/Sending/Waiting）与输出，再显示 Input 区块 | 同左 | `write_stdin` / `BashInput` / `BashOutput` / `kill_session` 等详情页渲染本地化控制 label + 输出 + `Input` 代码区块 | 同左 | 已对齐 |
| terminal 详情 | 命令 + stdout/stderr/error 面板 | 同左 | `Bash` / `exec_command` / `CodexBash` / `GeminiBash` / `shell` / `run_terminal_command` 详情页解析 parsed_cmd / command 数组并展示 stdout + stderr；Gemini `execute` 保留 cwd/description 并展示输出与 stderr | 同左 | 已对齐 |
| patch 详情 | 每个文件独立 diff 卡片 + 文件名/增删 | 同左 | `apply_patch` / `CodexPatch` / `GeminiPatch`（map/list、add/modify/delete、kind/diff 形态）解析并逐文件展示 diff；`CodexDiff` / `GeminiDiff` 使用统一 diff 视图；diff/patch 后显示 outcome（output 或 error） | 同左 | 已对齐 |
| 打开/关闭滚动锚点 | 保持 | 保持，且不留底部空白 | 已实现：点击 trace 控制时记录其屏幕位置，行布局变化后按 measured delta 调整 inverted list offset；长 transcript Web 断言开/关后控制 y 误差 ≤1px | 同左（iOS hierarchy 实测开/关后控制 y 不变） | 已对齐可滚动 transcript 的折叠锚点；短于视口的 transcript 仍保持底部锚定 |

## 5. 验收结论与后续决策

本次基准完成的内容：

1. 把官方 iOS `AgentTurnsTests` / `TurnFold` 与官方 Desktop `ConversationTraceFolding` 的语义
   固化成可读对照表，并明确上游内部本身存在差异。
2. 增加确定性 fixture、Web/Desktop 与原生 iOS 双端自动化、以及双端 baseline 截图。
3. 完成 trace 控制对齐：共享 `View traces` / `Hide traces` + `N tools` 文案、无障碍名
   `View traces, N tools`，控制附着到首个可见 agent 行；iOS 移除 `WorkGroup` 折叠头并补
   `TurnSummary` 结束行/copy，Web/Desktop identity 行随首个可见 agent 行移动。
4. 当前行为已被断言并留档，后续任何渲染改动都能判断是“仍符合当前基准”还是“有意对齐官方”。

本轮对开放问题 #4 的决定（2026-12-26）：

- **iOS 折叠中间 assistant 文本**：已采用。iOS closed 隐藏除最终回答以外的所有可见
  assistant prose；最终回答保留并可复制；展开恢复全部回复。依据是官方 iOS `TurnFold` 的
  默认行为和 `AgentTurnsTests`（`a1` 隐藏、`a2` 保留）。
- **Web/Desktop 不折叠**：维持现状，依据官方 Desktop
  `it hides the work, never what the agent said: every reply the turn wrote stays`。
- 结果是 iOS closed 的 trace 控制自然落在最终回答之前，与官方 iOS 的 answer-anchor 一致；
  Web/Desktop 的 trace 控制仍落在首个可见 agent 回复（中间 prose）上方。

`file_diff` 的决定（2026-12-26）：

- **统一折叠**，不因工具名/输入是 Edit/Write/apply_patch 而在 closed 时单独保留。
- 依据：官方 Desktop 明确把 `file_diff` 当 step 折叠；官方 iOS 默认 `groupsToolCalls = true`
  的 grouped 路径也会把 file_diff 折叠，只有非默认 ungrouped 才保留。
- 当前 App 的 `tool-run` 就是 grouped 语义，且没有 ungrouped 设置；若未来增加
  Appearance 级 “Group tool calls” 开关，再在 ungrouped 模式下把 `file_diff` 作为 result 保留。
- 基线断言：closed 时 `tool-call-baseline-t2`（Edit `Cache.swift`）不可见，open 后恢复。

token 总数的决定（2026-12-26）：

- **Desktop 显示、iOS 不显示**：官方 Desktop `AgentTraceRow` 有 `N tools · X tokens`；
  官方 iOS `TraceLayout` 只有 `N tools`，因此双端保持各自上游形态。
- **数据来源**：turn-end ready 的 usage rollup；App 将 normalized `UsageData` 保留在
  reducer message / ready event 上并随 hot cache 持久化，ChatList 按 turn 取该 ready 的
  usage，汇总 `input_tokens + output_tokens + cache_read_input_tokens +
  cache_creation_input_tokens`，再用官方 Desktop `agentTraceTokenCountFormat`
  （`840` / `3.4k` / `12k` / `1.2M`）格式化。
- 注意：Claude CLI 的 turn-end usage 中 input/cache 字段描述的是 turn 最后一次 API 调用
  的 context，output 是 turn 总计；因此这里显示的是该 rollup 的求和，而不是跨多次调用
  的 billing 总量。若未来 CLI 提供真正的 turn 总 token 字段，只需替换汇总来源。

剩余差异：

1. **ungrouped 模式**：已完成 Appearance › Group Tool Calls 设置，默认 grouped；关闭后按
   官方 iOS 保留 file_diff/编辑类 result、running 逐条显示且无 section 汇总；Desktop 仍按
   官方 Desktop 在 closed 折叠工具。
2. **legacy failure 协议限制**：当前 session envelope 没有 `resolution` envelope；
   Happy Harness 的 typed failure 元数据已随 `Error:` service 事件提供
   `kind`/`retryable`/`providerId`/`modelId`。failure 卡片按这些字段与当前 composer 模型
   决定 Retry 或 `Switch to <model> and continue`（context 溢出为 `New chat`）；Retry 走
   session RPC `retryFailedTurn`，Switch 走 session RPC `switchAndContinue`（CLI 写入
   metadata、更新当前模型后用 system nudge 继续原失败 turn，不产生新的用户消息/气泡；
   旧 CLI 回退到重发 prompt + meta）；`New chat` 调用 session RPC `failureResolution`
   （`action: 'handled'`）写入同一 metadata，不向旧会话发送用户消息，并在 App 端
   best-effort 失败时仍可正常跳转。CLI 将 `retried` / `switched` / `handled` 写入 session
   metadata 的 `failureResolutions`（按稳定 envelope id 键控、保留最近 250 条），其他设备
   从 metadata 读取并显示 `Retried` / `Switched to X` / `Handled`；`retried` /
   `{ switchedTo }` / `handled` 同时保留本地 MMKV 缓存（`failure-resolutions-v1`）。
3. **compaction 的 token 估算**：官方 Agent API 的 `tokensAfter` 由 daemon 估算；当前
   legacy mapper 在 compaction 完成后按 replacement context 的可见文本/工具参数长度 / 4
   粗略估算，仅用于 activity 行的区间显示，不代表下一次 provider 实测的完整 context。
   下一次 inference 的 usage 仍会以 provider 实测值覆盖 context gauge。
4. **orphan / 无 turn anchor 的历史 run**：已用合成 orphan turn（无用户气泡）处理加载窗口
   从 turn 中间开始的情况：ready/turn-end 仍闭合该 run；closed 保留最后 step 与 trace 控制、
   隐藏其余调用，打开 trace 后恢复完整逐条详情（Desktop 按 identity 行、iOS 按 standalone
   trace 控制）；Web 测试 `prompt is outside the window` 与 iOS `.maestro/orphan-turn.yml`
   通过，截图见 `.dev-loop/artifacts/orphan-turn-ios-{closed,open}.png`。
