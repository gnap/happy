# iOS / Tauri 视觉重新对拍

Status: RA1–RA4 implemented, RA5 deferred until Mac review, 2026-12-08. 这条线只处理**等价功能**的视觉与布局，
不新增功能，不改协议、daemon 或 server。

## 进度快照（2026-12-08）

- RA1 ✅ 共享 `Item`/`ItemGroup` 的 iOS inset card、30 tile、17/22 字；Settings 全部
  Item 页随组件生效。
- RA2 ✅ 透明 header + 动态 scrim；composer 浮层化（消息从下面滚过、底部轻 fade、
  键盘贴住）；settled turn 只折叠 tool calls / task clusters，assistant text 永不折叠；
  长按 Copy/Select 在提起框内完成。
- RA3 ✅ Profiles、Changelog、Restore、Connect Claude、Select Text、User 资料头、Friends
  分组间距、Artifacts 列表已统一；路由标题补齐。Inbox 按用户决定不做（该路由也没有 UI 入口）。
- RA4 ✅ iPhone 横屏（iOS glass header、sidebar 分组头、activity drawer 右缘滑动）与
  iPad 横屏三栏（288 + chat 632 + 288）已实拍；drawer 的右缘滑动打开已补。
- 会话列表（2026-12-08）：每行一张 16 margin / 26 圆角 / 8 gap 的灰色卡片（白页），
  40 avatar、15 标题、15/20 副标题、14/18 日期头、13/22 时间、14/18 归档；不再按
  worktree/main 分支改行高或字号。长按在线会话 = 归档，
  已归档 = 删除（红色）；SessionsList 与 ActiveSessionsGroup 的左滑都已移除。
- 会话列表 project 分组（2026-12-09）：carded 头从 paddingTop 24 / bottom 7 收到
  12 / 4，machine 子行从 7 / 3 收到 4 / 2；日期头已经提供分组间距，避免每个 project
  先浪费近 50pt。侧栏的 sticky project 头补上与 SidebarView 相同的底色，
  修掉滚动时 session / 下一个 project 头从透明背景穿过的重叠。
  实拍 `.dev-loop/artifacts/ios-project-groups-tight.png`、
  `.dev-loop/artifacts/sidebar-sticky-after.png`。
- 会话页 chrome（2026-12-08）：标题胶囊居中；胶囊内通道图标 + 在线状态居中且同一 14pt
  行盒；实际模型在胶囊外右上、sidebar toggle 左侧（不设宽度上限，完整显示；只有与胶囊相挤时
  才收缩）。composer 左下不再显示 token 数字，
  改为 64×4 的上下文条，点按显示 ~% / tokens 4 秒。
- composer 底部与菜单（2026-12-09）：状态移出输入框卡片，放在卡片外与上下文条同一行：
  左侧是权限 chip + 后台任务 / subagents / goal / crons 徽标，右侧是 64×4 上下文条。
  新建会话与 chat 共用同一 foot：权限 chip 在左下，卡片内的 settings gear 全部移除；两侧的
  gear 菜单都只保留权限模式，模型/effort 只在右下 selector（Cursor 的 Max 开关移入模型菜单）。
  菜单按触发点锚定：权限菜单左下、模型菜单右下、attach 菜单贴 “+”。
  Sandbox 不再浮在 composer 右下：它是新建会话中间 target block 的一行，和
  Machine / Project / Worktree / Harness 同一列，点开同一个 anchored 菜单。
  实拍 `.dev-loop/artifacts/new-composer-1280.png`、
  `composer-permission-menu-1280.png`、`new-session-sandbox-menu-1280.png`、
  `new-session-permission-menu-ios.png`；web 几何断言
  `permissionBox.y > panel.bottom`、权限菜单左边贴 chip、与 context-meter 同一水平线且在其左侧。
- RA5 🟡 Tauri Desktop shell：P0（feature rail / card panes / 可选 side pane）和
  desktop 空状态已实现；P1 的 sidebar 搜索/密度与浮动 header 待做。Desktop 只作 shell
  参考，使用独立 fork `~/Projects/happy-desktop`；共享组件不反向改 iOS。
- 验证基线：`yarn typecheck`、web dev-loop 45 passed、iOS `chat-turns.yml`；unit 套件
  有 4 个既有失败（reducer ×2、apiGithub、accountProof），与这条线无关。

## 目标与边界

三个面分别对拍：

1. **iOS 竖屏**：以原生新 iOS 的 new-design 屏为唯一参考（`Fonts.ui`、玻璃、胶囊、
   inset card、彩色 icon tile、Figtree/系统 UI 字）。pre-migration 的 `TextStyles`/IBM Plex
   屏不是目标。
2. **iOS 横屏**：保留 iOS 元素（卡片、tile、glass、圆角、字体、控件形态），布局参考 Mac
   Desktop 的宽屏结构做折中：侧栏 + 内容列 + 次级栏，而不是把手机页横向拉宽。
3. **Tauri**：以 `apps/happy-desktop` 的桌面壳为布局参考（feature rail、288 侧栏、880 内容列、
   340 次级栏、桌面标题栏与 composer）。Tauri 不是“放大的 iOS”。

不做：原生独有的 Teams、Docs、Call、Plugins、Cloud onboarding、多账户 carousel 等；
`/dev` 页面也不作为产品面对拍。

## 参考的硬指标

原生新 iOS 的设置/详情卡（`Sources/HappyLayout/Agents/SettingsLayout.swift`）：

| 项 | 值 |
|---|---|
| 卡片左右 inset | 16 |
| 卡片圆角 | 26 |
| 卡片间距 | 24 |
| 行高 | 52 |
| 图标 tile | 30×30，圆角 8，glyph 20，白字 |
| 标题起点 | x = 62（16 + 30 + 16） |
| 标题 | 17 regular；副标题 13 regular；右侧值 17 |
| 分隔线 | 1/3 px，从标题起点开始 |
| 分组标题/脚注 | 13 regular，secondary；标题大写 |
| 详情页 heading | `DetailTileView.heading()`，secondary 大写 |

当前共享组件的实现（`sources/components/ItemGroup.tsx`、`Item.tsx`）：

- `ItemGroup` 是**全宽 flat band**：无左右 inset、无圆角、无间距；标题 11 semiBold。
- `Item` 行高 iOS 44 / 默认 56，图标盒 28/30 但**没有彩色 tile 背景**，标题 16。
- 这套是 Slice 3 按 Desktop 的 flat 语言做的，不是新 iOS 的 inset card 语言。

结论：`ItemGroup`/`Item` 是最大的系统性残留。iOS 上所有用它们的页面
（Settings、Account、Appearance、Language、Features、Voice、Machine、Server、Files、
Connect、Terminal、Usage 等）都会同时偏离新 iOS。

## 已确认的页面级残留

### 1. iOS Settings（当前实拍）

- 顶部仍是 `HAPPY` 像素 logo 大卡，没有原生新设计的 profile 头（名字/副标题）。
- 分组是全宽 flat band；图标是裸的 28/29px glyph，不是 30px 彩色 tile + 白 glyph。
- 分组标题 11 semiBold 大写；原生是 13 regular 大写。
- 行高 44/56，原生 52；标题 16，原生 17。
- 页面没有新的 profile strip/name/subline（多账户 carousel 属于原生独有功能，不移植；
  但单个 profile 头是等价信息）。

### 2. iOS 横屏（现有 `ios-home-landscape*.png` 实拍）

- 侧栏项目标题是 `/PRIVATE/TMP/...` 的 11 mono 大写，属于旧 Desktop sidebar 语言；
  新 iOS/新 Mac 用 sentence case、更轻的分组头。
- 项目头和 session 行的 avatar 尺寸/叠放不一致，行密度不像 Mac 的 32px 侧栏行。
- Chat 头部还是“标题 + 路径 + model + 状态 icon”的旧组合；不是 iOS 的 glass capsule，
  也没有 Mac 的 conversation header。
- 三栏结构已经有（sidebar / chat / activity rail），但内容是手机页横向拉伸，
  不是 Mac 的 measure/分栏比例。

### 3. Tauri

- 当前 Tauri 复用同一套 wide RN 布局；缺少 Desktop 的 feature rail、288 侧栏、880 居中内容列、
  340 次级栏、桌面标题栏与 Desktop composer。
- 需要单独一层 desktop shell，而不是让 iOS 横屏直接承担桌面职责。

### 4. 会话页：chrome 与内容的关系（细节重点）

新 iOS 的 chat 不是“顶部一条 header + 下面一块列表”，而是**内容在 chrome 下面滚过**：

- 系统导航栏 `configureWithTransparentBackground()`，没有 bar 背景；标题只是一个 glass capsule，
  back/swipe/history 仍是系统控件。
- 顶部有一个动态 `HeaderScrimView`：`height = barFoot + 34`，`fade = 80`，按 Telegram 的
  curve 采样 24 段，顶部 `peak = 0.85`，`blur radius = 1`（只柔化，不糊）；`presence` 由内容
  滚到 chrome 下面的距离决定，`presenceRamp = 8`，**静止时为 0**。也就是说 header 本身透明，
  只在内容真的滚过去时才出现一层很轻的 fade + 1pt blur。
- composer 同理：底部是 `footPeak = 0.55`、`footCurve = 1.67` 的轻 fade，没有第二条毛玻璃 bar；
  composer 卡片是浮在内容上的玻璃，消息从它下面滚过。
- composer 的菜单不是 Modal/sheet 的统一形态：模型/effort 是 `ComposerMenuPresenter` 的
  anchored `PickerOverlay`（多级页面，保留键盘和 text view）；附件是 `AttachSheetViewController`
  的 Telegram 式 sheet（gallery grid、camera tile、Files tab、caption、选中计数），iPad 才回退成
  “+” 上方的小卡片。

我们当前（`SessionView.tsx` / `AgentContentView.ios.tsx` / `ChatHeaderView.tsx`）：

- 内容容器用 `paddingTop = safeArea.top + headerHeight` 把整个 chat 推到 header 下面，
  **消息不会从 header 下滚过**；header 的 `phoneContainer` 是 transparent，但下面的页面底色
  形成一条静态的“毛玻璃感”色带。
- header 的控件确实是 `GlassSurface`（iOS 26 `UIGlassEffect`），但没有内容滚过时的动态 scrim，
  也没有静止/滚动的 presence 语义。
- composer 是 content 的兄弟节点（`AgentContentView` 里 content 在上、input 在下），
  消息不会从 composer 下面滚过，也没有底部 foot fade。
- 模型菜单已是 anchored `FloatingOverlay`（Slice 5 对过一部分）；附件菜单是 3 行小浮层，
  与原生 AttachSheet 的形态不同（Batch B 的 option B 是产品决定，这次需要重新记录是否升级）。

### 5. 消息 block 粒度与长按菜单

原生把**一个已结束 turn 里的中间工作折成一个 block**：

- `ChatDisplay.group`：一个 settled turn 的 visible agent work 中，除最新一条 agent text（最终回答）
  以外的所有消息（中间 agent prose + tool calls）都隐藏，并在它们最老的位置放一个
  `ChatWorkGroup` header；header 文案是 `Worked for <duration>`，展开后成员按原顺序出现，
  trailing placement 是 `Hide`；运行中的最新 turn 不折叠，保持平铺。
  `ChatWorkGroup` 字段：`id = work-<final answer id>`、`turnUserMessageId`、`startedAt`、
  `completedAt`、`hasRunning`、`hasPendingPermission`。header 几何：左右 16、上下 8、
  minHeight 28、label 与 chevron 间距 6、chevron 13。
- 当前 App（`ChatList.tsx`）：settled turn 只隐藏 `tool-call` / `task-cluster`，**中间 agent text
  仍然逐条显示**；另外用 Desktop 的 `AgentTurnRow`（harness 身份行）+ `TurnSummary`
  （`Completed in X`）表达 turn，而不是一个 `Worked for X` 折叠头。结果就是同一轮对话的 block
  数量更多、读起来是 Desktop 的节奏，不是新 iOS 的节奏。

长按复制/选择也是三套行为，不是一套：

| 场景 | 原生新 iOS | 当前 App |
|---|---|---|
| 整条用户/agent 消息 | `ChatCopyMenu`：152×44、radius 14、icon 17 + gap 10、padding 14；锚在**被长按的 block frame**（右缘对齐、上下 8、屏幕边 12）；按下 0.4s；menu 出现时把该 row `isLifted`（隐藏原 row）；enter 190ms、scale 0.96、下移 8，exit 140ms | `MessageCopyMenu`：132×44、radius 12、icon 18 + gap 8；锚在**手指**、水平居中；`delayLongPress=450`；不 lift row；120ms fade，无 scale/位移 |
| 可选中的文本 / 段落 | `ChatCopyCallout`：系统 `UIEditMenuInteraction`，Copy 一项；markdown 在 `markdownCopyV2` 下进入 text-selection 屏，否则系统 callout 复制该段 | 用户/agent 都传 `selectable={false}`，长按一律走自定义 Copy 卡；agent 文本**到不了**段落选择或 text-selection 屏 |
| 代码/diff 行 | `DiffFileView` 的 selectable 行用系统 edit menu | 工具/代码块各自实现，需逐块对拍 |

`MessageLiftOverlay` 是原生长按的一部分：先把消息从列表里“提起”（lifted 预览），再呈现 copy
菜单/选择；我们现在完全没有这个状态。

### 6. 其他自定义页（待逐页对拍）

- `settings/profiles.tsx`：自定义 ScrollView + 大标题 + 裸卡片，未走 `ItemList/ItemGroup/Item`。
- `settings/connect/claude.tsx`：无 Item 结构。
- `restore/*`、`changelog.tsx`、`artifacts/*`、`text-selection.tsx`：自定义 ScrollView；
  原生对应 Restore/Changelog/Artifacts/TextSelection 的新设计屏。
- `friends/*`、`inbox/index.tsx`、`user/[id].tsx`、`machine/[id].tsx`、`server.tsx`：
  用 Item 体系但继承上面的 flat/tile 问题；需逐页对照新 iOS 的 Members/Invites/User/
  Compute/Connection 布局。
- `new/pick/*`、`session/recent.tsx`、`session/[id]/agents.tsx`：需与新 iOS 的 picker/
  agent list 对拍。

## 呈现方式：弹卡/面板，不 push 页面

新 iOS 把“短期选择”放在当前屏的上层，而不是导航到一个新页面：

- 消息长按：`MessageLiftOverlay` 提起消息并压暗聊天，`HoldMenuView` 是一张
  systemMaterial 卡（220–240 宽、17 system font、24 icon、title 从 60 起、圆角 30），
  两项 **Copy / Select**；Select 在提起的消息里 `selectAll()`，不换页。
  （`HoldView.swift`、`MessageLiftOverlay.swift`、`HoldLayout.swift`）
- 新会话的 Machine / Folder 行：官方用 `UIMenu` 就地弹出，不是 `/pick` 页。
- 推页面只用于**持久内容**（settings、session info、files、artifacts 等）。

我们的残留与处理：

- 消息长按是一个 hold overlay：消息先从行里提起，Copy/Select 菜单同时出现；按 Select
  菜单退场，同一个提起的框进入选择态，文字当场全选并出现系统选择柄；不再 push
  `/text-selection`，也不再先弹菜单、再换一张选择卡。用户气泡与 agent 文本都走这套。
- Machine / Project 行打开锚定的 `NewSessionTargetMenu`（systemMaterial 卡、行内
  checkmark、machine 的在线点、最近路径、Enter custom path），不再 push
  `/new/pick/*`。两个 picker 路由保留为兼容入口，并改为 iOS modal sheet。
- 待审计：其它“chip/row → 独立页面”的选择，例如 settings 中的选择器、new-session
  的 profile 选择；凡是选择后立即返回的，都应考虑 panel/menu。

## 批次

### RA1 — 共享 iOS 视觉原语 + Settings

- `ItemGroup`/`Item` 增加 iOS 变体：16 inset、26 radius、24 gap、52 row、30 tile（8 radius，
  20 白 glyph）、17/13 字、13 大写分组头、分隔线从 x=62 开始。
- 保留 Desktop/Tauri/web 的 flat band；iOS 横屏的内容区同样用 iOS 卡片，侧栏保持紧凑行。
- Settings 顶部替换 logo 大卡为 profile 头（avatar + display name + server/subtitle）；
  多账户 carousel 不移植。
- 所有 Item 页共用这次改动，RA1 先验证 Settings/Account/Appearance/Language/Features/Voice/
  Machine/Server/Files/Connect/Terminal/Usage 的截图。

### RA2 — 会话页 chrome/滚动关系

- 去掉 chat 内容的 `paddingTop` 位移，改成“内容从 chrome 下滚过 + 顶部内容 inset/spacer”：
  静止时 newest 仍在底部，向上读历史时消息从透明 header 下经过。
- 新增 `HeaderScrim`（iOS）：`barFoot + 34` 高、80pt fade、24 段、peak 0.85、1pt blur；
  `presence` 由滚到 chrome 下的距离驱动（ramp 8），静止为 0。先做 fade，再按真机对比决定
  是否保留 1pt blur（不能变成整条毛玻璃）。
- composer 从 content 的兄弟节点改成浮层：消息从 composer 下滚过；底部只保留
  `footPeak 0.55`、`footCurve 1.67` 的轻 fade，不再有第二条 bar。
- 逐个对拍 composer 菜单：模型/effort 的 anchored 多级 PickerOverlay（保留键盘）；
  附件的 AttachSheet（gallery/camera/Files/caption/计数）是否升级，记录为产品决定。
- 键盘、safe area、状态栏胶囊、滚动到顶/底时的 scrim presence 一起验证。
- **消息 block 粒度**：settled turn 把最终回答之前的中间 agent text + tool calls 折成一个
  `Worked for X` header（展开显示 members），替换 Desktop 的 `AgentTurnRow` + `TurnSummary`
  双行；运行中的 turn 保持平铺。
- **长按**：按被长按的 block frame 锚定 152×44 copy 卡；加 `isLifted` 提起状态；用户气泡用
  自定义 Copy 卡，agent markdown 按 `markdownCopyV2` 走段落 callout 或 text-selection 屏，
  不再一律 `selectable={false}`。
- 记录三套选择行为（自定义卡 / 系统 edit menu / text-selection 屏）分别覆盖哪些消息类型。

### RA3 — 自定义页逐页对拍

- profiles / connect claude / restore / changelog / artifacts / friends / inbox / user /
  machine / server / new pickers / agents。
- 每页先记录 native 参考文件与截图，再改成新 iOS 结构；不引入原生独有功能。

### RA4 — iOS 横屏折中布局

- 保留 iOS 元素；侧栏密度/分组头按 Mac 收敛，chat header 与 composer 使用 iOS glass/capsule。
- 内容列加 measure，次级栏（activity rail/inspector）按 Mac 比例；不直接把手机页拉宽。

### RA5 — Tauri Desktop shell

#### 分层契约（2026-12-09）

| 层 | 内容 | 归属 | 改动规则 |
|---|---|---|---|
| A 共享原子 | Figtree/字号、inset card（26）、tile、glass/capsule、消息 block 与 `Worked for`、长按 Copy/Select、init/result model 比较、**composer foot（权限 + 活动徽标在左、context 在右）** | 所有平台共用 | 改 A 必须同时过 iOS 手机截图和 Tauri/web 宽屏；不能为了像 desktop 改掉 A |
| B iOS shell | 手机 drawer、glass header、activity drawer、68pt 会话卡、`projectGroupCarded` 紧凑头 | iOS 独占 | Tauri 的 desktop 借鉴不得动 B；iOS 已对拍过的密度不重开 |
| C Tauri shell | 官方 desktop：56 connections rail、288 flush sidebar、workspace 8 inset、pane card radius 10、可选 302 side pane；我们的 Tauri 先不放伪 rail | Tauri 独占 | 只在这层借鉴 desktop；宽度门控 ≥1000，窄窗退回现有布局 |

三条硬规则：

1. Desktop 只作为 **C 层**参考，来源是独立 fork `~/Projects/happy-desktop`；不把 desktop 组件/代码搬进共享层。
2. “像 desktop”不等于删掉 composer foot：权限/后台/subagents/goal 的状态行属于 A，是用户裁决，保留。
3. 气泡颜色、卡片密度这类已经和 iOS 对齐的 A/B 选择，不在 Tauri 里顺手改；需要改就单独立项。

#### Tauri 改动点

**P0 — shell**

- 官方 desktop 的 56pt rail 是 **connections**（Happy Agent/机器的连接头像），不是 Home/Inbox 导航。我们没有连接模型，先不放 rail；sidebar 从窗口左缘开始，宽 288。
- workspace 从 sidebar 右侧开始，top/right/bottom 8pt inset、left 0；内容 pane 白卡 radius 10；sidebar 与 rail 不套圆角卡。
- 取消 Tauri wide 的常驻 activity rail，改为可选 side pane：默认关闭、302pt、可拖拽调宽，toggle 放 header；复用 `SessionInspector`，iOS drawer 不动。

**P1 — navigation / empty state / header**

- Sidebar 顶部补 Search、New session；导航行按 desktop 的 32px 密度收敛（仅 C 层；iOS 68pt carded 行不动）。
- 未选会话/无项目时给空状态：图标 + 标题 + 说明 + primary action（Open session / New session），不再空白。
- 宽窗 header 改成浮动胶囊控件（side pane toggle、回退/前进、搜索入口），去掉静态标题栏；和新 iOS 的 glass 方向一致。

**P2 — composer / density**

- Composer 继续用 A 层的 foot；只借 desktop 的大卡宽度、`@`/`+` 入口、模型选择器文案格式；不加第二层 chrome。
- C 层导航/面板可以使用 desktop 的 13/14 字号和更紧的密度；聊天正文、卡片、气泡仍用 A 层 iOS 字号。
- 暂不借：Desktop 的 Bots/Projects 持久实体模型、蓝色用户气泡、Lottie/GenUI 视觉、桌面专属状态层。

#### 已完成（2026-12-09）

- Web/Tauri `SidebarNavigator` 宽度 ≥1000 时切成 desktop shell：sidebar 288 flush
  （官方有 56 connections rail，我们暂无连接模型所以不放伪 rail）；content workspace
  top/right/bottom 8 inset、left 0，白卡 radius 10。
- Tauri/web wide 的 activity rail 改成可选 side pane：默认关闭，header toggle 打开，
  302pt、可拖拽调宽；拖拽监听在 rail 打开时重新挂载。iOS drawer 未动。
- 首页 detail pane 空状态：图标 + “No session open” + Start New Session；
  `session.noneOpen` 已补全语言。
- side pane 目前画在 content card 内，是内面板而不是独立 pane card；官方是 workspace
  内与 main pane 并列的 302 卡，独立 card 留到下一轮拆。
- 实拍：`.dev-loop/artifacts/ours-home-1280.png`、`ours-session-1280.png`、
  `ours-sidepane-open-1280.png`、`shell-1024-session.png`。
- 测试：web dev-loop 40 passed / 6 skipped，唯一失败仍是既有的 Antigravity 模型测试；
  text-selection/sidebar/resizable/side-pane/inspector 几何断言已按新 shell 更新。

#### 验证

- Tauri/web 1280 与 1024 各一张：pane card 几何、feature rail、side pane 开/关、空状态。
- iOS 手机同 commit 回归：composer foot、`Worked for` 不折 assistant text、project group 高度、modelKey 红标、glass header。
- 非回归清单：任何 C 层改动不得让 `composer-permission` 回到卡片内、不得恢复常驻 activity rail、不得把 iOS 的会话卡改成 32px 行。

## 已实现 / 已验证（2026-12-08）

- `ItemGroup`/`Item` 的 iOS 变体：16 inset、26 radius、24 gap、52 row、30 tile（8 radius、
  20 白 glyph）、17/13 字、13 大写分组头、分隔线从 x=62；非 iOS 保持 flat band。
- Settings 顶部换成 profile 头（无 profile 时保留 logo，但去掉白色大卡）。
- 长按 Copy 卡：152×44、radius 14、icon 17 + gap 10、label 15/20 regular、锚被长按的
  block frame（右缘对齐、上下 8、屏幕边 12）、190ms enter（scale 0.96、下移 8）/140ms
exit；长按阈值 400ms。原生 label 用 Plex 15；本仓库未注册 Plex Sans，按 Figtree 15
  regular 对齐字号/行高。
- iOS settled turn 折叠为 `Worked for <duration>`：只折叠 tool calls / task clusters（包括
  没有 assistant text 的纯工具 turn），header 放在最老成员的位置，展开原位恢复。**assistant
  text 永不折叠**——用户裁决：中间 agent 文本是对话本身，不属于“稀薄信息”。
  普通 turn 不再画 Desktop 的 `AgentTurnRow`/`Completed in`；注入 turn 仍保留 origin 行。
- iOS 实拍：`.dev-loop/artifacts/ios-settings-cards-ra1.png`（Settings 卡片/tile）、
  `.dev-loop/artifacts/ios-copy-menu-ra1.png`（Copy 卡锚点）、
  `.dev-loop/artifacts/ios-work-group-collapsed.png` / `ios-work-group-expanded.png`
  （`Worked for` 折叠/展开）。
- Web/Tauri 仍是 Desktop 的 turn-summary/agent-turn-row（`Platform.OS !== 'ios'`），
  避免把 iOS 的折叠语义带到桌面。
- 长按提起：Copy 卡打开时消息 block 轻微放大 + 阴影（`isLifted` 的 RN 等价），不再只是
  一张浮卡贴着静止的消息。
- agent markdown 不再弹整条 Copy 卡：iOS 长按**一律**进入 Select Text 屏
  （`forceTextSelection`），即使 `markdownCopyV2` 关闭也能真正选择文本。用户气泡继续用
  自定义 Copy 卡（原生也是 `.copyMenu`）。差异记录：原生在 v2 关闭时给的是
  `UIEditMenuInteraction` 的 Copy-only callout；我们选择 Select Text 屏，因为只弹 Copy
  卡既不像新 iOS 的系统菜单，也不能 select。
- 实拍补充：`.dev-loop/artifacts/ios-hold-menu-lifted.png`、
  `.dev-loop/artifacts/ios-hold-select-selected.png`、
  `.dev-loop/artifacts/ios-new-session-machine-menu.png`、
  `.dev-loop/artifacts/ios-new-session-path-menu.png`。
- iOS 会话页改成内容从 chrome 下滚过：竖屏、无侧栏时去掉内容 `paddingTop`，header 透明
  浮在消息上；`ChatHeaderScrim` 高 `safeArea.top + bar + 34`，fade 80，peak 0.85，presence
  从滚动 0→8 点 ramp，静止为 0。滚动距离用 `Animated.Value` 传递，不触发整页 re-render。
- composer 浮层化：`AgentContentView.ios` 的内容绝对铺满，input 绝对贴底并通过 `onLayout`
  上报高度；`ComposerInsetContext` 把它交给 `ChatList`，在 inverted list 的 visual bottom
  预留等高 spacer，因此 newest 停在 input 上方、旧消息从 input 下滚过。底部只有
  `0.55` 的轻 fade，没有第二条 bar。键盘 padding 扣掉已被外层 safe area 覆盖的那一段，
  收起时 composer 贴住键盘而不是悬空 34pt。
- 实拍：`.dev-loop/artifacts/ios-composer-at-rest.png`（静止）、
  `ios-composer-under-scroll.png`（消息从 composer 下经过、底部 fade）、
  `ios-composer-keyboard.png`（键盘展开后贴住键盘）。
- 验证：`yarn typecheck`；web dev-loop 42 passed / 4 skipped；iOS `chat-turns.yml` 通过；
  iOS 手动验证用户气泡 Copy 卡 + 提起、agent 文本 Select Text 屏、header under-scroll
  与 composer 浮层。
- RA3 起步：
  - Profiles 从自定义 ScrollView/大标题/12pt 圆角卡改成 `ItemList + ItemGroup + Item`：
    26 圆角卡、30 tile、17/22 标题、13/22 副标题、13 大写组头、分隔线 x=62；Add Profile
    单独一张卡；长按编辑/复制/删除保留。路由头从 `settings/profiles` 改为 `Profiles`。
    `.dev-loop/artifacts/ios-profiles-ra3.png`。
  - Changelog 改成 grouped 背景 + 26 圆角卡、17/22 版本头、13 日期、15/22 正文，去掉
    旧的 12pt surfaceHigh 内嵌卡。`.dev-loop/artifacts/ios-changelog-ra3.png`。
  - 补齐会显示原始路径的 settings 路由头：`settings/language`、`settings/usage`、
    `settings/voice`、`settings/voice/language`。
  - Restore 按原生 `RestoreLayout.swift` 重做：QR 屏 32/24 padding、17/24 指令与路径、
    284 白卡内 260 QR（16 圆角）、280 宽文本 action；manual 屏 24 padding、12 圆角输入卡、
    指令/按钮沿用原生字号；标题改为 `Restore Account`。新增
    `connect.scanWithOtherPhone` / `useSecretKeyInstead` / `restoreInstruction` 全语言。
    实拍：`.dev-loop/artifacts/ios-restore-qr.png`、`ios-restore-secret-key.png`；
    web dev-loop 新增 `restore screens` 测试。
  - Connect Claude 占位页改成一组 iOS inset card：26 圆角、30 深色 terminal tile、
    monospace 命令、右侧 Copy；标题本地化为 `Connect Claude`。实拍
    `.dev-loop/artifacts/ios-connect-claude.png`，web 测试 `connect Claude page`。
  - Select Text 按原生 `TextSelectionViewController` 重做：grouped 背景、16 margin / 22
    圆角 / 16 padding 的 hairline 卡、17 号正文、header Copy；dev 入口
    `dev-text-selection` 仅用于验证。实拍 `.dev-loop/artifacts/ios-text-selection.png`，
    web 测试 `text-selection screen`。
  - User 页 profile hero 卡改成 26 圆角、22/28 名字、15/20 用户名、15/22 bio；Friends
    分组去掉额外的 16pt margin，分组间距回到 24。
  - Artifacts 列表改成 `ItemList + ItemGroup + Item`（26 圆角卡、52 行、document tile），
    并把 "Untitled" 补成所有语言的 `artifacts.untitled`。该路由当前没有 UI 入口，只做了
    typecheck，未实拍。
- 会话模型身份（2026-12-09）：`resolveSessionModelIdentity` 同时保留 init
  （`metadata.sessionModel`）与 result（`latestUsage.model`）；header 画 result，Session
  Info 的 model tile 画 init，并在两者不一致时把 header 的 result、info 的 init 与
  `→ result` 一起标红。比较用的是 result 的 **canonical `modelUsage` key**
  （`latestUsage.modelKey`，CLI 在 turn-end usage 新增 `model_key`），不是 assistant
  stream 的显示别名：真实会话里 init 是 `glm-5.3-mb[1m]`、assistant 报 `GLM-5.3`、
  result 的 modelUsage 是 `glm-5.3-mb`，三者应视为同一模型。CLI 没报 key 的旧 result
  不做红标（显示别名不足以证明切换），避免一闪而过的误报。`[1m]` 后缀不算不同。
  header 的 model 文本加了随窗口增长的最大宽度，避免长 provider id 压住标题 capsule。
  实拍 `.dev-loop/artifacts/ios-model-mismatch-header.png`、`ios-model-mismatch-info.png`；
  单测 `sessionModelLabel.test.ts` 12 条、CLI `claudeTurnUsage.test.ts` 10 条；
  web dev-loop 45 passed。
- RA4 起步（iPhone 横屏）：
  - 横屏即使有导航侧栏也使用 iOS 手机 header：左侧 glass 圆钮（有侧栏时是 sidebar
    toggle）、中间标题/online capsule、右侧 model + activity toggle；不再是桌面文本行。
  - header 顶部 inset 取 `max(safeArea.top, 20)`：iPhone 横屏的 safeArea.top 是 0，但紧凑
    状态栏仍画时间，之前标题与 19:03 重叠。
  - 侧栏项目头/Active Sessions 段落头从 11 mono 大写改成 12 UI medium、sentence case，
    颜色 textSecondary；host 行从 10 提到 11。
  - Activity rail 的 drawer 换成自己的 `ActivityRailDrawer`：`react-native-drawer-layout`
    在 iOS 横屏只停在 ~5% 宽度（按钮和手势都一样，聊天一直变暗）。现在固定 288 + 右
    safe area，220ms 滑入、backdrop 0.38、header 随面板隐藏；点 backdrop 关闭。右缘滑动
    打开已补：`SessionView` 根节点的 20pt `activity-drawer-edge`，左滑 >40pt 打开
    （`.maestro/activity-rail-drawer.yml`）。
  - 侧栏选中匹配同时比较 row id / sessionUid / serverSessionId，并加 segment 边界；
    之前横屏切换后会出现错误行高亮。
  - iPad 横屏三栏：导航栏/rail 的 safe-area top 不再在 landscape 强制为 0（iPad 的
    状态栏和 home indicator 仍在），侧栏头与 rail tab 不再被状态栏压住；常驻侧栏默认
    宽度从 30% 的 358pt 收到桌面同款 288pt，chat 列约 632pt，rail 288pt。
  - CLI 版本警告 pill 从 `top: 8` 改为 header 下方（safe top + header height + 8），
    不再压住状态栏/标题 capsule。
  - 实拍：`.dev-loop/artifacts/ios-landscape-ios-header.png`（iPhone 18 Pro）、
    `ios-landscape-activity-drawer.png`（iPhone drawer）、
    `ios-landscape-ipad.png`（iPad Pro 11 M5 三栏）、
    `ios-portrait-after-header-pill.png`（竖屏回归）。
- 未做：无。Inbox 按用户决定不做。

- 会话列表对齐：`SessionsList`/`ActiveSessionsGroup`/`Compact` 统一每行一张卡片（16/26/8，
  灰卡白页）；移除 `isWorktree` 的 32/42 avatar 与 13 号标题分支，行高统一 68、标题 15。
  左滑删除改为长按：未归档会话弹 `Archive Session`（默认色），归档会话弹 `Delete Session`
  （destructive）；活跃组同样只归档。实拍：`.dev-loop/artifacts/ios-home-list-unified.png`、
  `ios-session-long-press-{archive,delete}.png`。
- 代码/diff 选择：代码块与 diff 行默认 `selectable`，长按显示系统 Copy callout；代码块
  触碰时会通知 message hold 放弃同一次长按，避免提起整条消息。实拍：
  `.dev-loop/artifacts/ios-{code,diff}-selection.png`；iOS `code-selection.yml`、
  `diff-selection.yml` 通过。
- 长按抬起改为原生同款：`MessageView` 在长按开始时用 `react-native-view-shot` 截取消息
  容器，`MessageHoldOverlay` 的提起卡显示这张 snapshot（保留 markdown/附件/工具行的真实
  排版），不再用纯文本近似；截取失败或 web 仍回退到文本卡。实拍：
  `.dev-loop/artifacts/ios-message-lift-snapshot-{user,agent}.png`；iOS `message-copy.yml` 通过。
- 会话页 header：胶囊标题居中；胶囊第二行 `StatusDot` + 通道图标 + `在线/离线` 居中，
  同一 14pt 行盒对齐；实际模型在胶囊外右上、sidebar toggle 左侧。composer 状态行去掉
  连接指示与精确 token 数字。上下文条 64×4 放在输入框左下，点按显示 `~% / tokens` 4 秒。
  实拍：`.dev-loop/artifacts/ios-chat-header-unified.png`。
- 验证：`yarn typecheck`；web dev-loop **45 passed / 4 skipped**；iOS `chat-header.yml`、
  `session-long-press.yml`、`message-copy.yml`、`code-selection.yml`、`diff-selection.yml`、
  `restore-dev-account.yml` 通过。

- 白天模式阴影修正：`ChatHeaderScrim` 与 `AgentContentView.ios` 的渐变末端原来用
  `transparent`（rgba(0,0,0,0)），在浅色 surface 上插值成灰黑色带；改为 surface 的 0 alpha
  （`#ffffff00`）后不再有上下阴影。session 路由同时把 iOS 26 的系统 `scrollEdgeEffects`
  设为 hidden，由 App 自己的 header/composer chrome 负责边缘。实拍：
  `.dev-loop/artifacts/ios-ipad-chat-light.png`（iPad 横屏浅色）。
## 验证

- iOS 竖屏：`node scripts/ios-sim-loop.mjs` + Maestro 截图（Settings、每个 Item 页、
  Session info、New session）。
- iOS chat：同一会话拍静止、向上滚一屏、回到最新三张；断言消息确实经过 header 下方、
  scrim 在静止时为 0/滚动后出现、composer 上方没有第二条 bar。
- iOS 消息粒度/长按：一个含多轮工具调用的 settled turn 截图，断言只显示最终回答 +
  一个 `Worked for` header（展开前后各一张）；用户气泡、agent 段落、代码行各长按一次，
  分别截取 copy 卡 / 系统 callout / text-selection 屏。
- iOS 横屏：同一构建旋转后截图；断言侧栏宽度、内容 measure、次级栏宽度；
  `.maestro/activity-rail-drawer.yml` 从右侧内容边缘左滑打开 drawer、点 backdrop 关闭，
  截图 `.dev-loop/artifacts/ios-landscape-activity-drawer-{open,closed}.png`。
- Tauri/web：`apps/happy-desktop` 1280×792 的几何（rail 56、sidebar 288、content 880、
  pane 340）用 Playwright `boundingBox()` 断言，并保留截图。
- 每批跑 `yarn typecheck`、相关 web 测试；涉及原生交互的跑 Maestro。
