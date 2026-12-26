# Official-client visual reference

Status: reference notes from running both official clients. The workstream status and batches
remain in `upstream-port-assessment.md`.

Date: 2026-12-05.

This is what the official clients actually are, what was measured from a running build, and what
can and cannot be carried into our React Native app. It is the evidence behind Batch A (page
surfaces) and Batch C (visual foundations).

## 1. What was built and run

### Happy Desktop

- Source: `slopus/happy-desktop` (`e00522d6`), a separate Electron repository, imported under
  `apps/happy-desktop`. It is not part of our App.
- Runtime: sandboxed `HOME` under `/var/folders/.../hds/default`, Vite on `4861`, Electron with
  CDP on `9222`, Happy Agent 2026.11.10 from the sandbox's `~/.happy`.
- Agent: the sandbox `happy.toml` uses a DeepSeek provider (`type = "claude"`,
  `base_url = "https://api.deepseek.com/anthropic"`) and the agent really ran a turn (3m 7s,
  one `AskUserQuestion` tool call, a permission card, and a settled summary).
- Screenshots (`.dev-loop/artifacts/`):
  - `desktop-main.png` — home, sidebar, composer;
  - `desktop-agent-output.png` — permission card while a turn waits;
  - `desktop-settled-turn.png` — a settled turn: tool row, prose, `Completed in 3m 7s`;
  - `desktop-inspector-files.png` / `desktop-inspector-activity.png` — the tabbed secondary
    pane (Activity / Files, segmented All Files / Changes, search, changed-file count).

### Upstream native iOS

- Source: `slopus/happy` `d57625f3`, `packages/happy-ios`; native Swift/UIKit, iOS 26, GRDB and
  UltraView/UltraList. XcodeGen generates `Happy.xcodeproj` from `project.yml`.
- Debug product: `com.slopus.happy.dev`, "Happy (dev)". Built with `xcodebuild` for the
  dedicated simulator and installed there.
- It is signed in to the isolated account at `http://127.0.0.1:3305`. The account was linked by
  approving the app's own `happy:///account?…` QR from the isolated web account; no secret was
  typed into the simulator. Home shows the two `agent-workspace` sessions the isolated CLI
  created.
- Unpatched, the native client renders the same user prompt sent from the web
  (`Reply with exactly: DeepSeek ready`), but renders the assistant text from that CLI session as
  **“This message can't be shown here (session.unknown.text)”**; the web client shows
  `DeepSeek ready`. This is a decoder-shape gap between the native build and the current CLI's
  session envelope, not a visual choice. See "Protocol compatibility" below.
- With the local reference decoder patch described there, the same conversation renders
  `DeepSeek ready` in the native chat. Screenshot `native-ios-session.png`; the unpatched row is
  kept as `native-ios-session-unsupported.png`.
- The client is a native reimplementation of the existing React Native client's screens and
  semantics, with its own high-performance list/rendering stack. The **new iOS and Desktop share
  one design language** (Figtree, glass/pill/material vocabulary, the same spacing and
  hierarchy). That unified language is our target.
- The native source contains screens in two **states**, not two designs: screens already migrated
  to the unified design (`Fonts.ui`/Figtree, `Agents/*`, `NewWorkPanel`, the new composer) and
  screens still on the pre-migration tokens (`TextStyles`/IBM Plex, system chrome). The
  `Legacy*` prefix names the relay/account code path, not a design family; a `Legacy*` screen can
  carry the new design (the App Store new-session compose is `LegacyComposeStart` +
  `NewWorkPanel`). Do not port a pre-migration screen as a design target. The exact map is
  [`native-ios-reference-map.md`](native-ios-reference-map.md).
- The App Store new-session screen is the empty-chat compose (`LegacyComposeStart` +
  `NewWorkPanel` + `SessionComposerView`), not the home dock focus
  (`HomeDockFocusViewController`) and not the old RN new-session page
  (`NewSessionViewController`/`NewSessionScreenLayout`). The App Store screenshot supplied on
  2026-12-06 is the new-design evidence for it.
- The native screenshots captured from the earlier reference build
  (`.dev-loop/artifacts/native-ios-home.png`, `native-ios-session.png`) show **pre-migration**
  screens. They remain useful for protocol/render evidence and for what the native app is
  leaving behind, but they are not the visual target. The new-design capture is the current App
  Store app; Desktop is the wide reference for the same language.
- Screenshots (`.dev-loop/artifacts/`): `native-ios-start.png` (grain + cloud start),
  `native-ios-home.png` (pre-migration Happy CLI home), `native-ios-restore-qr.png`,
  `native-ios-session.png` (pre-migration rendered reply),
  `native-ios-session-unsupported.png` (the unpatched decoder's row).

### Our App

- Isolated web loop: 17/17 Playwright tests green after the changes below.
- Isolated iOS simulator: `.maestro/home-layout.yml` passes in portrait, landscape and session;
  the session page and its inspector are captured there.
- Turn-fold acceptance baseline (2026-12-26): fixture `/dev/turn-fold-baseline`, Web assertions
  in `smoke.test.ts`, native flow `.maestro/turn-fold-baseline.yml`, and screenshots
  `.dev-loop/artifacts/turnfold-baseline-{web,ios}-*.png`; semantics and known deltas are in
  `docs/plans/turnfold-rendering-baseline.md`.

### Reproduction notes

The native iOS build lives outside our App and is not part of the normal loop:

```bash
cd .dev-loop/reference/happy-upstream/packages/happy-ios
xcodegen
xcodebuild -project Happy.xcodeproj -scheme Happy -configuration Debug \
  -destination 'platform=iOS Simulator,id=<udid>' \
  -derivedDataPath /tmp/happy-env-setup/ios-native-build \
  -onlyUsePackageVersionsFromResolvedFile build
```

- `-onlyUsePackageVersionsFromResolvedFile` stops Xcode's repeated "update" fetches; without it
  the resolver can fail on a transient empty GitHub reply.
- If SwiftPM still stalls, pre-seed `~/Library/Caches/org.swift.swiftpm/artifacts/` with the
  binary-target ZIPs (the cache name is the URL with non-alphanumerics replaced by `_`) and
  pre-clone the two submodules (`livekit/protocol`, `swiftlyfalling/SQLiteLib`) into the
  `SourcePackages/checkouts` tree.
- Point the app at the isolated server before first launch by writing
  `custom-server-url = http://127.0.0.1:3305` into the app's
  `Library/Preferences/server-config.plist` (`server-config` UserDefaults suite).
- Sign in through the app's own Restore Account QR and approve it from the isolated web account;
  that keeps the account secret out of the simulator console and Maestro logs.

## 2. Desktop: principles worth carrying

`apps/happy-desktop/DESIGN.md` is unusually explicit; these are the parts that apply to a
cross-platform RN client:

- **Nothing jumps.** An element nobody is moving changes position only through one deliberate
  glide. Server echoes, duplicate replies and background row changes move nothing. This is the
  highest-priority interaction rule.
- **Stable positions.** A control lives in one place in every row and state. Hover, focus and
  status changes reveal or recolour; they never move, resize or replace a control. Reserve the
  box for anything that can appear.
- **Sentence case** for headings, labels and buttons. No uppercase transforms.
- **No truncation** for headings, menu items, buttons or settings labels. Truncation is for
  unbounded user content (paths, branch names, titles), with the full value reachable elsewhere.
- **One shared hover shape**: a 6px rounded rectangle with the ripple fill. Hover-only controls
  are a desktop affordance and must have a touch/long-press equivalent in our app.
- **Full-bleed scrollports.** Scrolling owns the whole allocated region; spacing, centring and
  readable measures live in an inner wrapper. A fixed header above a scrollport draws no rule;
  a short fade marks the edge once content scrolls under it.
- **Dialogs hold their frame.** Width and top edge are chosen once for a flow; only the bottom
  edge moves. Close stays, Back is a header control, the footer carries only forward motion.
- **4px grid**, 8px rhythm for spacing and 16px for large layout. One-pixel rules and optical
  corrections are the only exceptions.
- **Nested rounded corners** are parallel: `inner = max(0, outer - inset)`, with equal horizontal
  and vertical insets. A pill or a filled circle is exempt.
- **Reduced motion** keeps arrival/departure fades but drops travel and scale.
- Errors prefer one way out (ask the agent), not a diagnostic button bar.

## 3. Desktop: measured geometry and type

Measured at a 1280 x 792 CSS viewport, 2x DPR, from the running renderer:

| Element | Measured value |
|---|---|
| Feature rail | 56 px wide |
| Navigation sidebar | 288 px default, resizable; window controls reserve the 40 px title band |
| Secondary pane | 340 px default, min 280, grows by drag (observed 468 px) |
| Content column | 880 px, centred in the lane (composer outer 848, dock inner 880) |
| Chat heading measure | 1120 px |
| Message row | padding 16 px 20 px, 12 px column gap; grouped rows 4 px vertical |
| Own bubble | max-width 76%, padding 10 px 12 px, radius 10 px, `#f0eee6` / `#2c2c2e` |
| Own time | outside the bubble, 11 px mono, line-height 22 px |
| Author / trace | 14/20 semibold; 11/16 mono, secondary ink |
| Prose | 16/24; tool rows 14/20; turn summary 14/20 with a 20 px copy control |
| Composer surface | `#f5f5f5` / `#303030`, radius 16, input padding 20/19/24, toolbar 40, footer 28 |
| Send | 32 px disc, `#c0c0c0`, arrow |
| Tab strip | 40 px high, icon 16, label 13/18 medium, 0 10 padding, 6 gap, 2 px underline |
| Sidebar row | 32 px high, 6 px panel inset, 10 px row padding, 20 px leading slot |
| Radii | 6 controls, 8 content, 10 cards/bubbles, 14 large shells, 999 pills |
| Type | Figtree variable for UI, JetBrains Mono for code and counters |

Colors are flat role tokens, not alpha compositing: light `surface #fff`, `groupped #f5f5f5`,
`text #000`, `text-secondary #49454f`, `divider #eaeaea`; dark `surface #212121`,
`groupped #1e1e1e`, `divider #292929`. Link teal is `#2baccc`; primary actions are black. Our
`theme.ts` default branch already carries these exact values.

## 4. Native iOS: adaptive rules and behaviour

- One stack on iPhone; a `UISplitViewController` double column on iPad at a **768-point** regular
  width, not an orientation check. Below 768 it is the phone app. The split does not depend on
  height, so the keyboard never collapses it.
- Sidebar width is 30% of the window, clamped 340–360; the main panel keeps at least a phone's
  width. Sidebar chrome is the desktop shape: account switcher in the bar, search at the top of
  the list, settings and a prominent compose pill in the bottom bar.
- The main panel reads at 800 points, centred; a wide panel is never stretched. This is the
  native iOS measure, not Desktop's 880.
- Phone portrait keeps the phone header; a narrow window collapses to the same phone stack.
- Fixed text sizes today (Dynamic Type is not wired). The unified design uses Figtree; screens
  not yet migrated still bundle IBM Plex Sans/Mono and system chrome. iOS grouped palette
  (`#F2F2F7` light grouped, `#000` dark), glass header/composer, no pull-to-refresh.
- The list and chat use UltraList with off-main-thread measurement, an inverted list, anchor
  preservation and approximate heights. Rows must not move while new work arrives. This is the
  behaviour we already approximate with FlashList plus the reducer; it is not worth
  reimplementing.
- Assets are directly reusable in RN: Lottie scenes (`boba.json`, `owl.json`, state scenes),
  Clay icons and the brand/wordmark art. Our app already bundles `lottie-react-native`,
  `expo-blur`, Ionicons and Octicons.

## 5. What we changed after measuring

- Web/Tauri content now reads at Desktop's **880 px** column (tablets keep the native iOS
  800 px). The sidebar and the inspector both open at **288 px**, mirroring each other; the
  inspector's drag floor is 240. The inspector, not the old 240 rail, is the right-hand surface.
- A phone in landscape keeps the navigation sidebar and the conversation; the inspector column
  appears only at 1000 points and wider. At 874 points three 288 px columns left a 298 px chat,
  which is not a readable column. The inspector remains available from the header as the same
  swipe-over drawer. Tablets/desktop show the column from 1050 (with the navigation sidebar) or
  860 (without it).
- The composer text field has a stable `composer-input` test id. Maestro flows no longer assert
  the localized placeholder (`Type a message ...` vs `输入消息...`).
- The inspector fixture still fixes its own 280 px width so its screenshot is stable; production
  uses the 288 default.
- The upstream native iOS client is installed on the loop simulator, pointed at
  `http://127.0.0.1:3305`, and signed in to the isolated account through its own QR link. It
  lists the two `agent-workspace` sessions. Its CLI chat shows the user prompt but renders
  the assistant text as `session.unknown.text`; the web client shows the same response. That is
  a protocol-shape gap in this native build, not a visual finding, and it is why the native
  screenshots capture the home and the prompt rather than a fully rendered agent reply.

## 6. Architecture decision

Keep the React Native client.

- Desktop is Electron + React DOM. Our Mac build is Tauri + RN Web. The renderers share a
  browser, not a component tree: copying `happy-desktop-ui` components would create a second UI
  stack and would not run on iOS/Android. Port its **tokens, measurements, state rules and
  assets**, not its code.
- Native iOS is UIKit with hand-measured frames and a custom list engine. Embedding or porting
  it means a second native client, which the assessment already rejects. Reuse its **adaptive
  thresholds, interaction rules and assets**, not its implementation.
- Our platform-specific theme branches are the key asset: iOS keeps its native grouped palette
  and 800 px column; web/Tauri take Desktop's neutral palette and 880 px column; the component
  tree is one.
- Do not chase: native liquid-glass headers, Metal/grain shaders, UltraList's async text
  measurement, Telegram's inverted-list engine, the desktop drag-and-drop sidebar chaos test, or
  Pierre's shadow-DOM code renderer. These are implementation-specific and high cost; the visual
  result can be approximated with existing RN primitives (`expo-blur`, Lottie, FlashList,
  Reanimated) at a fraction of the work.
- Do chase (cheap, visible): the 880/1120 measures, 288 panels, 4 px rhythm, Figtree sizes,
  bubble geometry, flat row anatomy, diff palette, Lottie/brand assets, and the "nothing jumps"
  / stable-position discipline.

## 7. Remaining visual deltas (for Batch A/C)

| Delta | Cost | Decision |
|---|---|---|
| Own bubble foot: Desktop puts the 11/22 mono time outside and left of the bubble; ours keeps clock/marks inside, Telegram-style | Medium — changes message-detail layout, delivery marks and long-press copy | Review as an explicit product choice; do not half-change |
| Inspector tab strip: Desktop is a 40 px inline icon+label row at 13/18; ours is a stacked 10 px label in four equal columns | Low in a wide panel, high in the 240–288 drawer because four inline labels do not fit | Keep stacked in the narrow drawer; adopt inline tabs when there is room (≥ 320) |
| Composer footer and dock: Desktop has a 28 px footer bar (`Auto`, context meter, send hint); ours is more compact | Medium — the footer carries real product state | Port the footer contents, not the full 155 px dock, on wide layouts |
| File browser: Desktop has All Files / Changes scopes, search, tree/list modes; ours is a flat changed-file list | Medium | Batch A: add scope and search; tree mode only if it earns its keep |
| Diff palette and inline syntax: Desktop uses Pierre's tokens and inline add/remove highlighting | Medium | Adopt the role tokens first; richer highlighting only if the current renderer proves insufficient |
| Desktop hover controls | Low visually, high in interaction work | Always pair with a touch/long-press path; never hover-only |
| Header/chrome capsule | High | Keep our header; the assessment already records this choice |

The next review should decide the bubble foot and tab-strip shape, because both are visible at
once and both trade Desktop fidelity against our existing touch/TELEGRAM-style choices.

## 8. Protocol compatibility (evaluated 2026-12-05)

The session protocol itself is compatible: our CLI and the native client use the same
`role: 'session'` envelope, the same event names, and the same `turn`, `subagent`, `usage` and
`result` fields. The failure is in the upstream native client's Swift decoder, which is stricter
than `happy-wire` in two places.

Evidence, from the actual envelope stored for the `DeepSeek ready` turn
(`.dev-loop/cli/session-log/...`) and the native `HappyWire` sources compiled unchanged:

```
usage: { input_tokens: 13776, cache_read_input_tokens: 0,
         cache_creation_input_tokens: 0, model: "deepseek-chat" }
FAIL DecodingError.keyNotFound: Key 'output_tokens' not found ... Path: usage
```

`sessionInferenceUsageSchema` makes every usage field optional, and our CLI deliberately omits
`output_tokens` on the first envelope of an inference; the turn-end rollup carries it. Native
`SessionUsage` declares `outputTokens: Int` (non-optional), so the whole envelope fails and the
text becomes `session.unknown.text`.

The second gap is tool output. `sessionToolCallEndEventSchema` allows any JSON `result`; our CLI
sends the provider's result (often an array or object). Native `SessionEvent.toolCallEnd` declares
`result: String?`:

```
FAIL DecodingError.typeMismatch: Expected to decode String but found an array. Path: ev.result
```

The official CLI (upstream `main`) avoids both failures by spreading the raw provider usage
(which includes `output_tokens`) and by omitting `result` from its session `tool-call-end`. Our
CLI is a superset: it omits the zero output count and carries structured tool output because our
App renders it.

### Options

1. **Fix the native decoder (recommended).** Keep our protocol and make the native reader match
   the wire schema:
   - `SessionUsage`: decode both token counts with `decodeIfPresent(_:) ?? 0`.
   - `SessionEvent.toolCallEnd.result`: `JSONValue?` instead of `String?`; the normalizer already
     has a `JSONValue` result slot, so it becomes `value: result ?? .null`.
   This is two files and three small changes. With it applied locally, the same native build
   renders `DeepSeek ready` from our untouched CLI and serves the full tool-result shape. The
   upstream `main` still has the strict types, so this is a local reference patch, not something
   we can rely on from the shipped official app.
2. **CLI compatibility shims (not recommended).**
   - Add `output_tokens: 0` to inference usage: schema-legal, and it would make text render on
     the official native build. It does not fix tools.
   - Stringify `result`: would make tools decode, but our App and the wire's typed tool output
     expect structured JSON; it would degrade our own transcript and the reducer. Rejected.
3. **Accept partial compatibility.** Use the official native client for home/start/session-shell
   reference only; do not treat its chat as a supported target. This is acceptable while the
   native client is only a visual reference, but it leaves the protocol split.

Recommendation: keep our CLI and wire schema as they are; if the native reference is needed for
more than shell screenshots, carry the decoder patch locally (as we did) or land it upstream. Do
not contort the producer to a strict reader. For our own RN clients nothing changes.

The producer compatibility in [`session-wire-compat-plan.md`](session-wire-compat-plan.md) now
emits `output_tokens`, `claudeUuid` and JSON-string tool results with `resultEncoding` for new
messages. An **unpatched** native reader decodes those new envelopes (verified with the Swift
probe); the local decoder patch is still required for rows stored before that change.

The local patch is confined to the ignored reference checkout, not our product tree:

- `packages/happy-ios/Sources/HappyWire/SessionProtocol.swift`
- `packages/happy-ios/Sources/HappyCore/Chat/ChatNormalizer.swift`
