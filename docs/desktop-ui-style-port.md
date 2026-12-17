# Desktop UI style port into the RN app

Status: Slices 1–9 executed. The current assessment, remaining plan and deferred
Project/Workspace work live in `docs/upstream-port-assessment.md`. No protocol,
daemon or server changes.
Source: `apps/happy-desktop` (upstream `slopus/happy-desktop` `e00522d6`)
and the native client `packages/happy-ios` (upstream `slopus/happy`).

The desktop app is React DOM/Electron, not React Native. Only its visual
language is absorbed here; RN remains the client for iOS, Android and web.

## Principles

- Desktop and the sidebar: edge-to-edge rows and quiet dividers instead of
  floating rounded cards.
- The phone home follows the native client's inset cards: 16px side inset,
  26px corners, 24px between cards, a 40px avatar and a 17/22 title.
- One strong line per row: phone cards 17/22, desktop sidebar 13/18;
  secondary text 11–15, metadata 11–13.
- A state line only when there is a state worth naming. A healthy, resting
  session says so through its avatar and title, not an `online` line.
- Chat time dividers are plain secondary text, not filled pills. Session list
  rows carry no per-row time; the desktop list has no such column.
- Keep our information architecture: project/machine grouping, activity rail,
  channel status, drafts and permissions remain.

## Slice 1 — Home and session list

Changed:

- In the desktop sidebar, `SessionsList`, `ActiveSessionsGroup` and
  `ActiveSessionsGroupCompact` draw 32px rows, 22px marks, 13px labels and
  inset transparent rows. There is no hairline; section labels are 11px mono
  uppercase.
- On the phone's portrait home the native client's card list is used instead:
  rows sit in white inset cards (16px side, 26px corners, 24px between cards)
  on the grouped page. The card row uses a 40px avatar and a 17/22 title; the
  project heading is 13/600 with 7px under it. Dividers start at the text
  column.
- The draft mark stays on the avatar corner; an inactive `online` status line
  is removed. Thinking/permission/restart/offline still occupy a status line.
- Date and project section labels are 11–13px with tighter tracking.

Screenshots:

- `.dev-loop/artifacts/home-flat.png` (web sidebar)
- `.dev-loop/artifacts/ios-home.png` (iOS phone, cards)

## Slice 2 — Chat surface

Changed:

- `MessageView`: the message column fills its pane; there is no second
  `layout.maxWidth` cap. User bubbles hug their text up to the full column,
  use 12px horizontal / 4px vertical padding and a 12px radius (the native
  client's `UserMessageLayout`). The temporary green "acked" bubble is gone.
- Agent text keeps the native client's 16px side / 10px bottom margins, sets
  the body at Figtree 16/24, and carries a small copy glyph under the words.
- `ChatList`: time dividers are 11px secondary text with no fill, radius or
  inline padding; spacing is 12px above and below.
- Presentation only: `applyMessages`, message identity, ordering and the
  server/LAN merge path are untouched. The native client's work-group stream
  is not adopted; our per-message model stays the source.

Screenshots:

- `.dev-loop/artifacts/chat-flat.png` (web)
- `.dev-loop/artifacts/ios-chat.png` (iOS phone)

## Slice 3 — Item groups and Settings

Changed:

- `ItemGroup`: removed card margins, radius, shadow and elevation; groups are
  flat bands in the content column. Section headings are 11px uppercase with
  the same tracking as the home section labels; footers are 12px.
- `Item`: title 16/21, subtitle 13/18, detail 15, icon box 28; the divider is
  a real hairline on every platform instead of disappearing outside iOS.
- The Settings hero card stays as the one deliberate card on the page; all
  actionable groups below it are flat rows with hairlines.

Screenshots:

- `.dev-loop/artifacts/settings-flat.png` (web)
- `.dev-loop/artifacts/ios-settings.png` (iOS phone)

## Slice 4 — Composer focus frame

Changed:

- `MultiTextInput` (native and web) reports focus/blur through an optional
  `onFocusChange`.
- `AgentInput` keeps the desktop composer's transparent 1px frame in the box
  model and paints it with `divider` only while the field is focused. Padding
  is reduced by the border's 1px so the resting geometry does not move.
- The panel carries `testID="composer-panel"` for the web assertion.

Screenshots:

- `.dev-loop/artifacts/chat-flat.png` (web, focused)
- `.dev-loop/artifacts/ios-composer-focused.png` (iOS phone, keyboard up)

## Slice 5 — Model and effort in the composer

Changed:

- The model name no longer sits in the meta row above the composer.
- One composer selector shows the session's active profile (only when one is
  selected), its model, and its effort (only when the effort is not the
  implicit `Auto`). It opens a two-level menu, as desktop's
  `ComposerModelControl` does:
  the first level has **Profile**, **Model**, and, only for a model with
  efforts, **Effort**; each row opens its own list. Permission is not in any
  level.
- Profile stays reachable with no profiles configured: **None** and **Manage
  profiles…** are always rows in its list.
- Default (CLI settings) and Adaptive Usage have no effort, so on those models
  the menu shows Profile and Model only and the selector reads just `Default`.
  Selecting a concrete Claude model adds the Effort row; `Auto` stays out of
  the selector until another effort is chosen. A `No Profile` session also
  omits the profile from the bottom label.
- On iOS the menu is the official app's anchored picker: a translucent panel
  over the chat, its trailing edge on the selector and its lines starting just
  above it. It is not a sheet or a system modal menu; there is no dimmed
  backdrop, and the keyboard stays in place. The shape follows the native
  client's `PickerPanel` (24px corners, 44px rows, 17px labels, a check column
  on leaf lists) using `expo-blur`'s ultra-thin material.
- The first level is a short list of **Profile**, **Model**, and, for a model
  with efforts, **Effort**, each with a chevron. The bottom label already names
  the current values, so the menu does not repeat them. A leaf list replaces
  the panel in place with check-marked rows. Tapping outside a leaf returns to
  the first level; tapping outside the first level closes it.
- Other platforms keep the in-card menu with the same rows and check marks;
  only the translucent material is iOS-specific.
- Lists use a check mark on the selected row, no radio circles or descriptions.
- `testID="composer-model-selector"`, `model-menu-profile`, `model-menu-model`,
  `model-menu-effort` and the option ids anchor the web assertions.

Screenshots:

- `.dev-loop/artifacts/composer-model-menu.png` (web, Default: Profile + Model)
- `.dev-loop/artifacts/composer-model-menu-opus.png` (web, Opus: Profile + Model + Effort)
- `.dev-loop/artifacts/composer-model-list.png` (web, model list)
- `.dev-loop/artifacts/ios-model-menu.png` (iOS, anchored first level)
- `.dev-loop/artifacts/ios-model-menu-opus.png` (iOS, Profile + Model + Effort)
- `.dev-loop/artifacts/ios-model-submenu.png` (iOS, anchored model list)
- `.dev-loop/artifacts/ios-effort-submenu.png` (iOS, anchored effort list)
- `.dev-loop/artifacts/ios-profile-submenu.png` (iOS, anchored profile list)
- `.dev-loop/artifacts/ios-composer-focused.png` (iOS phone, keyboard up)

## Slice 6 — Composer density and working-tree activity

The upstream iOS composer's action row is `[+] [permission · model · effort] [send]`.
It has no per-session git button. Our row carried one, and an active profile's
name, so the row ran out of room.

Changed:

- Removed the per-session `GitStatusButton` from the composer entirely.
- Added a **Changes** section at the top of the activity rail: branch name,
  `+added / -removed`, and a chevron that opens the file viewer. It participates
  in the rail's empty state, so a clean tree still reads as "No active work".
- Profile left the composer's button row entirely: the model menu's **Profile**
  row and Session info both own it, and the selector names the active profile
  on the bottom only when a profile is selected.
- The rail fixture now includes a working tree so Changes is exercised in the
  web and native passes.

Screenshots:

- `.dev-loop/artifacts/activity-rail-fixture.png` (web)
- `.dev-loop/artifacts/ios-activity-rail.png` (iOS phone)
- `.dev-loop/artifacts/ios-composer-focused.png` (iOS phone, composer)

## Slice 7 — Session settings, composer menus, stop turn

Session-level choices moved out of the composer; the composer keeps only what
belongs to writing the next message.

Changed:

- Session info now has one **SESSION SETTINGS** group with **Profile**
  (`No Profile`), **Permission Mode** (`Default`) and **Sandbox Isolation**
  (`Off`) rows, each opening its own picker. They write through the session
  store; profile also updates the last-used profile.
- The composer's attach control is a single `+`. It opens the same anchored
  translucent menu with **Photos** and **Files**, over the composer rather than
  in a system sheet. `useFilePicker` reads a generic file to base64; non-image
  attachments render as a document tile instead of a broken image.
- The separate abort button is gone. The primary circle is **Stop** while a
  turn runs and the draft is empty; with text it is Send, so the same circle
  steers a running turn. An idle session shows Send/voice, not Stop.
- Stop uses the new iOS treatment: a neutral `surfaceHighest` circle with a
  rounded-square glyph, not the send circle's black fill.
- **Stop requires a 500ms long press**; a short tap does nothing. The
  accessibility label reads "Hold to stop".
- `showAbortButton` is now true only for the thinking state, not every online
  session. A thinking flag with no message or turn update for 30 minutes is
  treated as idle, so a lost turn-end cannot leave Stop on forever.

Screenshots:

- `.dev-loop/artifacts/session-info.png` (web, Session settings group)
- `.dev-loop/artifacts/composer-model-menu.png` (web, model menu first level)
- `.dev-loop/artifacts/composer-model-menu-opus.png` (web, Profile + Model + Effort)
- `.dev-loop/artifacts/composer-model-list.png` (web, model list)
- `.dev-loop/artifacts/composer-stop-rest.png` (web, `dev/composer-stop` fixture)
- `.dev-loop/artifacts/ios-model-menu.png` (iOS, anchored glass menu)
- `.dev-loop/artifacts/ios-model-submenu.png` (iOS, anchored model list)
- `.dev-loop/artifacts/ios-effort-submenu.png` (iOS, anchored effort list)
- `.dev-loop/artifacts/ios-profile-submenu.png` (iOS, anchored profile list)
- `.dev-loop/artifacts/ios-attach-menu.png` (iOS, anchored attach menu)
- `.dev-loop/artifacts/ios-composer-focused.png` (iOS phone, one selector)

## Slice 8 — Phone home chrome and the landscape split

Changed:

- The iOS phone home no longer draws the bottom `TabBar`. Its chrome follows
  the native client: a floating account pill at the left, one pill with the
  inbox and settings at the right, and a round compose button floating over
  the list. Inbox and settings are stack screens reached from that pill.
- The account pill uses the account's profile name and picture; the inbox
  carries the friend-request badge and the unread dot that the tab used to
  carry.
- `useHasSidebar` now includes an iOS phone on its side with at least 640pt of
  width. The existing permanent drawer becomes the desktop layout: the session
  sidebar on the left, the selected conversation, and the activity rail as the
  inspector column on the right. The portrait home chrome is not drawn in this
  split.
- `useActivityRailVisible` gives a landscape phone with a navigation sidebar
  the right column at 820pt and above; below that the split stays two-pane and
  the rail remains a drawer. The rail is still toggled from the chat header.
- The landscape sidebar is the Desktop sidebar's shape, not the phone tab
  bar's: the account/workspace name and link at the top, one compose icon,
  then the flat session rows. The old top-right icon cluster and the separate
  New chat/Inbox rows are gone; the inbox entry is removed, compose is a
  single header icon, and the account title at the top opens settings. There
  is no second account row at the foot.
- The sidebar uses Desktop's type: 15/800 account name, 11/500 status,
  11px mono uppercase section labels, 13px Figtree rows, 32px row height and
  a 22px session mark.
- The UI face is Figtree throughout, as Desktop's `--happy-font-ui`; the mono
  face stays IBM Plex Mono.
- The sidebar uses Desktop's quiet palette: header `#666`, row text and
  section labels `#49454F`, selected row `#EAEAEA`, on the grouped
  `#F5F5F5` ground (dark: `#8E8E93`, `#CAC4D0`, `#2C2C2E`, `#1E1E1E`). The
  conversation beside it stays white.
- The account mark is the Mac icon asset (`icon-mac.png`), not a generated
  avatar; the black `icon.png` stays the store icon. The status row is the
  channel glyphs alone; the `connected` word is gone.
- Both columns are resizable by dragging their divider: the navigation
  sidebar clamps to 250–360pt and the activity rail to 200–360pt. The chosen
  sidebar width lives in `SidebarContext`; the rail width lives in the session
  screen. The rail keeps its own single left hairline; the drag target is an
  invisible lane, so there is no second line. With a sidebar present the
  conversation fills its pane instead of centring at `layout.maxWidth`.
- The sidebar respects the landscape safe areas on both edges. Its list keeps
  the flat desktop rows on the sidebar's surface; the phone's portrait cards
  are not used there.
- The conversation keeps its `ChatHeaderView` in this split instead of the old
  landscape-phone treatment (hidden header plus a floating back circle). The
  header's left control is the sidebar toggle, as on iPad and desktop.
- `SessionsList` and `ActiveSessionsGroup` choose the carded or flat treatment
  from `useHasSidebar`, so the same data has one visual language per layout.

Screenshots:

- `.dev-loop/artifacts/ios-home.png` (portrait, pills and cards)
- `.dev-loop/artifacts/ios-home-landscape.png` (sidebar + main)
- `.dev-loop/artifacts/ios-home-landscape-session.png` (sidebar + chat + activity rail)

## Slice 9 — Tool rows, turn lines, copy menu

Changed:

- `ToolView` draws every reporting tool as one flat activity row, as Desktop's
  transcript and the native client's compact form do: a 20px glyph box, a
  15/20 secondary label, the running clock, and the status glyph, on a
  transparent 28px row with 2px above and below. Read, Edit, Write, Bash,
  Task and MCP calls now share the shell row's rhythm. The request form, an
  attachment, and a pending approval keep their own surfaces because the
  reader is deciding, not scanning. A card's header keeps 14/20 medium type,
  13/18 description and a 24px glyph box.
- A run of consecutive tool calls from the **running** turn clips to its
  newest calls behind one `N earlier calls` / `Show less` control. History
  runs keep their full height: clipping them collapsed the loaded page while
  the reader was scrolled up, leaving blank space and stalling paging. It
  never nests a vertical scroll inside the conversation. A single call is
  just its row.
- `ChatList` closes every settled turn where that turn ended, not only the
  newest one. The line carries its duration and nothing else; copying is the
  assistant message's own action, so the closing line does not grow a second
  copy control.
- Every turn opens with Desktop's identity line: the harness mark (Claude,
  Codex, Cursor, Gemini; a generic terminal glyph otherwise), its name in
  14/20 semibold, and — after it, separated by a dot — **Hide traces** /
  **View traces** and the turn's clock in 11/16 mono. Desktop reveals that
  meta on hover; a phone keeps it visible. The trace toggle lives here, at the
  turn's start, and settled turns hide their tool rows by default; showing
  them is the per-conversation exception.
- Turn boundaries are every prompt except one sent with `meta.steering`
  **while the turn was still open**. A durable turn-end before that prompt
  means the flag was stale, and the prompt opens a normal turn; only a marked
  prompt with no boundary before it steers. The send path marks a steer while
  the session is thinking, and the steered turn
  keeps one summary reading **Steered after …** with the steer's bubble inside
  it. The reducer keeps each `turn-end` as a hidden `ready` row for duration
  and settlement, but a missing marker never folds later prompts into an
  earlier turn — that made normal turns lose their closing lines.
- Liveness is the session's thinking flag **or** running background tasks /
  subagents. The newest turn closes only when its newest row is a turn-end, or
  after a short quiet window when no marker exists; a Codex task-end followed
  by tool content stays live because it is not the newest row. A `running` tool
  left behind by a missed end settles after a longer stale window. Delegated
  work keeps the live line until it settles. If the prompt is older than the
  loaded window, the closing line reads **Completed** without an invented
  duration.
- A running turn takes the same slot with `LiveTurnSummary`: a loader, the
  turn's clock, and Thinking / Calling tools / Working as the newest activity
  changes. It is derived from the newest prompt and the messages that answered
  it, so the reducer, ordering and merge path are untouched.
- The turn's liveness comes from `session.thinking` (freshness-guarded) rather
  than the visible status state: a permission request or an apply wins the
  status row but is not the end of the turn, and the old derivation showed
  **Completed** while the agent was still working.
- With the live/completed line carrying the time context, the centred time
  dividers between turns are removed. Message times remain on the user bubble
  and on hover in the Tauri build.
- The composer keeps its channel glyph and **online** state during a turn; the
  blue activity text it used to repeat is replaced by the transcript's live
  line. Being reachable is still shown.
- The user's own bubble follows the native client's Telegram-style foot: the
  time and delivery mark live inside the bubble after the words. The mark is a
  clock while sending, one check once the machine has the message, two checks
  once the agent took it, and a red retry mark when refused. Restored history
  shows the two-check settled state.
- Long-pressing a user or assistant block opens the native client's
  `ChatCopyMenu`: a 132×44 Copy card at the finger over a tap-anywhere
  backdrop, with a light haptic. It is a `Modal`, not a sheet or the system
  edit menu; the block's markdown is not separately selectable in the chat so
  the two menus never fight.

Screenshots:

- `.dev-loop/artifacts/tool-views.png` (web, flat tool rows)
- `.dev-loop/artifacts/chat-turns.png` (web, two historical summaries)
- `.dev-loop/artifacts/chat-turns-traces.png` (web, traces hidden)
- `.dev-loop/artifacts/chat-turns-live.png` (web, live line)
- `.dev-loop/artifacts/copy-menu-user.png` (web, user Copy card)
- `.dev-loop/artifacts/copy-menu-agent-demo.png` (web, assistant Copy card)
- `.maestro/message-copy.yml` (iOS, both blocks)
- `.maestro/chat-surface.yml` (iOS, user Copy card)
- `.dev-loop/artifacts/ios-chat-turns.png` (iOS, identity line, hidden traces, Steered)
- `.dev-loop/artifacts/ios-copy-menu-user.png` / `ios-copy-menu-agent.png` (iOS, Copy card)

## Verification

```bash
cd packages/happy-app && yarn typecheck
cd packages/happy-app && HAPPY_DEV_LOOP_ACCOUNT=../../.dev-loop/account.json \
  HAPPY_DEV_LOOP_ARTIFACTS=../../.dev-loop/artifacts yarn test:e2e:dev-loop
```

Web assertions added to `e2e/dev-loop/smoke.test.ts` (fifteen tests) cover the
flat list row geometry, the chat bubble/time-divider styling, the composer's
focus frame, the single model selector and its two-level menu (including
effort appearing only for a model that supports it and the `No Profile` leaf),
the Stop control's neutral circle / rounded square and its long-press guard,
session info's Session settings group (profile, permission and sandbox), the
activity rail's Changes section and a flat settings group.
The `dev/chat-turns` fixture drives the per-turn summaries, the trace toggle, the clipped tool
run with its expander, the default-hidden traces, the stuck-running-tool ending and a turn whose prompt is outside the
loaded window, a stale steering flag that must not mark a successful turn as Steered, and a Codex
task-end followed by tool content that must not close the user turn. The `dev/composer-stop` fixture drives that Stop assertion. The iOS flows
`.maestro/restore-dev-account.yml`, `.maestro/chat-surface.yml` and
`.maestro/settings-surface.yml` pass on the dedicated simulator; the chat flow
also opens the anchored glass attach menu plus the model, effort and profile
lists, and selects model/effort items to prove the menu callbacks are wired.
`.maestro/chat-turns.yml` opens the same fixture on the simulator, folds a
turn's traces and captures both states; `.maestro/message-copy.yml` long-presses
a user and an assistant block and captures the Copy card. `.maestro/home-layout.yml`
captures the portrait pills/cards, the landscape split and a chat in that split;
it runs last with the device left in portrait.
Navigation from the header pill was checked separately: `home-inbox` opens the
inbox and `home-settings` opens settings, both with their own back navigation.

## Deferred

- Header/chrome materials: the current stretched header and centered column
  were an accepted layout; do not change structure without a separate review.
- Icon audit: RN already uses the same Ionicons/Octicons language; only the
  curated set should be reviewed.
- Attach surface: this pass uses a compact anchored Photos/Files menu. The
  official client's Telegram-style full attachment panel (gallery, camera,
  selection count, caption) is a larger port and is not included.
