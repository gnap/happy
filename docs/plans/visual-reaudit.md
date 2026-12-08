# iOS / Tauri 视觉重新对拍

Status: audit, 2026-12-08. 这条线只处理**等价功能**的视觉与布局，不新增功能，不改协议、
daemon 或 server。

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

- 消息长按改为同一张 Copy/Select hold menu；Select 打开就地选择卡
  （`MessageSelectionOverlay`，Modal 卡片、`Text selectable`），不再 push
  `/text-selection`。用户气泡与 agent 文本都走这套。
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

- feature rail + 288 侧栏 + 880 内容列 + 340 次级栏 + 桌面标题栏。
- 对拍 `apps/happy-desktop` 的 shell 与 composer；Tauri 不套用 iOS 卡片/胶囊。
- 原生 Mac spike 只作为辅助证据，不作为完整参考。

## 已实现 / 已验证（2026-12-08）

- `ItemGroup`/`Item` 的 iOS 变体：16 inset、26 radius、24 gap、52 row、30 tile（8 radius、
  20 白 glyph）、17/13 字、13 大写分组头、分隔线从 x=62；非 iOS 保持 flat band。
- Settings 顶部换成 profile 头（无 profile 时保留 logo，但去掉白色大卡）。
- 长按 Copy 卡：152×44、radius 14、icon 17 + gap 10、label 15/20 regular、锚被长按的
  block frame（右缘对齐、上下 8、屏幕边 12）、190ms enter（scale 0.96、下移 8）/140ms
exit；长按阈值 400ms。原生 label 用 Plex 15；本仓库未注册 Plex Sans，按 Figtree 15
  regular 对齐字号/行高。
- iOS settled turn 折叠为 `Worked for <duration>`：最终回答之前的中间 agent text + tool calls
  隐藏，header 放在最老成员的位置，展开原位恢复；普通 turn 不再画 Desktop 的
  `AgentTurnRow`/`Completed in`。注入 turn 仍保留 origin 行。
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
- 实拍补充：`.dev-loop/artifacts/ios-copy-menu-lift.png`、
  `.dev-loop/artifacts/ios-hold-menu-copy-select.png`、
  `.dev-loop/artifacts/ios-select-card.png`、
  `.dev-loop/artifacts/ios-new-session-machine-menu.png`、
  `.dev-loop/artifacts/ios-new-session-path-menu.png`。
- 验证：`yarn typecheck`；web dev-loop 全绿；iOS `chat-turns.yml` 通过；iOS 手动验证
  用户气泡 Copy 卡 + 提起、agent 文本 Select Text 屏。
- 未做：原生 `MessageLiftOverlay` 的 snapshot 预览（当前用 transform 等价）；代码/diff 行
  的系统 callout 逐块对拍。

## 验证

- iOS 竖屏：`node scripts/ios-sim-loop.mjs` + Maestro 截图（Settings、每个 Item 页、
  Session info、New session）。
- iOS chat：同一会话拍静止、向上滚一屏、回到最新三张；断言消息确实经过 header 下方、
  scrim 在静止时为 0/滚动后出现、composer 上方没有第二条 bar。
- iOS 消息粒度/长按：一个含多轮工具调用的 settled turn 截图，断言只显示最终回答 +
  一个 `Worked for` header（展开前后各一张）；用户气泡、agent 段落、代码行各长按一次，
  分别截取 copy 卡 / 系统 callout / text-selection 屏。
- iOS 横屏：同一构建旋转后截图；断言侧栏宽度、内容 measure、次级栏宽度。
- Tauri/web：`apps/happy-desktop` 1280×792 的几何（rail 56、sidebar 288、content 880、
  pane 340）用 Playwright `boundingBox()` 断言，并保留截图。
- 每批跑 `yarn typecheck`、相关 web 测试；涉及原生交互的跑 Maestro。
