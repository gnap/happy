# TurnFold 渲染验收基准（iOS / Desktop）

**状态：2026-12-26 已建立可重复 fixture、Web/Desktop Playwright 断言、iOS Maestro flow 与双端截图，
未改变现有产品阅读行为。本文是后续对齐官方 `TurnFold` 时的验收基线，而不是“现已完全一致”的声明。**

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

### 1.3 上游快照内部差异（需视为产品选择，而不是“官方只有一个答案”）

1. **中间 assistant 文本**：官方 iOS `TurnFold` 默认隐藏中间 `.agent`，只留最终回答；官方
   Desktop 当前源码保留每一条 agent 回复。
2. **file edit 折叠**：官方 iOS ungrouped 保留 `file_diff`（`tool.isResult`），官方 iOS
   grouped / `HostedAgentTurnsTests` 会把它折叠；官方 Desktop 明确把 `file_diff` 当 step 折叠。
3. **trace 控制位置**：iOS closed 在最终回答前，open 在首个 step 前；Desktop 跟随首个
   agent-owned 行的 meta。

因此当前 App 对齐时不能只写“对齐官方”一个模糊目标；应按平台和上述三项逐条决策。

## 2. 当前 App 验收 fixture

页面：`packages/happy-app/sources/app/(app)/dev/turn-fold-baseline.tsx`。
入口：`Developer Tools` 的 `dev-turn-fold-baseline`、`dev-turn-fold-tool-only`、
`dev-turn-fold-running`；Web 也可直接访问 `/dev/turn-fold-baseline?state=...`。

fixture 把上游 `AgentTurnsTests` 的条目形状映射到当前 session envelope：

| case | 内容 | 固定预期 |
|---|---|---|
| `settled`（默认） | `Fix the failing cache test.` → Bash `npm test` → 中间文本 `Looking at the cache first.` → Edit `Cache.swift` → Read `CacheTests.swift` → 最终回答 `The cache test passes now.` → completed 12s | closed/ open / 顺序 / 折叠范围 / status / copy |
| `tool-only` | `Run the checks.` → Bash + Read → completed 4s，无最终回答 | 无最终回答、无可复制文本 |
| `running` | `Run the tests while I watch.` → 正在运行的 Bash `npm test` | 不折叠、保留 running tool、live line |
| `plain` | `Is CI green?` → 单条回答 → completed 4s，无工具 | 无 trace 控制 |

- settled 的 ready row 为 5s 前，prompt 为 17s 前，因此 `Completed in 12s` 稳定且超过
  `TURN_END_GRACE_MS`。
- tool 调用带稳定 `callId`（`baseline-t1` / `baseline-t2` / `baseline-t3` 等），Web 与 Maestro
  都按 testID 断言，不依赖正文语言。
- 当前 native 模拟器是 zh-Hans 环境，所以 iOS 截图里 `Worked for` 显示为 `工作了`，
  running 标签显示为 `正在调用工具`；testID 与行为不受 locale 影响。

## 3. 自动化与截图

### Web / Desktop 布局（Playwright）

`packages/happy-app/e2e/dev-loop/smoke.test.ts`：

- `turn fold baseline matches the settled-turn rendering contract`
  - 断言 `turn-summary` = 1 且 `Completed in 12s`，copy 按钮存在；
  - 断言 `agent-turn-row` = 1、`View traces` = 1、默认 hover 前 meta opacity 0 / hover 后 1；
  - 断言 prompt / identity / 中间文本 / 最终回答 / summary 的纵向顺序；
  - 断言 closed 下三个 tool 行不渲染；open 后 `tool-call-baseline-t1/2/3` 与 `tool-run`
    可见，且顺序为 `t1 < 中间文本 < t2 < t3 < 最终回答`；再次折叠只隐藏 tool，正文仍在。
- `turn fold baseline keeps tool-only and running turns from collapsing`
  - `tool-only`：`Completed in 4s`、无 copy、`View traces` 可展开两个工具；
  - `running`：`live-turn-summary` 可见、无 `turn-summary` / `View traces`、running tool 可见；
  - `plain`：`Completed in 4s`、identity row 存在但无 trace 控制。

截图（`.dev-loop/artifacts/`）：

- `turnfold-baseline-web-closed.png` — settled closed（hover 后显示 `View traces` 与时间）
- `turnfold-baseline-web-open.png` — settled open（Bash / 中间文本 / Edit+Read / 最终回答）
- `turnfold-baseline-web-tool-only-closed.png` / `turnfold-baseline-web-tool-only-open.png`
- `turnfold-baseline-web-running.png`

### 原生 iOS（Maestro）

`packages/happy-app/.maestro/turn-fold-baseline.yml`：

- settled closed：`work-group-header` 可见，中间文本与最终回答可见，`tool-call-baseline-t1`
  不可见 → 截图；
- 点击 `work-group-header`：t1/t2/t3 与中间文本、最终回答全部可见 → 截图；
- 再次点击：工具行重新隐藏 → 截图；
- 返回 Developer Tools 进入 tool-only：只断言 prompt 与 `work-group-header` → 截图；
- 进入 running：`live-turn-summary` 与 `tool-call-running-test` 可见 → 截图。

截图（`.dev-loop/artifacts/`）：

- `turnfold-baseline-ios-closed.png` / `turnfold-baseline-ios-closed-again.png`
- `turnfold-baseline-ios-open.png`
- `turnfold-baseline-ios-tool-only.png`
- `turnfold-baseline-ios-running.png`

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
| closed 中间 assistant 文本 | **隐藏**（只留最终回答） | **保留全部回复** | 保留全部回复 | 保留全部回复 | Desktop 对齐；iOS 与上游冲突（开放问题 #4） |
| file edit 折叠 | ungrouped 保留；grouped 折叠 | 折叠 | 折叠（普通 tool） | 折叠（普通 tool） | 需按平台决定 |
| trace 控制文案 | `View traces` + `N tools` | `View traces` + `N tools · X tokens` | `View traces`（无数量） | `Worked for 12s`（无 `View traces` / 数量） | 未对齐 |
| trace 控制位置（closed） | 最终回答之前 | 首个 agent-owned 行 meta | turn-start identity 行 | 最旧 hidden tool 位置 | 未对齐 |
| trace 控制位置（open） | 首个 step 之前 | 首个 agent-owned 行 | 保持 turn-start | 保持原位置 | 未对齐 |
| author/identity 行 | 新设计不在每个普通 turn 前画 identity | 每 turn 一个 author header，控制附着其上 | 每个 turn 前有独立 `AgentTurnRow` | 普通 prompt 无 identity 行 | Desktop 结构不同，iOS 更接近 |
| 状态行 + copy | `Completed in 12s` + copy | `Completed in 12s` + copy | `Completed in 12s` + copy | **无状态行 / 无 copy** | iOS 缺状态行 |
| tool-only turn | 保留最后 step + trace + status | 保留 last activity/child，不伪造回答 | 全部 tool 隐藏，只剩 identity + 无 copy 的 summary | 只剩 prompt + `Worked for` | **明显差距** |
| running turn | 不折叠，显示工作 | 不折叠，显示工作 | 不折叠，tool 可见 + live line | 不折叠，tool 可见 + live line | 一致 |
| answered question | 永不折叠 | 保留 request | 保留 `AskUserQuestion` / `request_user_input` / `create_agent` / pending approval | 同上 | 基本一致 |
| 打开/关闭滚动锚点 | 保持 | 保持，且不留底部空白 | 反序列表底边锚定；本次只验证顺序/几何，未单列断言 | 同 Web 分支机制 | 后续对齐时补验 |

## 5. 验收结论与后续决策

本次基准完成的内容：

1. 把官方 iOS `AgentTurnsTests` / `TurnFold` 与官方 Desktop `ConversationTraceFolding` 的语义
   固化成可读对照表，并明确上游内部本身存在差异。
2. 增加确定性 fixture、Web/Desktop 与原生 iOS 双端自动化、以及双端 baseline 截图。
3. 当前行为已被断言并留档，后续任何渲染改动都能判断是“仍符合当前基准”还是“有意对齐官方”。

后续若授权产品行为对齐，建议按以下顺序决策，而不是一次性改完：

1. **tool-only 与 iOS 状态行**：先补官方共同点——tool-only 保留最后 step，iOS settled turn
   显示 `Completed in …` + copy；这两项风险最低、收益最直接。
2. **trace 控制文案与位置**：决定是否采用官方 `View traces, N tools`，以及是否把控制从独立
   identity 行移到首个 agent-owned 行。
3. **中间 assistant 文本是否在 iOS 折叠**：直接回答开放问题 #4；Desktop 官方源码当前是保留，
   iOS 官方是折叠，不宜用同一个开关强行统一。
4. **file edit 结果**：决定 `Edit` / `file_diff` 是否像官方 iOS ungrouped 一样保留，还是像
   Desktop / iOS grouped 一样折叠。
