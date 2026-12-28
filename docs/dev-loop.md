# Isolated dev loop

Two lanes share one isolated backend and are safe to run next to the stable daemon:

- **web** — Playwright drives the web App in Google Chrome (no TCC permissions).
- **iOS** — a dedicated simulator runs the development build; Maestro restores the isolated account and drives the UI; `simctl` takes screenshots.

Nothing in this loop reads or writes `~/.happy`, the stable `com.happy-cli.daemon`, the production server or the production relay.

The working discipline — when this loop is mandatory, how to add coverage, and how to choose
between unit, web and Maestro tests — is in `.claude/skills/dev-loop/SKILL.md`. In short: any change
that affects layout, interaction, or a dev page is verified here before it is reported done; use
web `boundingBox()` assertions for layout contracts and reserve Maestro for native-only paths.

## Layout

Everything the loop creates lives under the repository's gitignored `.dev-loop/`:

| Path | Contents |
|---|---|
| `.dev-loop/server/` | PGlite data for the local happy-server |
| `.dev-loop/master-secret` | stable `HANDY_MASTER_SECRET` for this server |
| `.dev-loop/account.json` | token, base64url seed and formatted backup key for the test account (0600) |
| `.dev-loop/logs/` | server, web, Metro and test logs |
| `.dev-loop/artifacts/` | screenshots from Playwright/Maestro |
| `.dev-loop/tools/` | optional isolated tools (Maestro) |
| `.dev-loop/ios-build/` | simulator `.app` produced by `expo run:ios --device generic` |

Ports are deliberately not the stable ones:

| Service | Port |
|---|---|
| local happy-server | `3305` (`HAPPY_DEV_LOOP_SERVER_PORT`) |
| isolated web App | `8082` (`HAPPY_DEV_LOOP_WEB_PORT`) |
| isolated iOS Metro | `8083` (`HAPPY_DEV_LOOP_METRO_PORT`) |

The stable daemon keeps `55672`/`55673`; the Tauri/iOS dev Metro keeps `8081` and is the only
Metro that binds the LAN address. Loop web/iOS Metros are localhost-only.

## Web lane

```bash
# start the isolated server + account, run the Playwright suite, tear down
node scripts/dev-loop.mjs

# leave the server and web App running for manual work
node scripts/dev-loop.mjs --keep

# leave only the server + account running (used by the iOS lane)
node scripts/dev-loop.mjs --server-only

# seed the 2,000-message fixture and run only the performance lane
node scripts/dev-loop.mjs --perf
```

The performance lane is documented in [`performance-automation.md`](performance-automation.md):
one command reports cold/warm session open, cache hydration, older-page
paging, frame pacing and JS heap, writes `perf-latest.json`/`.md`, and fails on
a budget or a same-machine regression.

The runner:

1. migrates a fresh PGlite database if needed;
2. creates or reuses an Ed25519 test account via `POST /v1/auth`;
3. starts Expo web on `8082` with `EXPO_PUBLIC_HAPPY_SERVER_URL=http://127.0.0.1:3305`;
4. runs `playwright.dev-loop.config.ts`.

The Playwright fixture writes:

```js
localStorage['auth_credentials'] = JSON.stringify({ token, secret });
localStorage['mmkv.default\\local-settings'] = JSON.stringify({ channelPriority: ['server'] });
```

The second entry is what keeps the test off the production relay and off the user's LAN daemons. Screenshots land in `.dev-loop/artifacts/`.

The runner also seeds one layout fixture through the server API: an encrypted session whose path ends in `happy-dev-session`, one user prompt and a settled Edit turn (turn-start, `tool-call-start`, `tool-call-end`, turn-end) in the session-protocol shape. The tag and message local ids are stable, so re-runs load the same row instead of stacking fixtures; the turn sits far enough in the past to settle on first render. The runner writes its session id to `.dev-loop/happy-dev-session-id`, which the iOS flow uses because a fresh database changes the id. A second fixture, `happy-dev-archived`, carries the CLI's `lifecycleState: 'archived'` and a three-day-old turn-end; its id is written to `.dev-loop/happy-dev-archived-id`. A third, `happy-dev-project`, is re-seeded each run as three chats in one checkout plus a chat in a `.dev/worktree/` checkout, so the grouping filter has a real project header (`project-group-~/happy-dev-project`) to show a folded checkout row and a separate worktree row; the ids are written to `.dev-loop/happy-dev-project-id`, `happy-dev-project-chat-2-id`, `happy-dev-project-chat-3-id` and `happy-dev-project-worktree-id`. A fourth, `happy-dev-agy`, carries the `agy` flavor and the ACP-shaped model/thought-level/operating-mode metadata, so the Antigravity session surface can be checked without the `agy` binary. A fifth, `happy-dev-subagent`, carries a main Task call, one finished child's `subagent`/`taskCall` envelopes (start, text, tool call/result, stop) and a canonical `agentState.subagents` record written over the session's own socket; the runner writes its session id to `.dev-loop/happy-dev-subagent-id` and the child id to `.dev-loop/happy-dev-subagent-agent-id`. It has no paired daemon, so the sub-agent read-only chat exercises the session-channel fallback instead of the LAN log. This is what lets the dev-loop suite assert the sidebar, chat, composer, turn, tool-diff, archive, grouping, Antigravity and sub-agent surfaces without a paired daemon.

## iOS lane

Prerequisites (one-time):

```bash
xcodebuild -downloadPlatform iOS -architectureVariant arm64   # simulator runtime (~8.3 GB)
node scripts/patch-ios-pods.mjs                              # RevenueCat 5.55.3 vs Xcode 27
```

Build the development variant for the simulator:

```bash
cd packages/happy-app
APP_ENV=development \
EXPO_PUBLIC_HAPPY_SERVER_URL=http://127.0.0.1:3305 \
EXPO_PUBLIC_ENABLE_SESSION_PROTOCOL_SEND=1 \
npx expo run:ios --device generic --port 8083 --no-install \
  --output ../../.dev-loop/ios-build
```

Run the simulator lane (server must be up, e.g. `node scripts/dev-loop.mjs --server-only`):

```bash
node scripts/ios-sim-loop.mjs

# clean install + cold/warm large-session performance run
HAPPY_DEV_LOOP_LARGE=1 node scripts/dev-loop.mjs --keep
node scripts/ios-sim-loop.mjs --perf
```

`--perf` uninstalls the app to clear its caches, switches the App to the
server-only channel, runs `.maestro/perf-open-large.yml` cold and warm, and
writes `.dev-loop/artifacts/ios-perf-latest.{json,md}` from the App's phase
logs. See [`performance-automation.md`](performance-automation.md).

It boots a dedicated `Happy Dev Loop` simulator, installs the app, starts Metro on `8083` if needed (`--host localhost` with `NODE_OPTIONS=--dns-result-order=ipv4first`; plain `localhost` binds `::1` here while the dev client requests `127.0.0.1`, which shows "Could not connect to development server"), restores the isolated account with `.maestro/restore-dev-account.yml`, and writes `.dev-loop/artifacts/ios-home.png`. The authenticated home's empty state is **"Ready to code?"**.

The home layout flow captures the phone home in portrait cards, then turns the
simulator on its side for the desktop split and opens a session in that split:

```bash
APP_ID=$(plutil -extract CFBundleIdentifier raw .dev-loop/ios-build/Happydev.app/Info.plist)
maestro --device <ios-sim-udid> test -e APP_ID="$APP_ID" .maestro/home-layout.yml
```

The populated activity rail fixture has its own flow:

```bash
maestro --device <ios-sim-udid> test -e APP_ID="$APP_ID" .maestro/activity-rail-fixture.yml
```

The tabbed inspector fixture opens the Files list, taps a changed file and checks the Diff pane:

```bash
maestro --device <ios-sim-udid> test -e APP_ID="$APP_ID" .maestro/inspector-fixture.yml
```

The checkout-tabs fixture (`/dev/checkout-tabs`) holds two sibling chats plus the pending sibling
placeholder for the strip's starting state; the web suite checks that layout, while
`.maestro/home-filter.yml` covers the real strip and its tab long-press archive dialog on the
simulator. The native pending-tab screenshot comes from the fixture flow:

```bash
maestro --device <ios-sim-udid> test -e APP_ID="$APP_ID" packages/happy-app/.maestro/checkout-tabs-fixture.yml
```

The tool-diff flow opens the seeded `happy-dev-session`, asks the settled turn for its traces,
opens the Edit row's message detail, scrolls the full diff and backs out:

```bash
SESSION_ID=$(cat .dev-loop/happy-dev-session-id)
maestro --device <ios-sim-udid> test -e APP_ID="$APP_ID" -e SESSION_ID="$SESSION_ID" \
  packages/happy-app/.maestro/diff-tool-row.yml
```

The composer-effort flow opens the same session, opens the selector's Effort level and chooses
Medium; the one control then reads `Default · Medium`:

```bash
maestro --device <ios-sim-udid> test -e APP_ID="$APP_ID" -e SESSION_ID="$SESSION_ID" \
  packages/happy-app/.maestro/composer-effort.yml
```

The archive flow scrolls the home to the archive divider, checks the archived row is absent, opens
it, checks the row appears under its day header, and collapses it again:

```bash
ARCHIVED_SESSION_ID=$(cat .dev-loop/happy-dev-archived-id)
maestro --device <ios-sim-udid> test -e APP_ID="$APP_ID" \
  -e ARCHIVED_SESSION_ID="$ARCHIVED_SESSION_ID" packages/happy-app/.maestro/archive-toggle.yml
```

The sub-agent flow opens the seeded `happy-dev-subagent` session, opens the activity rail, taps
the child row, asserts the read-only transcript has content and no composer, and backs to the
parent session:

```bash
SESSION_ID=$(cat .dev-loop/happy-dev-subagent-id)
SUBAGENT_ID=$(cat .dev-loop/happy-dev-subagent-agent-id)
maestro --device <ios-sim-udid> test -e APP_ID="$APP_ID" \
  -e SESSION_ID="$SESSION_ID" -e SUBAGENT_ID="$SUBAGENT_ID" \
  packages/happy-app/.maestro/subagent-chat.yml
```

The grouping flow opens the home filter, selects project grouping, checks the seeded project's
header and row, switches to a flat list and checks the header is gone, then restores project
grouping:

```bash
PROJECT_SESSION_ID=$(cat .dev-loop/happy-dev-project-id)
maestro --device <ios-sim-udid> test -e APP_ID="$APP_ID" \
  -e PROJECT_SESSION_ID="$PROJECT_SESSION_ID" packages/happy-app/.maestro/home-filter.yml
```

The Antigravity flow enables experiments, opens the new-session compose, picks Antigravity in the
harness sheet and checks the pre-session model catalog (Gemini 4 Neon):

```bash
maestro --device <ios-sim-udid> test -e APP_ID="$APP_ID" \
  packages/happy-app/.maestro/new-session-antigravity.yml
```

The profile flow opens Settings → Profiles → Add Profile, opens the Agent picker and selects
Antigravity:

```bash
maestro --device <ios-sim-udid> test -e APP_ID="$APP_ID" \
  packages/happy-app/.maestro/profile-antigravity.yml
```

It goes Settings → Developer Tools → Session Inspector Fixture by `testID`
(`settings-developer-tools`, `dev-inspector-fixture`), so it does not depend on Maestro seeing
`Item` text. The activity flow's Unit Tests stop verifies the in-app test page layout and produces
`.dev-loop/artifacts/ios-dev-tests.png`; the fixture stop produces
`.dev-loop/artifacts/ios-activity-rail-fixture.png`.

The composer-effort flow opens the seeded session, opens the selector's Effort level and chooses
Medium; the one control then reads `Default · Medium`:

```bash
maestro --device <ios-sim-udid> test -e APP_ID="$APP_ID" \
  .maestro/composer-effort.yml
```

First launch of a fresh simulator used to need two one-time interactions; the restore flow now
does both:

1. The Expo dev-client launcher appears; the flow chooses "Enter URL manually" and connects to
   `http://localhost:8083`.
2. The dev-menu onboarding ("Continue") is dismissed, and the menu it opens is closed by position.

Maestro is installed at `.dev-loop/tools/maestro/bin/maestro` (2.13.0) and runs on Homebrew
`openjdk@21`; `ios-sim-loop.mjs` falls back through `JAVA_HOME`, Homebrew openjdk@21, and the
Android Studio JBR. The Maestro flows take the app id from the built bundle, because the generated
native project can be a `dev` or `dev-testflight` variant:

```bash
APP_ID=$(plutil -extract CFBundleIdentifier raw .dev-loop/ios-build/Happydev.app/Info.plist)
```

The restore flow now also handles the dev-menu onboarding and the one-time review prompt (English
and Chinese), so a fresh simulator no longer needs a human click.

## Dev daemon + a real session

The account/server/web/iOS lanes above only prove the shell. To exercise the session page — including
the activity rail and the iOS swipe-over drawer — pair a CLI to the same isolated account.

`scripts/dev-loop.mjs` now derives a **dataKey** CLI credential for the isolated account and writes it
to `.dev-loop/cli-data/access.key` (the account seed in `.dev-loop/account.json` stays the same for the
web App). Use `HAPPY_DEV_LOOP_CLI_HOME=$PWD/.dev-loop/cli-data` with the isolated daemon; this enables
`HAPPY_LAN_ENABLED=1` and the LAN Agent API (a legacy CLI credential cannot authenticate LAN reads).
`scripts/happy-agent-e2e.mjs` defaults to this home and also accepts
`HAPPY_DEV_LOOP_CLI_BUNDLE` / `HAPPY_DEV_LOOP_HAPPY_AGENT_SPEC` / `OPENAI_COMPATIBLE_*` for the
real-session lanes (for example `e2e/dev-loop/happy-agent-slash.test.ts`).

The manual pairing flow remains available for other harnesses:

1. Build the CLI from this worktree (the local HTTP auth poll fix is in `packages/happy-cli/src/ui/auth.ts`):

   ```bash
   cd packages/happy-cli && bun run build:bun
   ```

2. Pair the isolated home. The CLI's auth selector takes `2` for Web; approve the printed
   `http://127.0.0.1:8082/terminal/connect#key=...` URL in the isolated web App:

   ```bash
   mkdir -p .dev-loop/cli
   HAPPY_HOME_DIR=$PWD/.dev-loop/cli \
   HAPPY_SERVER_URL=http://127.0.0.1:3305 \
   HAPPY_WEBAPP_URL=http://127.0.0.1:8082 \
   HAPPY_VARIANT=dev \
   bun packages/happy-cli/dist/index.bun.mjs auth login --force
   ```

3. Start the isolated daemon on its own ports:

   ```bash
   HAPPY_HOME_DIR=$PWD/.dev-loop/cli \
   HAPPY_SERVER_URL=http://127.0.0.1:3305 \
   HAPPY_VARIANT=dev \
   HAPPY_DAEMON_HTTP_PORT=55682 \
   HAPPY_LAN_PORT=55683 \
   HAPPY_LAN_ENABLED=1 \
   bun packages/happy-cli/dist/index.bun.mjs daemon start
   ```

4. Start a session (a dummy model endpoint is enough to register the session; prompts will not run):

   ```bash
   HAPPY_HOME_DIR=$PWD/.dev-loop/cli \
   HAPPY_SERVER_URL=http://127.0.0.1:3305 \
   HAPPY_VARIANT=dev \
   HAPPY_DAEMON_HTTP_PORT=55682 \
   ANTHROPIC_API_KEY=dummy \
   ANTHROPIC_BASE_URL=http://127.0.0.1:9 \
   bun packages/happy-cli/dist/index.bun.mjs claude \
     --happy-starting-mode remote --started-by daemon
   ```

The session appears in the web App at `/session/<id>` and in the iOS `Terminals` list. On iOS, a swipe
from the right edge to the left opens the inspector as a dimming drawer; the phone header no longer
carries a rail toggle (the composer's activity badges still open it when there is activity).

### Real file route and large preview

The file viewer's real route is exercised through that session's inspector. The session's working
directory is `.dev-loop/agent-workspace`; seed it with a modified file and a large untracked one:

```bash
cd .dev-loop/agent-workspace
git init
printf 'line one\nline two\n' > demo.ts
git add demo.ts && git -c user.email=dev@loop -c user.name=dev commit -m init
printf 'line one\nline two changed\nline three\n' > demo.ts
seq 1 20000 | sed 's/^/line /' > large.txt
```

Then, on the dev simulator:

```bash
APP_ID=$(plutil -extract CFBundleIdentifier raw .dev-loop/ios-build/Happydev.app/Info.plist)
JAVA_HOME="/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home" \
PATH="$JAVA_HOME/bin:$PATH" \
.dev-loop/tools/maestro/bin/maestro --device <UDID> test -e APP_ID="$APP_ID" \
  packages/happy-app/.maestro/real-file-route.yml
```

The flow opens the running dev session, swipes the inspector in, and walks the Files pane's All
files tree `src/` → `src/nested/` → `deep.ts`. It switches the same browser to Changes, opens
`demo.ts` → Diff → expand into `/session/:id/file`, checks the line count, change state and wrap
switch, and finally opens `large.txt` and sees the truncation notice. The large preview is drawn in line-boundary chunks
(`splitCodeChunks`) because a single native Text stops rendering past tens of kilobytes.

Validated screenshots in this worktree:

| File | What it shows |
|---|---|
| `.dev-loop/artifacts/web-session.png` | web session page with the 288 inspector and its empty state |
| `.dev-loop/artifacts/ios-session.png` | iOS session page with the rail toggle in the header |
| `.dev-loop/artifacts/ios-session-drawer.png` | iOS right-edge swipe drawer over the messages |
| `.dev-loop/artifacts/activity-rail-fixture.png` | web fixture: rail order and 288 px right sidebar |
| `.dev-loop/artifacts/dev-tests.png` | web in-app test page (`/dev/tests`) |
| `.dev-loop/artifacts/ios-activity-rail-fixture.png` | iOS populated rail: goals → scheduled → background tasks → sub-agents |
| `.dev-loop/artifacts/ios-dev-tests.png` | iOS in-app test page layout |
| `.dev-loop/artifacts/ios-chat-header.png` | iOS chat header: title/info capsule, actual model, inspector toggle |
| `.dev-loop/artifacts/ios-chat-header-sidebar.png` | iOS chat header: inspector opened from that toggle |
| `.dev-loop/artifacts/ios-real-file-browser.png` | iOS file browser: All files tree with nested folders |
| `.dev-loop/artifacts/ios-real-file-changes.png` | iOS file browser: Changes scope with count, +/− totals and flat/tree switch |
| `.dev-loop/artifacts/ios-real-file-viewer.png` | iOS real file route: `demo.ts` with line count, change state and wrap |
| `.dev-loop/artifacts/ios-real-file-viewer-large.png` | iOS real file route: 20,000-line preview, gutter and truncation notice |
| `.dev-loop/artifacts/ios-diff-tool-detail.png` | iOS tool row → Edit diff detail: fixed old/new gutters, hunk bands, add/remove rows |
| `.dev-loop/artifacts/ios-diff-tool-detail-scrolled.png` | the same diff after the vertical scroll |
| `.dev-loop/artifacts/ios-composer-effort.png` | iOS composer: the one selector reads `Default · Medium` |
| `.dev-loop/artifacts/ios-home-archive.png` | iOS home: the archive divider, day header and faded archived row |
| `.dev-loop/artifacts/home-archive.png` | web home: the same archive treatment in the sidebar |
| `.dev-loop/artifacts/ios-home-filter-menu.png` | iOS home filter: Grouping / Flat list / Group by project |
| `.dev-loop/artifacts/ios-home-filter-project.png` | iOS home in project grouping: project header, machine line and row |
| `.dev-loop/artifacts/ios-home-filter-flat.png` | iOS home in flat grouping: the same row without those lines |
| `.dev-loop/artifacts/ios-new-session-antigravity.png` | iOS new session with the Antigravity harness and Gemini 4 Neon |
| `.dev-loop/artifacts/new-session-antigravity.png` | web new session with Antigravity selected |
| `.dev-loop/artifacts/session-antigravity-effort.png` | web Antigravity session with the low/high effort menu |
| `.dev-loop/artifacts/profile-antigravity-type.png` | web profile editor with the Antigravity agent type |
| `.dev-loop/artifacts/ios-profile-antigravity.png` | iOS profile editor with Antigravity selected |

### PGlite byte fields

The local server uses PGlite. Prisma's driver adapter for PGlite 0.3.15 did not convert byte results
back to the shape Prisma expects, so `machine` registration failed with
`Inconsistent column data ... dataEncryptionKey`. `patches/pglite-prisma-adapter+0.7.2.patch` makes the
adapter return a number array for byte results; `sources/storage/db.ts` keeps the `Bytes` input typed
for Prisma. The root `postinstall` applies the patch; reinstall it with `npx patch-package` if needed.
If `patch-package` reports "Not creating patch file ... no changes" while
`node_modules/pglite-prisma-adapter/dist/index.cjs` still has the unpatched `parsePgBytes` body, apply
the patch directly and restart the isolated server:

```bash
patch -p1 < patches/pglite-prisma-adapter+0.7.2.patch
```

Create a session after the restart; the server returns 500 on `/v1/sessions` until the adapter
normalizes the stored byte fields.

## Notes and limitations

- Metro for the iOS lane must run **without `CI=1`**: Expo disables Metro's file watcher when `CI` is set (`watch: !env.CI`). With it set, edits after startup never invalidate the bundle and the dev build keeps loading a stale Hermes bytecode bundle until Metro is restarted with `--clear`. If a newly added dev row or route does not appear, stop Metro, start it without `CI`, and relaunch the app (`simctl terminate` + `launch`; a plain `launchApp` may just foreground the existing process).
- The dev simulator can be localized (the screenshots here are Chinese). Maestro flows must use
  `testID`s for input and accept both header labels: the composer is `composer-input`, and the
  back control is matched as `Back|返回`. Do not assert the English placeholder.
- The stable credentials are machine credentials, not the account master secret. Never copy `~/.happy/access.key` into the isolated home.
- `ios/` is generated by `expo prebuild` and gitignored; `pod install` recreates the RevenueCat source, so re-run `node scripts/patch-ios-pods.mjs` after a pod reinstall.
- Both lanes verify auth, server connectivity, the App shell and the layout fixture. The fixture is seeded by the runner, so the web suite does not need a paired daemon. Pairing the CLI and spawning a real session for the dev-daemon lane above is still manual; turning that into `dev-loop` subcommands is the remaining automation.
- The iOS dev-menu onboarding is a one-time manual click per fresh simulator. The dev-client launcher URL is remembered after the first connect.
- The isolated session used for the screenshots has no model credentials: it registers and renders, but sending a prompt will fail until a real provider profile is available.
- Playwright uses the machine's Chrome (`channel: 'chrome'`), so no Playwright browser download is required.
- `screencapture`/System Events are not needed for either lane; simulator screenshots come from `simctl`, browser screenshots from Playwright.
