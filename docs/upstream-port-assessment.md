# Upstream client port — assessment and plan

Status: review draft; progress synced 2026-12-07. No code changes in this
document.
Date: 2026-12-04.

This consolidates the work that started from the architecture study of the
official Desktop client and the upstream native iOS client. It replaces the
scattered status lines in `desktop-ui-style-port.md` and the older phase notes
in `upstream-ui-port.md` as the review document.

Summary:

- the visual/interaction port is **partially** executed. A reference audit on
  2026-12-06 found that the new-session composer was drawn from the wrong
  native screen, and that the phone home, list and chat were being compared
  against pre-migration native screens instead of the unified new iOS +
  Desktop design language. The new-session screen, the phone chat header and
  the phone rows are corrected; Batch A1–A4 are implemented and recorded in
  [`archive/batch-a-page-surfaces.md`](archive/batch-a-page-surfaces.md);
- the turn model now derives thinking from event frames instead of a boolean
  presence flag; the CLI emits the same frames. Turn-end settlement,
  steering and background-task origins are recorded in
  [`claude-turn-boundaries.md`](claude-turn-boundaries.md);
- **only** Project/Workspace/Worktree grouping and the memory graph are
  indefinitely deferred; they are out of the plan;
- every other item below is an active workstream. Each one is reviewed and
  refined first, then implemented in small batches with dev-loop verification;
- no item is silently closed as "optional" or "done enough".

Read [`native-ios-reference-map.md`](native-ios-reference-map.md) before
porting any surface. It names the exact native file and screenshot for each
screen, and the look-alike files that caused the wrong ports.

## 1. Scope and sources

Sources inspected:

- `apps/happy-desktop` — official Electron/React Desktop client
  (`slopus/happy-desktop` `e00522d6`), separate product and runtime;
- upstream `packages/happy-ios` — UIKit iOS app and AppKit `HappyMac` target
  (`slopus/happy` `d57625f3`);
- the last React Native client before upstream removed it
  (`slopus/happy` `e46a907d2^`), used only as the visual source.

The builds, measured geometry, visual principles and the RN-vs-Electron-vs-UIKit
trade-offs from running both official clients are recorded in
[`upstream-visual-reference.md`](upstream-visual-reference.md).

Target:

- our React Native/Expo App (`packages/happy-app`);
- Tauri for Mac;
- the existing CLI, daemon, protocol and release path.

Non-goals of this port line:

- bridging the Electron Desktop runtime into our app;
- adopting the Swift/UIKit client;
- moving the daemon or server to the Happy Agent protocol;
- changing server schemas or message ordering/merge.

## 2. Decisions

1. **Keep the React Native client and absorb the visual/interaction layer.**
   The official clients are references, not runtimes. No Swift or Electron code
   is embedded.
2. **Do not start a native client migration now.** Reviewed as Batch D and
   closed on 2026-12-07 with named re-open triggers; the native performance and
   channel documents remain assessments, and no product code was written.
3. **Do not pursue the Happy Agent memory graph now.** It is a server-side,
   team-scoped knowledge graph, not a UI feature. It needs a graph store, an
   agent write path and prompt injection before a client can do anything useful.
   This item is indefinitely deferred.
4. **Shelve Project/Workspace/Worktree migration indefinitely.** Keep our
   session-centric grouping. The comparison below explains why this is not a
   UI-only port.
5. **Keep the desktop workspace as a reference for now.** It is imported and
   runnable independently; it is not connected to our CLI/daemon/channels.
   Reviewed as Batch E and closed as reference-only on 2026-12-07, with named
   re-open triggers; no bridge code.
6. **Everything else remains in scope.** The remaining page surfaces,
   attachments, visual foundations, native-client migration and desktop
   integration are active review workstreams; each is refined into batches
   before implementation.

## 3. What has been executed

### 3.0 Reference audit (2026-12-06)

There is **one design language**, shared by the new iOS client and Desktop
(Figtree, the glass/pill/material vocabulary, the same spacing and
hierarchy). That is the language our one RN App adopts. The native source
contains screens in two **states**, not two designs: screens already on the
unified design, and screens still on the pre-migration tokens (IBM Plex,
system chrome). The `Legacy*` prefix names the relay/account code path, not a
design family — the App Store new-session compose is a `Legacy*` code path
with the new design inside it. Pre-migration screens are not a target. The
exact map is in [`native-ios-reference-map.md`](native-ios-reference-map.md).

Findings:

- **New session was the wrong screen.** It was drawn from
  `HomeDockFocusViewController` (the home dock's focus state). The App Store
  screen is the empty-chat compose: `LegacyComposeStart` + `NewWorkPanel` in
  `.session` mode + `NewWorkLayout` + `SessionComposerView`. It has been
  re-ported: white full surface, back chevron, 256-wide block, 44pt capsule
  rows with a machine status chip, session note, and the composer at the foot.
- **Phone home is now session-first.** The project-card home was removed; rows
  carry title, project subtitle and their own activity. The new-design action
  set is still partial: filter and voice are not drawn, and the archived
  treatment is not audited. The update banner keeps its own component.
- **Session rows adopted the unified content.** The Figtree face, project line
  and row activity are in; the old project path header and diff stats are
  gone from home.
- **Chat header geometry is now corrected; its material is not.** The phone
  uses the new-design capsule's layout: circular back, centred title + online
  status, the session's actual harness model and the inspector entry; the
  wide header keeps its rail toggle. The circles and capsule are still opaque
  `surface` fills, so Batch C replaces them with real glass. The official
  compose circle is not ported because new session has its own surface.
- **The chat composer now reads `Default · Medium`.** Claude's effort scale
  belongs to the harness, so Default keeps the effort menu; the single
  selector reads `Default · Medium`, covered by the web composer test and
  `.maestro/composer-effort.yml`. Remaining differences are control-row
  arrangement and the native gallery/caption panel, not the effort label.
- **Session info and files/diffs are ported.** The earlier planned references
  were wrong and are corrected: native `SessionInfoViewController` (profile
  head + tiles + Settings cards) is the phone reference;
  `WorkspaceFileViewController`/`DiffFileView` is the phone file/diff
  reference. Desktop's browser and Pierre frame are the wide reference.

### 3.1 Visual and interaction surface

Done and checked against the correct reference:

- new-session compose screen (see 3.0): web geometry and iOS Maestro pass;
- desktop split: resizable navigation sidebar, conversation, resizable
  activity rail; sidebar palette, Figtree typography, flat rows (Desktop is
  the right reference for the wide layout);
- chat surface: full-width column, user bubble geometry, assistant 16/24,
  smart message times, Telegram-style delivery marks in the user bubble;
- tool calls as one flat activity row; long history runs keep height for
  paging, the running turn clips;
- per-turn closing line: Completed / Steered / live activity summary;
- turn-start harness icon, time, trace toggle; settled turns hide traces by
  default;
- the right rail is now a tabbed inspector — Activity, Session, Files, Diff —
  in one column on wide layouts and in the same swipe-over drawer in portrait,
  mirroring Mac's tabbed sidebar; the activity rail remains the default tab;
  the navigation sidebar and inspector both open at 288 px, the inspector's
  drag floor is 240, and a phone in landscape keeps the chat readable by
  leaving the inspector in the header drawer below 1000 px;
- the inspector Files pane is the Desktop file browser: All files / Changes,
  search, a disclosed directory tree, file-type icons, change-state letters
  and line totals; the full Files page marks the row the reader came from;
- the file viewer has the native header (path, line count, wrap), a fixed
  line-number gutter, change state, and chunked highlighting so a 200,000-
  character preview renders instead of a blank body;
- diff rendering shares one metrics module and one header action row across
  the file screen and the inspector: fixed old/new number columns, 20 px rows,
  13 px code, hunk bands, change state and `+n −m`, wrap and expand;
- the phone chat header has the glass capsule's geometry (back, title +
  status, harness model, inspector entry) but still an opaque fill; real
  glass is the first Batch C step. Session info uses the unified profile
  head, model and created tiles, then Settings-style groups;
- web/Tauri read at Desktop's 880 px content column; tablets keep the native
  iOS client's 800 px column;
- long-press Copy card for user and assistant blocks;
- composer: full width, glass card on iOS 26 (tonal on Tauri), focus frame,
  permission chip on the compact card and one gear at 700+ (permission-only
  for sessions), anchored glass menus, Profile/Model/Effort, Photos/Camera/
  Files attach menu, Stop long-press;
- flat settings groups; dark mode follows the system and is verified on web
  and iOS.

A3's native flow captures the file viewer and toggles wrap; the line-number
gutter is not exposed in the accessibility tree, so the screenshot is its
record. The real-file route needs the seeded dev-daemon workspace, not the
server-only fixture. A4's iOS flow opens the seeded conversation's Edit tool
row into the real diff detail; it does not need a paired daemon.

Session Info now uses the native screen's bar: clear over the page with the
list running under it, iOS 26's soft scroll edge as the shade, a real system
material on older iOS, and the recovery actions in the bar's overflow. The
home filter and archived-session divider are in; the voice/call entry is
deliberately not ported because voice is session-scoped here. The Session Info
usage block is a compact Usage group (context and total tokens), not the full
usage chart.

Partial or intentionally different:

- glass token family / `GlassSurface` was not abstracted; `FloatingOverlay` is
  the only `BlurView` (iOS), while the phone header, home compose button and
  composer are opaque `surface` fills; Batch C adds the real material;
- tool bodies open the message detail instead of expanding inline cards;
- diff palette values already match Desktop; Batch C only verifies the stat
  and change-letter roles;
- the wide header keeps the split-layout rail toggle rather than the official
  capsule;
- the official attachment panel (gallery/camera/selection count) is not ported;
- Project/Worktree grouping semantics are deliberately not ported.

### 3.2 Architecture work

- Desktop workspace imported and validated as a standalone pnpm workspace,
  including a local Happy Agent + DeepSeek session run; not bridged. Batch E
  reviewed the adapter vs Agent-protocol move and closed both: reference-only,
  with re-open triggers. (The Happy Agent × DeepSeek support question was
  answered as a one-off report; it is not a workstream here and needs no port
  code.)
- Native performance migration and native channel port remain assessments with
  no product code; Batch D reviewed them and closed the migration as no-go now,
  with re-open triggers.
- No protocol or server changes were needed for the visual or turn work.
  Client-side additions support the turn UI: `meta.steering`, hidden
  `turn-end` boundary rows in the reducer, and thinking derived from durable
  event frames. The CLI now emits thinking frames on the same transitions
  (turn start, tool result; text/tool-start/result stop), so a lost presence
  frame cannot leave a finished turn lit. The contract and the Claude Code
  marker experiment are in [`claude-turn-boundaries.md`](claude-turn-boundaries.md).

### 3.3 Turn boundaries, steering and thinking (pulled 2026-12-07)

The turn model moved from message-order proxies to explicit markers:

- the CLI closes a turn only on Claude Code's terminal `result`, and flushes
  the ordered outgoing queue first so a turn-end cannot overtake its final
  assistant record;
- a mid-turn prompt is a steer only when the mapper has an open turn (or the
  launch's first prompt is in flight); the transcript's
  `absorbed_mid_turn` marker is the authority for the residual race;
- task lifecycle frames are not tool results and open no turn; a
  `task_notification` with no open turn marks the next turn
  `origin:"background-task"`; only `is_backgrounded:true` tasks are background
  work;
- the App settles a durable turn-end even when presence is stale, and a
  settled steered turn states its completion;
- a protocol-opened turn (a prompt or promptless turn-start with no ready
  marker yet) is **not** closed by the quiet/thinking fallback. That fallback
  exists for producers that write no markers; applying it to a named turn made
  a background turn look Completed the first time its chat was opened, when the
  App's presence flag for the unwatched session was false. The turn now keeps
  its live line until the durable end. Covered by the
  `chat-turns?running=1` fixture and web test;
- thinking is a frame sequence (start on turn-start or a tool result returning
  to the model; stop on text, tool-start or turn-end), derived from the
  durable transcript rather than a boolean that can stick.

The experiment, the Claude Code version (2.1.319), the replay checks and the
remaining race are in [`claude-turn-boundaries.md`](claude-turn-boundaries.md).

## 4. Core design comparison

### 4.1 Entity ownership

- Ours: the session is the only entity. Project and worktree are derived views
  from session metadata (`projectPath`, `isWorktree`, `branchName`, `host`).
- Official native project mode: machine → project → checkout (primary plus
  worktrees), with chats behind a checkout.
- Official Desktop: projects and worktrees are durable daemon-owned entities
  with ids, names, avatars, order keys, lifecycle and write refusal; sessions
  are filed under them.

The short version: we group chats by path; they own work locations and attach
chats to them.

### 4.2 Capability consequence

The gap is not agent intelligence. All clients drive the same harnesses
(Claude Code, Codex, Cursor, Gemini). The differences are platform/runtime
capabilities built around them:

- persistent memory and instructions;
- durable projects/worktrees with lifecycle and write boundaries;
- first-class artifacts;
- task/subtask and delegation graphs;
- cross-session collaboration and inboxes.

These require an owning layer above sessions. They cannot be obtained by
re-grouping the session list.

## 5. Indefinitely deferred (out of plan)

Only these two items are closed. Everything not listed in this section is an
active workstream.

### 5.1 Project / Workspace / Worktree grouping — indefinitely deferred

Reasons:

- our product is session-first; every chat is a row with its own status,
  draft and actions;
- the official model needs durable project/worktree ownership, empty
  projects, lifecycle and write refusal; a UI-only projection would be a
  facade with no shared truth;
- a derived projection is still possible later as an optional view, but it
  would not provide the runtime capabilities and is not worth the churn now.

Revisit only if we decide to build a persistent project/worktree layer in the
CLI/daemon, or connect to Happy Agent.

### 5.2 Memory graph — not pursued now

It is a team-scoped knowledge graph with typed entities, predicates and
retractable assertions, evidence, revisioned reads and server-side writes. It
is not chat history or a vector index, and the client is read-only. Porting it
requires server, agent write path and prompt injection work, not a UI port.

A low-cost, Git-backed unified-repo design is recorded in
`docs/memory-repo-design.md`; this does not change the deferral, it only
preserves the research and preliminary design for a later review.

## 6. Active workstreams — review, refine, implement in batches

Plan rule: no workstream goes straight to code. Each starts with a short
review that states the parity target, what we keep from our product, the gaps,
risks and acceptance criteria. That review is refined into an implementation
plan, then executed in small batches, each verified in the dev loop.

### Batch A — Remaining page surfaces

Review new-session, session settings/info, file viewer and diff detail pages
against the official clients and our own features. Decide per page what is
absorbed, what is adapted, and what is deliberately different. Then implement
page by page with web geometry assertions and an iOS flow for the native paths.

Status 2026-12-07: **A is complete** and recorded in
[`archive/batch-a-page-surfaces.md`](archive/batch-a-page-surfaces.md). The phone
home now has the project/flat filter and the archived-session divider; the
composer reads `Default · Medium` and carries the adaptive permission entry;
Session Info has the compact Usage group and the native clear bar with its
overflow actions (iOS 26 soft scroll edge, system material on older iOS). A3
covers the Desktop file browser in the inspector and the real-file route; A4's
seeded tool-row flow opens the real diff detail. The home voice/call entry is
deliberately not ported (voice is session-scoped here).

### Batch B — Attachments

Review the official attachment panel (gallery, camera, selection count,
caption) against our current Photos/Files menu. Decide whether full parity is
required or a compact menu remains the product choice; then implement the
agreed surface.

The review and implementation are in
[`archive/batch-b-attachments.md`](archive/batch-b-attachments.md). Status
2026-12-07: **B is implemented** — the compact Photos/Files menu keeps its
shape, a native Camera row sits between them, and the composer's attach
control shows a selection count. Sent non-image attachments render in the
user bubble as file cards (icon, name, size), while supported images keep
their thumbnails. The full gallery grid/caption (A) is still not built and
remains an explicit product decision.

### Batch C — Visual foundations

The review is in
[`archive/batch-c-visual-foundations.md`](archive/batch-c-visual-foundations.md).
Status 2026-12-07: **Batch C is implemented** (C1a/C1b/C2/C3; C4 recorded).
The phone header, the glass menus, the composer and the home compose button
use the platform material:
`expo-glass-effect` (`UIGlassEffect`/`GlassContainer`) on iOS 26, native
`UIVisualEffectView` via `expo-blur` on older iOS, CSS `backdrop-filter` only
on Chromium, and a tonal fallback on Tauri/WebKit and Android.
`GlassContainer` batches the header's three controls; no list row or diff body
gets glass. The sidebar/inspector toggles now use Octicons, and the unused
FontAwesome registration is gone. The `NSVisualEffectView` study is in
[`archive/tauri-native-glass.md`](archive/tauri-native-glass.md): a per-control native material
cannot be placed between DOM elements, and an overlay above the webview would
cover the header's content. **Decision accepted 2026-12-07: do not build the
per-control bridge**; real Mac glass belongs to the AppKit `HappyMac`
migration. C4's wide-header note is recorded. C1b is implemented: the
composer uses the same glass surface; the permission entry follows the
native split (compact phone: shield chip; 700+: one gear, permission-only for
sessions), and the desktop-session indicator stays in the status row. C3 is
closed by keeping the git-status tokens for diff letters/stats, with the diff
fixture as the baseline. Batch C's code is complete; real Mac glass is no
longer a Batch C item.

It found that the foundation is narrower than the earlier bullet list:

- **glass was the real gap.** `FloatingOverlay` was the only `BlurView`, and
  it was iOS-only; web/Tauri fell back to an opaque surface. The phone header
  circles/capsule, the home compose button and the composer were opaque
  `surface` fills. C1a replaces the first three with the native material; the
  composer keeps its readable input surface until C1b.
- **the diff palette is already aligned.** `theme.ts`'s `diff` values match
  Desktop's `--diff-*` tokens exactly in light and dark. The remaining work
  is a colour-role decision for diff stats/letters and a visual baseline, not
  a palette port.
- **the icon audit is a cleanup.** Product UI is already Ionicons/Octicons;
  only the two sidebar toggles use `MaterialCommunityIcons`, and the
  FontAwesome font registration has no remaining product use.
- **the wide header stays flat.** The glass capsule is the phone header;
  Desktop's wide header is a flat header with a rail toggle. That closes the
  old question.

### Batch D — Native client migration (go/no-go)

Review the performance assessment and the native channel design as a go/no-go
decision. If approved, refine the phases (pure resolver, HTTP routing, sockets,
local-first aliases, UI) into independently shippable batches. If not
approved, record the decision and close the workstream explicitly — it stays
in scope until then.

Status 2026-12-07: **reviewed and closed — no-go now**, recorded in
[`plans/native-migration.md`](plans/native-migration.md). The
decision is a deferral with named re-open triggers (measured frame-budget
failure after Track 1, a native-only capability requirement, a portable
channel core, or sustained second-client capacity), not an indefinite
shelving. The RN/Tauri clients remain the product; the native performance and
channel documents stay as assessments.

### Batch E — Desktop workspace integration review

Review whether the imported Desktop workspace remains a visual reference or
gets a functional bridge to our CLI/daemon/channel layer. Compare an adapter
against moving the daemon to the Happy Agent protocol; pick one only after the
review. No bridge code before that decision.

Status 2026-12-07: **reviewed and closed — reference-only**, recorded in
[`archive/batch-e-desktop-integration.md`](archive/batch-e-desktop-integration.md).
No adapter and no daemon protocol move. The Electron workspace stays an
independently runnable visual/product reference; a second desktop client would
duplicate the channel/local-first layer and add a second release path. Re-open
only if Electron replaces Tauri, a Happy-Agent-only capability becomes
required, the channel core is extracted and portable, or there is sustained
capacity for a second desktop client.

### Batch F — Verification, performance and release

Keep the web Maestro suites green for every batch; investigate cold-start
message-cache jank and large-session scrolling separately; keep this document
as the single status source. Do not add CHANGELOG entries in this repository.

Status 2026-12-07: the performance work now has an automated lane,
[`performance-automation.md`](performance-automation.md). `node
scripts/dev-loop.mjs --perf` seeds the 2,000-message fixture, drives the real
App, parses its phase logs, samples frame intervals and heap, writes
`perf-latest.{json,md}`, and fails on a hard ceiling or a same-machine
regression (`perf-baseline.json`, 1.5× + 30 ms). First run on this machine
(dev bundle, isolated localhost server): cold open **158 ms**, warm
hot-window open **52 ms**, frame p50/p95 **16.7/18.4 ms**, **0/535** dropped
frames, 30/30 scroll rounds advanced through **~6 older pages** (oldest visible
**1400**), JS heap **24.6 → 69.5 MB**, `fetchSessions` **6 ms** (keys **0** +
meta **2**, apply **1**; 7 sessions), message read **35 ms** (hydrate
**14 ms**, 100 messages). The lane also added `fetchMessages ... in Xms
(hydrate Yms)` to the App log.

The first run exposed the session-list fetch at **67 ms**, of which **63 ms**
was labelled decrypt. The split showed keys **21 ms** / metadata **41 ms** for
seven sessions — far more than the actual crypto. The cause was the
per-session `yieldTask()`: on web it is a timer turn, so seven fast sessions
spent more time yielding than decrypting. The fetch now yields by an **8 ms
work budget** instead of once per session, and it skips re-unwrapping keys the
cold-start cache restore already registered. The same fetch is **6 ms**
(keys 0 + meta 2) on this machine. The chunking still bounds a tap's wait to
one chunk, which is what the per-session hop was for.

An iOS half now runs too: `node scripts/ios-sim-loop.mjs --perf` uninstalls the
app to clear its caches, restores the account, switches the App to the
server-only channel, and runs `.maestro/perf-open-large.yml` cold and warm,
parsing the App's phase lines from the managed Metro log. It writes
`ios-perf-latest.{json,md}` and screenshots. First simulator result: cold
message read **134 ms** (hydrate **55 ms**), hot-window open **3 ms**, warm
message read **165 ms**; `fetchSessions` **20 ms** cold (work **3**, yield
**1**) and **71 ms** wall on a fuller native pass, but only **12 ms work** —
the other **34 ms** is the cooperative yield waiting for the main thread (hot
window/render), not decryption. The first timing version folded that wait into
"meta" and made the native fetch look like 74 ms of crypto; the log now reports
work and yield separately, and the web report got the same split. The
session-list cache save measured **1.1–1.3 s**, which is waiting behind the
SQLite preload/queue (~1.2 s), not the 7-session write.

The lane exposed a real cold-start bug: opening a session before the key batch
landed made `fetchMessages` return permanently with "Session encryption not
ready", leaving the conversation on its spinner. The fetch now records the
session and the key-batch completion retries it (`retryMessagesAwaitingEncryption`).

The native half now has a dev-only frame probe (Settings → Developer Tools →
Frame Probe) with two signals: a JS rAF loop and Reanimated's UI-thread
`useFrameCallback`. First numbers:

- cold: JS p50 16.7 / p95 16.8 ms, max 49.3; UI p50 16.7 / p95 16.7 ms, max
  58.7, 1/2790 dropped;
- warm: JS p50 16.7 / p95 16.8 ms, max **250.8**; UI p50 16.7 / p95 16.7 ms,
  max **55.4**, 5/2940 dropped.

The warm JS max (~250–280 ms) lands a few seconds after mount, during the swipe
to the old edge, not at the initial open. Dev-only React Profilers log every
commit over 25 ms: the worst were ~51 ms (chat) and ~83 ms (whole screen). The
UI max is lower (tens of ms; ~90 ms warm, up to ~129 ms cold) but not
negligible.

A reusable Hermes CPU profile (`node scripts/ios-hermes-profile.mjs`) then
showed the costs over a ~57 s scroll: Fabric `completeRoot` **782 ms**,
`propagateParentContextChanges` **398 ms**, `createTask` **343 ms**, young-gen
GC **184 ms**, then `link`/`appendChild` and Fiber updates. The first profile
also reported `arrayPrototypeSort` at **515 ms** — under the frame probe's own
`reportFrameWindow`; the probe was copying and sorting its cumulative interval
array every 3 s. It now keeps a 600-frame rolling window, and the re-profile
removed that hotspot. The remaining ~250 ms JS max is real: a cluster of Fabric
commits, context propagation and GC during scroll. The next optimization is the
list/row update path (window recycling), then session-list save tracing,
streaming-while-scrolling and a production-bundle web run.

A home-list half of the web lane now seeds 240 project-grouped sessions (every
eighth archived), scrolls from the top to the archive divider, and measures the
warm first row, frame pacing and reachability. First run with 240: cold boot
**1250 ms**, warm home render **832 ms**, frame p50/p95 **20.6/31.3 ms**,
**26/564** dropped (4.6%); a home project group, an archived row, and the
oldest fixture were all reached. The fixture also exposed a real limit: the App
requested one `GET /v2/sessions?limit=200` page and the server caps a page at
200, so with 240 home fixtures the sessions beyond that page — including
`happy-dev-large` — disappeared from the list. `sync.fetchSessions` now follows
the server's `nextCursor` until `hasNext` is false (up to 50 pages), accumulates
the rows and applies them once; the log reports `250 sessions (full, 2 pages)`.
The lane asserts that the oldest fixture, which sorts past the first page, is
reachable, so the truncation cannot return silently. The lane is documented in
[`performance-automation.md`](performance-automation.md) and runs with
`HAPPY_DEV_LOOP_HOME_LARGE=1`.

The deferred performance slices were then closed on 2026-12-08:

- the native session-list cache save was traced: cold **1383 ms = hot copy 1 +
  SQLite init 1353 + serialize 0 + write 29**, warm **1493 ms = init 1445 +
  write 48**. The 1.1–1.3 s was SQLite startup, not the list write; the save is
  fire-and-forget, and the iOS report now has a phase table;
- a **streaming-while-scrolling** lane appends 80 live messages through the
  server API while the reader scrolls history. First run: frame p50/p95
  **15.5/21.2 ms**, **1/193 dropped (0.5%)**, all 80 applied;
- a **production-bundle web** lane exports and statically serves the minified
  App. First run: cold **145 ms**, warm reload **420 ms**, p95 **30.2 ms**,
  **17/387 dropped (4.4%)**, heap **18.4 → 36.8 MB**, 30 rounds reached message
  **1544** (the dev lane reached ~1600);
- **window recycling was evaluated and reverted.** FlashList 2 has no inverted
  list; a non-inverted configuration measured worse on the web lane (p95
  **34.5–34.7 ms**, **5.4–6.5%** dropped, 84 MB heap) and moved the iOS spike to
  the open path (197.6/253.9 ms). LegendList beta.3 requires the same rewrite
  and hit a React 19 hook-order crash on this App. The tuned FlatList remains;
  the next target is row-level context propagation/commit scope, which the
  Hermes profile puts at ~652 ms per 137 s run.

The two items in section 5 are the only current non-goals. Artifacts,
project-level permissions, task graphs and Happy Agent integration follow from
the shelved Project/Workspace and memory-graph work; they are not started
independently.

## 7. Verification

Status 2026-12-08 (after Batch A/B/C, session-list pagination and the deferred
performance slices). `yarn typecheck` passes. The full web dev-loop on the App
line is **41 passed / 4 skipped** (the 2,000-message case and the opt-in
message/home/stream perf specs are the skips). The dev message lane passes with
cold open **194 ms**, warm **86 ms**, frame p50/p95 **19.7/28.5 ms**,
**18/391** dropped (4.6%), and 30 rounds reaching message **1548**. The
home-list lane passes at 240 sessions with **1205 ms** cold boot, **742 ms**
warm render, p50/p95 **20.8/31.9 ms**, **23/599** dropped, and the oldest
fixture past the first 200-row page reached. The streaming lane is **15.5/21.2
ms**, **1/193** dropped; the production bundle is **145/420 ms** open, p95
**30.2 ms**, **17/387** dropped. The preview branch's home filter/archive/tool-row
and the Antigravity profile/new-session flows were re-run against the dev
simulator.

On the iOS 27.2 simulator, `chat-surface` passes (glass composer, permission
entry, Photos/Camera/Files), `composer-effort` passes, and `chat-header` passes
in light and dark. Screenshots: `.dev-loop/artifacts/ios-chat-header-glass-{light,dark}.png`,
`ios-glass-attach-menu.png`, `ios-composer-glass.png` and
`ios-file-attachment.png`. The preview branch's `home-filter`,
`archive-toggle` and `diff-tool-row` flows were not re-run here after the
fast-forward.

The Batch A header pass added `session-info-actions` to the web session-info
test and `.maestro/session-info-header.yml`. The targeted web test passes
(1/1); the full 34-case suite was not re-run for this change. The Maestro flow
passes on the iOS 27.2 simulator and captures
`.dev-loop/artifacts/ios-session-info-header.png` (clear bar, glass back and
overflow controls) and `ios-session-info-header-actions.png` (the overflow
alert).

The 2026-12-06 full pass below remains the older baseline; it covered 25 web
cases and 7 Maestro flows.

Status 2026-12-06 (Batch F review, last full pass). The web loop was green at
25/25 and the iOS lane plus all chat/visual flows passed. The flows were made
language-independent where they previously asserted English copy:

- `yarn typecheck` passes; the focused unit suites pass (turn state,
  thinking boundaries, cache identity, activity tasks).
- Web dev-loop: **25/25** in the isolated account (last full pass; the suite
  has since grown to 34 cases), including the cache, queued-prompt,
  injected-turn and background-task fixtures.
- iOS: `scripts/ios-sim-loop.mjs` restores the isolated account and captures
  `.dev-loop/artifacts/ios-home.png`. Maestro passes: `home-layout`,
  `activity-rail-fixture`, `inspector-fixture`, `settings-surface`,
  `chat-turns`, `message-copy`, `chat-surface`.
- The chat-surface/message-copy failures were not regressions: the Copy card
  was present as `复制` while the flows asserted `Copy`. They now use
  `message-copy-menu` / `message-copy-action`. The turn flow now uses
  `turn-summary` and `agent-turn-traces` instead of English labels.

Batch F performance evidence (iPad dev build, real device logs):

- cold SQLite init: **1287 ms** total — open 119 ms, schema/PRAGMA exec
  1004 ms; one background legacy-row migration removed 172 rows in 1487 ms.
- hydrate of a 60-message hot window: **9–173 ms** (typical 9–29 ms).
- cache save: 236 ms–3.1 s wall time for 44–171 messages; actual SQLite
  statements ranged 88 ms–1.2 s and are already diffed and batched in 100-row
  `INSERT OR REPLACE` chunks. Saves yield to interactions before starting.
- cache file: 72 MB, 18,987 message rows, 94 sessions; WAL 0 frames at rest;
  `synchronous=NORMAL`; largest single session window 500 rows.
- The remaining cold-start cost is concentrated in the first SQLite open/schema
  exec and the legacy migration, not in hydration. The save path is safe but
  still expensive on the expo-sqlite bridge; optimize only against a measured
  threshold.
- large session (`happy-dev-large`, 2,000 messages): opens in **402–521 ms**;
  60 wheel-to-top rounds load >12 older pages and reach message ~709–753.
  The scroll cost per round is ~520–570 ms on the web harness, dominated by
  the deliberate 500 ms between rounds, not by rendering.

The large-session lane found and fixed a real paging bug: the server older-page
path normalized messages without their server `seq`, so after the first older
page the boundary had no cursor and every later scroll only reloaded the
newest page. The same session stalled at message 1800 before the fix; it now
pages continuously. The lane is opt-in (`HAPPY_DEV_LOOP_LARGE=1`) so the normal
suite stays light.

A second paging defect was fixed on 2026-12-09. The cache hydrates only its hot
window (for example rows 141–200), while the read that follows is anchored at
the session's latest page (rows 103–202). The incremental path preserved the
cache's `oldestSeq` and `hasOlderMessages`, so the store showed older rows that
it claimed not to have and the list stopped paging — some conversations left a
blank stretch when scrolled back. The window floor now comes from the server
seq actually held (`pagingWindow.ts`). The same day, daemon exhaustion was made
to fall through to the server's durable history: a restarted CLI's log is only
what that process saw, so the daemon window re-anchors on the newest server page
(merged by message identity) and then walks the server's older pages. A pin to
the daemon still never falls through. Unit tests cover the window-edge rules;
the web smoke suite passes 45/45 runnable and the 2,000-message lane reaches
message 503 after 60 rounds. On iPad, scrollback reached the first message of a
200-message conversation through both the server and a short daemon log. On
iPhone, the 2,000-message fixture paged back to 18xx after sixteen swipes and
the 260-message cache fixture to 00xx.

Open items carried inside Batch F:

- the stale-session restart mark (`session.metadata.version` kept from
  creation) is fixed in CLI `3b620c215`; sessions started before it still show
  the mark until restarted;
- no CHANGELOG entry in this repository, per the plan.

Batch A, B and C are implemented; Batch D is closed as no-go now and Batch E is
closed as reference-only. Batch F's verification lanes and the deferred
performance measurements/scenarios are implemented. Its last measured follow-up —
the row-level context-propagation/commit scope — closed on 2026-12-12: the
channel-heartbeat re-render was removed and cell mounts are batched over 100 ms
(`37da0f201`, merged as `a002f9edb`). The performance workstream, including the
previously listed native release-build timing/streaming lanes, is closed by user
decision on 2026-12-15.

## 8. Questions for review

1. **Confirmed in review:** only Project/Workspace/Worktree grouping and the
   memory graph are indefinitely deferred; everything else in section 6 is
   active.
2. Batch A, B and C are implemented; Batch D and Batch E are reviewed and
   closed. Batch F (verification/performance) is the only remaining
   workstream.
3. **Answered in Batch D:** the review is done and the decision is no-go now;
   re-open only on one of the recorded triggers. Q2 now reduces to E vs F.
4. **Answered in Batch E:** reviewed; reference-only, with named re-open
   triggers. No bridge.
5. **Answered in Batch B:** the compact Photos/Files menu plus Camera and the
   file card is the product choice; full gallery/caption parity is not
   required unless the product asks for it.
