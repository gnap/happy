# Batch A — remaining page surfaces

Status: complete, 2026-12-07. A0: composer effort presentation, archived-session
treatment and project/flat filter are in; A1 new session re-ported; A2 profile
head/tiles, section order, compact Usage group and the native clear bar with
its overflow entry are in; A3 file viewer complete; A4 diff frame and the real
tool-row flow in. Each completed step has a web-dev-loop assertion and/or a
Maestro flow. Follows the rule in `docs/upstream-port-assessment.md`: a batch
is reviewed, refined into small steps, then verified in the dev loop.

Sources of truth for visual/interaction comparison:

- **one design language**, shared by the new iOS client and Desktop: Figtree,
  the glass/pill/material vocabulary, the same spacing and hierarchy. Our App
  has one RN line and adopts it.
- the **current App Store native iOS app** for phone paths, and Desktop
  (`apps/happy-desktop`) for the wide/web split. They are the same language,
  applied at different widths.
- our current App (`packages/happy-app`).

The native source contains screens in two **states**, not two designs:
screens already migrated to the unified design, and pre-migration screens
that still use old tokens (`TextStyles`/IBM Plex, system chrome). The
`Legacy*` prefix names the relay/account code path, not a design family; the
App Store new-session screen is a `Legacy*` code path with the new design
inside it. Do not port a pre-migration screen as the target.

**Read [`native-ios-reference-map.md`](../native-ios-reference-map.md)
before porting a surface.** It names the exact official file/screenshot for
each screen and the look-alike files that already caused wrong ports
(`HomeDockFocusViewController` for the new-session composer,
`NewSessionViewController`/`NewSessionScreenLayout` for the same, and
pre-migration `Legacy*` screens treated as a design target).

The visual reference and measured geometry remain in
`docs/upstream-visual-reference.md`. Project/Workspace/Worktree grouping stays
deferred; this batch does not add it to any page.

## A0 — reference audit and phone corrections

The 2026-12-06 audit found that the new-session screen was drawn from the
wrong native screen (now corrected), and that the phone home/list/chat were
compared against pre-migration native screens instead of the unified new iOS
+ Desktop language. The remaining corrections are reviewed here before A2–A4
continue.

Findings and work:

1. **One type direction.** Figtree is the unified UI face; the port already
   uses it. Do not reintroduce IBM Plex/system chrome as a second design line.
   Audit shared components (`SessionsList`, `ActiveSessionsGroup`,
   `AgentInput`, headers) for old-token remnants and for desktop-only choices
   leaking into the phone surface.
2. **Phone home.** Use the **current App Store home** as the visual reference:
   the new-design action set (filter, voice, settings), the update banner and
   the archived-session treatment. Remove the project path header and diff
   stats from the home unless they become a deliberate feature; the official
   home does not show them. The pre-migration `LegacyHomeViewController` build
   is useful for the feature inventory, not as the visual target.
3. **Session rows.** Use the new-design row content: title, subtitle
   (project), timestamp and the row's own activity, in Figtree. No extra
   path/last-active line and no project header unless the official row has it.
4. **Chat header.** Adopted the new-design glass capsule on phone: circular
   back, centred title + online status, the session's actual harness model to
   the left of the inspector toggle. The toggle and the right-edge swipe both
   open the inspector; the wide header keeps its rail toggle. The official
   compose/edit circle is not ported because new session has its own dedicated
   surface. Recorded in the reference map.
5. **Chat composer.** Aligned with the new-design composer: `+`, placeholder,
   `Default · Medium`, send. Claude's effort scale belongs to the harness, not
   to one model, so Default offers it too; choosing Medium makes the single
   selector read `Default · Medium`. Covered by the web composer test and
   `.maestro/composer-effort.yml`.
6. **Session info (A2) and file/diff (A3/A4) references.** Use the native
   `SessionInfoViewController` for phone session info (profile head + tiles +
   Settings cards), not Desktop's compact details. Use
   `WorkspaceFileViewController`/`DiffFileView` for phone files/diffs; Desktop
   remains the wide reference.

Implemented 2026-12-07:

- **archived sessions** leave the live date groups and wait behind a
  `Show archived` / `Hide archived` divider at the end of the list, grouped by
  day and faded, sourced from the CLI's `metadata.lifecycleState === 'archived'`
  (the same field the native client reads). The store carries the archived rows
  after the divider; the list reveals them by render, so the toggle needs no
  fetch. Covered by the web `home-archive` test and `.maestro/archive-toggle.yml`
  against the seeded `happy-dev-archived` session.
- the phone home already suppresses the project path header/project groups and
  does not render diff stats; the update banner rides the list header.

- the home **filter** sits beside settings and chooses **project grouping** or
  a **flat list**. Project grouping is the default: project headers and their
  machine lines render on the phone, and collapse/expand as before. Flat keeps
  the same rows and folds those lines away. The choice is the synced
  `sessionListGrouping` setting (the same key the native client uses), also
  reachable from Settings → Appearance. Covered by the web grouping test and
  `.maestro/home-filter.yml` against the seeded `happy-dev-project` session.

A0 is complete. Deliberate difference: the native home's **voice/call** entry is
not ported. Voice in our App is session-scoped (the composer's voice action),
and the product does not want a home-level call entry.

Acceptance: each corrected surface has the official source file named and a
native screenshot with the isolated account; web geometry and an iOS flow
cover the changed layout; the report states which surfaces were re-ported and
which deliberate differences remain.

## Decisions that apply to every page

1. Keep the session-first model. A page may show a path or a branch, but it
   does not introduce a project/checkout entity.
2. Keep our data capabilities (channel facts, sandbox isolation, profiles,
   daemon restart, local-first ids, file/diff loading) even where the official
   client has no equivalent.
3. Absorb layout, hierarchy, spacing, empty/disabled states and gesture
   behavior; adapt actions that depend on our capabilities; record anything
   deliberately different in the assessment.
4. Every page gets a testID for its primary surface and a dev fixture when the
   real state is hard to reach. Web geometry assertions and an iOS flow are
   part of acceptance, not a follow-up.
5. No page joins Batch C's token work by inventing local colors: if a token is
   missing, it is named in the Batch C list and referenced from here.

## A1 — New session

Current: `sources/app/(app)/new/index.tsx`, `components/NewSessionWizard.tsx`.
It selects a machine, a directory, worktree creation, agent, initial prompt,
profile/model/effort and sandbox/permission mode, then spawns or resumes.

Official: the App Store client's new session is the empty-conversation
compose (`LegacyComposeStart` + `NewWorkPanel` + `SessionComposerView`): a
white full surface with a back chevron, the session note, the machine /
project / harness capsule rows in a centred 256-wide block, and the chat
composer at the foot. It is not the home dock focus
(`HomeDockFocusViewController`) and not a page with a navigation bar.

Decision: keep our session-first target (machine + directory + optional
worktree). Absorb the compose screen's centred block and composer; do not add
Project.

Implemented 2026-12-06:

- **the screen is the App Store client's empty-conversation compose**
  (`LegacyComposeStart` + `NewWorkPanel` in `.session` mode +
  `SessionComposerView`), not the home dock's `HomeDockFocusViewController`.
  It is a full-surface modal with a back chevron, a white surface, and the
  chat composer at the foot;
- the target block is centred between the bar and the composer, at most 256
  wide; the note above it is the client's session note;
- each row is the client's capsule: 44 tall, 22 radius, the input fill, a
  16pt glyph, the row's name (`Machine`, `Project`, `Worktree`, `Harness`)
  in the secondary colour and the value in the primary one;
- the machine's online/offline chip is the 18pt capsule overhanging the
  row's top-right edge;
- the worktree row stays optional (`No worktree` / `Worktree`) and is no
  longer hidden behind the experiments flag;
- the harness row opens all available agents by name; the composer asks
  that harness ("Ask Claude Code", "Ask Codex", …);
- pickers pushed from the screen are sheets on iOS, so they carry a visible
  close control (`new-session-picker-close`) instead of relying on the swipe;
- the old profile-first wizard keeps its page presentation when the flag is
  on.

Remaining differences from the App Store screen:

- the client's `Session | Task` segmented control is not shown because our
  App has no Task kind; the session note takes its place at the top of the
  block;
- the worktree row is our optional fourth row; the App Store client's
  session block shows Machine, Project and Harness;
- our composer keeps the permission chip (`Default`) and its gear; the
  client's compose card shows the gear and the image picker. Both are the
  same chat composer family, not a pixel-identical configuration;
- the desktop-session switch is no longer on this surface; the same option
  remains in session info's restart;
- the spawn keeps the current behaviour of closing the screen immediately;
  the client keeps it open and reports each start phase;
- the resting dock capsule on home is not ported; compose is still a
  floating icon.

Acceptance: `new-session-dialog` testID; web geometry for the 256-wide
block, 44pt capsules, status chip, and composer insets; iOS flow
`.maestro/new-session-dialog.yml` opens the screen, opens the machine
picker, closes it, and backs out; screenshots in `.dev-loop/artifacts/`.
No API or daemon changes.

## A2 — Session info / settings

Current: `sources/app/(app)/session/[id]/info.tsx` plus `SessionView` actions.
Contains connection/channel pinning, restart, archive/delete, cache rebuild,
usage, model/permission/sandbox/profile.

Official: on a phone, the native `SessionInfoViewController`
(`Screens/SessionInfoScreen.swift`): the agent profile's head
(`ProfileHeaderView`), model/start tiles, then Settings cards
(`ProfileSections`) for permission, quick actions, ids/state, metadata, agent
state and activity. Desktop's compact Session / Activity / Usage sections are
the wide/web reference, not the phone one.

Decision: keep our capabilities and modal pickers on phone; on wide layouts
render the same values as inline rows instead of alerts. Keep archive/delete at
the end.

Implemented 2026-12-06:

- the page opens with the unified profile head: 88pt avatar, 28pt name,
  17pt subtitle naming the harness and status;
- the model and created tiles sit under it in the native two-up rhythm
  (80pt, radius 22, 24pt values);
- the old header card, status dot and last-seen line are gone.

Implemented follow-ups:

- the sections now run permission/settings → quick actions → ids/state →
  metadata → agent state → activity, then machine status and connection, with
  the destructive archive/delete group last;
- channel facts moved out of the middle of user settings into that final
  Connection group;
- archive/delete share one group and the same confirmation copy.

Implemented 2026-12-07:

- a compact **Usage** group shows the latest context usage and total tokens
  when the session has usage data; the full usage chart stays in Settings →
  Usage rather than on the phone page.
- the page header is now the native screen's bar: clear over the page, with the
  list running under it and iOS 26's soft scroll edge as the shade (the same
  `HeaderBar.appearance` + `HeaderBar.edge` arrangement). Older iOS keeps a
  real system material (`headerBlurEffect: systemMaterial`) because it has no
  scroll edge; the wide layout keeps its flat header. The bar's overflow entry
  carries the recovery actions the native screen keeps there — rebuild the
  message cache, copy metadata, copy the session id — so they stay reachable
  without scrolling the list. Covered by the web `session-info-actions` check
  and `.maestro/session-info-header.yml`.

Acceptance: `session-info` testID; wide screenshot with all sections in order;
iOS flow opens info, changes permission/model, copies the session id, and backs
out; archive/delete confirmations unchanged. The header flow also opens the
bar's overflow, dismisses it and screenshots both states.

## A3 — File viewer

Current: `sources/app/(app)/session/[id]/file.tsx`, `files.tsx`,
`SimpleSyntaxHighlighter`, PDF/HTML/image/binary handling, file/diff toggle,
download and expand.

Official: on a phone, the native `WorkspaceFileViewController`
(`Agents/WorkspaceFileViewController`) and its file header; on wide/web, the
Desktop viewer. Both carry path, line count, line numbers, a wrap toggle,
syntax highlighting and a diff/file switch. Use the phone reference for the
phone layout.

Decision: absorb the header, line numbers and wrap toggle; keep our richer
binary/PDF/HTML handling and diff/file switch. Syntax highlighting stays our
simple highlighter; no new highlighting engine.

Implemented 2026-12-06:

- `FileTextViewer` draws a fixed line-number gutter beside the highlighter;
  wrap mode keeps the highlighter's own layout and the header still reports the
  line count;
- the file header carries the path, the line count and a wrap toggle; a file
  truncated at `MAX_HIGHLIGHT_CHARS` says so in the body and the count is the
  full file's;
- the diff renderer (`DiffText`, shared by the file screen and the inspector)
  has fixed old/new number columns computed from the hunk, and the file
  screen's diff mode uses the same wrap switch as its text mode;
- the dev fixtures `/dev/file-viewer` (2,000 lines) and the inspector fixture
  assert the gutter, the wrap toggle and the diff numbers in the web loop.

Remaining:

- the header now carries the file's change state (`M`/`A`/`D`/`R`), read from
  the patch's extended headers and shared with the inspector's diff frame; the
  inspector's selected row and the diff header use the same letters/colours;
- iOS Maestro opens the file-viewer fixture, toggles wrap and captures the
  native screenshot; the flow cannot assert the gutter itself because the
  2,000-line Text is not exposed in the accessibility tree, so the screenshot
  is the visual record;
- the full Files page now marks the row the viewer was opened from (or the
  most recent file for that session), using the same `surfaceHighest` fill
  as the inspector's selected file row (`Item` gained the shared selected
  style);
- the inspector Files pane is now the Desktop-style file browser: an
  All files / Changes scope, a search field, a directory tree with real depth
  (root folders open, nested folders disclosed), file type icons, git status
  letters and line totals. Changes adds its flat/tree layout switch, count and
  +/− totals. It replaces both the old flat changed-file list and the separate
  entry that led to the old Files page. Rows have stable ids
  (`file-folder-…`, `file-entry-…`);
- the real route is covered on the dev daemon: a session's inspector Files →
  changed file → Diff → expand opens `/session/:id/file`; the flow asserts
  the viewport, line count, change state and wrap switch, then opens an
  untracked 20,000-line file and sees the truncation notice
  (`.maestro/real-file-route.yml`, dev workspace seeded with `demo.ts` and
  `large.txt`);
- a very large preview no longer draws a blank code area on iOS: the
  highlighter chunks the text at line boundaries (`splitCodeChunks`), so a
  200,000-character preview renders under the native Text limit instead of
  showing only its gutter. The line count also no longer counts a trailing
  newline as an extra line.

A3 is complete; the only fixture caveat is that the real-route flow needs the
dev daemon workspace seeded, not the server-only fixture.

Acceptance: `file-viewer` testID; fixture with a 2,000-line text file and a
diff; web asserts the gutter and wrap toggle geometry; iOS Maestro opens a file,
toggles wrap and returns; a very large file still opens without blocking.

## A4 — Diff detail

Current: `components/diff/DiffView.tsx`, `DiffText.tsx`, `ToolDiffView.tsx`.
Already has hunks, line numbers, add/remove rows, inline token backgrounds and
`wrapLines`.

Official: on a phone, the native diff renderer (`Diff/DiffFileView`,
`Diff/DiffFilesListView`, `DiffSectionViews`); on wide/web, Desktop's Pierre
tokens and line-number/hunk anatomy. Match the phone layout to the native diff
views, the desktop layout to Pierre.

Decision: keep the renderer; Batch C owns the official palette token values.
A4 only aligns the page frame (header, file stats, wrap toggle, expand/collapse)
and removes page-local colors that Batch C will replace.

Implemented 2026-12-06:

- `DiffText` and `DiffView` both draw fixed old/new number columns from the
  patch instead of padding a number into the line; the numbers are computed
  once (`annotateDiff.ts`) and cover added/removed/context rows and multiple
  hunks;
- the file screen and the inspector share `DiffText`'s gutter and the file
  screen's wrap switch now applies to diff mode;
- `DiffHeaderActions` is the one control row for both frames — change state,
  `+n −m`, wrap and expand — used by the file screen and the inspector;
  `DiffHeaderActions` keeps the inspector's compact pane layout and the file
  screen's full-screen expand pair;
- one metrics module (`diffMetrics.ts`) gives every renderer the same row
  height (20), code size (13) and number-column width (30); hunk bands use the
  same 32pt frame; the web loop asserts both row heights;
- `/dev/diff-view` is the fixture; the web loop asserts the fixed-width
  columns, row height, the state letter, the stats and the wrap control;
- Maestro opens the diff-view and inspector fixtures, asserts the gutter, the
  state letter and the stats, toggles wrap and captures native screenshots;
- the chat tool row carries `tool-call-<call id>` and the Edit full view carries
  `diff-detail`. The dev-loop layout fixture now seeds a settled Edit turn, so
  the web suite opens the trace row and the tool row and lands in the full diff,
  and the iOS flow (`.maestro/diff-tool-row.yml`) opens the trace row, expands
  the tool into its message detail, scrolls the diff and backs out. It runs
  against the seeded session, so no paired daemon is needed.

Remaining:

- collapsed rows intentionally render `LIST_DIFF_MAX_LINES` while the full
  frame renders all rows; both now use the same metrics, so the difference is
  content, not height;
- the page/navigation header is still separate (a pushed page versus a pane);
  only the diff frame's action row is shared;
- palette values stay in Batch C.

Acceptance: `diff-detail` testID; web geometry for gutter and line rows in light
and dark; iOS Maestro opens a diff from a tool row, expands, scrolls and backs
out; palette values come from the Batch C tokens. Met except the palette, which
Batch C owns.

## Order and verification

0. A0 reference audit and phone corrections (typeface split; home and rows;
   chat header/composer decision). The audit itself is complete; the
   corrections are the next implementation batch.
1. A1 new session. The screen is re-ported to the correct App Store compose
   (`LegacyComposeStart`/`NewWorkPanel`); the composer's control
   configuration (gear/image vs the permission chip) remains in A0/A1 follow-up.
2. A2 session info, against the native `SessionInfoViewController`.
3. A3 file viewer, phone native viewer first.
4. A4 diff frame, phone native diff first; Desktop Pierre only for wide, with
   the palette values deferred to Batch C.

Each step is one small commit with tests where the behavior is unit-testable,
a web dev-loop fixture/assertion, and an iOS Maestro flow. Batch A does not
change the wire protocol, daemon or server.

Open question for review: is the worktree affordance in A1 required now, or can
it stay as the current optional row until the deferred project layer is
revisited? The default in this plan is to keep it optional and only fix its
states.
