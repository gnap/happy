# Batch D — native client migration (go/no-go)

> Status: **archived — consolidated (2026-12-18)** into `docs/plans/native-migration.md`; kept for the original go/no-go decision record.

Status: reviewed and closed 2026-12-07. Decision: **no-go now**. The React
Native/Tauri clients remain the product; the native iOS/Mac migration is not
started. This is a deferral with named re-open triggers, not an indefinite
shelving.

Inputs:

- [`../native-performance-migration.md`](../native-performance-migration.md) —
  the performance assessment, hybrid analysis and proposed two-track gate;
- [`../native-channel-port.md`](../native-channel-port.md) — the channel-layer
  port design and phases;
- the Batch A/B/C work in
  [`../upstream-port-assessment.md`](../upstream-port-assessment.md);
- Batch F measurements already recorded in that assessment (iPad dev build and
  the web large-session lane).

Question: should we start moving the iOS and Mac clients to the upstream
native codebase (Swift UIKit + AppKit), or keep absorbing the unified visual
and interaction language into the existing RN/Tauri clients?

## What is already known

### The native client is technically reachable

The spike in the performance assessment built:

- the upstream iOS chat harness (voice-free patch) and the full native dev app;
- the upstream AppKit `HappyMac` app (UI packages pruned for the spike).

The full native dev app pointed at the isolated server and account listed a
session produced by our CLI, opened it as online with its machine and path,
and a message typed in the native composer reached the CLI. That proves the
**server read/list/send** half of the wire protocol is compatible.

It does **not** prove our differentiators can be added without a much larger
change: local-first aliases, the daemon registrar/outbox, LAN/relay channel
selection, project/worktree grouping, machine presence, the activity rail,
profiles/environment variables and our Mac feature set are absent from the
upstream native core.

### The performance case is not yet a measured failure

Batch F's current evidence:

- a 2,000-message session opens in **402–521 ms** and pages continuously after
  the older-page cursor fix;
- scroll rounds cost ~**520–570 ms**, but that number is dominated by the
  harness's deliberate 500 ms between rounds, not by rendering;
- cold SQLite init is **1287 ms** (open 119 ms, schema/PRAGMA 1004 ms) and the
  legacy-row migration is one-time; hydration of a 60-message hot window is
  **9–173 ms**;
- the known cold-start jank is the **message-cache watermark**, a store/JS
  concern, not a list-rendering ceiling.

The remaining costs are real but have not been shown to exceed a frame budget
on the primary device in a product scenario. The assessment's Track 0/1 work
(measure the RN baseline, swap `SectionList`/`FlatList` to the already-present
recycling lists, audit render paths) is the cheap way to find out.

### The expensive part is our core, not the screens

The upstream native client already owns account, auth, encrypted sync, store,
reducer, chat, composer, session list, settings and Mac. What it does not own
is roughly 18k lines of app sync/state TypeScript plus the channel layer:
`sessionUid`/`serverSessionId`/`localFirst`/`daemonTag`, LAN/relay drivers,
per-machine sockets, local-first pending rows, adoption and registrar replay,
and the activity rail/grouping/profile surfaces.

A native migration therefore starts with a shared Swift core
(`HappyClientKit`) for those semantics, not with a UI port. Until that core
exists, a native client would either fork the channel contract or read only
the server slice of the product.

## Decision

**No-go now.** Keep the RN client for iOS/web and the Tauri client for Mac.
Continue the visual/interaction port and the cheap RN performance track
(Track 0/1) before reconsidering a native core.

Reasons:

1. No measured RN failure that blocks a product-critical scenario. The known
   jank is cache/startup work that is cheaper to fix in the current client.
2. Native parity is dominated by our channel/local-first/grouping layer, which
   has no native equivalent; a UI-first migration would either drop those
   capabilities or duplicate the core.
3. Two native UI targets (UIKit + AppKit) plus the RN client during the
   transition multiply maintenance and feature-drift risk while the unified
   visual port is already closing the visible gap.
4. The hybrid alternatives are not a shortcut: an RN shell with a native
   transcript island helps only the chat list, not Mac, and a native shell
   embedding RN recreates the two-runtime problem the migration would remove.

## Re-open triggers

Treat any one of these as a reason to reopen Batch D; without one, do not
start native UI work.

1. **Measured frame-budget failure.** After Track 1 (recycling lists + render
   audit), a primary-device scenario still misses the agreed budget in a way
   that matters to users: streaming while scrolling, long-history flings, or
   session switching during a stream, with recorded frame times — not a
   perception.
2. **A native-only capability becomes required.** Examples: Live Activities,
   Apple Pencil, background audio/call, AppKit multi-window/menu-bar behavior,
   or a system integration Tauri/RN cannot provide. Name the capability and
   the product requirement before reopening.
3. **The channel core is extracted and portable.** The pending
   network-layer driver/router refactor has landed with a pure resolver,
   transport drivers and fixtures. At that point the native port is bounded
   instead of a reimplementation of entangled call sites.
4. **Sustained capacity for a second client.** A named owner and a multi-month
   runway for an iOS-first native core, with the RN client kept as the
   fallback, not a side project.

## If re-opened: order

Follow [`../native-channel-port.md`](../native-channel-port.md), not a UI-first
rewrite:

1. pure channel resolver + fixtures (no networking);
2. HTTP routing through `ChannelHTTPTransport` against the isolated server, a
   LAN daemon and the relay;
3. per-machine LAN/relay sockets feeding the native store/reducer;
4. local-first alias rows, pending rows, adoption and registrar replay (the
   largest store change);
5. UI: activity rail, channel badges, project/host grouping and info pages.

iOS first; Mac AppKit only after iOS ships internally with our channels and
grouping. Keep the RN client installed as a fallback; keep the wire fixtures
shared so the clients cannot drift. Do not start with a native shell that
embeds RN, and do not port Mac UI in parallel with the first iOS core.

## Status

Batch D is closed. Batch E (Desktop workspace integration review) and Batch F
(verification/performance) remain.
