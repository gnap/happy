# Upstream client port — assessment and plan

Status: review draft. No code changes in this document.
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
  Desktop design language. The new-session screen is corrected; the phone
  home/list/chat structures are listed for correction in Batch A0;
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
- **Phone home structure is incomplete.** The Figtree direction, account pill
  and floating compose are right. It is missing the new-design action set
  (filter, voice, settings), the update banner and the archived-session
  treatment; it shows a project path header and diff stats that the official
  home does not; its row content (path and last-active line) does not match
  the official rows' title/subtitle/time.
- **Session rows need the unified row content.** The Figtree face is right;
  the extra per-row metadata and the project header are not in the official
  row.
- **Chat header is a deliberate old difference.** The new-design header is
  the glass capsule: circular back, centred title + online status, circular
  compose. The earlier plan chose our custom header; that choice is now
  recorded rather than left implicit.
- **The chat composer is close but not exact.** The new-design composer uses
  the `Default · Medium` presentation and its own `+`/image controls; our
  AgentInput's control row and effort presentation differ.
- **Session info and files/diffs are not ported yet**, but their planned
  references were wrong: native `SessionInfoViewController` is a profile
  head + tiles + Settings cards, not Desktop's compact details; the phone
  file/diff reference is `WorkspaceFileViewController`/`DiffFileView`, not the
  Desktop Pierre pages.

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
- web/Tauri read at Desktop's 880 px content column; tablets keep the native
  iOS client's 800 px column;
- long-press Copy card for user and assistant blocks;
- composer: full width, focus frame, anchored glass menus, Profile/Model/Effort,
  attach menu, Stop long-press — needs the unified-design control audit in A0;
- flat settings groups; dark mode follows the system and is verified on web
  and iOS.

Still to correct for the phone (Batch A0, below): home chrome, list row
content, and the chat header/composer decision.

Partial or intentionally different:

- glass token family / `GlassSurface` was not abstracted; glass is local to
  `FloatingOverlay`;
- tool bodies open the message detail instead of expanding inline cards;
- the custom header and split layout are kept rather than adopting the native
  glass header capsule;
- diff palette and remaining file/diff pages are not absorbed;
- the official attachment panel (gallery/camera/selection count) is not ported;
- Project/Worktree grouping semantics are deliberately not ported.

### 3.2 Architecture work

- Desktop workspace imported and validated as a standalone pnpm workspace,
  including a local Happy Agent + DeepSeek session run; not bridged. (The
  Happy Agent × DeepSeek support question was answered as a one-off report; it
  is not a workstream here and needs no port code.)
- Native performance migration and native channel port remain assessments with
  no product code.
- No protocol or server changes were needed for the visual port. Two
  client-side data flow additions support the turn UI: `meta.steering` and
  hidden `turn-end` boundary rows in the reducer.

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

The review and step plan are in
[`plans/batch-a-page-surfaces.md`](plans/batch-a-page-surfaces.md).

### Batch B — Attachments

Review the official attachment panel (gallery, camera, selection count,
caption) against our current Photos/Files menu. Decide whether full parity is
required or a compact menu remains the product choice; then implement the
agreed surface.

### Batch C — Visual foundations and header

Review and then implement:

- the glass token family / `GlassSurface` abstraction;
- the official diff palette with the diff pages;
- the icon audit (Ionicons/Octicons vocabulary);
- the header/chrome decision: keep our custom header and split, or adopt the
  official glass capsule. The review states the layout consequences first.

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

Status 2026-12-06 (Batch F review). The web loop is green at 25/25 and the iOS
lane plus all chat/visual flows now pass. The flows were made language-
independent where they previously asserted English copy:

- `yarn typecheck` passes; the focused unit suites pass (turn state,
  thinking boundaries, cache identity, activity tasks).
- Web dev-loop: **25/25** in the isolated account, including the cache,
  queued-prompt, injected-turn and background-task fixtures.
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

Next after these measurements: Batch A (remaining page surfaces).

## 8. Questions for review

1. Confirm that **only** Project/Workspace/Worktree grouping and the memory
   graph are indefinitely deferred, and everything else in section 6 is active.
2. What order should the batches take, and which batch is first?
3. Is native-client migration a review item now (Batch D), or should that
   review wait for a specific trigger?
4. Should desktop integration (Batch E) be reviewed as reference-only vs
   bridge, or left as reference-only without a review?
5. Is full attachment-panel parity required, or is the compact menu a
   legitimate product choice to record in Batch B?
