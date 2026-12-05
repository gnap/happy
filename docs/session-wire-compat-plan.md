# Session wire compatibility: one-release plan

Status: implemented in the working tree (uncommitted), 2026-12-05.

Implementation notes:

- App reader: `typesRaw.ts` parses `resultEncoding: 'json'` back into the structured
  value; a zero inference `output_tokens` no longer replaces the carried-forward count.
- CLI writer: `sessionWireCompat.ts` fills top-level token counts and JSON-encodes a
  non-string `tool-call-end.result`; it is applied in `ApiSessionClient` and the offline
  stub. `HAPPY_SESSION_WIRE_COMPAT=off` is the rollback switch.
- Claude now emits `claudeUuid`; `mimeType`, `claudeUuid` and `codexItemId` are optional in
  the wire schema. Codex live messages do not currently expose an item id, so the producer
  addition is deferred to the thread-history work.
- The native reader patch is applied only to the ignored `.dev-loop/reference` checkout;
  it is not part of the product tree.

Verification: a real DeepSeek session produced
`usage.output_tokens: 0`, `claudeUuid`, and
`result: "{...}"` + `resultEncoding: "json"`; the **unpatched** `HappyWire` Swift probe
decoded both envelopes. The App's IndexedDB cache held the tool result as a structured
object. Web dev-loop: 17/17. Typecheck passes for the App, CLI and wire package. The
native reference session is captured at `.dev-loop/artifacts/native-ios-wire-compat.png`.

Assumption: an App fix can ship in one release round. That removes the need for a long staged
rollout. The remaining work is three steps: make the App read both shapes, make the CLI emit the
compatible shape, and patch the native reader for history.

Companion evidence: [`cli-session-translation-diff.md`](cli-session-translation-diff.md).

## Steps

### Step 1 — App release: read both shapes

Ship this before the CLI changes.

- `packages/happy-app/sources/sync/typesRaw.ts`
  - add optional `resultEncoding: 'json'` to the tool-call-end event;
  - if `resultEncoding === 'json'` and `result` is a string, `JSON.parse` it before building
    the tool-result message; on parse failure keep the string;
  - object/array results from all existing history keep working.
- Accept the additive fields `file.mimeType`, `claudeUuid`, `codexItemId`; the App may ignore
  them for now.
- Ignore a zero `output_tokens` on an inference envelope so the existing context display keeps
  its carry-forward behavior; the turn-end rollup remains authoritative.
- Tests: object result unchanged; string+marker parsed; invalid JSON falls back; plain string
  unchanged. Existing dev-loop suite stays green.

No wire change, no user-visible change. New App works with the old CLI.

### Step 2 — CLI release: emit a strict-reader-compatible subset

After the App release, all session messages are new; old stored rows are not rewritten.

- `packages/happy-wire/src/sessionProtocol.ts`
  - add `resultEncoding: z.literal('json').optional()` to `sessionToolCallEndEventSchema`;
  - restore `file.mimeType`, `claudeUuid`, `codexItemId` as optional fields.
- Central normalization at the session send exit (`sendSessionProtocolMessage` and the
  lifecycle path):
  - top-level `usage`: fill `input_tokens` and `output_tokens` with `0` when missing;
  - `tool-call-end`: if `result` is present and not a string, set
    `result = JSON.stringify(result)` and `resultEncoding = 'json'`;
  - plain string results and absent results are untouched.
- Producer additions:
  - Claude: emit `claudeUuid` on text envelopes;
  - Codex: emit `codexItemId` where available;
  - file events: include `mimeType`.
- Gemini is untouched: it already uses the legacy `type:'acp', provider:'gemini'` path that the
  native reader supports.
- Kill switch: `HAPPY_SESSION_WIRE_COMPAT=off` restores the current output for one release
  cycle. Default `native` once the App release is out.

What it changes for other readers:

- our new App: identical tool views; it parses the string back;
- old App: tool results arrive as strings during the update window and fall back to raw text;
- unpatched native: **new** sessions decode text and tool results; old history still does not;
- Gemini: unchanged.

### Step 3 — Native reader patch for history (independent)

This is the only way to read rows stored before Step 2, and it also removes the need for the
string encoding in a patched build.

- `SessionUsage`: decode missing `input_tokens`/`output_tokens` as 0.
- `SessionEvent.toolCallEnd.result`: `JSONValue?` instead of `String?`; pass it through
  `ChatNormalizer`.
- Verify with the Swift probe and a rebuilt native app; run the existing `agent-workspace`
  session.
- Land upstream if possible; otherwise keep the local reference patch and state that an
  unpatched official build cannot read history. The applied diff is saved at
  `docs/patches/happy-ios-session-wire-reader.patch` for a fresh reference checkout.

## Compatibility states

| State | Old App | New App | Unpatched native, new messages | Patched native | Historical native |
|---|---|---|---|---|---|
| Before Step 1 | ✅ | ✅ | ❌ Claude text, ❌ object results | ✅ (with patch) | ❌ |
| After Step 1, old CLI | ✅ | ✅ | unchanged | ✅ | ❌ |
| After Step 2 | ⚠️ tool results become strings | ✅ | ✅ new text + tool results | ✅ | ❌ |
| After Step 3 | ⚠️ same | ✅ | ✅ | ✅ | ✅ |

The old-App degradation in Step 2 is the only unavoidable window. Because the App update is one
release, it is short; the kill switch covers a rollback.

## Out of scope for this migration

These decode today but render differently from the official client. Do them as separate,
per-agent work, not as part of the wire change:

- Claude thinking envelopes (we currently drop them; official emits them);
- Codex thread history, collab/subagents and live usage service (our mapper is much smaller);
- classic Cursor `type:'cursor'` legacy notices (native does not decode them);
- subagent/task shape parity and other semantic differences.

## Verification

1. Swift probe: strict upstream `HappyWire` decodes the Claude text and the string/object tool
   result fixtures after Step 2.
2. App unit tests for the result decoder; `yarn typecheck`; dev-loop 17/17; Maestro as usual.
3. Native reference: a real Claude session with text + a tool result, and a CursorEdit session
   with an object result; screenshots before/after.
4. Old-App fallback: run a string+marker envelope through the pre-Step-1 result handling; it
   must show the string and not crash.
5. History: open the existing `agent-workspace` session with and without the Step 3 patch; do
   not claim history compatibility without the patch.

## Decisions

1. Confirm that the old-App string fallback is acceptable for the one-release window, or keep
   the CLI default `off` until all users are on the new App.
2. Land the Step 3 reader patch upstream, or keep it local to the reference build.
