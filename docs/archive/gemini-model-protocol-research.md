# Model selection and protocol — upstream vs Happy Agent

> Status: **archived — abandoned / out of scope (2026-12-18)**. Kept for historical reference only; not a pending plan.

Status: research, 2026-12-07. No product code changed. This compares how the
upstream native client and Happy Agent handle model choice and agent output, so
the Gemini/LLMCenter work can follow one of those contracts instead of inventing
a third.

## Upstream native client (happy-ios)

### Model selection is a per-agent catalog, carried as a string

`HappyCore/Settings/AgentDefaults.swift` defines each agent's defaults, model
options and permission options:

- agents are `claude`, `codex`, `gemini`, `openclaw`, `agy`;
- **`gemini` is retired** (`isRetired`), and **`agy` (Antigravity) is the active
  Gemini-family harness**;
- the `.agy` model list includes `Gemini 4 Neon`, `Gemini 4 Carbon`,
  `Gemini 4 Argon`, `Gemini 4 Hydrogen`, the Orchestrator variants and
  `Gemini 3.8 Flash`;
- the `.gemini` list still carries `gemini-3.1-pro-preview`, `gemini-3-flash-preview`,
  `gemini-2.5-pro`, etc., for stored defaults;
- a session's choice is a `modelMode` string in its metadata (plus permission
  mode and optional effort), and the CLI maps that string to the harness.

The list is hardcoded and versioned: `cliVersionWithAgyGemini4` gates whether
`Gemini 4 Hydrogen` is offered or the older `Gemini 3.8 Flash` is used. There is
no provider/model catalog protocol here; the client and CLI share a known set of
keys.

### The wire keeps non-typed formats, and HappyCore normalizes ACP

`HappyWire/Messages.swift` decodes a payload as a typed `session` envelope when
`role == "session"`; everything else is preserved as
`MessageContent.other(role:raw:)`. The comment above it is explicit:

> HappyCore normalizes all formats current producers exchange, including user
> text, agent events and Gemini ACP. Retired or unknown formats render as
> unsupported placeholders rather than disappearing from history.

So the native client does **not** require every producer to emit session
envelopes, and it does not drop ACP text when a newer protocol is enabled. ACP
is one input format that the normalizer understands; a producer that emits only
ACP still renders.

## Happy Agent

### A daemon-owned model catalog, not env vars or a hardcoded list

`/v0/config` (the `DaemonConfig` schema in `@slopus/happy-agent-client`) carries:

- `models: Record<modelId, ModelDefinition>` — name, context window,
  auto-compact window, `efforts`, `defaultEffort`, service tiers;
- `providers: Record<providerId, ProviderConfig>` — each with enabled/hidden
  state and a list of model references (a reference can override efforts,
  default effort, service tiers, name, or hide a model);
- `defaults: { providerId, modelId, effort }`.

A client projects that into its own catalog; the Desktop does exactly this in
`happy-desktop-state/src/happyAgent/happyAgentProject.ts` and starts a draft
from `catalog.defaultProviderId/defaultModelId`. A selection is
**`providerId` + `modelId` + effort** (+ optional service tier and permission
mode), and a live session changes it with the `sessionModelChange` action
(`liveDesktop.ts`). The model picker is driven by the daemon's catalog, so a
provider can add, rename or hide models without a client release.

### ACP agents expose their own selector; Happy maps it to model IDs

`happy-providers` drives foreign agents over ACP:

- `AcpProvider` + `AcpAgentProfile.modelOptions(model, effort)` maps a Happy
  model and effort to the agent's config options. Antigravity
  (`vendors/foreignAgents/antigravityAgent.ts`) sets `model` and
  `thought_level`, e.g. `gemini-4-carbon` / `gemini-4-carbon-medium` plus
  `thought_level: medium`;
- `modelsFromSelector` reads the agent's live ACP model selector and turns each
  base name + effort suffix into a Happy model; the curated list is only the
  fallback before the agent reports;
- model ids are `<type>/<agent value>` (`antigravity/gemini-4-carbon`) or
  `acp/<harness>/<model>` for a generic configured ACP agent.

The Gemini 4 family in the current product is therefore **Antigravity's agy
ACP**, not the retired `gemini` CLI. Happy Agent's antigravity provider maps
Gemini 4 Neon/Carbon/Argon through the same model+effort options the native
`AgentDefaults` lists by name.

### ACP output becomes Happy session events, never raw ACP

`AcpResponseEvents` (`protocol/acp/impl/acpResponseEvents.ts`) turns
`agent_message_chunk` into `text_delta`, `agent_thought_chunk` into
`reasoning_delta`, and tool calls into `toolcall_*` events. Agent Base owns the
durable transcript and emits `SessionEvent`s; clients consume those events and
never parse ACP themselves. A turn's `SessionRunRequest` carries `model`,
`effort`, `context` and steering; the provider interprets only what it owns.

## Our current stack

- `packages/happy-cli/src/gemini/runGemini.ts` spawns the **external Google
  Gemini CLI** (`gemini --experimental-acp`). It is the retired upstream path,
  not Antigravity.
- The CLI sends raw `acp` content. `packages/happy-app/sources/sync/typesRaw.ts`
  skips ACP `message`/`reasoning` when `ENABLE_SESSION_PROTOCOL_SEND` is on,
  expecting a `session` envelope. That is why the LLMCenter Gemini session
  completed with no visible reply.
- Model choice is hardcoded in
  `packages/happy-app/sources/components/modelModeOptions.ts`:
  `getGeminiModelModes()` returns only `gemini-2.5-pro/flash/flash-lite`; the
  App's selected `mode.model` can override the profile's `GEMINI_MODEL`.
- There is no `agy`/Antigravity harness in our CLI, and no dynamic model
  catalog. The profile environment is the only route for a custom model such as
  `gemini-4-neon`.

## What the two references imply

### Protocol

Two workable contracts:

1. **Upstream-native fallback:** keep ACP content as a first-class input format
   and normalize it even when the session envelope is enabled. This is the small
   fix for the blank Gemini reply and costs one normalizer branch, not a new
   transport.
2. **Happy-Agent normalization:** convert ACP updates into our durable session
   events/envelopes before they reach clients, so the client never sees ACP and
   the transcript is provider-agnostic. This is the cleaner long-term contract,
   but it moves work into the CLI/harness layer and needs a session-event model
   (or our existing envelope) for text/reasoning/tool calls.

The one thing not to do is client-side Gemini/ACP special-casing: the native
client and Happy Agent both treat ACP as an input format, not as a product
feature.

### Model selection

- Upstream native: a **known per-agent list** of `modelMode` strings, versioned
  with the CLI.
- Happy Agent: a **daemon catalog** of `(providerId, modelId, effort)` and a
  `sessionModelChange` action; ACP agents advertise their own models and Happy
  maps them to config options.

For our app, the smallest consistent step is to let the profile supply a custom
Gemini model (or read the harness's metadata model list) and render it, instead
of adding only `gemini-4-neon` to a hardcoded array. The fuller version is a
model catalog in session metadata: id, label, efforts/default effort, provider;
the App selects `modelId`/effort and the CLI passes them to the harness. That is
the legacy-protocol equivalent of Happy Agent's catalog without adopting the
Agent protocol.

### Gemini 4 specifically

Upstream has already moved Gemini 4 to **Antigravity `agy acp`**, with model
names like `Gemini 4 Neon` and `thought_level` effort. If our goal is the
current Gemini 4 family, the strategic path is to add that ACP agent (or port
Happy Agent's antigravity provider) rather than extending the retired Gemini CLI
harness. LLMCenter makes the Gemini CLI work today by exposing a Gemini-native
endpoint, but that is a compatibility bridge, not the product direction the
upstream clients chose.

**Validated 2026-12-07:** `agy` 1.5.25 advertises the ACP `gemini-api-key` auth
method. With `GEMINI_API_KEY` (LLMCenter key) and
`GOOGLE_GEMINI_BASE_URL=https://llm-center.modelbest.co`, `authenticate` +
`session/new` worked, the session advertised the Gemini 4 model/effort options,
and `set_config_option(model=gemini-4-neon, thought_level=high)` + `prompt`
returned `OK`. No Google sign-in was needed. The implementation plan is in
[`archive/antigravity-harness.md`](archive/antigravity-harness.md).

## Recommendation

1. Fix the blank reply with the upstream-native fallback: normalize ACP text
   when a session has no session envelope. It is small, matches the native
   client, and is provider-agnostic.
2. Add a custom-model path for profiles: either the session metadata carries a
   model list (id/name/efforts/default) or the profile's Gemini model is shown
   and sent as `mode.model`. Do not make the App's only Gemini models the
   hardcoded 2.5 list.
3. Treat Antigravity `agy acp` as the evaluation target for Gemini 4; compare
   its model selector and effort mapping with Happy Agent's `antigravityAgent`
   before deciding whether to port that agent or continue the Gemini CLI.
4. Keep the LLMCenter configuration as a profile (base URL, key, model, bearer
   auth), not as code; it is an account-specific route.

Open questions: whether our legacy wire can carry the model catalog in session
metadata without a protocol change; whether effort should be part of the model
key or a separate composer control (Happy Agent separates them); and whether
the Antigravity binary/licensing is acceptable for the isolated lane.
