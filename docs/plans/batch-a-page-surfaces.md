# Batch A — remaining page surfaces

Status: review and implementation plan, 2026-12-06. No product code in this
document. Follows the rule in `docs/upstream-port-assessment.md`: a batch is
reviewed, refined into small steps, then verified in the dev loop.

Sources of truth for visual/interaction comparison:

- official Desktop (`apps/happy-desktop`, run from the imported sandbox);
- upstream native iOS (`packages/happy-ios`, UIKit), for phone paths only;
- our current App (`packages/happy-app`).

The visual reference and measured geometry remain in
`docs/upstream-visual-reference.md`. Project/Workspace/Worktree grouping stays
deferred; this batch does not add it to any page.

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

Official: machine → project → checkout is a durable hierarchy; the sheet is a
stepwise composer with a strong selected-target summary.

Decision: keep our session-first target (machine + directory + optional
worktree). Absorb the stepwise rhythm and the selected-target summary; do not
add Project.

Gaps to close:

- the selected machine/path/agent summary is not a single stable header on all
  widths; make it one row that survives step changes;
- the disabled/empty states for an offline machine, missing CLI, non-git
  directory and unsupported agent are inconsistent;
- the worktree affordance needs the same explicit state language as the
  official checkout row (creates / reuses / unavailable), without claiming a
  project entity;
- phone and wide layouts: wide uses the two-column form; phone keeps one column
  with the primary action pinned above the keyboard.

Acceptance: `new-session` testID; web geometry at phone and 880 px; iOS flow
that selects the isolated machine, enters a path, shows the disabled spawn
state for an offline machine, and returns; no API or daemon changes.

## A2 — Session info / settings

Current: `sources/app/(app)/session/[id]/info.tsx` plus `SessionView` actions.
Contains connection/channel pinning, restart, archive/delete, cache rebuild,
usage, model/permission/sandbox/profile.

Official: a compact details surface with Session / Activity / Usage sections
and inline values; destructive actions sit at the end.

Decision: keep our capabilities and modal pickers on phone; on wide layouts
render the same values as inline rows instead of alerts. Keep archive/delete at
the end.

Gaps:

- section order and row rhythm are not the desktop's stable Session → Activity
  → Usage → Actions order;
- channel facts (reachable/route/why) are rich but read as diagnostics in the
  middle of user settings; move them to a "Connection" section at the end;
- usage is a single block; align it with the desktop's token/cost/context rows;
- destructive actions need one visual group and the same confirmation copy on
  web and iOS.

Acceptance: `session-info` testID; wide screenshot with all sections in order;
iOS flow opens info, changes permission/model, copies the session id, and backs
out; archive/delete confirmations unchanged.

## A3 — File viewer

Current: `sources/app/(app)/session/[id]/file.tsx`, `files.tsx`,
`SimpleSyntaxHighlighter`, PDF/HTML/image/binary handling, file/diff toggle,
download and expand.

Official: file header with path and line count, line numbers, wrap toggle,
syntax highlighting, and a diff/file switch.

Decision: absorb the header, line numbers and wrap toggle; keep our richer
binary/PDF/HTML handling and diff/file switch. Syntax highlighting stays our
simple highlighter; no new highlighting engine.

Gaps:

- no line-number gutter and no wrap toggle;
- the header does not carry path, line count or change state;
- large files are truncated at `MAX_HIGHLIGHT_CHARS` without saying so in the
  header; the truncation notice is inline only;
- the file list and the viewer need one selected-row state language.

Acceptance: `file-viewer` testID; fixture with a 2,000-line text file and a
diff; web asserts the gutter and wrap toggle geometry; iOS Maestro opens a file,
toggles wrap and returns; a very large file still opens without blocking.

## A4 — Diff detail

Current: `components/diff/DiffView.tsx`, `DiffText.tsx`, `ToolDiffView.tsx`.
Already has hunks, line numbers, add/remove rows, inline token backgrounds and
`wrapLines`.

Official: Pierre tokens with the same line-number and hunk anatomy.

Decision: keep the renderer; Batch C owns the official palette token values.
A4 only aligns the page frame (header, file stats, wrap toggle, expand/collapse)
and removes page-local colors that Batch C will replace.

Gaps:

- diff pages do not share the file viewer header/gutter;
- collapsed vs expanded diff heights differ between the inspector and the
  message detail;
- line numbers are formatted in the text rather than a fixed gutter on wide
  layouts.

Acceptance: `diff-detail` testID; web geometry for gutter and line rows in light
and dark; iOS Maestro opens a diff from a tool row, expands, scrolls and backs
out; palette values come from the Batch C tokens.

## Order and verification

1. A1 new session (highest reach; every new chat passes through it).
2. A2 session info.
3. A3 file viewer.
4. A4 diff frame, with the palette values deferred to Batch C.

Each step is one small commit with tests where the behavior is unit-testable,
a web dev-loop fixture/assertion, and an iOS Maestro flow. Batch A does not
change the wire protocol, daemon or server.

Open question for review: is the worktree affordance in A1 required now, or can
it stay as the current optional row until the deferred project layer is
revisited? The default in this plan is to keep it optional and only fix its
states.
