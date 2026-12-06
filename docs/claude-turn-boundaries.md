# Claude Code turn, steering and background-task markers

Status: investigation, 2026-12-06. This records what the harness itself
provides, why our current derived turn model is unreliable, and the wire
mapping to implement next.

## Why this investigation exists

The App has been deriving turns from proxies:

- a CLI `modeHash !== null` guess for steering;
- a turn-start on the first assistant/tool message and a turn-end on every
  SDK result;
- the summary's total duration used as "steered after";
- prompt-less turn-starts paired with user messages by position.

Those proxies produced repeated Completed lines, a live line after a real
turn-end, a 9m9s "steered after" when the steer happened earlier, and
background tools holding a finished turn open. Desktop and the new native iOS
consume explicit wire fields instead; they do not infer these from message
order.

## Raw Claude Code transcript (real session)

The session transcript is the JSONL under
`~/.claude/projects/<project>/<session>.jsonl`. Relevant entries, observed in
this conversation:

### Turn start

A real user prompt is `type: "user"`, `message.role: "user"`, with text
content. It is the only thing that starts a new user turn.

### Mid-turn vs turn end

Assistant records carry `message.stop_reason`:

- `"tool_use"` — the model is handing a tool call back; the turn continues;
- `"end_turn"` — the model finished its answer; this is the turn boundary;
- the final assistant record is followed by `system.subtype:
  "stop_hook_summary"` (a Stop hook, not a model turn).

A turn is a run from the user prompt to the assistant `end_turn`, not one
"turn" per tool round. SDK `result` records are delivery events; they must not
be treated as extra turn boundaries by themselves.

### Steering

A prompt injected while the turn is running is **not** a new `type:"user"`
record. It appears as:

- `type: "queue-operation"`, `operation: "enqueue"` with the prompt in
  `content`; later `operation: "dequeue"`/`"remove"` (remove carries
  `reason`, `commandUuid`, `deliveryId`);
- `type: "attachment"`, `attachment.type: "queued_command"` with:
  - `prompt`
  - `source_uuid`
  - `delivery_id`
  - `commandMode: "prompt"`
  - `timestamp`

That attachment is the reliable steer marker. It belongs to the running turn
and must not open a new turn. The queue-operation `remove` with its
`deliveryId` is the reliable consumption/cancellation marker.

### Background tasks

Observed attachments in the same transcript:

- `attachment.type: "task_status"`:
  - `taskId`, `taskType` (e.g. `local_bash`), `description`, `status`
    (`running`, …), `deltaSummary`, `outputFilePath`, and the shell command.
  - This is the per-task state snapshot; its stable key is `taskId`.
- `attachment.type: "task_reminder"` with `content`/`itemCount` — a pending
  task reminder, not a turn.
- `attachment.type: "queued_command"` is also used for a **task
  notification**: the prompt starts with `<task-notification>` and carries
  `task-id`, `tool-use-id`, `output-file`, `status`, `summary`.
  - That is not a user steering prompt. It wakes the agent to process a
    finished background task and the resulting assistant run is a background
    continuation, not a user turn.
- `system.subtype: "stop_hook_summary"` is not a turn; it is the Stop hook's
  report.

## Comparison with the clients

Upstream native iOS (`HappyCore/Agents/Turns.swift`,
`HappyCore/Agents/Conversation.swift`) builds `TurnEnd` from the wire's
`reason`, `startedAt` and `endedAt`; it draws `Steered` from the wire reason,
and background work from its own run/task snapshot. It never reads the
Claude transcript's `modeHash` or infers a turn from a tool result.

Our CLI mapper (`claude/utils/sessionProtocolMapper.ts`) currently:

- opens a turn with `ensureTurn` on the first mapped assistant/tool event;
- closes it on every SDK result via `closeClaudeTurn`;
- sets `turnWasSteered` from the launcher's `modeHash !== null` guess;
- ignores `queue-operation`, `queued_command`, `task_status` and
  `task_reminder`.

That mismatch is the data-layer cause; the App-side heuristics only amplify
it.

## Mapping to implement

1. **Turn boundary**
   - Open a turn when a real user prompt starts a model run (or when a
     background notification starts one, marked with its origin).
   - Close it on the assistant's terminal `stop_reason` (`end_turn`, and the
     other terminal reasons the SDK defines), carrying `reason`:
     `completed` / `steering` / `aborted` / `error`.
   - Do not close on `stop_reason: "tool_use"` or on every SDK `result`.
   - Carry a stable `turn` id from the run, so every tool/text envelope belongs
     to one turn.

2. **Steering**
   - Parse `queue-operation` and `queued_command` attachments.
   - For `commandMode: "prompt"` with a user `source_uuid`, emit a user
     envelope with `delivery: "steer"`, `sourceUuid`, `deliveryId`, the
     attachment timestamp, and no new turn-start.
   - Mark the containing turn's end reason `steering` only when such a prompt
     was actually consumed in that turn; `remove` with its `deliveryId` cancels
     the mark.
   - Never infer steering from "a turn is active".

3. **Background tasks**
   - Feed `task_status` snapshots into `agentState.backgroundTasks`, keyed by
     `taskId`, with `type`, `status`, `description`, `command`, `deadlineAt`
     when the tool declared one, and `startedAt`.
   - Treat a `queued_command` whose prompt starts with `<task-notification>`
     as a task notification: update the task, do not show a user bubble; the
     assistant run it triggers is a turn with `origin: "background-task"`.
   - Keep `task_status: running` in the activity rail even after the parent
     turn ends; the turn's `end_turn` closes the turn, the task stays in the
     rail until its own completion snapshot.

4. **App**
   - Only user prompts with a real delivery start a visible turn.
   - A steer prompt is shown under the running turn, with `delivery: "steer"`,
     and the turn summary uses the steer **event time**, not the turn total.
   - A background task is a rail/badge entry, not a live turn.

## Verification

Before changing the mapper:

- run a controlled Claude Code session in `.dev-loop/agent-workspace` with a
  tool call, a queued prompt, a background command and its notification;
- capture the raw transcript and SDK stream, and assert the same fields above
  (`stop_reason`, `queued_command`, `task_status`, `task-id`, `delivery_id`);
- then unit-test the mapper against those captured sequences; only after that
  change the App's turn derivation.

No wire change is needed for `delivery`, `turn-end.reason` or background tasks;
the fields already exist. The missing part is that the CLI does not read the
harness's own markers.
