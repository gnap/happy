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

The stable daemon keeps `55672`/`55673`, the stable Metro `8081`.

## Web lane

```bash
# start the isolated server + account, run the Playwright suite, tear down
node scripts/dev-loop.mjs

# leave the server and web App running for manual work
node scripts/dev-loop.mjs --keep

# leave only the server + account running (used by the iOS lane)
node scripts/dev-loop.mjs --server-only
```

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
```

It boots a dedicated `Happy Dev Loop` simulator, installs the app, starts Metro on `8083` if needed (bound with `--host lan` so the simulator's `127.0.0.1` works), restores the isolated account with `.maestro/restore-dev-account.yml`, and writes `.dev-loop/artifacts/ios-home.png`. The authenticated home's empty state is **"Ready to code?"**.

The home layout flow captures the phone home in portrait cards, then turns the
simulator on its side for the desktop split and opens a session in that split:

```bash
maestro --device <ios-sim-udid> test .maestro/home-layout.yml
```

The populated activity rail fixture has its own flow:

```bash
maestro --device <ios-sim-udid> test .maestro/activity-rail-fixture.yml
```

It goes Settings → Developer Tools → Unit Tests → Activity Rail Fixture by `testID`
(`settings-developer-tools`, `dev-unit-tests`, `dev-activity-rail-fixture`), so it does not depend on
Maestro seeing `Item` text. The Unit Tests stop verifies the in-app test page layout and produces
`.dev-loop/artifacts/ios-dev-tests.png`; the fixture stop produces
`.dev-loop/artifacts/ios-activity-rail-fixture.png`.

First launch of a fresh simulator needs two one-time interactions:

1. The Expo dev-client launcher appears; choose "Enter URL manually" and connect to `http://localhost:8083` (the flow does this when it can see the launcher).
2. Dismiss the dev menu onboarding ("Continue"). Once dismissed it is stored and later runs go straight to the app.

Maestro is expected at `.dev-loop/tools/maestro/bin/maestro` (isolated) or `~/.maestro/bin/maestro`. If no JDK is installed, the Android Studio bundled JBR is used automatically.

## Dev daemon + a real session

The account/server/web/iOS lanes above only prove the shell. To exercise the session page — including
the activity rail and the iOS swipe-over drawer — pair a CLI to the same isolated account:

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

The session appears in the web App at `/session/<id>` and in the iOS `Terminals` list. On iOS, the
session page's header has the activity rail toggle; a swipe from the right edge to the left opens the
same rail as a dimming drawer.

Validated screenshots in this worktree:

| File | What it shows |
|---|---|
| `.dev-loop/artifacts/web-session.png` | web session page with the 240 rail and its empty state |
| `.dev-loop/artifacts/ios-session.png` | iOS session page with the rail toggle in the header |
| `.dev-loop/artifacts/ios-session-drawer.png` | iOS right-edge swipe drawer over the messages |
| `.dev-loop/artifacts/activity-rail-fixture.png` | web fixture: rail order and 240 px right sidebar |
| `.dev-loop/artifacts/dev-tests.png` | web in-app test page (`/dev/tests`) |
| `.dev-loop/artifacts/ios-activity-rail-fixture.png` | iOS populated rail: goals → scheduled → background tasks → sub-agents |
| `.dev-loop/artifacts/ios-dev-tests.png` | iOS in-app test page layout |

### PGlite byte fields

The local server uses PGlite. Prisma's driver adapter for PGlite 0.3.15 did not convert byte results
back to the shape Prisma expects, so `machine` registration failed with
`Inconsistent column data ... dataEncryptionKey`. `patches/pglite-prisma-adapter+0.7.2.patch` makes the
adapter return a number array for byte results; `sources/storage/db.ts` keeps the `Bytes` input typed
for Prisma. The root `postinstall` applies the patch; reinstall it with `npx patch-package` if needed.

## Notes and limitations

- Metro for the iOS lane must run **without `CI=1`**: Expo disables Metro's file watcher when `CI` is set (`watch: !env.CI`). With it set, edits after startup never invalidate the bundle and the dev build keeps loading a stale Hermes bytecode bundle until Metro is restarted with `--clear`. If a newly added dev row or route does not appear, stop Metro, start it without `CI`, and relaunch the app (`simctl terminate` + `launch`; a plain `launchApp` may just foreground the existing process).
- The stable credentials are machine credentials, not the account master secret. Never copy `~/.happy/access.key` into the isolated home.
- `ios/` is generated by `expo prebuild` and gitignored; `pod install` recreates the RevenueCat source, so re-run `node scripts/patch-ios-pods.mjs` after a pod reinstall.
- Both lanes verify auth, server connectivity, the App shell and (once the CLI above is paired) a real session. The terminal-link approval and session spawn are still manual steps; turning them into `dev-loop` subcommands is the remaining automation.
- The iOS dev-menu onboarding is a one-time manual click per fresh simulator. The dev-client launcher URL is remembered after the first connect.
- The isolated session used for the screenshots has no model credentials: it registers and renders, but sending a prompt will fail until a real provider profile is available.
- Playwright uses the machine's Chrome (`channel: 'chrome'`), so no Playwright browser download is required.
- `screencapture`/System Events are not needed for either lane; simulator screenshots come from `simctl`, browser screenshots from Playwright.
