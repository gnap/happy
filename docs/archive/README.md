# Archived research and plans

This directory keeps historical research, prototypes and superseded plans that are **not active
work**. Status banners are at the top of each file.

## Abandoned / out of scope

- `gemini-harness-research.md`, `gemini-model-protocol-research.md` — Gemini research; Gemini is not
  in the supported agent scope.
- `cursor-agent-mcp.md`, `cursor-agent-mcp-async-wake.md`, `mcp-streaming.md`,
  `mcp-task-research-cursor-agent.md`, `mcp-task-research-test-result.md` — Cursor/MCP async
  prototype research; Cursor is out of scope (the MCP Tasks path is already used where needed by
  `spawn_subagent`).
- `tauri-native-glass.md` — `NSVisualEffectView` bridge studied and explicitly rejected; real Mac
  glass belongs to a future AppKit client.
- `desktop-integration.md` — imported Desktop workspace; reference-only, no bridge planned.
- `ios-message-merge-research.md`, `ios-storage-research.md` — early research; the local SQLite
  session cache was subsequently implemented in `sources/sync/cache/`.
- `billing-usage-communication.md` — Cursor quota/usage research; not part of the current product
  scope.
- `subagents-and-background-tasks-plan.md` — early research; subagent/background-task support was
  subsequently implemented in the App/CLI.
- `p2p-roadmap.md` — P0–P3/P5 notes superseded by the channel layer and session-creation plan; P4
  public P2P is not pursued.
- `batch-e-desktop-integration.md` — Desktop workspace integration review closed reference-only.
- `lan-channel-switching.md` — early App/LAN channel-switching design, superseded by the channel layer
  and `plans/session-creation-channel-independence.md`.

## Superseded / consolidated

- `channel-layer-handoff.md` — unique remaining channel-layer items were merged into
  `docs/plans/session-creation-channel-independence.md`.
- `native-channel-port.md`, `native-performance-migration.md`, `mac-distribution.md`,
  `batch-d-native-migration.md` — full details of the native research; consolidated plan is
  `docs/plans/native-migration.md`.

## Implemented / closed historical plans

- `cli-v3-messages-api.md` — CLI v3 HTTP messages migration; implemented, archived after checklist cleanup.
- `reliable-http-messages-api.md` — server v3 cursor/batch messages API; implemented, archived as historical reference.
- `metadata-driven-model-mode-selection.md` — metadata-driven model/mode selection; implemented and verified.
- `sandbox-runtime.md` — Anthropic sandbox runtime integration; implemented and verified.
- `happy-agent-direct.md` — removed `/v0` direct Agent path; superseded by the in-process happy-agent harness.
- `generic-acp-runner.md` — generic ACP runner implementation checklist; code lives in the ACP backend, generic ACP is outside current support scope.
- `embedded-session-assistant-research.md` — early per-machine assistant research; superseded by bridge/federation/A2A capabilities.
- `portable-binary.md` — happy-server single-binary packaging; not pursued and outside current server scope.
- `antigravity-harness.md` — Antigravity ACP harness phases 1–3; implemented and live-verified.
- `batch-a-page-surfaces.md`, `batch-b-attachments.md`, `batch-c-visual-foundations.md` — App page-surface/attachment/visual batches; completed historical checklists.
- `chat-grouping.md` — project/chat grouping phases; implemented and verified.
- `claude-codex-message-bridge.md` — single-host session bridge v3 bus design; implemented.
- `cross-daemon-message-bridge.md` — relay federation v1; implemented.
- `daemon-services-lifecycle.md` — merged local services lifecycle plan; Phase 0–3 implemented.
- `session-protocol-impl.md` — session protocol implementation checklist; implemented.
- `cursor-subagent-mcp-design.md` — Cursor subagent MCP design; implemented via `spawn_subagent`; Cursor is outside current support scope.
