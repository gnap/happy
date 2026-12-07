# Antigravity harness — Gemini 4 first

Status: Phases 1 and 2 implemented 2026-12-07. Antigravity (`agy acp`) is the
preferred Gemini-family harness instead of the retired Google Gemini CLI. The
CLI harness maps `agy`, authenticates with `gemini-api-key` when the profile
supplies a key, applies the ACP `thought_level` alongside model and mode, and
the daemon can spawn it. The App detects `agy`, offers Antigravity behind the
experiments flag, publishes its model/permission catalogs, recognizes the
`agy` session flavor and uses the advertised effort values. Profiles can be
saved as the Antigravity type (or stay Gemini-family). The official installer
placed `agy` **1.5.25** at `~/.local/bin/agy` (checksum verified);
its ACP `initialize` answers protocol 1 as "Antigravity ACP Server" and
advertises `oauth-personal`, `oauth-business`, `gemini-api-key` and
`agent-platform`. The CLI resolves that install path and enforces >= 1.5.5.
A live Antigravity session was then created on the stable account
(`cmxdb4h3nrd9p012affnrwtd7`, cwd `/Users/gnap/Projects/MyAgents`): the
`gemini-api-key` authentication and ACP `session/new` succeeded. Its first
prompt failed at agy's network layer because `llm-center.modelbest.co` does
not resolve from this machine (DNS `curl: (6) Could not resolve host`). The
model/effort mapping and the A2A delivery key were fixed while iterating.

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

Implemented 2026-12-07 (CLI `db0ca11eb` / `3acb057cd`, App `884cf8c1b`):

- the daemon accepts the `agy` agent in spawn, control, LAN and persisted-session
  types, starts it as `happy acp agy` (tmux: `acp agy`), and keeps the
  resume-session tag on a daemon respawn;
- CLI profile validation maps `agy` to the profile's Gemini compatibility, so
  the LLMCenter key/base-URL profile needs no new fields;
- the CLI publishes the `agy` session flavor (not `gemini`) and maps the App's
  `acceptEdits` permission key to Antigravity's `accept-edits` mode;
- the App detects `agy` with the other CLIs and adds Antigravity to the
  harness picker behind the experiments flag. The pre-session fallback list is
  Gemini 4 Neon/Carbon/Hydrogen/Argon and 3.8/3.7/3.6 Flash/3.1 Pro, with
  default/accept-edits/plan permissions;
- the App recognizes the `agy` flavor in the avatar, turn identity and Session
  Info provider label, and the composer uses the `thought_level` values the
  session advertises (low/high) instead of the shared effort scale;
- the dev loop seeds `happy-dev-agy` with ACP-shaped metadata; the web suite
  covers the experimental picker and the session's model/effort selector, and
  `.maestro/new-session-antigravity.yml` covers the native picker;
- verification: App typecheck; targeted App unit tests; full web dev-loop
  **41 passed / 2 skipped**; CLI typecheck and 64 targeted CLI tests; the iOS
  picker flow passed with `.dev-loop/artifacts/ios-new-session-antigravity.png`;
- still not run: a real authenticated session (no `GEMINI_API_KEY` in this
  shell) and the end-to-end prompt/tool/stop run.

### Phase 2b — Profile

Today's profile editor already accepts arbitrary environment variables. The
Antigravity profile is:

- `GEMINI_API_KEY` = the LLMCenter key;
- `GOOGLE_GEMINI_BASE_URL` = `https://llm-center.modelbest.co`;
- no `GEMINI_MODEL` (the App's model/effort selection becomes ACP
  `model`/`thought_level`);
- agent compatibility: **Antigravity** (an explicit `compatibility.agy`), or
  **Gemini** for profiles written before the field existed; both are accepted
  for an Antigravity session.

Implemented 2026-12-07 (`773f2631b` CLI, `6f9caa577` App):

- a profile's compatibility map can store `agy`; the profile editor's Agent
  list now offers **Antigravity** and saving writes `agy: true` with the other
  agents off;
- validation keeps the existing Gemini profile working for Antigravity (same
  key and base URL) while keeping an explicit Antigravity profile out of
  Gemini sessions; the CLI applies the same rule;
- `useCLIDetection` also checks `~/.local/bin/agy`, where the official
  installer puts the binary, because a login shell's PATH may not include it;
- the web profile test and `.maestro/profile-antigravity.yml` cover selecting
  the Antigravity type; the profile screen and editor gained stable test ids.

### Phase 3 — protocol and tests

Implemented 2026-12-07:

- installed `agy` **1.5.25** with the official installer at
  `~/.local/bin/agy`; the download was SHA-512 verified by the installer;
- a direct ACP `initialize` against `agy acp` returned protocol version 1,
  `agentInfo: { name: "Antigravity ACP Server", version: "1.5.25" }` and auth
  methods `oauth-personal`, `oauth-business`, `gemini-api-key`,
  `agent-platform`;
- the CLI resolves `ANTIGRAVITY_CLI_PATH`, the known install paths and `which`
  before spawning, and `AcpBackend.startSession` runs `agy --version` once,
  failing with an install/update hint when it is missing or < 1.5.5
  (`7b3d44cce`); the pure version parser/comparator is unit-tested;
Live session, 2026-12-07:

- the stable account's session `cmxdb4h3nrd9p012affnrwtd7` (agent `agy`, cwd
  `/Users/gnap/Projects/MyAgents`) authenticated with `gemini-api-key` and
  created its ACP session; `session/new` advertised the base `model` list
  (`gemini-4-neon`…`gemini-3.1-pro`), `thought_level` low/high and modes
  default/accept-edits/plan;
- the App's first prompt requested the legacy variant
  `gemini-3.1-pro-low`, which the base model config ignored, and the turn
  returned agy's "network issue connecting to the server" message. The model
  split fix (`c3438b272`) now applies a suffixed request as base model +
  effort, and a legacy `models` update no longer overwrites the config list;
- sending a test prompt through `daemon send-a2a` initially used another
  session's key because a local-first session is stored under its local id;
  `3bbc7ac73` resolves the entry by `serverSessionId` and the trigger now
  decrypts;
- the network failure is not the harness: `llm-center.modelbest.co` does not
  resolve from this machine, and a direct ACP prompt on `gemini-4-neon` high
  likewise produced no text. Restore DNS/VPN or correct the profile's base
  URL, restart the session to load the new CLI dist, then retest the prompt,
  tool call and stop/steering.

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
