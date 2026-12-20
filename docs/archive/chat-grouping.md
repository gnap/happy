# Project grouping and chat grouping

Status: phase 1 and phase 1.1 implemented and verified on web + iOS dev loop (2026-12-15).
This plan records the decisions from the Happy Agent / Desktop / new iOS study and the
implementation slices.

## Decisions

1. **Keep legacy session-first.** A session stays the only source of truth. Projects,
   checkouts and chats are derived views over session metadata and machine data; they are not
   durable project/workspace entities and own no lifecycle, settings or write boundary.
2. **Borrow the new iOS + Desktop grouped-home shape, not their ownership model.** The useful
   part is the hierarchy and the chat folding: a project contains checkouts (its own checkout
   and worktrees); a checkout's chats are folded into one row and reached as tabs in the chat
   screen.
3. **Logical project identity can grow later.** The grouping key is a project/checkout key. The
   path-based key is sufficient for phase 1; a later phase can add a normalized git remote
   (legacy) + Happy Agent catalog project/workspace identity above it without changing the
   session model.
   - Happy Agent sessions already publish `metadata.project` and `metadata.workspace` through
     the Happy integration; grouping reads them directly.
   - Happy CLI sessions publish `metadata.path`, `metadata.projectPath`, `metadata.isWorktree`,
     `metadata.branchName` and `metadata.host`/`machineId`; worktrees group under their repository.
4. **Happy Agent durable concepts stay on Happy Agent.** Bots, Tasks, durable project/workspace
   lifecycle, worktree provisioning, memory graph and cloud features are not simulated in
   legacy. When connecting to Happy Agent, its entities can be projected into the same derived
   hierarchy later.
5. **Happy Agent harness re-evaluation (later phase).** The single-agent core
   (`@slopus/happy-agent-base`, `@slopus/happy-providers`, `AgentModule` hooks) is low-coupling
   enough to evaluate as a new legacy CLI harness, but tools/sandbox, persistence/event mapping
   and provider profile adapters are the real work. This is tracked separately and does not
   block chat grouping.

## Phase 1 — chat grouping (implemented)

Goal: when the home list is grouped by project, show checkouts instead of separate session rows,
and let the chats of one checkout switch as tabs in the session screen.

### Behaviour

- Home grouped mode:
  - Group non-archived sessions by machine → logical project → checkout.
  - A checkout is one physical directory:
    - Happy Agent: `metadata.project.id` + `metadata.workspace.id` (primary checkout when no
      workspace).
    - Happy CLI: machine/host + `metadata.projectPath` (or derived main repo path from
      `metadata.path`); worktree when `metadata.isWorktree === true` or path is under
      `.dev/worktree/`.
  - A project renders one project row (its own checkout) with its worktrees nested beneath it.
  - Each checkout row opens the checkout's most recent live chat; the other chats are not
    separate home rows.
  - Worktrees preview three at a time with a toggle persisted in local device settings
    (`expandedProjects`).
  - Archived sessions stay in the existing archive tail (toggle + day headings).
- Chat screen:
  - When a chat belongs to a checkout with more than one chat and grouping is by project, a tab
    strip sits under the header.
  - Tabs are ordered oldest first; selecting a tab switches the session in place.
  - Each tab shows the chat title and the selected state; tap navigates to the sibling session.
  - The session header bubble names the checkout, not the chat: the worktree/workspace name, else
    the live branch (then metadata branch), else the project name — matching new iOS
    `WorktreeCheckout.headerTitle`; tab titles remain the chat names. Flat grouping keeps the chat
    title in the header.
  - Desktop/web first; native iOS/Android share the same component and dev-loop coverage.
- Keep flat mode unchanged.
- Preserve existing capabilities: machine presence/online state, draft/status indicators,
  archive toggle, session navigation, and the rig/composer metadata work already in the tree.

### Out of scope for phase 1

- Pending-chat placeholders / tab long-press actions — landed in phase 1.1 (below).
- Logical git-remote aggregation across machines — phase 2 after path/rig grouping lands.
- Happy Agent daemon project/workspace/task/bot ingestion into the hierarchy — later integration
  work.
- Happy Agent harness extraction — separate evaluation slice; see
  `docs/plans/happy-agent-harness.md` and the package notes in `~/Projects/happy-agent`.

### Landed in phase 1

- `sources/utils/worktreePaths.ts` and `sources/utils/projectHomeList.ts`: pure grouping of
  sessions into project → checkout, with Happy Agent `metadata.project`/`metadata.workspace` and
  legacy `projectPath`/`.dev/worktree/` identities; `foldSidebarSessions` folds each host group's
  chat rows to one row per checkout; `findProjectCheckout` feeds the session tab strip.
- Sidebar keeps its existing project header → host group → session row hierarchy and styles,
  including multi-host counts, hide-offline, collapse, active-sessions carousel, dates and
  archive. The only grouped-mode change is folding repeated chats of one directory inside a host
  group; flat mode is unchanged. (The earlier machine-first `ProjectHomeList` replacement was
  removed after review — it broke multi-host grouping and the sidebar's existing look.)
- `sources/components/WorktreeTabStrip.tsx` + `SessionView`/`ChatList`: floating glass capsule
  under the header (ported from the upstream worktree tab strip) listing the checkout's chats
  oldest first; switching updates the session route in place. The capsule's `+` starts a sibling
  chat in the same checkout with the same machine/directory/agent/profile/model/permission/
  sandbox configuration on short press (`sources/utils/siblingSession.ts` +
  `useStartSiblingSession`), and opens the full composer prefilled with the composer's matching
  selections (machine/directory/agent/profile/model/permission/sandbox/max mode) on long press
  (`dataId` temp data read by the new-session screen).
- `metadata.project`, `metadata.workspace`, `metadata.gitBranch` typed in `storageTypes.ts`.
- `checkoutHeaderTitle` in `utils/projectHomeList.ts` mirrors new iOS's grouped header title; the
  project dev-loop fixture publishes `branchName: 'main'` for the primary checkout so the web smoke
  and iOS `home-filter` flow assert the header reads the branch instead of the chat summary.
- Dev-loop fixtures seed three chats in one checkout plus one worktree chat; web smoke covers
  folded checkout rows, tab switching, the single-chat strip's `+` and long-press composer prefill, and existing flat mode.
  iOS `home-filter` flow covers the grouped project panel, tab strip and back navigation.

### Verification (2026-12-15)

- `packages/happy-app`: `yarn typecheck`; `yarn test run sources/utils/projectHomeList.test.ts`
  (12 passed) and `siblingSession.test.ts` (5 passed); full `yarn test:e2e:dev-loop e2e/dev-loop/smoke.test.ts` (49 passed, 1 skipped).
- iOS simulator `Happy Dev Loop`: `home-filter` Maestro flow passed; screenshots:
  `.dev-loop/artifacts/ios-home-filter-project.png`,
  `.dev-loop/artifacts/ios-home-filter-chat-tabs.png`,
  `.dev-loop/artifacts/ios-home-filter-flat.png`; web screenshot
  `.dev-loop/artifacts/chat-tabs.png`.

## Phase 1.1 — pending tab and tab actions (implemented)

Status: implemented and verified on web + iOS dev loop (2026-12-15).

- **Pending sibling placeholder:** short-pressing `+` now appends a pending tab
  (`worktree-tab-pending`, spinner + `newSession.startingSession`) to the checkout strip while the
  spawn is in flight; it scrolls into view and disappears when the spawn settles (or the real
  session replaces it and opens).
- **Tab long-press action:** long-pressing a live tab opens the same Archive Session confirmation
  as the session rows (without switching to the tab on release). Archiving hides the tab
  immediately; archiving the selected chat opens the adjacent sibling (`nextCheckoutTabAfterArchive`)
  or leaves to the home list when it was the checkout's last live chat.
- **Coverage:** `projectHomeList.test.ts` covers the next-tab selection; `/dev/checkout-tabs`
  fixture + web smoke covers the pending placeholder; web smoke long-presses a tab and cancels the
  archive dialog; `.maestro/home-filter.yml` long-presses a tab on the simulator, asserts the
  localized Archive Session alert and cancels; `.maestro/checkout-tabs-fixture.yml` screenshots the
  native pending placeholder.
- **Verification (2026-12-15):** App `yarn typecheck`; `projectHomeList.test.ts` +
  `siblingSession.test.ts` (19 passed); full dev-loop web smoke (51 passed, 1 skipped); iOS
  simulator `home-filter` and `checkout-tabs-fixture` flows passed. Screenshots:
  `.dev-loop/artifacts/checkout-tabs-pending.png`, `.dev-loop/artifacts/chat-tabs-long-press.png`,
  `.dev-loop/artifacts/home-filter-tab-long-press.png`,
  `.dev-loop/artifacts/ios-checkout-tabs-pending.png`.
- Header checkout title (2026-12-15): app `yarn typecheck`; `projectHomeList.test.ts` (17
  passed); grouped checkout web smoke asserts the header reads `main` / `feature`; iOS
  `home-filter` asserts `main` and screenshots `home-filter-chat-tabs.png`,
  `.dev-loop/artifacts/chat-tabs.png`.

## Phase 2 — logical project identity

Status: dropped / not needed (2026-12-15). Current aggregation already uses the project path
metadata the CLI publishes (plus Happy Agent's project/workspace identity), which groups checkouts
and worktrees correctly. The earlier canonical git-remote idea was a misunderstanding, not a gap;
no git-remote metadata or cross-clone aggregation will be added.

- (Original proposal) Add canonical git remote to legacy session metadata (CLI) and use it as a
  logical project key across machines/clones/worktrees, with fallback to machine + canonical path.
- Happy Agent catalog projects map under the same logical project by repository identity;
  physical checkout stays authoritative for files/terminals/Git.
- Grouping remains a view; no durable project ownership is added to legacy.

## Phase 3 — Happy Agent harness evaluation

Status: closed / superseded (2026-12-16). The evaluation in
[`happy-agent-harness.md`](happy-agent-harness.md) concluded not to make Happy Agent a
`happy-cli` per-session harness (two session identities/transcripts/stop semantics); the chosen
path is Happy Agent as an independent `rig` runtime/machine that the App consumes through the
Happy protocol. The rig metadata/catalog/composer/questions/attachments/spawn work from that
route is tracked in `happy-agent-harness.md` and `docs/archive/happy-agent-direct.md`; no legacy-harness
prototype is planned here.

## Phase 4 — Sub-agent read-only chat (desktop / new iOS comparison)

Status: implemented and verified (2026-12-15). The activity rail lists sub-agents and opens a
read-only chat whose transcript comes from the daemon log or, for a server-only session, the
session channel's sub-agent envelopes. Verified by unit tests, the dev-loop web smoke test and
the iPhone Maestro flow against the seeded server-only fixture.

### Current state and why it shows no data

- `SessionActivityRail` renders `agentState.subagents`; tapping a `subagent:` row opens
  `/session/[id]/agent/[subagentId]`.
- The route (`app/(app)/session/[id]/agent/[subagentId].tsx`) reads only the daemon log:
  `sync.listSessionSubagents` → `/lan/sessions/:id/subagents` and
  `sync.readSubagentPage` → `/lan/sessions/:id/history?subagent=…`, then feeds the entries back
  through the normal reducer.
- The CLI already writes `subagent`/`taskCall` metadata beside session-log entries
  (`subagentRegistry`, `sessionLog.ts`) and publishes `agentState.subagents`.
- Suspects to verify first, in order:
  1. **Reducer scoping bug:** `typesRaw.ts` marks every `subagent`/`taskCall` envelope as a
     sidechain whose `parentUUID` is the Task tool call or subagent id. On a single sub-agent page
     the parent Task tool call is on the main stream and is not in the page, so `reducerTracer`
     buffers those entries as orphans and the transcript stays empty. The sub-agent page must
     reduce as its own root conversation (or normalize its stream without parent linkage while
     keeping tool calls/tool results intact).
  2. **Channel source:** the page reads the daemon log only. A server-only session, or an
     unpaired/older machine, has no daemon read even when the session messages (with subagent
     envelopes) are already available through the normal session channel. Decide whether the
     sub-agent page derives from the session stream when the daemon cannot answer; distinguish
     "no stream" from "daemon unavailable".
  3. **Provider coverage:** verify which providers actually emit `subagent` envelopes and log
     metadata (Claude mapper, Codex collab upsert, Cursor, Gemini, ACP); check the session log and
     `/lan/sessions/:id/subagents` with logs instead of asking the user.
  4. **Wiring:** the rail only opens ids starting with `subagent:` (rig synthetic tasks do not);
     confirm the listing id, `agentState.subagents` id and route id are the same for every provider.

### Reference design to absorb

- **New iOS (`SessionDetailViewController` + `ChatViewController`):**
  - Running/completed child list rows carry an agents glyph, task title (fallback "Subagent"),
    and status · token meta; opening a child pushes a normal chat screen with the child title.
  - The child chat reuses the same header/transcript; the composer is gated by permissions, so a
    child is read-only: composer hidden/blurred and a centred "read-only conversation" note is
    shown.
- **Desktop (`DelegatedAgentActivity` + `HappyAgentActivityPanel`):**
  - Row grammar: `Agent` + task label · model; meta line status · elapsed · tokens; spinner only
    while preparing; the row opens a detached, address-only sub-agent tab (not listed in the
    sidebar) with no send/abort controls.
  - Activity panel separates running and completed children; both open the child.
- **Our target:**
  - Full-screen sub-agent chat reusing the existing chat header/transcript grammar, with parent
    context/back, title/description, agent type/model/status/elapsed/tokens.
  - Explicit read-only state: read-only note/label, no composer/input/draft/send/abort.
  - Transcript uses `MessageView` (tool details, thinking, trace folding) and has distinct
    loading / empty / no-stream / daemon-unavailable states; do not reuse `session.noSubagents`
    as the empty transcript copy.
  - Activity rail sub-agent rows carry status/meta and show the chevron only when a stream or
    chat is actually openable.

### Implemented slices (2026-12-15)

- **Read path:** `sync/subagentStream.ts` — `asSubagentRootMessages` clears the sidechain
  `parentUUID`/`isSidechain` while keeping content uuids, tool call ids and tool results, so the
  live reducer draws the child as its own root conversation (raw sidechain orphans; normalized
  draws text + completed tool rows). `subagentIdOfContent` reads the id from wrapped, canonical
  `{ type: 'session', data }` and unwrapped envelopes. `sync.loadSubagentStream` tries the daemon
  log, then filters/decrypts the server's recent session messages; returns `daemon` / `session` /
  `empty` / `unavailable` distinctly. The page polls slowly for both sources and retries.
- **Selectors:** `utils/subagents.ts` — `mergeSubagents(records, streams)` joins canonical
  `agentState.subagents` with `LanSubagentSummary` by id, tolerating either missing; status,
  elapsed and duration helpers. Unit tests cover join, ordering, status keys and timing.
  `hooks/useSubagentStreams` fetches the listing when the canonical id/status set changes.
- **UI:** `agent/[subagentId].tsx` — dynamic child title, meta band (agent type · model,
  status · elapsed · entries), `MessageView` transcript, distinct loading / empty / unavailable
  (with retry) states, centred read-only note with no composer/draft/send; `testID`s throughout.
  `agents.tsx` uses the merged rows and opens records even without a daemon stream.
  `SessionActivityRail` renders running and settled children with status/meta, glyph and
  chevron for real sub-agents only (rig synthetic rows stay plain); rail passes `sessionId` into
  the stream listing hook. Stack routes registered in `(app)/_layout.tsx`; header back has a
  `header-back` testID for the web lane.
- **Fixtures/verification:** `scripts/dev-loop.mjs` seeds `happy-dev-subagent` (Task call,
  subagent envelopes, canonical agentState over the session socket) and writes
  `.dev-loop/happy-dev-subagent-id` / `happy-dev-subagent-agent-id`. Web smoke test covers rail
  meta → read-only transcript → no visible composer → back → empty state. Maestro
  `.maestro/subagent-chat.yml` covers the same on the iPhone simulator. Translations added to all
  language files and `_default.ts`.

### Implementation slices (original plan)

1. **Read path first (`packages/happy-app/sync`, `utils`):**
   - Fix standalone reduction for a sub-agent page; add a pure helper that filters/normalizes a
     sub-agent stream as top-level messages without orphaning it behind the parent tool call.
   - Add a fallback/source decision for sessions without a daemon read (derive from the session
     message window/channel where possible); make unavailable/404 a clear state, not a blank page.
   - Trace CLI → log → daemon listing/history → App with logs; fix provider emission gaps found.
2. **Model/selectors:** join `agentState.subagents` with listed stream metadata by id
   (title/description, agentType, model, status, startedAt/lastAt/elapsed, tokens/taskCall,
   entry count) and tolerate either side missing; pure tests.
3. **UI:** restyle `agent/[subagentId].tsx` (header meta, read-only note, transcript, empty/
   unavailable states, `testID`s); keep the composer unmounted. Absorb desktop/new iOS row meta
   on the activity rail; only make rows tappable when openable.
4. **Fixtures and verification:**
   - Seed a dev-loop session with subagent envelopes (Task call + subagent start, text, tool
     call/result, stop, cuid id/taskCall) so the web and iOS loops can open a read-only sub-agent
     chat without a live daemon.
   - Web smoke: open the activity rail sub-agent, assert transcript content, read-only note, no
     composer, and back to parent. iOS Maestro flow: same on the simulator with screenshot.
   - Unit tests for stream normalization/standalone reduction and selector joining; typecheck;
     targeted tests; dev-loop web + iOS; targeted logs on a real session.

### Out of scope for this slice

- Sending/steering messages to a sub-agent, permissions/questions inside its chat, and a live
  socket (keep the existing slow refresh/read model read-only).
- Happy Agent cloud sub-agent sessions (those are full sessions and open the normal chat).
- Deep usage/token aggregation beyond the fields providers publish.
