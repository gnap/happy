# Mac: distribution and native support

> Status: **archived — consolidated (2026-12-18)** into `docs/plans/native-migration.md`; kept for the full Mac distribution research.

Status: research notes; no distribution change made.

## The four ways an iOS app reaches a Mac

| Route | What runs on the Mac | Native feel | Distribution |
| --- | --- | --- | --- |
| Designed for iPad / iPhone app on Mac | the iOS binary in a compatibility window | no: no AppKit menu bar, limited pointer/keyboard, fixed-style window | Mac App Store, same iOS app record; can be opted out |
| Mac Catalyst | the iOS code rebuilt against UIKit-for-Mac | partial: native menu bar, keyboard, pointer; still UIKit look and behaviour | Mac App Store or Developer ID |
| AppKit target | a real macOS app, separate UI target | full: menu bar, shortcuts, mouse/trackpad, resizable windows, native text | Mac App Store or Developer ID + notarization |
| Tauri/WebView (our current Mac) | the web App | none of the native chrome; fastest to keep feature parity | our existing release path |

The iOS app appearing on Apple silicon Macs is **Designed for iPad**
compatibility, not native support. It is useful as a stopgap, but it cannot add
AppKit menus, real multi-window behaviour, or first-class mouse and keyboard
handling. It is also a separate availability decision in App Store Connect.

"One app" can mean two different things:

- **One binary:** no. An iOS UIKit binary and an AppKit macOS binary are
  different targets. Catalyst is the only way to reuse the iOS binary for a Mac
  build, and it is not what upstream chose.
- **One App Store record / universal purchase:** yes. If the iOS and macOS
  apps are in the same App Store Connect record and universal purchase is
  enabled, a customer buys once and gets both. The macOS binary is still a
  separate build with its own bundle ID, signing and review.

## What upstream already has

`packages/happy-ios/project.yml` contains:

- the `Happy` iOS target (UIKit);
- a separate `HappyMac` AppKit target, `platform: macOS`, bundle IDs
  `com.slopus.happy.native.mac[.dev|.preview]`;
- `HappyMacTests`, and `Happy Mac` / `Happy Mac (preview)` schemes.

`docs/MAC.md` is explicit: genuine AppKit/macOS SDK, not Catalyst, not
"Designed for iPad", not SwiftUI, not Tauri. It shares account composition,
SQLite, crypto, sync and presentation models through `HappyClientKit`; views
are separate. It already supports:

- resizable/restorable window, native menus, standard text editing;
- ⌘, Settings, ⌘N New Session, ⌘Return send;
- searchable session sidebar, conversation rows, streaming, send/retry, Stop,
  Allow/Deny, collapsed tool output;
- relay account restore, custom server, Keychain persistence, pairing approval.

It is **not full parity**: attachments, rich markdown/diff/file viewers,
model/effort controls, voice, camera, push notifications, universal links,
structured question forms, account switcher and an automatic updater are not
ported yet. Mac is currently a development target, not a shipped product.

Its entitlements are App Sandbox + outgoing network only, so it is already
shaped for Mac App Store distribution. There is no Sparkle/updater target.

## Distribution options

### Mac App Store (recommended if the AppKit target ships)

- Separate macOS app record (or the same record with universal purchase).
- App Sandbox required; current `HappyMac.entitlements` is a starting point.
- Apple handles updates, receipts and refunds.
- Subscriptions/purchases need Mac App Store support in our RevenueCat/StoreKit
  setup; this is additional work compared with iOS.
- Review adds time and rules (network, user files, Keychain, signing).
- **LAN discovery is a sandbox problem.** Our channels browse mDNS for
  daemons; a sandboxed Mac App Store build needs the multicast entitlement
  (`com.apple.developer.networking.multicast`), granted by Apple on request,
  and possibly other local-network entitlements. Upstream Mac currently only
  makes outbound relay connections, so this has not been exercised. Direct
  distribution avoids the entitlement process.

### Developer ID + notarization (recommended if we want direct distribution)

- Sign with Developer ID Application, notarize with Apple, ship a DMG/ZIP.
- No App Store review; we own the update channel.
- Updates need Sparkle 2 (EdDSA-signed appcast) or an equivalent updater;
  upstream has no updater yet.
- Subscriptions need a web/license model (RevenueCat web billing, Stripe, or
  our own); App Store receipts are not available.
- Sandbox is optional outside the store; if we keep it, local-network and
  file access entitlements must be designed.

### Designed for iPad (stopgap only)

- Enable the iOS app for Apple silicon Macs in App Store Connect (or keep the
  current opt-out).
- Zero Mac-specific code; keyboard and trackpad work only through iOS
  compatibility, no AppKit menus, no native window behaviour.
- Good for "there is something on Mac today", not for the target experience.

### Mac Catalyst (not recommended here)

- Reuses the iOS app with a Mac build and gets native menu bar/keyboard/pointer
  support, but keeps UIKit's look and behaviour.
- Upstream deliberately chose AppKit; adding Catalyst now would create a third
  UI stack and still need Mac-specific work.

## Recommendation

1. **Long term, ship the AppKit `HappyMac` target**, not Designed for iPad and
   not Catalyst. It is the only route that gives real shortcuts, mouse,
   menu-bar and window behaviour, and it shares `HappyClientKit` with iOS.
2. **Pick one distribution channel before building the release pipeline.**
   - If the product is sold in the App Store and universal purchase matters:
     Mac App Store.
   - If we want direct downloads and control over updates: Developer ID +
     notarization + Sparkle.
   Do not build both in the first pass.
3. **Keep Tauri as the Mac client until AppKit reaches parity** for the
   features our Mac users rely on (attachments, rich markdown/diff, model and
   permission controls, files). Replacing it earlier removes features.
4. **Do not rely on the iOS app on Mac** for the native experience. It is a
   fallback/stopgap and should be a deliberate availability choice, not the
   product direction.

## Open decisions

- Brand and App Store record: do we ship under our own app record, and is
  universal purchase (one purchase across iPhone/iPad/Mac) required?
- Monetization on Mac: App Store subscription vs web/direct license. This
  determines whether the Mac App Store is viable without significant
  RevenueCat/StoreKit work.
- Update channel: App Store updates vs Sparkle appcast and signing keys.
- Bundle IDs, Developer ID team, notarization credentials, and whether Mac is
  sandboxed if distributed directly.
- Which missing AppKit features are launch blockers for our Mac users; those
  define the parity gate for retiring Tauri.
