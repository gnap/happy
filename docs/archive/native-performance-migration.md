# Native performance and gradual migration

> Status: **archived — consolidated (2026-12-18)** into `docs/plans/native-migration.md`; kept for the full performance assessment, spike record, and Mac debug notes.

Status: assessment and proposed plan; no product code changed.

Scope: **iOS and Mac only.** Android is out of scope. The target is a gradual
move to native, not a permanent hybrid or a big-bang rewrite. Web stays on the
React Native/Expo client.

Related: `docs/upstream-ui-port.md` (visual layer),
`docs/mac-distribution.md` (Mac distribution) and
`.claude/skills/dev-loop/SKILL.md` (verification).

## Why native is on the table

The official clients moved to native for reasons that match our remaining
performance ceiling:

- `happy-ios` draws the home list and both chats on UltraList, not
  UICollectionView/FlatList; chat rows are planned and text is laid out off
  the main thread, with a bounded prepare/draw window.
- `AGENTS.md` sets explicit main-thread budgets: at most 1 ms per typical
  delta, 4 ms for a 1000-session catch-up, no block over half a 120 Hz frame.
  Every apply is signposted and benchmarked.
- The app ships a performance gym (`packages/happy-ios/docs/PERF-GYM.md`)
  that scrolls long, streaming and image-heavy conversations in the simulator
  and fails on frame budgets.
- The native Mac target is AppKit, not a WebView.

Our app still uses React Native `FlatList` for chat and `SectionList` for the
session list. The chat is inverted and carefully tuned, but message layout,
markdown, tool rendering and list work still share the JS/main-thread budget;
large sessions and streaming while scrolling are the obvious ceiling.

## What a native client does and does not buy

Buys:

- stable frame pacing for long histories, streaming text, images and diffs;
- native keyboard, selection, menus, gestures and text sizing;
- off-main sync/decrypt/merge and precise list changesets;
- lower memory and battery pressure for long-lived sessions;
- a real native Mac app instead of a Tauri WebView.

Does not buy:

- lower server/daemon latency; our wake/local-first work still matters;
- our channel semantics, local-first creation, LAN discovery or relay
  routing — those are ours and would have to be ported;
- our richer information architecture by itself: project/machine/host
  grouping, activity rail, profiles and channel status need native designs.

## The expensive part is not UI

The upstream native clients already implement account/auth, encrypted sync,
storage, reducer, chat rendering, composer, session list, settings and Mac.
Their own parity checklist is `packages/happy-ios/docs/FEATURES.md`.
What they do **not** have is our fork's differentiators:

- `localFirst`, `sessionUid`, `serverSessionId`, `daemonTag` (0 hits in native);
- LAN discovery/endpoints and our channel selection/failure semantics;
- our daemon-first create/registrar and wake window;
- our project/worktree/host grouping and machine-presence detail;
- the activity rail and its iOS drawer;
- profiles/environment variables and our model/permission controls;
- Tauri-specific Mac behavior and our release path.

Those live in roughly 18k lines of app sync/state TypeScript (excluding
tests) and in the CLI. A native migration has to reimplement them once in the
shared Swift core that iOS and Mac both consume (`HappyClientKit`), not just
restyle screens.

Feature triage before switching:

- upstream native has project/worktree grouping, tasks, bots, machines, git
  line counts, goal bar, rig activity bar, sub-agent activity, settings,
  markdown/tool rows and a Mac AppKit shell;
- it does not have our custom channel status/roster, local-first/alias model,
  profiles/environment-variable controls, inbox/friends UI (excluded on
  iPhone upstream), or the Mac feature set Tauri currently exposes;
- decide explicitly which of those are launch blockers for iOS and Mac before
  retiring the RN/Tauri clients.

## Hybrid UI: technical conditions

Two different hybrids are possible, and they have very different costs.

### A. RN shell + native islands (the workable one)

Keep Expo/React Native as the app, auth, sync, navigation and release; replace
one surface at a time with a native view.

Technical conditions in this repo:

- React Native 0.86 with the New Architecture already enabled
  (`newArchEnabled: true`), Expo 57, and a development build we control.
- Fabric native components and TurboModules are supported; a local Expo module
  (or a config plugin plus Swift sources) can register a native view. No Expo
  Go support, but we already use dev builds.
- iOS (UIKit) can implement the native side; web and Tauri Mac need a JS
  fallback. Mac is not an RN island platform for us; it is a separate AppKit
  target or stays Tauri.
- Data crosses the boundary as row models/plans, not as our store: JS still
  owns sync, channels, encryption, projects and the activity rail. Native only
  scrolls, measures and draws, and reports gestures/visibility back.

What is realistic to island:

| Surface | Gain | Effort |
| --- | --- | --- |
| Session list | medium | low if it is just a recycling list; high for full native cells |
| Chat transcript | largest | high: text layout, streaming, selection, tools, keyboard |
| Composer | medium | high: keyboard, IME, attachments, pickers |

The first step needs no custom native code at all: the app already depends on
`@shopify/flash-list` 2.0.2 and `@legendapp/list`, while `ChatList` uses
`FlatList` and `SessionsList` uses `SectionList`. Swapping those is a
"hybrid-lite" that uses native recycling and is measurable in days.

A true native transcript is feasible, but wrapping upstream's UltraList
directly is not a drop-in: it consumes HappyCore's planned rows and node
drawing, not an arbitrary RN list. It would need an adapter and a JS fallback
for web/Mac.

### B. Native shell + RN islands (the expensive one)

Build the upstream native app as the shell and embed RN for unfinished
screens.

- RN core supports brownfield embedding (`ReactNativeHost` / React Native
  Factory), and Expo has documented approaches for existing native apps, but
  Expo Router + Expo modules in an embedded host is not a first-class path; it
  needs lifecycle, navigation, bundle and auth work.
- The native shell must own account, sync and session state; the RN screens
  would need a projection of that state, or a second copy of it. That is
  exactly the complexity the native rewrite was meant to remove.
- On Mac, our current shell is Tauri (a WebView); the upstream Mac is AppKit.
  AppKit cannot host React Native for macOS in this stack, so Mac would have
  to be native or stay Tauri. There is no useful "hybrid" for Mac here.

This is only worth it if the native shell is already the product and a few RN
screens are temporary. It is not a good first step from our current app.

### Verdict

Hybrid is technically possible, but only **RN shell + a native transcript
island** is a sensible transition. Do the recycling-list swap first, measure,
and only then pay for a native transcript if the budget still fails. Do not
start with a native shell that embeds RN.

## Options

| Option | What it means | Performance | Cost / risk |
| --- | --- | --- | --- |
| A. Native clients as the base | Take upstream iOS and Mac AppKit, port our channel/local-first/grouping/rail/profile features into the shared Swift core | Best | Two native UI targets, long, feature drift, Mac needs parity work |
| B. Native islands inside RN | Replace only the chat list, session list and maybe composer with native Fabric views; keep JS logic | Good for hot lists; not full native feel | Two native implementations; Mac/Tauri can't use them; bridge complexity |
| C. RN performance work first | FlashList/LegendList, virtualization, startup/cache work, measurements | Unknown; possibly enough | Lowest cost; ceiling remains |
| D. WebView/native hybrid shell | Native shell embeds RN for lagging areas or vice versa | Mixed; two runtimes | Highest complexity; avoid initially |

## Recommendation: two tracks and a decision gate

Do not start with a big-bang rewrite, and do not choose native on vibes.
Run a short measurement track and a native spike in parallel, then decide with
numbers.

### Track 0 — establish the RN baseline

Status 2026-12-07: both halves of the timing track are automated — see
[`performance-automation.md`](performance-automation.md). Web:
`node scripts/dev-loop.mjs --perf` covers cold/warm open, cache hydration,
older-page paging, frame pacing and JS heap on the 2,000-message fixture. iOS:
`node scripts/ios-sim-loop.mjs --perf` uses a clean install, server-only channel
and the cold/warm large-session flow, and reports the App's phase timings from
the Metro log. A dev-only Frame Probe (toggled in Developer Tools) adds two
signals: JS rAF and Reanimated's UI-thread `useFrameCallback`. First numbers:
JS p50 16.7 / p95 ~17 ms; UI p50 16.7 / p95 16.7 ms. The warm JS max
(~250–280 ms) occurs a few seconds after mount, during the swipe to the old
edge; React commits top out at ~83 ms, and the UI signal is ~90 ms warm (up to
~129 ms cold). A
reusable Hermes profile (`scripts/ios-hermes-profile.mjs`) attributes the run's
self-time to Fabric `completeRoot` (~782 ms), context propagation (~398 ms),
`createTask` (~343 ms) and young-gen GC (~184 ms). Its first run also exposed
the frame probe's own cumulative sort (515 ms), now fixed with a 600-frame
rolling window. The next optimization is the list/row update path (window
recycling), not crypto or cache.

First findings: on web the session-list fetch's per-session `yieldTask()`
dominated its decrypt phase (21 ms keys + 41 ms metadata for seven sessions); a
work-budgeted yield plus skipping keys already restored by the cold-start cache
brought the same fetch to 6 ms. The iOS lane first appeared to show 74 ms of
native metadata decryption, but splitting work from the cooperative yield showed
the real numbers: **71 ms wall, 12 ms work, 34 ms yield** on the warm fetch —
the wait is the main thread rendering/hydrating, not crypto. The session-list
cache save measures **1.1–1.3 s**, waiting behind the SQLite preload/queue
(~1.2 s) rather than the write. The iOS lane also exposed and fixed a cold-start
race where a session opened before its key batch skipped its message fetch
permanently.

Use the isolated dev loop and a fixed fixture set:

- cold launch to usable home;
- open a 2000-message chat cold and warm;
- fling to top/bottom, slow drag;
- stream a reply while scrolling;
- switch sessions while a reply streams;
- long history paging;
- memory after 10 minutes of streaming.

Record frame times, JS thread stalls, time-to-first-row, memory and battery
proxy. Add budgets so regressions fail a run, mirroring the native gym.

### Track 1 — cheap RN wins (2 weeks or less)

- Move the session list and chat to a recycling list already in the
  dependency tree (`@shopify/flash-list` / `@legendapp/list`), measuring each
  change.
- Audit render paths: message identity, reducer projections, list item
  identities, `SessionsList` element reuse, markdown/tool memoization.
- Keep the existing inverted-chat behavior; do not regress scroll/keyboard.
- Re-run Track 0 and record the delta.

This gives an honest answer to "how much of the gap is RN's list layer versus
our JS work?" before committing to native.

### Track 2 — native iOS spike

Use `packages/happy-ios` at upstream `main` as the codebase, not a rewrite
from scratch:

1. Build it locally (XcodeGen + Xcode; SwiftPM dependencies need network
   access).
2. Point it at our isolated happy-server/account and verify it lists a real
   session produced by our CLI/daemon.
3. Read and send one message; open a long fixture chat.
4. Measure the same Track 0 scenarios and compare.
5. Spike only the first missing differentiator: the channel layer or project
   grouping, whichever blocks the session list first.

Native fixture harness (no account needed):

```bash
cd packages/happy-ios
xcodegen generate
xcodebuild -project Happy.xcodeproj -target HappyChatHarness -configuration Debug \
  -sdk iphonesimulator -derivedDataPath .build-sim build

xcrun simctl install <udid> .build-sim/Build/Products/Debug-iphonesimulator/HappyChatHarness.app
xcrun simctl launch <udid> com.slopus.happy.chat-harness -fixture markdown
xcrun simctl io <udid> screenshot native-chat.png
```

`-fixture` accepts `markdown`, `tools`, `question`, `sending`, `long`, `live`,
`diagrams`, `giant`, `showMore`, `newFile`, `empty`. For home, the same
harness accepts `-screen home -grouping flat|project -sessionCount N
-archiveCount N -secondMachine`; `-screen groupedHome` opens the task/project
sidebar fixture. These are the reference renders for the visual port.

Network note from the first spike: the LiveKit WebRTC binary artifact
(`webrtc-xcframework` release zip) was effectively undownloadable on this
machine (measured ~0.8 KB/s), and resolving the full package graph stalls on
it. Two workarounds:

- Mac-only spike: temporarily remove the ElevenLabs/UltraView/Lottie/
  GoogleSignIn package products and build `Happy Mac`, which only needs
  `HappyClientKit` (GRDB, tailcat, swift-crypto).
- iOS chat spike without voice: remove the ElevenLabs package and exclude
  `HappyUI/Call`, adding a no-op `CallController` stub for the few call sites
  in Home/Header. This keeps UltraView/Lottie/GoogleSignIn and the chat UI.

Do this in a throwaway branch/checkout; never commit the pruned manifest.

What the first spike actually produced (upstream study worktree, uncommitted):

- `HappyMac` built successfully after pruning the UI-only packages; the AppKit
  binary launches. The native Mac screenshot test did not run (Xcode's
  `testmanagerd` connection failed), so there is no Mac capture yet.
- The iOS chat harness built successfully with the voice-free patch:
  - remove the ElevenLabs package from `Package.swift`;
  - exclude only the four voice files (`CallController.swift`, `CallProbe.swift`,
    `ElevenLabsCallConnection.swift`, `ElevenLabsConversation.swift`);
  - add a no-op `CallController` stub for the rest of the UI;
  - exclude `Harness/CallLiveCheck.swift` and `Harness/SplitAppHarness.swift`
    (and its branch in `ChatHarness.swift`), which import LiveKit.
- Native renders were captured for `markdown` (light/dark), `tools`, `live`,
  `long`, `sending`, home flat/project and grouped home; see
  `docs/upstream-ui-port.md` and `.dev-loop/artifacts/upstream-native/`.
- The full native dev app built too. With the custom server set to
  `http://127.0.0.1:3305` and the isolated account restored by secret key, it
  listed the session created by our CLI, opened it as **online**, and showed
  the machine and path. A message typed in the native composer reached the
  CLI: the native app showed the bubble with its check and moved to
  "spelunking…", and the isolated CLI log contains the text. This proves
  read/list/send compatibility with our server, account and CLI at the
  session level.
  - `.dev-loop/artifacts/upstream-native/app-home-real-session.png`
  - `.dev-loop/artifacts/upstream-native/app-real-session.png`
  - `.dev-loop/artifacts/upstream-native/app-real-session-sent.png`
- This proves the UI half of the native client can be built and exercised
  locally without the full WebRTC dependency, and that the current protocol is
  enough to read our sessions. It does not yet prove our channel/local-first
  layer can be added without larger changes.

### Mac debug lane

The Mac app is sandboxed and this machine has no Screen Recording or
Accessibility permission, so `screencapture`, System Events and the usual
UI automation do not work. Debug it from inside the app instead:

```bash
open -n --env HAPPY_MAC_SCREENSHOT=mac-window.png \
  packages/happy-ios/.build-mac-spike/Build/Products/Debug/HappyMac.app
```

- `HAPPY_MAC_SCREENSHOT` is a file name, not an absolute `/tmp` path: the
  sandbox cannot write `/tmp`. The app writes it under
  `~/Library/Containers/com.slopus.happy.native.mac.dev/Data/tmp/`.
- It also writes `happy-mac-capture.log` there: env, window number,
  visibility/frame, the process's ScreenCaptureKit windows, and success/error.
- The capture uses `SCShareableContent.currentProcess`, the same API as the
  upstream `HappyMacTests` screenshot test, so it needs no TCC prompt.
- Run the app through `open`/LaunchServices; executing
  `Contents/MacOS/HappyMac` directly exits silently in this setup.
- The first screen is the AppKit welcome ("Happy Engineering / Create
  account / Restore existing account… / Server settings…"). There is no
  session until an account is signed in and a server is chosen.
- Ad-hoc Mac builds can block in `SecItemAdd` while Keychain re-authorizes a
  changed code requirement. For the debug lane set
  `HAPPY_MAC_EPHEMERAL_KEYCHAIN=1`; an in-memory backend keeps the account for
  the run. `HAPPY_MAC_RESTORE_KEY` + `HAPPY_MAC_SERVER_URL` then restore the
  isolated account without UI automation.
- **Rendering bug found and fixed in the spike:** `FlippedView.draw` painted
  an opaque window background over the whole content view. In this
  layer-backed AppKit build it covered the sidebar, so the app looked like a
  blank page with only the conversation area. Removing the custom opaque draw
  (let the window background provide it) makes the sidebar, its session row and
  the chat render. Rebuilds after this show the real session list and chat.

Captured:

- `.dev-loop/artifacts/upstream-native/mac-welcome.png` — welcome screen;
- `.dev-loop/artifacts/upstream-native/mac-signed-in.png` — signed-in sidebar
  with the isolated session;
- `.dev-loop/artifacts/upstream-native/mac-real-chat.png` — the native Mac chat
  opened on our CLI session, including the message sent from the native iOS app
  (the API error is the dev session's dummy model endpoint).

The debug hooks are saved as
`.dev-loop/artifacts/upstream-native/mac-debug-spike.patch` and
`InMemoryKeychainBackend.swift`.

If the spike cannot connect to our daemon/session model without changes, that
is the key estimate for Option A.

### Decision gate

After Track 0/1/2:

- If RN list work closes most of the perceived gap, stay on RN and keep native
  as a later option.
- If native is decisively better and the spike proves protocol/feature
  compatibility, start Option A with iOS, not all platforms.
- Do not start Mac UI parity until iOS is shipping internally with our
  channels and grouping; the shared core is the leverage for Mac.

## Where our channels plug into the native core

The upstream core already has the seam we need:

- `HappyCore/Networking/HTTPTransport.swift` defines `HTTPTransport` (send,
  image limits, upload progress) and a `URLSessionTransport`.
- `HappyCore/Realtime/WebSocketTransport.swift` defines `WebSocketConnector`.
- `HappyCore/AgentConnection/HTTP1.swift` defines `AgentTransport`.
- `AccountSession.Dependencies` takes the transport and connector, and
  `AccountSession` builds `HappyAPI`, the Socket.IO realtime client and the
  sync engine on top of them.

That gives us a clean seam for routing individual HTTP requests and for the
socket constructor, but it is not the whole story: `HappyAPI` is built around
one account `serverURL`, and `AccountSession` holds one server Socket.IO
connection. Our model routes per session/machine and holds LAN/relay sockets
per machine, so a native port still needs a higher-level `ChannelRouter` (or
reuse of the upstream AgentConnection model) rather than only a transport
wrapper.

The closest existing native model is `HappyCore/AgentConnection`: it owns
several computers, each with its own `SyncEngine`, transport, event stream and
pairing. That is structurally what our channels need, but it speaks the newer
Agent protocol, not our legacy daemon/LAN/relay protocol. The migration
therefore has a real choice: implement our legacy per-machine channels in
that shape, or move the daemon side to the Agent protocol first. The former
preserves our infrastructure; the latter is a separate, much larger change.

Local-first creation/adoption also still needs store/session changes
(aliases, pending rows, registrar replay). The transport protocols make the
HTTP half tractable; the socket/channel routing and the local-first row model
are the real work.

## Repository shape if native wins

Keep both clients in this repository:

- `packages/happy-app` — the existing Expo/React Native client for web, and the
  fallback iOS/Mac client during the transition.
- `packages/happy-ios` — the upstream native package, pinned to a known commit
  and added as a sibling (iOS UIKit + Mac AppKit). Do not bring the Android
  package, the Rust server, or the upstream product surfaces we do not use.
- `packages/happy-wire` — the shared protocol; keep the TS and Swift sides
  pinned to the same fixtures so a client change cannot drift.

Keeping them together makes the protocol compatibility test (native reads and
sends through our CLI/server) part of the same CI and history. A separate
native branch would let the two drift, and our channel/local-first contract is
exactly what must not drift.

## If native wins: migration order

1. **Shared client core first.** Port the channel/local-first/presence layer
   into `HappyClientKit` with protocol fixtures and tests. iOS and Mac both
   consume it; no second core.
2. **iOS parity**: project/machine/host grouping, activity rail, profiles,
   model/permission controls, wake/send semantics. Keep the RN app installed
   as a fallback.
3. **Internal beta** on TestFlight against the same server/CLI; both clients
   can coexist because the wire protocol is unchanged.
4. **Mac native** once AppKit reaches parity for the features our Mac users
   actually use (attachments, rich markdown/diff, model controls, files).
   Until then, Tauri remains the Mac client. See `docs/mac-distribution.md`.
5. **Web stays React Native/Expo.** Native does not replace it; keep the web
   build on the existing codebase.

## Architecture prep that helps either path

Before writing native code, make the client services portable:

- define a small interface for session transport/channel selection,
  local-first create/adopt, presence and wake/outbox semantics;
- keep encryption and wire types in `happy-wire` with fixtures;
- add contract tests that run against a fake daemon and the isolated server;
- make the dev-loop able to drive both clients through the same account,
  session and fixtures.

This is the pending "network layer driver" refactor, and it is the difference
between a native port that reuses behaviour and one that re-derives it.

## Risks

- **Two native UIs plus web**: iOS UIKit, Mac AppKit, and the RN/Expo web
  client. Release, testing and feature parity costs grow; iOS and Mac must
  share `HappyClientKit` rather than growing two cores.
- **Our channel semantics are the hard part**, not the pixels. Underestimating
  LAN discovery, relay routing, local-first adoption and wake/send retries is
  the main schedule risk.
- **Mac parity**: upstream Mac is explicitly not full parity; replacing Tauri
  too early would remove features.
- **Two sources of truth**: if both RN and native ship, every behaviour change
  needs a decision about which clients get it. Use the wire/fixtures as the
  contract.
- **Performance claims need devices**: simulator numbers are not enough for
  scroll, keyboard, thermal and battery. Budget time for real-device runs.

## Immediate next steps

1. Restore the dev-loop web/iOS services and build the Track 0 fixture set.
2. Run the RN baseline and land the two cheap list experiments.
3. Get the native iOS spike building and paired to the isolated account.
4. Compare and decide at the gate above.
