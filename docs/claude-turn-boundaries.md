# Claude Code turn, steering and background-task markers

Status: investigated against Claude Code 2.1.319 in an isolated workspace,
2026-12-06. This records what the harness itself provides, which of those
markers reach the SDK stream our CLI consumes, and the mapping now implemented.

## Why this investigation exists

The App had been deriving turns from proxies:

- a CLI `modeHash !== null` guess for steering;
- a turn-start on the first assistant/tool message and a turn-end on every
  SDK result;
- the summary's total duration used as "steered after";
- prompt-less turn-starts paired with user messages by position.

Those proxies produced repeated Completed lines, a live line after a real
turn-end, a false "steered after" when the steer happened elsewhere, and
foreground tool runs shown as background work. Desktop and the new native iOS
consume explicit wire fields instead; they do not infer these from message
order.

## Controlled experiment

Three sessions were run in `.dev-loop/agent-workspace` through
`claude --print --input-format stream-json --output-format stream-json
--verbose`, with the raw transcript and stdout both captured:

1. a prompt whose Bash call sleeps, with a second prompt sent mid-sleep
   (steer);
2. a prompt that launches a `run_in_background` Bash command and ends its
   turn, then waits for the task notification;
3. a prompt that launches a background subagent (`Agent` with
   `run_in_background: true`).

### Turn boundaries

| Observation | Transcript | SDK stream |
| --- | --- | --- |
| user prompt | `type:"user"`, `message.role:"user"` | not echoed |
| mid-turn assistant | `message.stop_reason:"tool_use"` | assistant chunks with `stop_reason:null` |
| turn end | assistant `message.stop_reason:"end_turn"` | one `type:"result"` with `stop_reason:"end_turn"` |
| background wake-up result | assistant `end_turn` + user record with `origin.kind:"task-notification"` | `result.origin.kind:"task-notification"`, `terminal_reason:"completed"` |
| per-turn init | — | `system.subtype:"init"` before each turn |

A turn is a run from the user prompt to the terminal assistant `end_turn`.
The SDK emits exactly one terminal `result` per model turn; the
`tool_use` stops do not produce results. Closing the protocol turn on the
terminal result is therefore correct, but a task-notification wake-up produces
a *second* real turn and must be labelled with its origin.

### The turn-end must not overtake queued records

Assistant records travel through the launcher's ordered `OutgoingMessageQueue`
(so tool cards and text keep their order), while the turn-end is sent straight
to the client from `onReady`. With the queue behind, a real session wrote:

```
turn-end   (turn A)
turn-start (turn B, promptless)
text       (the final answer, turn B)
```

The answer was split into a new promptless turn — an extra turn with no user
message, which is what a reader sees as an empty turn after a restart. The
queue had simply not delivered the final assistant record yet. The fix is to
flush the queue before closing the turn on success, abort and failure, so a
turn's records always land before its `turn-end`.

### Steering

The SDK stream contains no queue records. Everything below exists only in the
transcript, so the CLI cannot read steering from the SDK output.

A prompt injected mid-turn is **not** a new `type:"user"` record. It appears as:

- `type:"queue-operation"`, `operation:"enqueue"` with the prompt in
  `content`, then `operation:"remove"` with `reason:"absorbed_mid_turn"`,
  `commandUuid` and `deliveryId`;
- `type:"attachment"`, `attachment.type:"queued_command"` with `prompt`,
  `source_uuid`, `delivery_id`, `commandMode:"prompt"` and `timestamp`
  (CLI 2.1.319; older transcripts may carry the same record with null ids).

A prompt that starts a new turn is a normal `type:"user"` record and gets a
plain `queue-operation enqueue`/`dequeue` with no `queued_command` attachment.
That distinction — not "a turn is active" — is what makes a prompt a steer.

Because the CLI owns every prompt handed to the SDK, it can apply the same
rule without tailing the file: a prompt read while the mapper has a turn open
(or while a launch's first prompt is in flight) is injected into that turn.
A prompt read after the terminal result starts a new turn. A prompt read in
the small window while the result is still in the stream cannot be resolved
from the stream alone; the transcript's `absorbed_mid_turn` marker is the
authority if that race ever needs reconciling.

### Background tasks

The live source is the SDK stream:

- `system.subtype:"task_started"` with `task_id`, `tool_use_id`,
  `description`, `task_type` and **`is_backgrounded`**.
  **Every foreground Bash command and every foreground subagent also emits
  this frame**, with `is_backgrounded:false`; these have the same
  `tool_use_id` as the visible tool call and are not background work.
- `system.subtype:"task_notification"` with `task_id`, `tool_use_id`,
  `status` (`completed`/`failed`/`stopped`), `output_file` and `summary`.
  It carries no `is_backgrounded`; the id matches the earlier
  `task_started`.
- `system.subtype:"task_updated"` with a `patch` that may carry `status` and
  `is_backgrounded` (e.g. a task backgrounded with Ctrl+B).
- `system.subtype:"background_tasks_changed"` with a `tasks` array. In this
  CLI the entries key the kind as **`task_type`** and omit `status` because
  every listed task is running.

Task lifecycle frames are **not tool results**. Mapping them to
`tool-call-end` marked a Bash card finished when the command merely started,
again at its notification, and a third time at its real `tool_result`; it also
opened a turn from a lifecycle frame. The real `tool_result` (for a
background command, the immediate "running in background" answer) is the only
thing that ends the card.

When a background task settles after its turn has ended, Claude Code wakes
itself: the transcript gets a synthetic `<task-notification>` user record with
`origin.kind:"task-notification"`, and the SDK runs a new turn whose `result`
carries the same origin. The SDK stream does not echo that user record. The
`task_notification` frame is therefore the marker: if no turn is open at that
moment and no user prompt is already starting one, the next assistant record
opens a turn with `origin:"background-task"`.

The transcript additionally records `attachment.type:"task_status"` snapshots
with `taskId`, `taskType`, `description`, `status`, `outputFilePath` and the
shell command. They are durable state, useful for replay, but are not needed
for the live mapping when the SDK frames above are present.

## What the CLI now does

`packages/happy-cli/src/claude/utils/sessionProtocolMapper.ts`

- task lifecycle frames emit no envelopes and open no turn;
- a `task_notification` with no open turn and no in-flight prompt records
  `pendingTurnOrigin = "background-task"`, which the next `turn-start`
  carries;
- a real user prompt still closes the previous turn and opens a normal turn;
- `turnWasSteered` is the only source of `turn-end.reason:"steering"`.

`packages/happy-cli/src/claude/claudeSession.ts`

- `task_started` enters the live background set only when
  `is_backgrounded === true`; foreground commands and subagents no longer
  appear in `agentState.backgroundTasks`;
- `background_tasks_changed` reads `task_type` (not `type`) and treats every
  listed task as `running`;
- the CLI no longer pushes its own wake-up prompt for a completed task:
  Claude Code queues that turn itself, and the second prompt produced a
  duplicate turn;
- `modelTurnInFlight` tracks the SDK's own turns (including wake-up turns)
  so a deferred stop cannot end the served turn while a model run is still
  active.

`packages/happy-cli/src/claude/claudeRemoteLauncher.ts`

- a prompt is a steer only while the mapper has a turn open, or while the
  launch's first prompt is in flight; a launch-scoped `modeHash` no longer
  decides it, because the hash survives the terminal result;
- `modeHash` is still used for the unrelated mode-change re-spawn decision.

`packages/happy-cli/src/api/apiSession.ts` / `offlineSessionStub.ts`

- `hasOpenClaudeTurn()` exposes the mapper's open turn (and the
  pending-origin window) to the launcher.

## App side

No new wire fields were needed. The App already draws:

- a steer from `prompt-state:"steered"` / `delivery:"steer"`, and uses the
  steer prompt's own timestamp for "Steered after …";
- a turn's origin from `turn-start.origin` (the background-task glyph);
- background work from `agentState.backgroundTasks` (rail and badge).

With the CLI emitting trustworthy markers, the App no longer needs to infer
these from a send-time flag or from message order.

## Thinking is a frame sequence, not a boolean

A thinking flag that stays true until something flips it is the shape that
leaves a finished turn lit when one frame is lost. Thinking is a sequence of
events instead:

- **starts** when the model is handed work: `turn-start`, or a
  `tool-call-end` whose result returns to the model;
- **stops** when the model produces output: agent `text`, `tool-call-start`, a
  terminal `result`/`turn-end`.

A tool call is the model's output, not thinking: the tools own the turn while
they run, and the result is what starts the next generation. The App derives
this from the durable transcript, so a missed `session-alive` frame cannot pin
the state; presence remains only a hint for a session whose transcript is not
loaded. The CLI now sends the same frames on the same transitions.

## Verification

- `sessionProtocolMapper.test.ts`: task lifecycle frames produce no envelopes
  or turn; a notification after a closed turn marks the next turn
  `background-task`; a notification inside an open turn does not; an in-flight
  user prompt keeps its own origin.
- `claudeRemote.steering.test.ts`: first prompt of a launch is not a steer;
  a second prompt in flight is; any open turn (including a background wake-up)
  is; a prompt after the result is not.
- The controlled sessions above were captured at
  `/tmp/claude-{steer,bg,agent-bg}-stream.jsonl` and the matching transcripts;
  the assertions above were checked against those captures.
- Replaying the captured stdout through the mapper, closing the turn on each
  terminal `result` as the CLI's `onReady` does:
  - the foreground-sleep session produces one turn, one tool card and exactly
    one `tool-call-end`, with no envelopes from its task frames;
  - the background-command session produces the user turn, its end, then a
    second `turn-start` carrying `origin:"background-task"` and the wake-up
    reply, then its end;
  - the background-subagent session produces the same background-origin
    wake-up turn, without duplicate tool results from the task frames.

Residual race: a prompt injected in the last moments of a turn can be queued
by Claude Code for the next turn instead of absorbed mid-turn. The SDK stream
does not say which happened. The transcript's `queue-operation remove
reason:"absorbed_mid_turn"` is the reliable discriminator if the CLI needs to
correct that case later.
