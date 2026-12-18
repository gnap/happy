# Tauri macOS native glass — NSVisualEffectView research

> Status: **archived — abandoned / out of scope (2026-12-18)**. Kept for historical reference only; not a pending plan.

Status: research, 2026-12-07. Decision accepted 2026-12-07: do not build a
per-control `NSVisualEffectView` bridge; Mac glass belongs to the AppKit
`HappyMac` migration. No implementation change.

The question: can the Mac Tauri client use AppKit's `NSVisualEffectView` so
the chat header, menus and composer are real macOS glass instead of the
tonal fallback in `GlassSurface.web.tsx`?

Short answer: **not as a per-control material through the webview.** The
public AppKit path gives window-level vibrancy, not DOM-element glass. The
per-control overlay path is possible only with a native overlay that also
owns the content, which would move the header out of React Native. The
long-term native path is the AppKit `HappyMac` target, not a Tauri trick.

## How NSVisualEffectView works

`NSVisualEffectView` is an AppKit view that renders a system material:

- `material` — the system material (`sidebar`, `hudWindow`, `popover`,
  `underWindowBackground`, …);
- `blendingMode` — `.behindWindow` blends with the desktop and windows behind
  the window; `.withinWindow` blends with content behind the view in the same
  window (the toolbar/scroll-under case);
- `state` — `.active`, `.inactive`, `.followsWindowActiveState`;
- `maskImage` — an alpha mask for the material (not for subviews); used for
  rounded/custom shapes before `NSGlassEffectView` on macOS 26;
- `wantsLayer = true` on the parent is required for `.withinWindow`.

All UI work must run on the main thread. On macOS 26, `NSGlassEffectView`
adds a Liquid Glass material and corner radius; `window-vibrancy` 0.8 exposes
`apply_liquid_glass` for the whole window.

## The structural constraint

A Tauri window is one `WKWebView` (one native view). Its DOM is rendered
inside that view. There is no public API to insert an `NSVisualEffectView`
*between* DOM elements.

Two placements exist:

1. **Behind the webview.** With a transparent window/webview, the material
   shows through transparent CSS regions. It blurs the desktop/window behind
   the *window*, not the chat content inside the webview.
2. **Above the webview.** A native view at a DOM element's rect can blur the
   webview pixels below it with `.withinWindow`. But it also covers those
   pixels: the title, status, model label and icons are DOM content, so they
   disappear behind an opaque material. Making that work means re-rendering
   the control's content as native AppKit labels/images and syncing every
   state and pointer event — effectively a native header, not a bridge.

This is the same reason a webview cannot get real per-element vibrancy from
CSS: the compositor's backdrop is the webview's own layer, not the native
window's material.

## Options and verdicts

| Option | What it gives | Verdict |
| --- | --- | --- |
| `window-vibrancy` / Tauri `windowEffects` | Whole-window `NSVisualEffectView` or macOS 26 Liquid Glass behind a transparent webview | Viable for the window background; **not** per-control glass |
| Transparent webview + `backdrop-filter` | Blur of webview pixels under a fixed control | Browser-native property, but WebKit re-samples the moving backdrop every frame; acceptable only with a measured performance gate |
| Native `NSVisualEffectView` overlay per control | Real material over the webview rect | Covers the DOM content; requires native labels/icons and rect/scroll sync; not a small bridge |
| Private CSS `-apple-visual-effect` | Native material per element | Not public; `CSS.supports` is false and no public WKPreferences enable it |
| AppKit `HappyMac` target | Real AppKit views, menus and materials | The only clean per-control native glass path; a separate client, already the long-term plan |
| Tonal surface fallback | Stable, cheap, no blur | Current Mac behavior; honest but not glass |

## What a bridge would actually require

If we still wanted a Tauri overlay, the minimum shape is:

- a Tauri plugin that creates one `NSVisualEffectView` per registered control,
  on the main thread;
- JS registers `{ id, rect, radius, material }`; the plugin positions the
  view in window coordinates and applies a rounded `maskImage`/corner radius;
- the overlay must return `nil` from `hitTest` so clicks reach the webview;
- rect updates on resize, scroll, orientation and keyboard changes; IPC must
  be throttled, and the overlay will lag the DOM during fast scroll;
- the DOM control must be transparent and its text/icons moved into the
  native overlay (or drawn twice), because the material covers them;
- window `transparent: true`, `macOSPrivateApi`, transparent webview
  (`drawsBackground = false`, clear under-page background, clear layer) and a
  matching titlebar/window background.

That is a second layout system for the chrome. It also makes accessibility,
localization, RTL and dynamic type harder because the content is no longer in
the DOM. The cost is not justified for a header and three menus.

## Recommendation

1. Keep the current platform split: native Liquid Glass on iOS 26, native
   `UIVisualEffectView` below it, Chromium `backdrop-filter` on web, tonal on
   Tauri.
2. Do **not** build a per-control `NSVisualEffectView` bridge. It cannot blur
   webview content without covering the content, and the workaround is a
   native chrome implementation.
3. If Mac glass becomes a product requirement, make it part of the AppKit
   `HappyMac` migration (`docs/mac-distribution.md`), not a Tauri overlay.
4. If we want a cheaper visual improvement on Mac first, the only defensible
   step is a measured `backdrop-filter` experiment on the fixed header and
   menus, with automatic tonal fallback when frame time regresses. It is a
   browser-native property, not a simulated blur, and does not need a Tauri
   plugin.

## Sources

- [Apple — NSVisualEffectView.blendingMode](https://developer.apple.com/documentation/appkit/nsvisualeffectview/blendingmode-swift.property)
- [Apple — NSVisualEffectView.BlendingMode](https://developer.apple.com/documentation/appkit/nsvisualeffectview/blendingmode-swift.enum)
- [tauri-apps/window-vibrancy](https://github.com/tauri-apps/window-vibrancy)
- [window-vibrancy 0.8.1 docs](https://docs.rs/crate/window-vibrancy/latest)
- [Tauri plugin system components — native AppKit overlays](https://www.npmjs.com/package/@sosweetham/tauri-plugin-system-components-api)
- [Sakura ADR — macOS native input glass](https://raw.gitcode.com/Rvosy/Sakura/raw/main/docs/adr/0022-macos-native-input-glass.md)
- [WKWebView transparency requirements in a Tauri app](https://github.com/clauding-lab/clauge/blob/v1.3.5/AGENTS.md)
