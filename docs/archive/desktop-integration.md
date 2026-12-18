# happy-desktop in this fork

> Status: **archived — abandoned / out of scope (2026-12-18)**. Kept for historical reference only; not a pending plan.

Status: imported working tree under `apps/happy-desktop`; not committed.
Batch E reviewed the integration options and closed them as **reference-only**
(no adapter, no daemon protocol move); see
[`plans/batch-e-desktop-integration.md`](plans/batch-e-desktop-integration.md).

## Source

- Fork/origin: `git@github.com:gnap/happy-desktop.git`
- Upstream: `git@github.com:slopus/happy-desktop.git`
- Commit inspected: `e00522d6` (2026-12-03)
- Local clone: `/Users/gnap/Projects/happy-desktop`

The fork and upstream `main` were at the same commit when cloned.

## What the repository is

`happy-desktop` is a standalone desktop product ("Happy (2)"):

- Electron shell + React 19 renderer, TypeScript, Vite 8, Tailwind, pnpm 10.28;
- Node 24+ required;
- packages:
  - `happy-desktop-electron` — Electron main/preload, local Happy Agent boundary,
    updater, child-process policy;
  - `happy-desktop-app` — application composition and routing;
  - `happy-desktop-state` — product state and the Happy Agent protocol client;
  - `happy-desktop-ui` — reusable design system and components;
  - `happy-desktop-web` — browser development entry;
  - `happy-desktop-gym` — Electron/Playwright verification;
  - `happy-desktop-analytics` — analytics catalog.

It is **not** the AppKit `HappyMac` target from `happy-ios`, and it is not our
Tauri or React Native app. It is a separate Electron desktop client.

## Relationship to our infrastructure

`happy-desktop-state` talks to `@slopus/happy-agent-client`: the local Happy
Agent runtime, Happy Cloud and its servers. It does not use `@slopus/happy-wire`,
our legacy relay account flow, `sessionUid`/`localFirst`, our LAN discovery, or
our session channel layer.

That makes the code drop-in *structurally* but not *functionally*: running it
gives the official Happy Agent desktop, not our CLI/daemon sessions. Connecting
it to our infrastructure needs either:

- an adapter/client for our legacy CLI/daemon/channels, or
- a move of the daemon side to the Happy Agent protocol.

Per the chosen scope, the first milestone is to run the desktop independently
and inspect it; bridging our channels comes later.

## Directory compatibility

The desktop repository is its own pnpm workspace (`packages/*`) with its own
root `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `tsconfig`,
`AGENTS.md`/`CLAUDE.md`, `DESIGN.md`, scripts and `.github`.

It is therefore **not** root-compatible with our Yarn 1 monorepo. The clean
placement is a nested standalone workspace:

```text
apps/happy-desktop/          # its own pnpm workspace
  package.json
  pnpm-workspace.yaml
  packages/happy-desktop-*
```

Why this works:

- our root Yarn workspaces are `packages/*`, so `apps/happy-desktop` is not
  installed by the root `yarn install`;
- the nested `pnpm install`/`pnpm dev` operate inside `apps/happy-desktop`;
- its `AGENTS.md`/`CLAUDE.md`, design rules and release docs stay scoped there;
- our root package scripts, lockfile and CI are untouched.

Do **not** flatten its `packages/*` into our root `packages/`: that would mix
pnpm and Yarn workspaces and pull Electron/React into our app install.

## Mac distribution (from the desktop repo)

`happy-desktop-electron` uses electron-builder:

- macOS targets: `dmg` and `zip`, arm64/x64;
- hardened runtime, entitlements, notarization;
- updates through `electron-updater` and GitHub releases (`slopus/happy-desktop`);
- Homebrew cask `slopus/tap/happy` for stable installs;
- no Mac App Store target.

This is direct distribution, not App Store. It differs from the AppKit/iOS
discussion in `docs/mac-distribution.md`; if we ship this Electron app, the
Mac distribution is already decided by its builder config.

## First run (validated)

```bash
cd apps/happy-desktop
ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ \
  npx -y pnpm@10.28.1 install

# Portless on an unprivileged port; this machine has no sudo/proxy TTY and
# no trusted local CA, so HTTP is the reliable path.
npx -y pnpm@10.28.1 exec portless proxy start -p 1355 --no-tls
PORTLESS_PORT=1355 PORTLESS_HTTPS=0 HAPPY_DESKTOP_DEBUG=1 \
  npx -y pnpm@10.28.1 dev
```

The Electron window opened the official "Welcome to Happy" screen with
**Local Happy** and **Happy Cloud** choices. Screenshot:
`.dev-loop/artifacts/happy-desktop/welcome.png`.

Notes from the run:

- `ELECTRON_MIRROR` is needed because the direct Electron release download is
  very slow here; the npmmirror copy completed.
- Electron is not installed at the workspace root; it lives under
  `packages/happy-desktop-electron/node_modules/electron` (pnpm).
- The app prints benign `sandbox_extension_issue_file` warnings from the
  Electron helper on this machine.
- `portless proxy start -p 1355 --no-tls` avoids the sudo/TTY requirement of
  the default port 443 and the untrusted local CA; the renderer then loads over
  HTTP through the proxy.
- A local Happy Agent binary is not installed (`happy-agent` not found). The
  welcome/onboarding renderer does not need it; Local Happy setup and agent
  sessions will.
- Debugging/automation does not need Accessibility or Screen Recording: the
  Electron main process exposes CDP (`DevTools listening on ws://...`), and
  Playwright can connect to it:

  ```js
  const { chromium } = require('/Users/gnap/Worktrees/device-debug-cache/node_modules/playwright');
  const browser = await chromium.connectOverCDP('http://127.0.0.1:<devtools-port>');
  const page = browser.contexts().flatMap(c => c.pages())[0];
  await page.screenshot({ path: 'desktop.png' });
  ```

  The page target is `Happy Place Desktop` and loads through the Portless URL.
- Its `.github` workflows are nested and are not picked up by GitHub from our
  repository root.

## Current state

- `apps/happy-desktop` contains the tracked tree of `e00522d6` (118 MB).
- Dependencies are installed locally (`node_modules`, ~677 MB + Electron), not
  committed.
- The desktop dev process is running; the welcome screen was captured through
  CDP.
- `apps/happy-desktop` is untracked in the fork branch until we decide to
  commit the import.

## Running a DeepSeek Claude Code session (validated)

The desktop needs the **Happy Agent daemon**, not the legacy `happy` daemon:

- our legacy CLI daemon: `~/.happy/daemon.sock`, `daemon.state.json`, ports 55672/55673;
- Happy Agent: `~/.happy/agent/server.sock`, its own token and SQLite database.

They are separate processes and can run together. Happy Agent may import credentials
from `~/.happy`, but it does not own or replace our daemon's socket or session data.
For a fully isolated experiment set `HAPPY_HOME_DIR` for both Happy Agent and the
desktop launch and pass `HAPPY_AGENT_SERVER_SOCKET_PATH` /
`HAPPY_AGENT_SERVER_TOKEN_PATH`.

The GitHub release lookup is blocked here (HTTP 403), so the desktop cannot install
Happy Agent itself. The working setup was:

1. Build Happy Agent from source (`packages/happy-agent`, pnpm build).
2. Put a launcher at `~/.happy/dist/version/2026.11.9/happy-agent` (execs the built
   `dist/cli.js`), set `downloadedVersions`/`selectedVersion` to `2026.11.9` in
   `~/.happy/dist/config.json`, and run it with `HAPPY_HOME_DIR=~/.happy`.
3. Configure `~/Happy/Config/happy.toml`:
   - `[providers.deepseek] type="claude"`, `base_url="https://api.deepseek.com/anthropic"`,
     `auth_token`, `config_dir="~/.deepseek-claude"`;
   - `[harnesses.claude_code] providers=["deepseek"]`;
   - `[defaults] provider="deepseek"`, `model="claude-code/default"`, `effort="medium"`.
4. `~/.deepseek-claude/settings.json` carries the profile env
   (`ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`, the deepseek model names) for
   Claude Code itself.
5. Start the built daemon, then launch the desktop with the exact daemon socket/token
   env; Local Happy attaches instead of downloading.

Result: the desktop created a Claude Code agent, sent a message, and received
`DEEPSEEK OK`; the stored user message reports
`mode.providerId = "deepseek"`, `mode.modelId = "claude-code/default"`.
Screenshot: `.dev-loop/artifacts/happy-desktop/deepseek-session.png`.

The token-bearing files are local, mode 0600, and never committed.
