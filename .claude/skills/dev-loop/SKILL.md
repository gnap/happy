---
name: dev-loop
description: Verify UI and interaction changes in this repository with the isolated dev loop (Playwright on web, Maestro on a dedicated iOS simulator, screenshots and layout assertions). Use whenever a change touches layout, gestures, headers, safe areas, the composer, lists, the activity rail/sidebar, dev pages, or anything else the user can see or touch; also use it before claiming such a change is verified.
---

# Dev loop verification

This repository has an isolated dev loop: a local happy-server + account, a web App driven by
Playwright with the machine's Chrome, and a dedicated iOS simulator driven by Maestro. Neither lane
needs Screen Recording, Accessibility, the user's `~/.happy`, the stable daemon, or the production
relay. The full setup, ports and limitations live in `docs/dev-loop.md`; this skill is the working
discipline.

## When this is mandatory

Use the loop before reporting any of these as done:

- layout, spacing, widths, centering, headers, safe areas, sidebars/rails, drawers;
- gestures, long-press, swipe, navigation, keyboard/composer behaviour;
- list rendering, ordering, empty states, fixtures, dev pages (`/dev`, `/dev/tests`, `/dev/*`);
- platform-specific rendering, fonts, icons, or anything that can differ between web, iOS and
  Android.

If a lane genuinely cannot run (missing runtime, simulator failure), say exactly which lane did not
run and what remains unverified. Do not substitute "it typechecks" for UI verification.

## Isolation rules

- Everything the loop owns is under the gitignored `.dev-loop/`: server data, isolated CLI home,
  account, logs, screenshots, simulator build.
- The isolated account is `.dev-loop/account.json`. Never copy `~/.happy/access.key` into the
  isolated home, and never print the token or secret.
- Web tests seed `channelPriority: ['server']` so they cannot reach the production relay or the
  user's LAN daemons.
- Leave the stable daemon (`55672`/`55673`) and the stable Metro (`8081`) alone. The loop uses
  server `3305`, web `8082`, iOS Metro `8083`, dev daemon `55682`/`55683`.
- Do not commit `.dev-loop/`, generated `ios/`, or build artifacts.

## Lanes

### Web (default, cheapest)

```bash
# isolated server + account + Expo web + Playwright, then tear down
node scripts/dev-loop.mjs

# keep server and web running for manual/Playwright work
node scripts/dev-loop.mjs --keep
```

With the web App already running on `8082` and the account present:

```bash
cd packages/happy-app
HAPPY_DEV_LOOP_ACCOUNT=../../.dev-loop/account.json \
HAPPY_DEV_LOOP_ARTIFACTS=../../.dev-loop/artifacts \
yarn test:e2e:dev-loop
```

Playwright uses `channel: 'chrome'`; no browser download. Screenshots go to
`.dev-loop/artifacts/` (or the configured `HAPPY_DEV_LOOP_ARTIFACTS`).

### iOS (native-only paths)

Build once (see `docs/dev-loop.md` for the `expo run:ios` command), then:

```bash
node scripts/dev-loop.mjs --server-only   # isolated server + account
node scripts/ios-sim-loop.mjs             # boot simulator, install, Metro 8083, restore account
```

Run a flow against the dedicated simulator:

```bash
APP_ID=$(plutil -extract CFBundleIdentifier raw .dev-loop/ios-build/Happydev.app/Info.plist)
JAVA_HOME="/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home" \
PATH="$JAVA_HOME/bin:$PATH" \
.dev-loop/tools/maestro/bin/maestro --device <UDID> -e APP_ID="$APP_ID" \
  test packages/happy-app/.maestro/<flow>.yml
```

Capture native screenshots with `xcrun simctl io <UDID> screenshot <path>` (no TCC permission).
Existing flows: `.maestro/restore-dev-account.yml`, `.maestro/activity-rail-fixture.yml`,
`.maestro/inspector-fixture.yml`, `.maestro/file-viewer-fixture.yml`, `.maestro/diff-view-fixture.yml`,
`.maestro/real-file-route.yml`, `.maestro/chat-header.yml`.

### Real session

The fixture pages cover stable layout. When a change needs a live session (message list, composer,
rail with real work), follow "Dev daemon + a real session" in `docs/dev-loop.md`. The CLI pairing is
still manual.

## What to add for a UI change

1. **Reach the state.** If the state is hard to produce (running sub-agents, background tasks, a
   goal), add a dev-only fixture page under `sources/app/(app)/dev/` and an entry in `dev/index.tsx`.
   Keep it clearly a development surface.
2. **Add a stable anchor.** Prefer `testID` over text. `Item` accepts `testID` and forwards it to
   its `Pressable`; `ItemList`/`ScrollView` already accept it. Maestro cannot reliably read the
   `Item` text, so ids are required for native flows.
3. **Web test.** In `packages/happy-app/e2e/dev-loop/`, assert what the change is about:
   - ordering/visibility of sections;
   - `boundingBox()` geometry for real layout contracts (width, right edge, centering);
   - a screenshot via the existing helper.
4. **iOS flow.** Extend an existing `.maestro/*.yml` or add one. Always `stopApp` and
   `launchApp: { stopApp: true }`; use `id` selectors; use `extendedWaitUntil` for the target
   screen; `takeScreenshot` at the point being verified.
5. **Artifacts.** Copy final native screenshots to `.dev-loop/artifacts/`; keep web screenshots
   there via `HAPPY_DEV_LOOP_ARTIFACTS`.

## Choosing the test level (feasibility and cost)

| Level | Tools | Catches | Cost / limits |
|---|---|---|---|
| Pure logic | Vitest (`yarn workspace happy-app test`) | ordering helpers, parsing, state derivation | cheap; no layout |
| Component structure | `react-test-renderer` | wrong props/tree, missing sections | Yoga geometry is not computed, so it cannot prove layout; use only for structural contracts |
| Web layout contract | Playwright dev-loop | real geometry: widths, centering, right edge, ordering | best cost/benefit for layout; RN Web is not iOS |
| Native interaction/layout | Maestro + simulator | gestures, drawers, long-press, safe area, native fonts | slower and flakier; reserve for native-only paths |
| Pixel diffs | not enabled | visual regressions | high maintenance; do not add by default |

Guidance:

- Prefer a web `boundingBox()` assertion for geometry, as the activity rail fixture does (width
  288, right edge at the viewport edge, section order).
- Use Vitest for extracted logic (for example `activityTasks`, ordering helpers) when a layout
  decision can be expressed as data.
- Do not build a broad component-render test suite just to "cover UI": without layout it mostly
  duplicates typechecking, and it will not catch the centering/width class of bug this loop exists
  for.
- Reserve Maestro for interactions and native rendering that the web lane cannot represent. One
  flow per feature area is enough; do not assert every pixel.
- Only claim native verification when the Maestro flow actually ran on the simulator.

## Acceptance checklist

Run and report:

```bash
cd packages/happy-app && yarn typecheck
# if logic changed:
cd packages/happy-app && yarn test run
# web UI:
node scripts/dev-loop.mjs --keep    # if not already up
cd packages/happy-app && HAPPY_DEV_LOOP_ACCOUNT=../../.dev-loop/account.json \
  HAPPY_DEV_LOOP_ARTIFACTS=../../.dev-loop/artifacts yarn test:e2e:dev-loop
# native UI:
node scripts/ios-sim-loop.mjs       # if not already up
# .maestro flow(s), then simctl screenshot
```

Before saying a UI change is done:

- typecheck passes (from `packages/happy-app`);
- targeted web test passes, or the full dev-loop suite passes;
- if native behaviour changed, the Maestro flow passes and a screenshot path is given;
- the report names the exact commands and paths, and says plainly if something was not run.

## Pitfalls learned the hard way

- **Never start Metro with `CI` set.** Expo disables Metro's file watcher (`watch: !env.CI`), so
  edits after startup are never bundled and the app keeps loading stale Hermes bytecode. The loop
  script deletes an inherited `CI`; if you start Metro by hand, do the same.
- **`launchApp` can foreground stale JS.** Use `stopApp` + `launchApp: { stopApp: true }` in Maestro,
  or `simctl terminate` + `simctl launch` after restarting Metro. The manifest uses `hot=false`, so
  assume edits need a relaunch.
- **Loop Metro is IPv4-localhost-only.** The web and iOS loop Metros bind `--host localhost`
  (`REACT_NATIVE_PACKAGER_HOSTNAME=127.0.0.1`); the iOS loop adds
  `NODE_OPTIONS=--dns-result-order=ipv4first` because plain `localhost` binds `::1` here while
  the dev client requests `127.0.0.1:8083` and shows "Could not connect to development server".
  Only the Tauri/iOS dev Metro (keep it on `8081`) may bind LAN.
- **Maestro cannot see `Item` text.** Use `testID`s. `scrollUntilVisible` with an id works; plain
  coordinate swipes are a fallback, not the default.
- **The simulator can be in Chinese.** The App's composer placeholder is `输入消息...`, not
  `Type a message ...`, and the header back is `返回`. Assert `composer-input` and tap
  `Back|返回` rather than English copy; the same applies to any placeholder-based selector.
- **The iOS build has two first-launch steps that the restore flow now handles** (dev-client URL,
  dev menu onboarding) and needs the RevenueCat pod patch (`node scripts/patch-ios-pods.mjs`) after
  `pod install`.
- **Maestro flows take `APP_ID` from the build** (`plutil -extract CFBundleIdentifier raw
  .dev-loop/ios-build/Happydev.app/Info.plist`); the generated project can be `dev` or
  `dev-testflight`. The welcome/restore controls are localized, so the flow uses test ids.
- **Dismiss the keyboard before tapping a submit button after `inputText`**; the first tap while
  the keyboard is up is consumed by the dismissal, not the button.
- **Turn off the Expo dev-client "Tools button" on the loop simulator** (dev menu → Tools button):
  its floating gear covers the app's own `home-settings` control, so a flow that taps settings
  opens the dev menu instead.
- **PGlite byte fields** are patched by `patches/pglite-prisma-adapter+0.7.2.patch`; do not undo it.
- **Debug from logs, not by asking the user.** Metro, Expo, Maestro and `simctl` logs plus bundle
  string checks (`strings` on the Hermes bundle) identify most "it did not update" failures.

## Current fixtures and tests

- `happy-dev-session` — seeded by `scripts/dev-loop.mjs` through the isolated server: one
  encrypted session row, a user prompt and a settled Edit turn (turn-start, tool-call-start/end,
  turn-end). Stable tag/local ids, so it is idempotent; the runner writes the row id to
  `.dev-loop/happy-dev-session-id` for flows that need it. The web suite's sidebar, chat,
  composer, turn, settings and tool-diff tests run against it without a paired daemon.
- `happy-dev-archived` — one session stamped `lifecycleState: 'archived'` with a three-day-old
  turn-end, id in `.dev-loop/happy-dev-archived-id`; the home's archive divider and day group
  are tested against it.
- `happy-dev-project` — one session with a `projectPath`/`homeDir`, id in
  `.dev-loop/happy-dev-project-id`; the project header in the grouping filter is tested
  against it.
- `happy-dev-agy` — one session with the `agy` flavor and ACP-shaped model/thought-level/
  operating-mode metadata; the Antigravity session label, model and effort scale are tested
  against it without the `agy` binary.
- `happy-dev-subagent` — a main Task call plus one finished child's `subagent`/`taskCall`
  envelopes (start, text, tool call/result, stop) and a canonical `agentState.subagents` record
  written over the session socket. Server-only (no paired daemon), so opening the child exercises
  the read-only chat's session-channel fallback. Ids live in `.dev-loop/happy-dev-subagent-id`
  and `.dev-loop/happy-dev-subagent-agent-id`.
- `/dev/activity-rail-demo` — populated rail (goal, scheduled, background tasks, sub-agents).
- `/dev/checkout-tabs` — two sibling checkout tabs plus the pending sibling placeholder.
- Web: `e2e/dev-loop/smoke.test.ts` — authenticated shell, sidebar row rhythm, resizable
  sidebars, chat/composer surface, session info, stop control, settings, settled-turn summaries,
  stuck-tool and out-of-window turns, steering, task-end, cache hydration/scrollback, dev pages,
  the tabbed inspector fixture, the file-viewer fixture, the diff gutter fixture in light and
  dark, the seeded tool row opening its full diff detail, the archive divider revealing the
  archived fixture, the project/flat grouping switch, the experimental Antigravity picker, the
  Antigravity profile type, the Antigravity session effort scale, and the read-only sub-agent
  chat opened from the rail (transcript, read-only note, no composer, back, empty state).
- iOS: `.maestro/activity-rail-fixture.yml` — Settings → Developer Tools → Unit Tests → Activity
  Rail Fixture, with screenshots.
- iOS: `.maestro/chat-header.yml` — the phone conversation header: title/info capsule, model,
  inspector toggle and the inspector it opens, with screenshots.
- iOS: `.maestro/inspector-fixture.yml` — the tabbed inspector fixture: Files tree → scope switch
  → changed file → Diff, state/stats/gutter/wrap, with a screenshot.
- iOS: `.maestro/subagent-chat.yml` — the seeded `happy-dev-subagent`: open the activity rail,
  tap the child, assert the read-only transcript and no composer, back to the parent. Takes
  `SESSION_ID` and `SUBAGENT_ID` from the fixture id files.
- iOS: `.maestro/checkout-tabs-fixture.yml` — `/dev/checkout-tabs` with two sibling chats and the
  pending sibling placeholder, screenshotting the strip.
- iOS: `.maestro/file-viewer-fixture.yml` and `.maestro/diff-view-fixture.yml` — the 2,000-line
  gutter fixture and the tool-diff gutter fixture, both toggling wrap.
- iOS: `.maestro/real-file-route.yml` — the real dev-daemon session: inspector Files → changed
  file → Diff → expand into the file viewer, then a 20,000-line file and its truncation notice.
  Requires the workspace seed described in `docs/dev-loop.md`.
- iOS: `.maestro/diff-tool-row.yml` — the seeded `happy-dev-session`: show a settled turn's
  traces → open the Edit tool row → full diff detail → scroll → back. Takes `SESSION_ID` from
  `.dev-loop/happy-dev-session-id`.
- iOS: `.maestro/composer-effort.yml` — the same session: open the selector's Effort level,
  choose Medium and assert the control reads `Default · Medium`.
- iOS: `.maestro/archive-toggle.yml` — the home's archive divider: the archived fixture is
  absent, opening the divider reveals it under its day header, collapsing hides it again.
- iOS: `.maestro/home-filter.yml` — the home filter: project grouping shows the seeded
  project's header, flat folds it away, and project grouping is restored afterwards.
- iOS: `.maestro/new-session-antigravity.yml` — enable experiments, open the new-session
  compose, pick Antigravity in the harness sheet and assert the Gemini 4 Neon catalog.
- iOS: `.maestro/profile-antigravity.yml` — Settings → Profiles → Add Profile, choose
  Antigravity in the agent picker and assert the field shows it.
