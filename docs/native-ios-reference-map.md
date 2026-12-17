# Unified design reference map (new iOS + Desktop)

Status: audit, 2026-12-06. This names the exact official screen for each
surface we port, and the look-alike screens that are easy to mistake for it.

## One design language, one App line

There is **one design language**, shared by the new iOS client and Desktop:
Figtree for the interface, the glass/pill/material vocabulary, the same
spacing and hierarchy. That is the language our App adopts. We have **one App
line**, the React Native client; we are not maintaining a separate "legacy"
design track.

The native iOS source contains screens in **two states**, not two designs:

- screens already on the unified design (`Fonts.ui`/Figtree, glass, pills,
  the new work panel, the agent home/chat);
- screens still on the **pre-migration** tokens (`TextStyles`/IBM Plex,
  system chrome) that have not been brought over yet.

The `Legacy*` prefix in the native code names the **relay protocol/account
code path**, not a design family. A `Legacy*` screen can carry the new design
(the App Store new-session compose is `LegacyComposeStart` + `NewWorkPanel`)
and an old screen can sit beside it. The code name must never decide the
visual reference.

We borrow the **unified new design** from new iOS + Desktop. Pre-migration
screens are not a design target; they are old UI that the native app itself is
leaving behind.

## Surface map

| Surface | Official new-design reference | Evidence | Wrong look-alikes |
| --- | --- | --- | --- |
| New session | `Chat/LegacyComposeStart.swift` + `Agents/NewWorkPanel.swift` (mode `.session`) + `Layout/Agents/NewWorkLayout.swift` + `Composer/SessionComposerView.swift`; Figtree panel, 256-wide block, 44pt capsules, back chevron | The App Store screenshot supplied on 2026-12-06; our `new-session-dialog-ios.png` | `Screens/HomeDockScreens.swift` `HomeDockFocusViewController` (home dock focus); `Screens/NewSessionScreens.swift` / `Layout/NewSessionLayout.swift` (old RN new-session page port) |
| Phone home | The current App Store home: new-design chrome and type (Figtree), the same design language as Desktop's home/sidebar. Capture it before porting; do not use the pre-migration `LegacyHomeViewController` old-token screenshot as the target | Current App Store build; Desktop home | Pre-migration `native-ios-home.png` (system nav/IBM Plex, old chrome); marketing screenshots of a different account kind |
| Session list/rows | The new-design row vocabulary: Figtree, inset cards, title/subtitle/time, activity/status; adapt the new iOS home rows and Desktop list rows to our session fields | Current App Store home; Desktop list | `HomeRowDrawing`/`TextStyles` pre-migration rows; extra project-path/diff-stat/last-active lines that the official row does not have |
| Phone chat header | The new-design glass capsule: circular back, centred checkout title + online status (grouped by project: worktree/workspace name, else live/metadata branch, else project name; chat title stays on its tab; flat mode uses the chat name), then the actual model and the inspector toggle | `native-ios-session.png` header; the new agent chat header; `WorktreeTabs.swift` `headerTitle` | Custom title/path header with two buttons (a deliberate old difference; do not call it native-matched); a compose/new-session circle (new session has its own surface, so this is not ported) |
| Phone chat transcript | The new-design chat renderer (`Agents/ChatViewController`, `AgentChatUltraList`, `ChatText`, Figtree) and Desktop's chat; keep our product's message content | Current App Store chat; Desktop chat | `LegacyChatViewController` pre-migration bubble/typography if it has not been migrated |
| Phone composer | The new-design `AgentInputCard`/`SessionComposerView` presentation: rounded card, `+` or gear/image controls, `Default · Medium`, send | `native-ios-session.png`; the App Store new-session composer | The HomeDock composer; the old RN composer |
| Phone session info | `Screens/SessionInfoScreen.swift` `SessionInfoViewController`: profile head, model/start tiles, Settings cards | New design, agent profile vocabulary | Desktop compact details; old RN info list |
| Phone file viewer / diff | The new-design native file/diff screens (`Agents/WorkspaceFileViewController`, `Diff/*`) | New design | Desktop Pierre pages used as phone reference |
| Wide/sidebar/rail | Desktop (`apps/happy-desktop`) and the native iPad shell; same unified language | `desktop-*.png` | Phone pre-migration chrome |

## What went wrong before

1. **New session was drawn from the home dock focus.**
   `HomeDockFocusViewController` is the dock's focus state. The App Store new
   session is the empty-conversation compose: `LegacyComposeStart`, with
   `NewWorkPanel` in `.session` mode, `NewWorkLayout`, and the chat composer.
   It has a back chevron, a white surface, a centred 256-wide block and the
   composer at the foot — not the dock's docked rows and backdrop.
2. **The old RN new-session page was mistaken for it.**
   `NewSessionViewController`/`NewSessionScreenLayout` port the old
   `new/index.tsx` page. They are not the App Store compose screen.
3. **The code path name was read as a design name.**
   `LegacyComposeStart` is the relay-path code, but its UI is the new design.
   Conversely, some `Legacy*` screens still use the pre-migration tokens.
   Calling the code path a "legacy design family" is what led to using old
   screens and IBM Plex as a separate target.
4. **Pre-migration screens were treated as the phone reference.**
   The old native home/chat screenshots in `.dev-loop/artifacts` show screens
   that still use system/Plex chrome. They are not the unified design. The
   unified target is Figtree + the new glass/pill/card language, as Desktop
   and the new iOS screens use.
5. **Named look-alikes.** `NewSessionViewController` vs
   `LegacyComposeStart`; `HomeDockFocusViewController` vs the compose panel;
   old-token `Legacy*` screens vs the new-design screens. Finding a file with
   the right name is not finding the screen.

## Rules for the next port

1. Capture the exact **current App Store** flow (or the new-design native
   screen) before writing UI. Sign the native app into the isolated account
   and screenshot the surface; keep it in `.dev-loop/artifacts/`.
2. Use the **unified new design** for every surface. Do not port a
   pre-migration screen just because it is the only implementation of a
   route; use the new-design equivalent from new iOS or Desktop, and record
   the old screen only as evidence of what is being left behind.
3. Name the exact native/Desktop source file and screenshot in the plan and
   commit. `Legacy*` in the file name is a code-path fact, not a design
   instruction.
4. Figtree is the unified UI face. Do not reintroduce IBM Plex/system chrome
   as a second design line.
5. If a deliberate difference remains (the wide header's rail toggle, a
   product-specific row), record it as a decision beside the unified
   reference. Do not leave it as an unexplained mismatch.
6. A session row's timestamp is **the end of the most recent turn**, not
   `session.updatedAt`, the last message, or `createdAt`. The CLI writes
   `metadata.lastTurnEndAt` when a turn-end envelope is sent; the row shows
   that value and **shows no time at all** without it (the official app does
   not guarantee a timestamp either). `updatedAt` moves on background writes
   (heartbeat, metadata mirror, roster import), and the last message of a
   turn is usually a tool call, so neither means "the agent stopped". The
   daemon's `lastMessageAt` and `createdAt` are ordering-only fallbacks in
   `sessionActivityAt`, never labels.
7. A daemon replacement page is the newest page, and a page is byte-bounded:
   carry the daemon window's older messages across the replacement and treat
   a pruned anchor (`reset`) as "go to the tail", not as a page to join. A
   reset page starts at the oldest end of the log, so joining it to the held
   window skips everything between and looks like the old conversation was
   erased.

## Audit status, 2026-12-06

| Surface | Current state | Verdict |
| --- | --- | --- |
| New session | Re-ported to the App Store compose (`LegacyComposeStart`/`NewWorkPanel`); white surface, back chevron, 256 block, 44pt capsules, status chip, `Ask <harness>` | Matches the unified design; composer control details remain (permission chip vs gear/image configuration) |
| Phone home | Figtree direction is right; account pill + floating compose are right. Archived sessions wait behind the `Show archived` divider, grouped by day and faded; the update banner rides the list header. The filter beside settings switches between project grouping (default: project headers plus machine lines) and a flat list, using the synced `sessionListGrouping` setting | Matches the unified home; the native voice/call entry is deliberately not ported (voice is session-scoped here) |
| Session rows | Unified row content is in: title, project subtitle/line and the row's own activity; the project path header and diff stats are gone from home | Matches the row vocabulary |
| Chat header | Adopted the new glass capsule on phone: back circle, centred title + status, the session's actual model, and the inspector toggle at the top right. The right-edge swipe opens the same inspector. No compose/new-session action: that is the dedicated new-session surface. The capsule uses `expo-glass-effect` (`UIGlassEffect`/`GlassContainer`) on iOS 26 and the native `UIVisualEffectView` material on older iOS, not a simulated blur | Geometry and native material match; screenshots in `.dev-loop/artifacts/ios-chat-header-glass-*.png` |
| Chat composer | Glass card with `+`, permission chip or gear, `Default · Medium`, send; Claude's effort applies to Default too | Matches the unified composer; compact/wide permission entry follows the native split |
| Session info | Unified profile head, model/created tiles, settings order and a last Connection group; a compact Usage group shows context and total tokens; a clear navigation bar whose shade is iOS 26's soft scroll edge, with recovery actions in the overflow | Ported on phone, including the bar and its overflow |
| File viewer / diff | File header with path/line count/wrap, fixed gutter, change state, shared diff metrics/header; Desktop file browser in the inspector | Ported; A4 palette values are already Desktop's, Batch C verifies them |
