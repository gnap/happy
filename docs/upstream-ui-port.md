# Upstream UI study and port plan

Status: study and port strategy. Execution status, decisions and deferred items now live in
`docs/upstream-port-assessment.md`. Project/Workspace grouping and the memory graph are
deferred indefinitely; no server or runtime change was made.
Upstream reference worktree: `/Users/gnap/Worktrees/happy-upstream-main` on
`wip/upstream-main-study` (official `slopus/happy` `main`, `d57625f3`, 2026-12-02).

## What upstream master actually is

The official `main` is no longer the React Native app. It is a native rewrite:

- `packages/happy-ios` — UIKit iOS app plus a real AppKit `HappyMac` target, Swift 6.2;
- `packages/happy-android` — Kotlin/Compose;
- `packages/happy-server-rs`, `packages/happy-push-server`, `packages/happy-i18n`;
- shared protocol in `packages/happy-wire` and shared sync/store/CLI code.

There is no `packages/happy-app` and no Expo/EAS/OTA in current `main`. The native
`AGENTS.md` states that the React Native app was removed and that its implementation
notes are historical.

Crucially, the native UI is a **port of the final React Native happy-app**, not a new
visual language:

- `HappyLayout/DesignTokens.swift` says the tokens are ported from
  `packages/happy-app/sources/theme.ts` and component stylesheets (iOS values).
- `HappyIcons` contains happy-app's Ionicons glyphs as vector outlines; the native rule
  is "No icon fonts".
- `FlatSessionRowLayout` describes `components/FlatSessionRow.tsx` frame by frame.
- Text styles name the happy-app components they came from (`Item`, `ItemGroup`,
  `AgentInput`, `SessionsList`, `FlatSessionRow`).

The last React Native app is still in git history before the removal commit:

```text
e46a907d2  Remove legacy React Native packages and extract shared JSON i18n (2026-11-05)
source:    e46a907d2^  (packages/happy-app)
```

That tree is the practical source for the port. It is React Native/Expo code, close to
our fork, and it already contains the visual layer the native app reproduces. Porting
from Swift would mean re-deriving layout values that exist as TSX in this tree.

Reference screenshots copied from the upstream App Store assets (not part of the app):

- `.dev-loop/artifacts/upstream-style/home.png` — grouped home, glass dock, line counts;
- `.dev-loop/artifacts/upstream-style/chat.png` — glass header pills, bubbles, model menu;
- `.dev-loop/artifacts/upstream-style/feed.png` — flat grouped cards, segmented glass control.

Native renders captured from the upstream iOS harness in the simulator:

- `.dev-loop/artifacts/upstream-native/chat-markdown.png`
- `.dev-loop/artifacts/upstream-native/chat-markdown-dark.png`
- `.dev-loop/artifacts/upstream-native/chat-tools.png`
- `.dev-loop/artifacts/upstream-native/chat-live.png`
- `.dev-loop/artifacts/upstream-native/chat-long.png`
- `.dev-loop/artifacts/upstream-native/chat-sending.png`
- `.dev-loop/artifacts/upstream-native/home-flat.png`
- `.dev-loop/artifacts/upstream-native/home-project.png`
- `.dev-loop/artifacts/upstream-native/grouped-home.png`
- `.dev-loop/artifacts/upstream-native/app-home-real-session.png`
- `.dev-loop/artifacts/upstream-native/app-real-session.png`
- `.dev-loop/artifacts/upstream-native/app-real-session-sent.png`

What the native renders establish for the port:

- Header chrome is glass: circular back, a title capsule (title + connection subtitle), and a
  circular compose button; the content scrolls beneath it.
- Home is a rounded grouped card on the page background even in the "flat" grouping; project
  grouping adds machine headers and a tree line from the project avatar to its worktrees.
  Rows are title 17 semibold, project 15, workspace 13 with a branch glyph, time 13.
- Chat: user messages are large right-aligned bubbles with a timestamp/checks line; agent
  text is plain full-width; slash commands are small pills; the composer is a floating glass
  dock with an attach button, model label and send circle.
- Tools: permission options are full-width rounded buttons; diffs and terminal output are
  separate rounded blocks; the dock stays at the bottom.
- The bottom-right compose FAB and search/microphone/compose row are part of the home style.

## What changed visually in that final RN app

The most visible additions, all absent or partial in our fork:

| Area | Final RN app | Our fork |
|---|---|---|
| Theme | `glass` token family (background, border, divider, highlight, shadow, overlay, backdrop), neutral graphite dark surfaces | no glass tokens; iOS-ish dark grays |
| Home/session list | flat single-column `FlatSessionRow` (60 avatar, title 17, timestamp, project, workspace, branch, git line counts, hairline) plus project-card/worktree variant | rounded card rows, 48 avatar, status line; project/host/worktree grouping |
| Home chrome | `HomeHeaderTitle`, `HomeDock`, `HomeListHeader`, mobile scrims, glass capsules | custom `Header`/`ChatHeaderView`, tab bar with brutalist images |
| Header | glass title capsule with scrim; standard system navigation header on native | stretched custom header with avatar, model subtitle, rail/sidebar toggle |
| Session screen | bubble palette per user, pending/status line, participant author, copy affordance, Telegram-like spacing | plain user text block, simpler agent/tool spacing |
| Composer | glass dock, collapsed/focused states, native pickers, attachments strip | `AgentInput` with profiles/attachments/badges |
| Icons | same Ionicons glyphs, drawn as vector outlines on native | Ionicons via icon font (same glyph language) |
| Typography | same IBM Plex faces; session title 17 semibold, project 15, workspace 13 | session title 15, subtitle path, status text |
| Diff | GitHub-matched diff palette and syntax colors | older diff palette |

Important: this is a **design-system and presentation** upgrade. The native app also
adds product features (Happy Cloud, Happy Agent, artifacts, surfaces, feed, tasks), but
those are not required to absorb the look.

## Compatibility with our fork

### What must be preserved

- daemon-first/local-first session creation, registrar, `sessionUid` alias rows;
- LAN/relay/server channel selection and failure semantics;
- project/worktree/host grouping, active-session group, machine presence;
- activity rail, canonical subagents, background tasks, goals, git status;
- profiles, environment variables, model/permission controls, queued sends/wake window;
- Tauri Mac shell, CLI packaging and the existing release path.

### Impact on CLI and protocol

The visual port needs **no protocol change**. Native `AGENTS.md` pins the session protocol
to what the current CLI/`happy-app` exchange and says `happy-wire` is frozen. User text is
byte-compatible with `sync.ts`; attachments are session-protocol `file` events; agent
output is `role: 'session'` envelopes. Our CLI/daemon can keep its own local-first and
channel work.

Only product features beyond the visual layer (Happy Cloud, Happy Agent, artifacts,
surfaces, feed) would require new server endpoints and CLI/daemon work. They are out of
scope for the style port.

### What cannot be reused

- Swift/UIKit/AppKit code: our app is React Native/Expo and Tauri on Mac.
- Native standard navigation headers: our session screen intentionally has a custom
  header and a full-height activity rail. Adopting the native header wholesale would
  regress that accepted layout.
- The native flat-list-only information model: it drops our grouping and status detail.
  We want the flat row's visual anatomy, not its loss of structure.

## Options considered

1. **Keep our React Native app and port the final RN visual layer** (recommended).
   The target style exists as TSX at `e46a907d2^`, works on web/iOS/Mac through one
   codebase, and does not touch our daemon, channels, projects or release path. The
   native app itself is evidence that this style survives a high-quality native port.
2. **Adopt the native upstream app and port our features into Swift/Kotlin.**
   Rejected: it means reimplementing local-first creation, LAN/relay channels, project
   grouping, activity rail and our Mac shell in two native codebases, while the shared
   protocol does not require it. The UI gain does not justify losing one cross-platform
   code path.
3. **Keep the current UI and only borrow a few tokens/icons.**
   Too little: the visible difference is structural (flat rows, glass chrome, message
   rhythm), not a colour tweak.

## Recommended port strategy

Port the **final RN visual layer** into our app in slices, never the native code and
never the upstream sync/client. Keep our data and channel layers underneath. Each slice
is a real page, verified in the isolated dev loop.

### Phase 0 — foundations (no visible page yet)

- Add the `glass` tokens to `sources/theme.ts` (light/dark), and the new diff palette only
  where the diff renderer can consume it.
- Add a small `GlassSurface` wrapper using the existing `expo-blur`/`expo-glass-effect`
  dependencies, with an opaque fallback on web/Mac.
- Keep current spacing/radii; do not import the native layout arithmetic.
- Verify: typecheck, existing web/iOS dev-loop tests still pass; no visual diff expected.

### Phase 1 — first page: Home / Terminals list (recommended)

Why this page first:

- it is the app's front door and the clearest expression of the new style;
- it is self-contained: no chat reducer, composer, or channel logic changes;
- our grouping advantage can be kept while the row anatomy changes;
- it exercises the new theme, typography, icons, status dots, git counts, and hairlines
  in one page.

Plan:

1. Port `FlatSessionRow` as a view component with explicit props (title, project,
   workspace, timestamp, status, git counts, draft) mapped from our `Session` and
   `SessionListViewItem`. Do not copy the final `SessionRowData` model.
2. Use flat row anatomy inside our existing project/worktree/host sections. Keep the
   section headers and active-sessions group; replace the rounded card body with the
   flat row, 60 avatar, 17 semibold title, 13 timestamp, 15 project, 13 workspace,
   13 branch glyph, 11 line counts, hairline divider.
3. Add a dev fixture page with several row states (thinking, unread, blocked, draft,
   git changes, worktree, offline machine) so layout is reviewable without live traffic.
4. Verify on web at phone/tablet widths and on the iOS simulator; compare with the
   upstream flat-row frame spec. Keep our grouping and machine presence visible.

Out of scope for this phase: home dock/composer redesign, chat bubbles, glass header.

### Phase 2 — session screen surface

- Adopt message typography and spacing, user bubble palette (including border), pending
  status line, agent/tool rhythm, copy affordance.
- Keep our custom header, avatar/model subtitle, activity rail and its drawer; style the
  controls with the glass tokens instead of adopting the native standard header.
- Keep our tool renderers; only apply the new spacing/typography/diff palette.

### Phase 3 — composer and home dock

- Adopt the glass composer/dock visuals and collapsed/focused geometry.
- Keep our profile, model/permission, attachment, activity-badge and queue behaviour.
- Verify keyboard, safe-area, iOS drawer, and send path on both lanes.

### Phase 4 — remaining screens and Mac

- Settings, new session, session info, file/diff views: adopt the final RN components
  where they do not conflict with our features.
- Mac/Tauri: apply the same theme and layout primitives; do not port AppKit.
- Only then consider optional product features from upstream.

## Verification discipline

Every phase uses `.claude/skills/dev-loop/SKILL.md`:

- typecheck from `packages/happy-app`;
- web Playwright layout assertions (bounding boxes, ordering) and screenshots;
- iOS Maestro flow with `stopApp` and testIDs when the path is native;
- artifacts under `.dev-loop/artifacts/`;
- no claim of native verification without a simulator run.

For Phase 1 specifically:

- add a web test asserting row order, 60 avatar, 17/15/13 text metrics where stable, and
  that project/host group headers still appear;
- add an iOS screenshot flow for the populated fixture;
- keep the existing rail/test-page checks green.

## Risks and open decisions

- **Glass on web/Tauri**: native blur is iOS-only; web/Mac need an opaque fallback. Decide
  whether Mac should read as glass or as the neutral graphite surface.
- **Header conflict**: the native app uses standard nav headers; we keep our custom
  header/rail. Absorb materials and typography, not the chrome structure.
- **Information density**: flat rows are cleaner but drop our status line and grouping
  cues. The Phase 1 design must put machine/channel/status information somewhere visible
  without recreating the card clutter.
- **Theme scope**: global `glass`/dark-surface changes can affect every screen; land them
  behind the page-level port and verify screenshots, not just typecheck.
- **Upstream drift**: current `main` is native and may keep moving. The port source is the
  final RN tree at `e46a907d2^`; treat later native changes as design references, not code
  to merge.
