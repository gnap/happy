# Desktop UI style port into the RN app

Status: Phase 1 in progress. No protocol, daemon or data-model changes.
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

- `MessageView`: user bubbles cap at 76% of the transcript column, use 12px
  horizontal / 10px vertical padding and a 10px radius (the desktop bubble
  geometry).
- `ChatList`: time dividers are 11px secondary text with no fill, radius or
  inline padding; spacing is 12px above and below.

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

## Verification

```bash
cd packages/happy-app && yarn typecheck
cd packages/happy-app && HAPPY_DEV_LOOP_ACCOUNT=../../.dev-loop/account.json \
  HAPPY_DEV_LOOP_ARTIFACTS=../../.dev-loop/artifacts yarn test:e2e:dev-loop
```

Web assertions added to `e2e/dev-loop/smoke.test.ts` (nine tests) cover the
flat list row geometry, the chat bubble/time-divider styling, the composer's
focus frame, the single model selector and its two-level menu (including
effort appearing only for a model that supports it and the `No Profile` leaf),
the Stop control's neutral circle / rounded square and its long-press guard,
session info's Session settings group (profile, permission and sandbox), the
activity rail's Changes section and a flat settings group.
The `dev/composer-stop` fixture drives that Stop assertion. The iOS flows
`.maestro/restore-dev-account.yml`, `.maestro/chat-surface.yml` and
`.maestro/settings-surface.yml` pass on the dedicated simulator; the chat flow
also opens the anchored glass attach menu plus the model, effort and profile
lists, and selects model/effort items to prove the menu callbacks are wired.
`.maestro/home-layout.yml` captures the portrait pills/cards, the landscape
split and a chat in that split; it runs last with the device left in portrait.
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
