# happy-macos

Parallel macOS target for the main Happy App, alongside the existing Tauri desktop target.

- **Host:** SwiftUI + AppKit `NSViewRepresentable` containing `RCTReactNativeFactory`
- **Stack:** Expo SDK 55 / React Native 0.83.10 / `react-native-macos` 0.83.2 / New Architecture
- **Shared code:** `../happy-app/sources` is consumed directly. The main app remains on Expo SDK 57 / RN 0.86 for iOS/web/Tauri.
- **Routes:** `app/` is a real directory whose route entries are symlinks into `../happy-app/sources/app`. A real directory is required so Expo Router's `require.context` keys stay `./…` rather than `../../happy-app/…`.

## Commands

Run from `packages/happy-macos`:

```bash
npm install
npm run pods          # applies dependency patches, then pod install (macOS 14+, UTF-8 locale)
npm run start         # Metro on port 8092 (dedicated to this target)

# Debug: Metro-loaded (same split as Tauri dev)
npm run build:debug   # → macos/build/Build/Products/Debug/HappyMac.app

# Release: bundles Hermes JS + JS assets into the app, packages an installable app/DMG
npm run build:release # → macos/build/Bundle/Release/HappyMac.app
                      #   macos/build/Bundle/Release/HappyMac-<version>-<arch>.dmg
```

`build:macos` remains an alias for `build:debug`; `build:macos:debug` and
`build:macos:release` are explicit aliases too. The Release build runs the
`react-native-xcode.sh` bundle phase (Hermes `main.jsbundle` + `assets/` under
`Contents/Resources`), includes the full `Happy.icns`, and writes an installable
DMG with an `Applications` shortcut. Signing defaults to ad-hoc (`CODE_SIGN_IDENTITY=-`);
pass a real identity/team via `CODE_SIGN_IDENTITY=... DEVELOPMENT_TEAM=...` when
distributing it.

Launch the debug app (with Metro running):

```bash
open macos/build/Build/Products/Debug/HappyMac.app
```

Launch the Release app (no Metro needed):

```bash
open macos/build/Bundle/Release/HappyMac.app
```

For a headless visual check, set `HAPPY_MACOS_SNAPSHOT_PATH` before launching the executable; the app writes a PNG of its window after 8 seconds.

```bash
HAPPY_MACOS_SNAPSHOT_PATH=/tmp/happy-macos-window.png \
  macos/build/Build/Products/Debug/HappyMac.app/Contents/MacOS/HappyMac
```

`macos/.xcode.env.local` is machine-specific and gitignored; point `NODE_BINARY` at a Node >= 20 binary when building with Xcode.

## Structure

- `index.js`, `src/bootstrap.ts` — target entry
- `app/` — Expo Router route symlinks into the shared app
- `metro.config.js` — shared-source resolution, macOS platform, compatibility aliases, asset URL rewrite for external shared assets
- `src/compat/` — JS adapters for modules without macOS support
- `modules/happy-macos-native/` — Expo module + native views:
  - clipboard, local notifications / dock badge, microphone permission and audio-mode no-op, keychain secure store
  - `HappyMacImage` (`SDAnimatedImageView` + SDWebImage) replacing `expo-image`/Skia image needs
- `scripts/apply-patches.mjs` — idempotent patches for third-party packages that need macOS support
- `scripts/asset-url-plugin.js` — keeps shared assets outside the package root reachable under Metro's `/assets/` route
- `macos/` — Xcode workspace, podspec/Podfile, SwiftUI host app

## Compatibility adapters

`metro.config.js` aliases modules that are iOS/web-oriented to `src/compat/` implementations. Notable choices:

- `react-native-screens` → lightweight JS scene containers (no native screen controller pod on macOS); `@/utils/platform` reports `isRunningOnMac()` so shared screens use the JS custom header.
- `expo-clipboard`, `expo-notifications`, `expo-audio` → `HappyMacOSNative` (native AppKit / UserNotifications / AVFoundation calls where implemented).
- `expo-image` → `HappyMacImage` (native SDWebImage view). `expo-image-picker` and `expo-document-picker` → `HappyMacOSNative` NSOpenPanel pickers (image compression/resize + inline base64 attachment shape).
- `expo-secure-store` → `src/compat/expoSecureStore.ts` uses `HappyMacOSNative` and keeps credentials in `secure-store.json` (0600) under the variant's Application Support directory after a one-time keychain migration (ad-hoc Debug builds change code signature on every rebuild, so keychain ACLs keep prompting). Like Tauri's dev/production identifiers, Debug is `com.slopus.happy.mac.dev` and stores MMKV/SQLite/secure-store under `~/Library/Application Support/com.slopus.happy.mac.dev`; Release stays `com.slopus.happy.mac` and keeps using the legacy `~/Library/Application Support/HappyMac` directory when present. `@more-tech/react-native-libsodium`, `rn-encryption`, `react-native-unistyles`, `react-native-mmkv` → patched to compile natively for macOS.
- `expo-font` stays native; shared font assets are downloaded from Metro via the rewritten `/assets/` URL.
- Network: HTTP and WebSocket traffic uses the same native transport as iOS (`NSURLSession` configuration provider + `URLSessionWebSocketTask` bridge, with `NWPathMonitor` path diagnostics) through `HappyMacOSNative`; disabling the dev Native Network setting falls back to RN's default stack.
- Voice/LiveKit, RevenueCat, camera capture, sharing, view-shot, Skia drawing, and screen transitions are stubbed and currently unavailable on macOS.

## Dependency patches

`npm run apply:patches` performs the patches listed in `scripts/apply-patches.mjs`: Expo Modules `UIApplication` alias conflict, macOS platform declarations in podspecs, libsodium/unistyles/rn-encryption/EnrichedMarkdown/SVG fixes, the Unistyles `NativeMacOSPlatform` implementation (`patches/unistyles/NativeMacOSPlatform+macos.swift`), and a NitroModules new-arch include guard. Re-run it after any `npm install` and before `pod install`.

## Verified state (2026-12-23)

- JS bundle builds for `platform=macos` (Metro 8092) with the shared app routes and fonts.
- Xcode Debug build succeeds and launches the shared App shell; the login screen renders with shared theme and loaded fonts.
- Restored account loads with the shared LAN/relay/server channel priority; session list and session history load over LAN.
- Chat list renders chronologically (iOS-style `scaleY(-1)` inversion), mouse-wheel direction is correct, jump-to-latest appears after the 24px follow slop and returns to offset 0, and markdown/tables/tool rows render.
- Composer Enter sends; macOS IME composition no longer leaks pinyin/letters into the controlled value.
- SecureStore migrates legacy keychain entries once into a 0600 file under Application Support and reads the file on later launches.
- Not yet exercised in this target: notifications/audio end-to-end, camera capture, voice, release/signed build, and any remaining message-rendering edge cases.
