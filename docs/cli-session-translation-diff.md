# CLI session translation: our fork vs upstream

Scope: evaluation of the producer side. Companion to
[`upstream-visual-reference.md`](upstream-visual-reference.md) §8, which records the native
reader's strictness. This document compares **how each CLI translates each agent's output**, not
only how the native client decodes it.

Status: the compatibility work in [`session-wire-compat-plan.md`](session-wire-compat-plan.md) is now
implemented. The CLI fills top-level token counts, JSON-encodes structured tool results with
`resultEncoding: 'json'`, and the wire schema has the restored optional fields; Claude emits
`claudeUuid`. Codex item ids and the semantic differences below remain. The table records the
pre-change divergence and is the evidence for those remaining items.

Reference commit: `slopus/happy` `d57625f3` (the same tree as the native iOS build), under
`.dev-loop/reference/happy-upstream`. Our tree is the current fork.

## 1. The shared paths

Most agents converge on the session protocol; Gemini is the exception:

| Agent | Producer path in both trees |
| --- | --- |
| Claude | Claude transcript → `sessionProtocolMapper` → `sendSessionProtocolMessage` |
| Codex | app-server/MCP messages → `codex/utils/sessionProtocolMapper` → `sendSessionProtocolMessage` |
| Gemini | `sendAgentMessage('gemini', …)` → legacy `role:'agent'`, `content:{type:'acp', provider:'gemini'}` |
| ACP / Cursor ACP | ACP session updates → `AcpSessionManager` → `sendSessionProtocolMessage` |
| Cursor classic (ours only) | `runCursor` → session envelopes, plus legacy `type:'cursor'` notifications |

`sendSessionProtocolMessage` is the single place every session envelope passes through, which is
what makes a central compatibility normalizer possible. The legacy Gemini path does not use it;
`sendAgentMessage` is separate.

## 2. Wire schema differences

`packages/happy-wire/src/sessionProtocol.ts` is not the same schema as upstream's. The
differences that matter:

| Field | Upstream `d57625f3` | Our fork | Effect |
| --- | --- | --- | --- |
| `sessionUsage` | `input_tokens` and `output_tokens` required; `service_tier`, `context_window` | all fields optional; adds `context_size`, `context_window_tokens`, `model` | native `SessionUsage` requires both counts; our Claude inference usage omits `output_tokens` |
| `tool-call-end.result` | absent from schema | `unknown` optional | our Claude/ACP/Cursor results are objects; native expects `String?` |
| `file.mimeType` | optional | absent | native decodes our files, but file-type display/feature is lost |
| `claudeUuid` / `codexItemId` | optional on the envelope | absent | native cannot offer precise fork/duplicate points for our sessions |
| `origin`, `peerFrom`, `cronId`, `sid`, `site`, `n`, `taskCall` | absent | present | native ignores these; our App uses them |
| permission / goal events | absent | present | native decodes them as `.unknown` and ignores them |
| lifecycle turn-end wrapper | direct or wrapped by producers | our CLI wraps turn-end/turn-start as `content:{type:'session',data}` | native supports both shapes |

The schema is therefore a **superset in some areas, a subset in others**, not a version of the
same contract.

## 3. Agent by agent

### Claude

Official (`sessionProtocolMapper.ts` at `d57625f3`):

- emits `turn-start`, `text` (including `thinking:true`), `tool-call-start`, `tool-call-end`
  **without result**, user text, `turn-end` with status only;
- spreads the provider's raw usage onto the first content envelope, so `output_tokens` is
  present;
- sets `claudeUuid` on text-bearing envelopes;
- hides the parent `Task` tool call and emits subagent start/stop;
- no peer/goal/background-task records.

Ours (937-line diff from upstream):

- suppresses thinking blocks entirely;
- emits `tool-call-end` **with the provider result** (trimmed per tool and lazily encoded);
- rewrites usage into `{input_tokens, cache_read_input_tokens,
  cache_creation_input_tokens, model}` and deliberately omits `output_tokens`;
- adds `turn-end` extras (`usage`, `contextUsage`, `costUsd`, `durationMs`) inside the event;
- adds peer-message envelopes (`origin:'peer'`, `peerFrom`), goal-status, background-task
  results, permission-request/result events;
- remaps `Task`/Agent subagents through `taskCall`, session subagent ids, buffered messages and
  background-task call ids;
- has no `claudeUuid`;
- adds writer identity `sid/site/n`.

Native impact: the text envelope fails to decode because of the missing `output_tokens`; any
tool result that is an object/array fails; thinking is absent; extra events are ignored; the
richer turn/subagent data is partly invisible. This is the most divergent agent and the one the
reference session used.

### Codex

Official:

- a 1406-line mapper with both live MCP messages and app-server thread items;
- `mapCodexThreadItemToSessionEnvelopes` covers `userMessage`, `agentMessage`, `reasoning`,
  `commandExecution`, `fileChange`, `mcpToolCall`, `collabAgentToolCall`, `subAgentActivity`;
- emits tool output as a separate `text` with `thinking:true`, then `tool-call-end` without
  result;
- emits usage-only `service` envelopes on `token_count` (top-level usage), and `turn-end` with
  status;
- sets `codexItemId`, handles collab/subagent state and automatic turn start.

Ours:

- a 483-line mapper for live processor/MCP messages only: `task_started/task_complete`,
  `agent_message`, `agent_reasoning*`, `exec_command_*`, `patch_apply_*`, MCP tool calls;
- no thread-item/history reconstruction, no collab tool calls or subagent activity;
- same output-as-thinking convention; `tool-call-end` without result;
- `token_count` is dropped; usage is attached inside our `turn-end` event instead of a service
  envelope;
- `task_started` creates a new turn id; no `codexItemId`.

Native impact: the event shapes decode; the native app will show live text and tool rows, but
misses collab/subagent history, precise fork ids and the live usage/context updates. Our Codex
feature set is smaller than official, not a schema mismatch.

### Gemini

Both trees send the same legacy `type:'acp', provider:'gemini'` payloads: `turn_aborted`,
`task_started`, `message`, `thinking`, `tool-call`, `tool-result`, `tool-call-result`,
`file-edit`, `terminal-output`, `permission-request`, `token_count`, `task_complete`.

Our fork adds bridge/A2A turns, permission-mode forwarding, and `setThinking` instead of
`keepAlive`; the wire payloads are otherwise the same. Native explicitly supports this Gemini
ACP path in `ChatNormalizer`, so this agent is already compatible.

### ACP and Cursor

Official ACP:

- `AcpSessionManager` emits `text`, `thinking`, `tool-call-start` (name/title/description from
  the tool name), `tool-call-end` **without result**;
- no usage.

Ours:

- emits the same text/thinking events;
- prefers the backend `kind` as the tool name (`CursorBash`, `CursorEdit`, `CursorWrite`, …) and
  the human description as the title;
- adds `result` to `tool-call-end` via `formatToolResult`: strings for Bash/Read, **objects** for
  CursorEdit/TodoWrite/Grep and generic tools, then lazy encoding;
- classic Cursor (`runCursor.ts`) additionally sends legacy `sendCursorMessage` records for
  `task_started` / `turn_aborted`.

Native impact: string results decode; object results fail; Cursor tool names/titles are ordinary
strings and decode; legacy `type:'cursor'` records are not in the native normalizer and render as
unsupported rows. The official tree has no classic Cursor agent.

## 4. Three kinds of difference

1. **Decode-blocking shape differences** (small, central fix possible):
   - Claude `output_tokens` omitted from top-level usage;
   - object/array `tool-call-end.result` in Claude, ACP and Cursor.
2. **Semantic translation differences** (native decodes but shows something else):
   - Claude thinking suppressed;
   - tool output carried as a result instead of omitted/thinking;
   - turn-end usage/context kept inside `ev.usage` (native ignores it);
   - Codex lacks official thread-item/collab/subagent history and live usage service;
   - classic Cursor legacy notifications unsupported;
   - `claudeUuid`/`codexItemId` absent, so native fork points are missing;
   - `file.mimeType` absent.
3. **Historical data**: messages already stored in the old shapes are not rewritten by a
   producer change. A strict native reader still rejects them; only a reader fix (or a history
   migration, which the encrypted server rows do not support) can read them.

## 5. A central compatibility normalizer on our side

At `sendSessionProtocolMessage` / `sendSessionLifecycleEnvelope`, before encryption:

1. **Usage**: fill `input_tokens` and `output_tokens` with 0 when missing on any top-level
   `usage`. Keep our optional schema; the producer emits the strict subset.
2. **Tool results**: if `ev.t === 'tool-call-end'` and `result` is not a string, send
   `JSON.stringify(result)` and set an optional `resultEncoding:'json'`. Update our App's
   `typesRaw` to parse it back; native reads a string. Plain string results stay untouched.
3. **Optional field restoration**: add `file.mimeType`, `claudeUuid`, `codexItemId` to our
   schema/producers. Native uses them; our App ignores them today. This is additive.
4. **Classic Cursor notices**: route `task_started`/`turn_aborted` through session
   `turn-start`/`turn-end`, or omit them in compatibility mode. Native has no `type:'cursor'`
   decoder.

This normalizer fixes decoding for all session-envelope agents at once (Claude, Codex, ACP,
Cursor). It does **not** make the native rendering equal to official: thinking, tool output
presentation, usage placement, Codex history/collab and fork points still differ.

## 6. Recommendation

- If the native client is only a visual reference, keep the local native decoder patch; do not
  distort our producer for it.
- If the native client must be a supported reader, build the central normalizer (usage + string
  results + optional upstream fields), update our App to parse the result marker, and accept
  that semantic parity per agent is a separate, larger port. Start with Claude (most divergent
  and the reference session); ACP/Cursor next; Codex feature parity is the largest.
- Do not treat this as a small schema tweak: our per-agent translators are intentionally richer
  than upstream's in some places (results, subagents, permissions, peer/goal) and behind in
  others (thinking, fork ids, Codex history, mimeType). The schema can be made a compatible
  superset; the translations still differ.
