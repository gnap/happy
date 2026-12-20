# Batch C — visual foundations

Status: review, 2026-12-07. No code changes in this document.

This batch absorbs the **foundation** of the unified design, not new screens:
the material vocabulary, the shared colour roles, and the icon set. It follows
the rule in `docs/upstream-port-assessment.md`: review, refine into small
steps, then implement with dev-loop verification.

Sources of truth:

- the unified new iOS design: Figtree, the glass/pill/material vocabulary,
  native grouped surfaces (`docs/native-ios-reference-map.md`);
- Desktop (`apps/happy-desktop/packages/happy-desktop-ui/src/theme.css`,
  `styles/diff-surface.css`, `styles/change-stats.css`) for the wide layout
  and the Pierre diff frame;
- our single RN App (`packages/happy-app`).

## C0 — audit findings

### 1. Glass is the real foundation gap

The design vocabulary says "glass header/composer", but the current build is
opaque almost everywhere:

- `FloatingOverlay` is the only component using `BlurView`. It renders the
  blur only on iOS; on web/Tauri the `glass` variant falls back to
  `theme.colors.surface`, so the composer menus are not glass in the Tauri
  build either.
- `ChatHeaderView` draws the phone back circle, title capsule and inspector
  circle with `backgroundColor: theme.colors.surface` and a hairline. They
  are called the glass capsule in the plan, but there is no blur or
  translucency.
- `IosHome`'s floating compose button is an opaque `surface` circle.
- `AgentInput`'s card uses `theme.colors.input.background`; it is not glass.

The native primitive is already available and unused: `expo-glass-effect` is
a dependency and is in the Podfile lock, but no source imports it.
`GlassView`/`GlassContainer` are backed by `UIGlassEffect` and
`UIGlassContainerEffect` on iOS 26; on older iOS/Android/web they fall back to
a plain `View`. `expo-blur` is a different primitive (native
`UIVisualEffectView` + `UIBlurEffect`), not Liquid Glass.

This is the highest-impact item: the material is visible on every chat screen
and every floating control.

### 2. The diff palette is already aligned

`theme.ts`'s `colors.diff` is **byte-for-byte the same** as Desktop's
`--diff-*` tokens in both appearances (for example light
`addedBg #E6FFED`, `removedBg #FFEEF0`, dark `addedBg #0D2E1F`). The diff
components read `theme.colors.diff`; there are no page-local diff colours left
in `components/diff`. The "official diff palette" item is therefore not a
colour port.

Two small alignments remain to review:

- diff stats and change-state letters use `gitAddedText` / `gitRemovedText`
  (`#22C55E` / `#EF4444` light, `#34C759` / `#FF453A` dark), while Desktop's
  diff snippet and file editor use `diff.success` / `diff.error` (`#28A745` /
  `#DC3545`, `#3FB950` / `#F85149`). Decide whether these are diff roles or
  git-status roles; do not leave two accents in one frame without a reason.
- Desktop's Pierre surface sets `--diffs-font-size: 12px`; A4 chose 13px code
  with 20px rows. Verify against the native diff before changing anything; a
  one-pixel change is not worth a regression in the A4 rhythm.

### 3. The icon vocabulary is already almost one system

Product UI imports:

- 84 files: `Ionicons` only;
- 11 files: `Ionicons` + `Octicons` or `Octicons` only;
- 2 product files still use `MaterialCommunityIcons`:
  `ChatHeaderView` (left sidebar toggle, `page-layout-sidebar-left`) and
  `SessionView` (right inspector toggle, `page-layout-sidebar-right`);
- `_layout.tsx` registers the FontAwesome font, but no product component uses
  FontAwesome any more;
- `app/(app)/dev/input-styles.tsx` uses MaterialIcons/Feather; it is a dev
  fixture, not a product surface.

So this is a cleanup, not a new icon system. Use the Octicons
`sidebar-expand` / `sidebar-collapse` glyphs Desktop already uses for the left
rail; the right inspector can use the mirrored glyph or an Ionicons panel
glyph. Remove the unused FontAwesome registration.

### 4. The wide header decision is answered

The glass capsule is the **phone** header. Desktop's wide header is a flat
header with the sidebar/rail toggle; it is not a capsule. Keep the wide header
flat. This closes the old "should the wide header become a capsule?" question
without code.

### 5. Base colour roles are aligned, with one iOS question

The default (web/Tauri/Android) roles match Desktop exactly: `surface`,
`surfaceHigh`, `surfaceHighest`, `divider`, `header`, `text`, `textSecondary`.
The iOS branch keeps the native grouped palette intentionally. One value to
review: iOS dark `groupped.background` is `#1C1C1E`, while the reference says
the native grouped background is `#000` dark. Do not change it as part of the
glass work; record it as a separate palette decision.

## C1 — glass material

Use the platform's own material, not a stack of translucent views that
imitates one. The platform matrix is part of the design, not an implementation
detail:

| Platform | Primitive | Why |
| --- | --- | --- |
| iOS 26+ | `expo-glass-effect` `GlassView`, grouped in `GlassContainer` | Native `UIGlassEffect` / `UIGlassContainerEffect`; compositor-backed Liquid Glass |
| iOS 16.4–25 | `expo-blur` `BlurView` with a system material at full intensity | `GlassView` is a plain `View` there; `BlurView` is native `UIVisualEffectView` + `UIBlurEffect` |
| Web (Chromium) | CSS `backdrop-filter` through `expo-blur`'s web view | Browser-native compositing property, not a hand-built blur |
| Tauri macOS (WKWebView) | Tonal surface fallback | WebKit re-samples the backdrop every frame when content moves; the chat scrolls under the chrome |
| Android | Tonal surface fallback | There is no general native blur primitive; the Dimezis library is not an SDK control and is expensive |

The Tauri fallback is deliberately not a fake blur: it is a translucent
`glass` fill plus hairline. The `NSVisualEffectView` bridge study is in
[`../archive/tauri-native-glass.md`](../archive/tauri-native-glass.md): a public per-control
material cannot be placed between DOM elements, and an overlay above the
webview would cover the header's own text/icons. **Decision accepted
2026-12-07: do not build this bridge.** Real Mac glass belongs to the AppKit
`HappyMac` migration, not a Tauri overlay.

`theme.ts` gains a `glass` role family for the fill/border/tint used by the
web fallback and by the older-iOS tint; the iOS 26 effect itself supplies the
material.

`sources/components/GlassSurface.tsx` plus platform files:

- iOS: branch on `isGlassEffectAPIAvailable()` and
  `isLiquidGlassAvailable()`. On iOS 26 render `GlassView` with
  `glassEffectStyle="regular"`; otherwise render `BlurView` with the system
  material at `intensity={100}` (the Expo iOS blur implementation uses a
  `UIViewPropertyAnimator` for partial intensity; full material avoids a
  partial-strength animation). If the effect is unavailable, fall back to the
  tonal surface.
- web: detect Tauri (`window.__TAURI_INTERNALS__`) first and use the tonal
  surface there; otherwise apply `backdrop-filter` only on Chromium. Other
  WebKit browsers use the tonal surface. Do not stack multiple blur layers.
- Android: tonal surface.
- honor `AccessibilityInfo.isReduceTransparencyEnabled()` by switching to the
  tonal surface.
- accept `radius`, `style`, `children`, `pointerEvents`, `isInteractive`;
  clip to the radius and keep the content above the effect.

Apply:

1. phone chat header: back circle, title capsule, inspector circle, wrapped
   in one `GlassContainer` with `spacing={0}` initially (batches the effect
   without forcing a merge; tune only if the native reference merges);
2. `FloatingOverlay` `glass` variant, replacing its local iOS-only blur;
3. `IosHome` floating compose button;
4. chat composer card, after C1a is visually verified (see the open
   questions).

Do not apply glass to list rows, settings cards, the inspector panels or the
diff body. Glass is the navigation layer that floats above content, not a
surface for dense text. Never nest glass in glass.

Performance rules:

- one container for nearby glass; no per-row and no per-tool-call glass;
- never animate `opacity` on `GlassView` or a parent (it stops rendering);
  animate `glassEffectStyle` between `regular` and `none` instead;
- `isInteractive` only on a real touch target;
- no continuous JS-driven material; the effect is native and frame-cost is
  paid by the compositor, not by a React re-render;
- measure a 2,000-message scroll before/after; if the Tauri/WebKit path
  regresses, use the tonal fallback rather than tuning a simulated blur.

Acceptance:

- `glass-surface` testID on the header and the floating controls;
- iOS 26 Maestro `chat-header` screenshot over scrolled content, plus a
  light/dark capture; text contrast remains readable;
- web geometry unchanged, and a computed-style assertion that the Chromium
  glass element has a non-`none` `backdrop-filter`;
- the reduce-transparency path renders the tonal surface;
- no per-row blur; no glass-on-glass;
- the large-session lane (`HAPPY_DEV_LOOP_LARGE=1`) shows no scroll/open
  regression beyond noise; the glass tree is static chrome and does not
  re-render per message;
- `yarn typecheck`, the web dev-loop suite and the affected Maestro flows.

Build note: `expo-glass-effect` is already in the Podfile lock, so the current
native build contains `ExpoGlassEffect`. Do not OTA the glass UI to a build
without that module; a runtime-version bump or a guarded import is required if
older binaries are still in the OTA channel.

Implemented 2026-12-07 (C1a):

- `theme.ts` has the `glass` fill/border roles; `useReduceTransparency` reads
  the accessibility setting;
- `GlassSurface` is split by platform: `GlassSurface.ios.tsx` uses
  `GlassView`/`GlassContainer` on iOS 26 and the native `BlurView` material
  below it; `GlassSurface.web.tsx` uses Chromium `backdrop-filter` and the
  tonal fallback for Tauri/WebKit; the default file is the Android tonal
  fallback;
- the phone header (back, title capsule, inspector), `FloatingOverlay`'s glass
  menu and the home compose button use the shared surface; the header's three
  controls are one `GlassContainer`;
- the home compose press uses scale, not opacity, so the material keeps
  rendering while pressed.

Verified:

- web dev loop: 33 passed, 1 skipped (the opt-in large-session case); with
  `HAPPY_DEV_LOOP_LARGE=1` the 2,000-message session opened in **392 ms** and
  scrolled in **516–571 ms** rounds, in the same range as the Batch F
  measurement;
- the web test asserts the glass menu's computed `backdrop-filter` is not
  `none`;
- iOS 27.2 simulator: `chat-header` in light and dark, `chat-surface` (attach
  and model menus) and `new-session-dialog` pass; screenshots are
  `.dev-loop/artifacts/ios-chat-header-glass-{light,dark}.png` and
  `ios-glass-attach-menu.png`.

C1b (composer glass) implemented 2026-12-07: the composer's input card uses
the same `GlassSurface` as the header and menus. The input itself stays on
the material with the panel's focus border. The permission entry follows the
native split: below 700 points the compact card shows the shield/`Default`
chip; at 700+ the same settings live behind one gear. For a session the gear
sheet is permission-only (model/effort has its own selector); the wizard keeps
model and effort in that sheet. The desktop-session indicator remains in the
status row. The web test asserts the composer has a real `backdrop-filter` and
the wide gear (no phone chip); iOS `chat-surface` asserts the phone permission
chip and captures the composer.

## C2 — icon vocabulary

- Replace `MaterialCommunityIcons` in `ChatHeaderView` and `SessionView` with
  Octicons/Ionicons; preserve the collapsed/expanded opacity and hit areas.
- Remove the FontAwesome font registration from `_layout.tsx` if no import
  remains.
- Leave the dev-only `input-styles` fixture alone; it is a style gallery, not
  a product surface. Do not add a lint rule in this batch.

Acceptance: no product file imports MaterialCommunityIcons, MaterialIcons,
FontAwesome or Feather; the sidebar/inspector toggles still work in the web
and iOS flows; screenshots show the same optical size and alignment.

Implemented 2026-12-07:

- the wide sidebar toggle uses Octicons `sidebar-expand`/`sidebar-collapse`;
  the inspector toggle uses the same glyph mirrored, matching the right-edge
  panel;
- the unused FontAwesome registration is gone from `_layout.tsx`;
- no product file imports MaterialCommunityIcons, MaterialIcons, FontAwesome
  or Feather; the dev-only `input-styles` fixture is unchanged.

Verified: `yarn typecheck`; web dev loop 33 passed/1 skipped; iOS `chat-header`
passes with the mirrored inspector glyph.

## C3 — diff palette verification

- Record that `theme.colors.diff` equals Desktop's `--diff-*` values (this
  audit); add a light/dark screenshot from `/dev/diff-view` so the next
  change has a baseline.
- Decide the stats/letters token question in C0.2. If the answer is "diff
  roles", switch those two uses to `diff.success` / `diff.error`; if it is
  "git roles", record why and keep them.
- Do not change the 13px code / 20px row rhythm without native evidence; A4
  already verified it.

Acceptance: the diff fixture screenshot is in `.dev-loop/artifacts/`; no
palette values are duplicated outside `theme.ts`; the decision is recorded in
this file.

Decision 2026-12-07: keep `gitAddedText` / `gitRemovedText` for the
change-state letters and `+n/-m`. The file browser and the diff frame share
one vocabulary; `diff.success` / `diff.error` stay the hunk/prose roles. No
code change. The existing `diff-view-fixture.png` is the light baseline; the
dark values are the same tokens and are covered by the theme, not a separate
palette.

## C4 — wide header

No code. Record in the assessment and reference map that the wide header stays
the flat Desktop header; the phone keeps the glass capsule.

## Order and verification

1. C1a — `GlassSurface` + phone header + `FloatingOverlay` + home compose.
2. C2 — icon cleanup.
3. C1b — composer glass, only after the native reference shows the composer
   body itself is translucent; otherwise keep the opaque input card.
4. C3 — diff screenshot/decision.
5. C4 — documentation close.

Each step is one small commit with a web assertion and, where the surface is
native-only, a Maestro flow. Batch C does not change the protocol, daemon,
server or list engine.

## Risks and open questions

- **No current App Store screenshot in the repo.** The exact material tint and
  opacity need a captured native screen before final tuning; use the system
  material as the approximation until then.
- **iOS < 26 is a different material.** `GlassView` is a plain view there;
  `BlurView` is the native blur but not Liquid Glass. The layout must remain
  correct without either effect.
- **Performance.** Native glass is limited to the navigation layer: header,
  floating compose, composer, menus. `GlassContainer` batches nearby header
  glass; no per-row, per-tool or diff-body glass. On Tauri/WebKit use the
  tonal fallback instead of `backdrop-filter` over scrolling content.
- **WebKit.** `backdrop-filter` is supported in WKWebView but re-samples every
  frame when the backdrop moves; that is why the Tauri path is tonal, not a
  CSS blur. If Mac glass is required later, it needs a native
  `NSVisualEffectView` bridge, not a heavier CSS stack.
- **Opacity.** Apple/Expo: `opacity` below 1 on `GlassView` or a parent stops
  the glass rendering. Animate `glassEffectStyle` to/from `none`, not alpha.
- **OTA/native build.** The current Podfile lock contains `ExpoGlassEffect`,
  but older binaries in the OTA channel may not. Guard the import or bump the
  runtime version before shipping the glass UI.
- **Contrast.** Glass over a light chat background can wash out 11px mono
  metadata; the fill and border tokens must keep the existing text roles
  readable, and reduced transparency must be honored.
- **Android.** Tonal fallback is deliberate; the Dimezis blur is not an SDK
  primitive and is not worth the risk in this batch.
- **Composer.** The reference says "glass composer", but the composer carries
  the input and a dense control row. Do not make it translucent until the
  native capture proves the input itself is on the material.
- **iOS dark grouped background.** `#1C1C1E` vs `#000` is a separate palette
  decision; bundling it with glass would make the visual diff hard to read.
- **Diff stats.** Git-status green/red and diff green/red are different roles;
  pick one for the diff frame and record it.

## Research notes

Apple's WWDC25 "Build a UIKit app with the new design" defines Liquid Glass as
an interactive layer above content; use system views where possible, avoid
glass-on-glass, group nearby glass in `UIGlassContainerEffect`, and animate
the effect rather than `alpha`. The same session gives `UIGlassEffect` the
material, tint and `isInteractive` behavior that `expo-glass-effect` exposes.

`expo-glass-effect`'s iOS implementation is a `UIVisualEffectView` whose
effect is `UIGlassEffect` (and `UIGlassContainerEffect` for `GlassContainer`),
with availability checks for iOS 26 and the `UIDesignRequiresCompatibility`
flag. `expo-blur`'s iOS implementation is a `UIVisualEffectView` with
`UIBlurEffect`; its partial-intensity path uses a `UIViewPropertyAnimator`,
which is why this plan uses full material on older iOS.

The Tauri path is WebKit. Reports from WKWebView-based apps show
`backdrop-filter` re-samples the moving backdrop every frame and can cause
jank; Chrome's compositor is cheaper. That is the reason the plan keeps the
CSS property for Chromium and uses a tonal material on the Mac WebView.

Sources:

- [Apple WWDC25 — Build a UIKit app with the new design](https://developer.apple.com/videos/play/wwdc2025/284/)
- [Expo — GlassEffect](https://docs.expo.dev/versions/latest/sdk/glass-effect/)
- [Expo GlassEffect source — GlassView / GlassContainer](https://github.com/expo/expo/tree/main/packages/expo-glass-effect/ios)
- [WebKit backdrop-filter performance report (WKWebView-based app)](https://github.com/vcmf/dim0/pull/199)
