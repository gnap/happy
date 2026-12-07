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
  [`plans/batch-a-page-surfaces.md`](plans/batch-a-page-surfaces.md);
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
2. **Do not start a native client migration now.** The native performance and
   channel documents remain assessments; no product code was written.
3. **Do not pursue the Happy Agent memory graph now.** It is a server-side,
   team-scoped knowledge graph, not a UI feature. It needs a graph store, an
   agent write path and prompt injection before a client can do anything useful.
   This item is indefinitely deferred.
4. **Shelve Project/Workspace/Worktree migration indefinitely.** Keep our
   session-centric grouping. The comparison below explains why this is not a
   UI-only port.
5. **Keep the desktop workspace as a reference for now.** It is imported and
   runnable independently; it is not connected to our CLI/daemon/channels.
   Whether to bridge it is a future review item, not a decision to close now.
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
server-only fixture. A4's iOS flow starts from the diff and inspector fixtures;
opening a diff from a real conversation tool row is still unrun.

Still to correct for the phone (Batch A0/A1 follow-ups): the home action set
(filter, voice) and archived-session treatment; the session-info glass page
bar. The session-info usage block is now a compact Usage group (context and
total tokens from the latest usage), not the full usage chart.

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
  including a local Happy Agent + DeepSeek session run; not bridged. (The
  Happy Agent × DeepSeek support question was answered as a one-off report; it
  is not a workstream here and needs no port code.)
- Native performance migration and native channel port remain assessments with
  no product code.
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

Status 2026-12-07: A1 (new session), A2 (session info), A3 (file viewer) and
A4 (diff frame) are implemented and recorded in
[`plans/batch-a-page-surfaces.md`](plans/batch-a-page-surfaces.md). A3 also
covers the Desktop file browser in the inspector and the real-file route
against the dev daemon; A4 defers palette values to Batch C. The composer now
reads `Default · Medium` and is covered by the web test and
`.maestro/composer-effort.yml`. Remaining Batch A work: the home action set
and archived treatment, the session-info usage block and glass page bar, and
the A4 real-conversation iOS flow (the current flow starts from dev fixtures).

### Batch B — Attachments

Review the official attachment panel (gallery, camera, selection count,
caption) against our current Photos/Files menu. Decide whether full parity is
required or a compact menu remains the product choice; then implement the
agreed surface.

The review and implementation are in
[`plans/batch-b-attachments.md`](plans/batch-b-attachments.md). Status
2026-12-07: **B is implemented** — the compact Photos/Files menu keeps its
shape, a native Camera row sits between them, and the composer's attach
control shows a selection count. Sent non-image attachments render in the
user bubble as file cards (icon, name, size), while supported images keep
their thumbnails. The full gallery grid/caption (A) is still not built and
remains an explicit product decision.

### Batch C — Visual foundations

The review is in
[`plans/batch-c-visual-foundations.md`](plans/batch-c-visual-foundations.md).
Status 2026-12-07: **C1a and C2 are implemented**. The phone header, the glass
menus and the home compose button use the platform material:
`expo-glass-effect` (`UIGlassEffect`/`GlassContainer`) on iOS 26, native
`UIVisualEffectView` via `expo-blur` on older iOS, CSS `backdrop-filter` only
on Chromium, and a tonal fallback on Tauri/WebKit and Android.
`GlassContainer` batches the header's three controls; no list row or diff body
gets glass. The sidebar/inspector toggles now use Octicons, and the unused
FontAwesome registration is gone. The `NSVisualEffectView` study is in
[`tauri-native-glass.md`](tauri-native-glass.md): a per-control native material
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

### Batch E — Desktop workspace integration review

Review whether the imported Desktop workspace remains a visual reference or
gets a functional bridge to our CLI/daemon/channel layer. Compare an adapter
against moving the daemon to the Happy Agent protocol; pick one only after the
review. No bridge code before that decision.

### Batch F — Verification, performance and release

Keep the web Maestro suites green for every batch; investigate cold-start
message-cache jank and large-session scrolling separately; keep this document
as the single status source. Do not add CHANGELOG entries in this repository.

The two items in section 5 are the only current non-goals. Artifacts,
project-level permissions, task graphs and Happy Agent integration follow from
the shelved Project/Workspace and memory-graph work; they are not started
independently.

## 7. Verification

Status 2026-12-07 (Batch C C1a). `yarn typecheck` passes. The web dev-loop
suite ran **33 passed / 1 skipped** (34 cases; the skipped case is the opt-in
2,000-message lane). With `HAPPY_DEV_LOOP_LARGE=1` that lane passes: the
session opened in **392 ms** and scrolled in **516–571 ms** rounds, the same
range as Batch F. The new web assertion checks that the glass menu's computed
`backdrop-filter` is not `none`.

On the iOS 27.2 simulator, `chat-header` passes in light and dark,
`chat-surface` passes (attach/model menus), and `new-session-dialog` passes.
Screenshots: `.dev-loop/artifacts/ios-chat-header-glass-{light,dark}.png` and
`ios-glass-attach-menu.png`. The other Batch A iOS flows were not re-run in
this batch.

The 2026-12-06 full pass below remains the older baseline; it covered 25 web
cases and 7 Maestro flows. New or updated flows since then: `chat-header`,
`new-session-dialog`, `new-session-target`, `file-viewer-fixture`,
`diff-view-fixture`, `inspector-fixture` and `real-file-route`; the last needs
the dev daemon workspace seeded (`demo.ts`, `large.txt`) and is not a
server-only fixture.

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

Open items carried inside Batch F:

- the stale-session restart mark (`session.metadata.version` kept from
  creation) is fixed in CLI `3b620c215`; sessions started before it still show
  the mark until restarted;
- no CHANGELOG entry in this repository, per the plan.

Batch A is now implemented (A1–A4), and Batch C is the chosen next batch;
its review and implementation order are in
[`plans/batch-c-visual-foundations.md`](plans/batch-c-visual-foundations.md).
The remaining Batch A follow-ups and the open decisions are in section 8.

## 8. Questions for review

1. **Confirmed in review:** only Project/Workspace/Worktree grouping and the
   memory graph are indefinitely deferred; everything else in section 6 is
   active.
2. Batch C is the chosen next batch; its review is in
   [`plans/batch-c-visual-foundations.md`](plans/batch-c-visual-foundations.md).
   Should Batch B (attachments) follow C, or wait for another trigger?
3. Is native-client migration a review item now (Batch D), or should that
   review wait for a specific trigger?
4. Should desktop integration (Batch E) be reviewed as reference-only vs
   bridge, or left as reference-only without a review?
5. Is full attachment-panel parity required, or is the compact menu a
   legitimate product choice to record in Batch B?
