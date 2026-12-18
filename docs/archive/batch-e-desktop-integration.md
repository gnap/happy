# Batch E — Desktop workspace integration review

> Status: **archived — closed / reference-only (2026-12-18)**. Desktop workspace integration is not planned; kept for historical reference.


Status: reviewed and closed 2026-12-07. Decision: **reference-only for now**.
No bridge code is written; the imported Electron workspace stays a visual and
product reference, not a second runtime connected to our daemon.

Inputs:

- [`../archive/desktop-integration.md`](../archive/desktop-integration.md) — the import, first
  run and the validated DeepSeek session;
- [`../upstream-port-assessment.md`](../upstream-port-assessment.md) — the
  decision to keep the Desktop workspace as a reference, and the unified visual
  language it shares with the App;
- the Desktop tree under `apps/happy-desktop` (its own pnpm workspace).

## What the imported Desktop is

`apps/happy-desktop` is the standalone Electron product "Happy (2)":

- Electron main/preload + React 19 renderer, its own pnpm workspace, updater and
  GitHub-release distribution;
- `happy-desktop-state` speaks `@slopus/happy-agent-client` — the local Happy
  Agent runtime and Happy Cloud — not `@slopus/happy-wire`, our legacy relay
  account, `sessionUid`/`localFirst`, LAN discovery or our channel layer;
- it is **not** the AppKit `HappyMac` target and **not** our Tauri client. It is
  a third desktop implementation with its own protocol and release path.

It has been run independently, including a local Happy Agent + DeepSeek Claude
Code session that sent a message and received `DEEPSEEK OK`. That proves the
workspace is a working product, not a mock. It does not prove our sessions,
channels or local-first rows can be seen in it.

## The two bridge options

### A. Adapter in `happy-desktop-state`

Implement our legacy CLI/daemon/channel model in the Electron app: `happy-wire`
message shapes, the daemon HTTP/WS/LAN/relay drivers, local-first aliases and
the registrar/outbox behavior. Electron main is Node, so our TypeScript
transport code is closer to reusable than a Swift port would be; the adapter is
still a second implementation of the channel resolver and the alias row model.

This preserves our infrastructure. It also makes the Electron app a second
desktop client that must track every channel/identity change, next to Tauri.

### B. Move the daemon to the Happy Agent protocol

Make the Happy Agent protocol the one our daemon speaks, then the Desktop (and
any future native client) consumes it directly. This is the larger change by
far: it replaces the daemon's session lifecycle, LAN/relay transport, local-first
creation and the CLI's create/registrar path. The performance/channel
assessments already treat the Agent protocol as a separate product direction,
not a refactor.

## Decision

**Reference-only now.** Do not build an adapter and do not move the daemon to
the Happy Agent protocol.

Reasons:

1. **No product requirement.** Our desktop is Tauri and now carries the unified
   visual language. The Electron app is a reference for that language and for
   the Happy Agent product; nobody has asked to ship a second desktop client.
2. **A bridge is a second channel implementation.** The expensive part is the
   channel/local-first/alias semantics, not the renderer. An adapter would
   duplicate the layer we are still simplifying (the pending
   network-layer driver refactor).
3. **The protocol move is a different product.** Option B changes the daemon,
   the CLI and the channel contract for a workspace we are not shipping. It is
   not a prerequisite for the visual/interaction plan.
4. **Distribution is already decided by the Electron tree.** Shipping it would
   introduce a second updater/notarization/release path alongside Tauri; that is
   a product decision, not a cleanup.

## Re-open triggers

Reopen Batch E only if one of these becomes true:

1. **Electron replaces Tauri as the desktop product.** Then bridge option A
   (adapter) in the Electron main/state layer, and retire the Tauri client
   rather than maintaining both.
2. **A capability only the Happy Agent protocol provides** is required for the
   product (an agent runtime/sandbox/cloud feature our daemon cannot expose).
   Name the capability before reopening; it is a reason for option B, not for a
   renderer-level bridge.
3. **The channel core is extracted and portable.** The network-layer
   driver/router refactor has landed with a pure resolver and transport drivers;
   at that point an adapter is bounded instead of a fork of entangled call sites.
4. **Sustained capacity for a second desktop client**, with a named owner and a
   release path.

## Boundaries if it is ever bridged

- Prefer option A; keep our daemon and local-first model.
- Put the adapter below `happy-desktop-state`, not in the UI; the design system
  must not learn about channels.
- Consume the shared `happy-wire` fixtures so the two clients cannot drift.
- Do not flatten the nested pnpm workspace into the root Yarn workspace, and do
  not make the Desktop a second copy of the app store.
- Keep the Electron tree optional and independently installable; the root
  `yarn install`/CI must not depend on it.

## Status

Batch E is closed as reference-only. Batch F (verification/performance) is the
only remaining workstream; its automated web and iOS lanes are described in
[`../performance-automation.md`](../performance-automation.md).

Narrow re-open (2026-12-16): the Happy-Agent-only capability trigger was exercised
for the in-process CLI harness, not for the Electron workspace or a protocol move.
The harness now runs inside normal happy-cli sessions; see
[`happy-agent-harness.md`](happy-agent-harness.md). The Electron app remains
reference-only and Batch E stays closed.
