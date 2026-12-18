# Gemini harness support — isolated investigation

> Status: **archived — abandoned / out of scope (2026-12-18)**. Kept for historical reference only; not a pending plan.

Status: research, 2026-12-07. No product code changed. The harness runs; one
client-side rendering gap remains before a Gemini session is usable end to end.

## What the harness is

`packages/happy-cli/src/gemini/runGemini.ts` + `agent/factories/gemini.ts`:

- it spawns the **Google Gemini CLI** as `gemini --experimental-acp` (the
  0.72.1 CLI also accepts `--acp`; the deprecated flag still works);
- the CLI speaks ACP over stdio; `AcpBackend` handles the session, tool calls
  and permission requests;
- auth sources, in priority order: a Happy cloud vendor OAuth token
  (`happy connect gemini`), the local `~/.gemini` config, `GEMINI_API_KEY`,
  `GOOGLE_API_KEY`, then an explicit option;
- the model is resolved from `options.model` / local config / `GEMINI_MODEL` /
  `gemini-2.5-pro`, and passed to the CLI as `GEMINI_MODEL`.

## LLMCenter can serve Gemini

The profile used for GLM points at `https://llm-center.modelbest.co/llm` with an
`ANTHROPIC_AUTH_TOKEN`. The gateway also serves the **Gemini-native** API:

```http
POST https://llm-center.modelbest.co/llm/v1beta/models/GEMINI_neu597:generateContent
x-goog-api-key: <llmcenter key>
```

returned `200` with a normal `candidates` body, and the same endpoint works for
`/v1beta/...` through the edge rewrite. The model list is LLMCenter's
`GEMINI_*` ids (`GEMINI_neu597` resolves to `gemini-4-neon` on the
OpenAI-compatible `/v1/chat/completions` route). The key itself was taken from a
running profile's environment and was never printed or written to disk.

The Gemini CLI needs two undocumented-but-supported switches to use a custom
Gemini endpoint:

```bash
export GEMINI_API_KEY=<llmcenter key>
export GOOGLE_GEMINI_BASE_URL=https://llm-center.modelbest.co/llm
export GEMINI_MODEL=GEMINI_neu597
export GEMINI_CLI_AUTH_OVERRIDE=gemini-api-key
gemini -p 'Reply with exactly: OK' -o text --approval-mode yolo --skip-trust
```

Without `GEMINI_CLI_AUTH_OVERRIDE=gemini-api-key`, the CLI exits with
`Invalid auth method selected.`; with it, the headless prompt returned `OK`.
`GOOGLE_GEMINI_BASE_URL` and the auth override are passed through by the
harness because it spreads the profile environment.

## Isolated end-to-end run

Environment: the isolated `.dev-loop` server on `3305`, isolated CLI home
`.dev-loop/cli`, a local `gemini` wrapper for `@google/gemini-cli@0.72.1`, and
the LLMCenter profile env above. Flow:

1. start `happy gemini --happy-starting-mode remote --started-by daemon` with
   the isolated CLI home;
2. the session registered as `cmxd3ljm80oxveykqbsbtio0a` and appeared in the
   isolated web App;
3. send `Reply with exactly: OK` from the web App;
4. the CLI started the ACP child, the Gemini CLI called tools (the session's
   `git rev-parse`/`git status`/`git diff` RPCs), and the ACP stream carried
   `{"type":"message","message":"OK"}`;
5. the App's turn closed as **Completed in 14s**, but **no assistant text was
   shown**.

Screenshot: `.dev-loop/artifacts/gemini-harness-session.png`.

## The rendering gap

The isolated web App is started with
`EXPO_PUBLIC_ENABLE_SESSION_PROTOCOL_SEND=1` (as are the iOS/Tauri dev loops).
`typesRaw.ts` skips ACP `message`/`reasoning` frames when that flag is on,
expecting the modern `session` envelope instead. The Gemini harness emits ACP
frames, not session envelopes, so its text is filtered and the transcript is
blank while the turn still completes.

This is not an auth or ACP failure: the CLI log shows the exact reply and the
tool RPCs. It is the client/harness contract:

- the harness must publish the modern `session` envelope (the CLI already does
  this for Claude/Codex paths), or
- the App needs a source-aware fallback: when a session produces only ACP text
  and no session envelopes, render the ACP text even with the flag on.

The model label is a second, smaller gap: the composer shows **Gemini 2.5 Pro**
while the process ran `GEMINI_neu597`, because the App's model list does not
know LLMCenter ids. The profile env reaches the process, but the selected model
label is not derived from it.

## What is supported today

- LLMCenter authentication for Gemini: **works** through
  `GOOGLE_GEMINI_BASE_URL` + `GEMINI_CLI_AUTH_OVERRIDE=gemini-api-key` +
  `GEMINI_MODEL=<GEMINI_* id>` in the profile environment.
- Session creation, prompt delivery, ACP tool calls and turn completion:
  **work** in the isolated environment.
- Transcript rendering with the session-protocol flag: **broken for Gemini**
  (ACP text filtered). Without the flag, the ACP text path renders.

## Recommended next steps

1. Decide the contract: teach the Gemini runner to emit session envelopes, or
   add the ACP fallback in `typesRaw` keyed by message source. The fallback is
   smaller and also covers any other ACP-only sender.
2. Make the model label/profile-aware: resolve the display model from the
   profile's `GEMINI_MODEL`/provider metadata rather than the built-in list.
3. Package the Gemini CLI for the isolated lane (the harness assumes `gemini` on
   `PATH`); keep it under `.dev-loop/tools` or install `@google/gemini-cli`.
4. Add a web/Maestro assertion for a Gemini session: prompt → assistant text
   visible → Completed; it would have caught this gap.
5. Revisit the deprecated `--experimental-acp` flag; move the factory to
   `--acp` once the supported CLI floor is known.
