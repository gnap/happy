# Antigravity harness — Gemini 4 first

Status: Phase 1 implemented 2026-12-07. Antigravity (`agy acp`) is the
preferred Gemini-family harness instead of the retired Google Gemini CLI. The
ACP path and LLMCenter authentication were validated end to end; the CLI
harness now maps `agy`, authenticates with `gemini-api-key` when the profile
supplies a key, and applies the ACP `thought_level` alongside model and mode.
Phase 2 (App surface/daemon routing) and Phase 3 (end-to-end) remain. `agy` is
not installed on this host, so the end-to-end acceptance has not been re-run
here.

## Why Antigravity

Upstream already made this choice: `AgentDefaults.swift` marks the `gemini`
harness **retired**, and the active Gemini-family agent is **`agy`
(Antigravity)** with `Gemini 4 Neon/Carbon/Argon/Hydrogen`, `Gemini 3.8 Flash`
and the Claude/GPT models Antigravity serves. Happy Agent drives it as a foreign
ACP agent (`antigravityAgent`: `agy acp`, model + `thought_level` options,
`default/accept-edits/plan` modes). Our current Gemini harness is the retired
`gemini --experimental-acp`; it reaches LLMCenter only through a compatibility
base URL and its model list is the old 2.5 set.

## Validated ACP path (2026-12-07)

Installed `agy` **1.5.25** with the official installer
(`https://antigravity.google/cli/install.sh`, checksum-verified, installs
`~/.local/bin/agy`). A minimal ACP client showed:

- `initialize` advertises `oauth-personal`, `oauth-business`,
  **`gemini-api-key`**, `agent-platform`;
- `authenticate { methodId: "gemini-api-key" }` succeeds with
  `GEMINI_API_KEY` set to the LLMCenter key and
  `GOOGLE_GEMINI_BASE_URL=https://llm-center.modelbest.co`; no Google login is
  needed;
- `session/new` returns:
  - `models.availableModels` with `gemini-4-neon-{low,medium,high,xhigh}`,
    `gemini-4-carbon-*`, `gemini-4-hydrogen-*`, `gemini-4-argon-*`,
    `gemini-3.8/3.7/3.6-flash-*`, `gemini-3.1-pro-*`;
  - config option `model` with base values `gemini-4-neon`, `gemini-4-carbon`,
    `gemini-4-hydrogen`, `gemini-4-argon`, `gemini-3.8-flash`, `gemini-3.7-flash`,
    `gemini-3.6-flash`, `gemini-3.1-pro`;
  - config option `thought_level` with `low`/`high` on this account;
  - config option `mode` with `default`/`accept-edits`/`plan`;
- `session/set_config_option { configId: "model", value: "gemini-4-neon" }` then
  `{ configId: "thought_level", value: "high" }`, followed by
  `session/prompt`, returned text **`OK`** with usage. The model is selected by
  the ACP config, **not** by `GEMINI_MODEL`.

This is the same configuration shape Happy Agent's `antigravityAgent` uses:
model value + `thought_level` + `mode`.

## Implementation plan

### Phase 0 — host prerequisites

- Pin the `agy` version (>= 1.5.5; 1.5.25 validated) and document the official
  installer; the binary is a ~262 MB Go executable, so install it in the host's
  tools location, not in the repo.
- Profile environment for the LLMCenter route:
  - `GEMINI_API_KEY` = the LLMCenter key;
  - `GOOGLE_GEMINI_BASE_URL` = `https://llm-center.modelbest.co`.
- A Google OAuth profile remains possible for accounts that prefer it; the
  harness must not assume a cached login when `gemini-api-key` is selected.

### Phase 1 — CLI harness

Add an `agy`/`antigravity` backend alongside the existing Gemini runner:

1. Spawn `agy acp` (version check >= 1.5.5) with `stdio` NDJSON ACP.
2. After `initialize`, call
   `authenticate({ methodId: "gemini-api-key" })` when a Gemini API key is
   present; otherwise use the agent's own cached OAuth login.
3. `session/new` with the session cwd and Happy's MCP servers; read
   `availableModels` and `configOptions`.
4. Before each turn, apply the selected model and effort with
   `session/set_config_option` (`model`, `thought_level`), and the permission
   mode with `mode`.
5. Map ACP `session/update` to our outgoing messages: `agent_message_chunk` →
   text, `agent_thought_chunk` → reasoning, tool calls/results → our tool
   rows. Emit **session envelopes** (the modern durable format) rather than
   relying on the legacy ACP content path, so the App does not have to know
   whether the harness is Gemini, Antigravity or Claude.
6. Handle `session/request_permission` with our permission modes; stop/cancel
   with `session/cancel`; support steering as an interrupted turn, as Happy
   Agent does for plain ACP agents.

Implemented 2026-12-07 (CLI, `704f2c208` on `feature/cursor-agent`):

- `happy acp agy` and `happy acp antigravity` resolve to `agy acp` through the
  generic ACP runner;
- the ACP backend calls `authenticate({ methodId: 'gemini-api-key' })` when the
  agent advertises that method and `GEMINI_API_KEY` is set; otherwise it leaves
  `agy` to its cached OAuth login. Other ACP agents are unchanged;
- the user-message meta schema now carries `effort` (it was being dropped);
  the runner selects the ACP `thought_level` config option and applies it with
  model and permission mode before each prompt. Unknown effort values are
  ignored, and the session keeps the `gemini` flavor until the App has a
  distinct Antigravity agent — its model/permission options already come from
  the session's ACP config;
- `yarn typecheck` passes; 26 targeted ACP/API tests cover the command mapping,
  API-key auth selection, effort switching and the meta passthrough. The full
  CLI suite has 11 unrelated environment failures on this machine (system
  ripgrep output, a missing difftastic binary, sandbox path fixtures and the
  logger's `logsDir` under the new worktree);
- not done yet: `agy` is not installed on this host, so no fresh end-to-end
  run; the `>= 1.5.5` version preflight is not enforced; the App option, daemon
  spawn routing and Phase 3 end-to-end remain.

### Phase 2 — App surface

The App has no dynamic harness catalog; agent types are a hardcoded union in
`new/index.tsx` and availability is a shell check in `useCLIDetection`. The
Antigravity option touches:

- `hooks/useCLIDetection.ts`: add `agy: boolean | null` and a
  `(command -v agy && echo "agy:true")` branch;
- `app/(app)/new/index.tsx`: add `'agy'` to the agent-type state, cycle,
  option list, availability correction, CLI banner/labels and spawn payload;
  keep it behind the experiments flag while the harness lands;
- `components/modelModeOptions.ts`: add the Antigravity model list
  (`gemini-4-neon`, `gemini-4-carbon`, `gemini-4-hydrogen`,
  `gemini-4-argon`, `gemini-3.8/3.7/3.6-flash`, `gemini-3.1-pro`), an effort
  control with the levels the session advertises (`low`/`high` here), and
  permission modes `default`/`accept-edits`/`plan`;
- `components/NewSessionWizard.tsx` and the agent badge/translation tables:
  add the Antigravity label and icons;
- `sync/settings.ts` + `sync/profileUtils.ts` + `components/ProfileEditForm.tsx`:
  extend the profile agent vocabulary. Prefer mapping the new `agy` flavor to
  the existing `gemini` profile compatibility, so the LLMCenter profile already
  works; add a distinct `agy` key only if the editor needs Antigravity-specific
  fields (it does not — this profile is environment variables only).

The model label must come from the selected model, not from the legacy Gemini
fallback. The profile's key/base URL are account configuration; the model is a
session choice.

### Phase 2b — Profile

Today's profile editor already accepts arbitrary environment variables. The
Antigravity profile is:

- `GEMINI_API_KEY` = the LLMCenter key;
- `GOOGLE_GEMINI_BASE_URL` = `https://llm-center.modelbest.co`;
- no `GEMINI_MODEL` (the App's model/effort selection becomes ACP
  `model`/`thought_level`);
- agent compatibility: **Gemini**, reused for Antigravity via the flavor map,
  unless the editor is changed to expose a separate Antigravity choice.

A profile can be created before the harness ships, but it cannot be selected
for Antigravity until Phase 1 and the App option exist.

### Phase 3 — protocol and tests

- The harness emits session envelopes; the existing session-protocol send flag
  then works without a special fallback. Keep the ACP fallback in `typesRaw`
  for other ACP-only producers, but do not rely on it for Antigravity.
- Unit-test the ACP mapper (text, reasoning, tool call, permission, stop) with
  recorded ACP updates.
- Add an isolated end-to-end flow: start the harness, create a session, send a
  prompt, assert the assistant text, then exercise a tool call and stop.
- Web/Maestro fixtures cover the new session model picker and the transcript.

## Risks and open questions

- `agy` is a large, fast-moving Go binary with its own model catalog; pin a
  version, check its `--version`, and tolerate new model values rather than
  hardcoding the current list.
- The `gemini-api-key` ACP method is the bridge to LLMCenter; confirm its
  longevity and whether the key/base URL are honored on every `agy` release.
- Permissions: `agy` runs its own loop and may not ask before MCP calls; map
  its `mode` and `request_permission` to our modes explicitly, as Happy Agent's
  permissions doc describes.
- Tool presentation: ACP tool calls arrive as provider-owned server calls. Our
  App's tool rows need the same mapping as the existing Gemini/Codex ACP path.
- Distribution: the official installer is a direct download; keep it out of
  the repo and document the installation on each host.

## Acceptance

- A session on `Gemini 4 Neon` started through `agy acp` shows its reply in the
  App with the correct model label, uses `low`/`high` effort, and can run an
  Antigravity tool call plus a Happy tool call.
- Stop and a mid-turn prompt behave as Antigravity's ACP model (interrupt and
  continue), not as a silent second turn.
- The LLMCenter profile needs only the key and base URL; no Google sign-in.
