import type {
    AgentWireBlock,
    AgentWireMessage,
    AgentWireMode,
    AgentWirePresentation,
    AgentWireReview,
    AgentWireRun,
} from '@slopus/happy-wire';
import type { AgentApiPendingMessage, AgentApiSessionState } from '@/sync/agentApi/store';
import type {
    AgentTextMessage,
    Message,
    MessageFile,
    ModeSwitchMessage,
    ToolCall,
    ToolCallMessage,
    UserTextMessage,
} from '@/sync/typesMessage';
import type { AgentEvent, AgentEventFailure } from '@/sync/typesRaw';

/**
 * Adapter from the Happy Harness Agent API model into the display primitives the
 * dedicated Happy Harness transcript renders.
 *
 * The new renderer owns run boundaries, turn summaries and tool sections. Leaf
 * messages are adapted to the same visual primitives (MessageView/ToolView) so
 * existing markdown, attachment and tool presentation parity is preserved while
 * the data path stays `happy-agent` only.
 */
export type HappyHarnessToolCallMessage = ToolCallMessage & {
    /** Typed official presentation when the Agent API supplied one. */
    presentation?: AgentWirePresentation;
    /** Retired opaque block (`ui` / `action` / `quick_replies`) kept as history. */
    opaqueBlock?: { type: string; raw: Record<string, unknown> };
    /** This leaf came from the Agent API model rather than the legacy session envelope. */
    agentApi?: true;
    /** The call ran outside the sandbox, as the automatic reviewer recorded it. */
    elevated?: boolean;
    /** The automatic reviewer's decision for this call. */
    review?: AgentWireReview;
};

export type HappyHarnessToolSectionRow = {
    kind: 'tool-section';
    id: string;
    runId: string;
    runLive: boolean;
    messages: HappyHarnessToolCallMessage[];
};

export type HappyHarnessTurnSummaryRow = {
    kind: 'turn-summary';
    id: string;
    runId: string;
    durationMs?: number;
    reason?: string;
    copyText?: string;
};

export type HappyHarnessMessageRow = {
    kind: 'message';
    id: string;
    runId: string;
    runLive: boolean;
    message: Message;
    /** Local delivery status for an optimistic pending send (Happy Harness only). */
    sendStatus?: 'sending' | 'failed';
    sendError?: string;
};

export type HappyHarnessTraceRow = {
    kind: 'trace-toggle';
    id: string;
    runId: string;
    hidden: boolean;
    toolCount: number;
    totalTokens?: number;
};

export type HappyHarnessAgentTurnRow = {
    kind: 'agent-turn';
    id: string;
    runId: string;
    createdAt: number;
    traces?: {
        hidden: boolean;
        toolCount: number;
        totalTokens?: number;
    };
};

export type HappyHarnessRow =
    | HappyHarnessMessageRow
    | HappyHarnessToolSectionRow
    | HappyHarnessTurnSummaryRow
    | HappyHarnessAgentTurnRow
    | HappyHarnessTraceRow;

function asRecord(value: unknown): Record<string, unknown> | null {
    return value && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown>
        : null;
}

function imageExtension(mimeType: string): string {
    switch (mimeType.toLowerCase()) {
        case 'image/jpeg':
        case 'image/jpg': return 'jpg';
        case 'image/gif': return 'gif';
        case 'image/webp': return 'webp';
        default: return 'png';
    }
}

function toolState(status: 'running' | 'completed' | 'failed'): ToolCall['state'] {
    if (status === 'completed') return 'completed';
    if (status === 'failed') return 'error';
    return 'running';
}

function toolInput(argumentsValue: unknown): Record<string, unknown> {
    const record = asRecord(argumentsValue);
    if (record) return record;
    return argumentsValue === undefined ? {} : { value: argumentsValue };
}

function fileToolMessage(
    message: AgentWireMessage,
    block: Extract<AgentWireBlock, { type: 'file' }>,
    suffix: string,
): ToolCallMessage {
    const input: Record<string, unknown> = {
        ref: block.attachment,
        name: block.name,
        ...(block.size !== undefined && block.size !== null ? { size: block.size } : {}),
        ...(block.mimeType ? { mimeType: block.mimeType } : {}),
        ...(block.width && block.height
            ? { image: { width: block.width, height: block.height, ...(block.thumbhash ? { thumbhash: block.thumbhash } : {}) } }
            : {}),
    };
    return {
        kind: 'tool-call',
        id: `${message.id}:file:${suffix}`,
        localId: null,
        createdAt: message.createdAt,
        tool: {
            name: 'file',
            callId: block.attachment,
            state: 'completed',
            input,
            createdAt: message.createdAt,
            startedAt: null,
            completedAt: message.createdAt,
            title: block.name,
            description: `Attached file: ${block.name}`,
        },
        children: [],
    };
}

function failureFromWire(failure: Record<string, unknown>): AgentEventFailure {
    const provider = asRecord(failure.provider);
    const kind = typeof failure.kind === 'string' ? failure.kind : undefined;
    return {
        ...(kind ? { kind } : {}),
        ...(typeof failure.retryable === 'boolean'
            ? { retryable: failure.retryable }
            : kind === 'context_too_long' || kind === 'context_overflow'
                ? { retryable: false }
                : { retryable: true }),
        ...(typeof failure.providerId === 'string'
            ? { providerId: failure.providerId }
            : provider && typeof provider.id === 'string'
                ? { providerId: provider.id }
                : {}),
        ...(typeof failure.modelId === 'string' ? { modelId: failure.modelId } : {}),
    };
}

function modeLabel(mode: AgentWireMode | null | undefined): string {
    if (!mode) return '';
    return mode.modelId;
}

function configurationChanges(
    before: AgentWireMode | null,
    after: AgentWireMode,
): Extract<AgentEvent, { type: 'configuration' }>['changes'] {
    const changes: Extract<AgentEvent, { type: 'configuration' }>['changes'] = [];
    if (!before) {
        changes.push({ field: 'model', before: '', after: modeLabel(after) });
        return changes;
    }
    if (before.providerId !== after.providerId) {
        changes.push({ field: 'provider', before: before.providerId, after: after.providerId });
    }
    if (before.modelId !== after.modelId) {
        changes.push({ field: 'model', before: modeLabel(before), after: modeLabel(after) });
    }
    if (before.effort !== after.effort) {
        changes.push({ field: 'effort', before: before.effort, after: after.effort });
    }
    if (before.permissionMode !== after.permissionMode) {
        changes.push({ field: 'permissions', before: before.permissionMode, after: after.permissionMode });
    }
    return changes;
}

function eventMessage(
    message: AgentWireMessage,
    event: AgentEvent,
    suffix: string,
): ModeSwitchMessage {
    return {
        kind: 'agent-event',
        id: `${message.id}:event:${suffix}`,
        createdAt: message.createdAt,
        event,
    };
}

function userMessageLeaves(message: AgentWireMessage): Message[] {
    const files: MessageFile[] = [];
    const extraFiles: ToolCallMessage[] = [];
    let text = '';
    let imageIndex = 0;
    const content = Array.isArray(message.content) ? message.content : [];
    for (let index = 0; index < content.length; index += 1) {
        const block = content[index];
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'text') {
            text = text.length > 0 ? `${text}\n${block.text}` : block.text;
            continue;
        }
        if (block.type === 'image' && typeof block.data === 'string' && block.data.length > 0) {
            imageIndex += 1;
            const mimeType = block.mimeType;
            files.push({
                name: `image-${imageIndex}.${imageExtension(mimeType)}`,
                size: Math.max(0, Math.floor(block.data.length * 3 / 4)),
                mimeType,
                data: block.data,
                ...(typeof block.width === 'number' ? { width: block.width } : {}),
                ...(typeof block.height === 'number' ? { height: block.height } : {}),
            });
            continue;
        }
        if (block.type === 'file') {
            if (block.mimeType && block.mimeType.toLowerCase().startsWith('image/') && block.attachment) {
                extraFiles.push(fileToolMessage(message, block, String(index)));
            } else {
                const blockData = (block as unknown as { data?: unknown }).data;
                files.push({
                    name: block.name,
                    size: block.size ?? 0,
                    mimeType: block.mimeType ?? 'application/octet-stream',
                    data: typeof blockData === 'string' ? blockData : '',
                    ...(block.attachment ? { ref: block.attachment } : {}),
                    ...(block.width ? { width: block.width } : {}),
                    ...(block.height ? { height: block.height } : {}),
                });
            }
        }
    }
    const leaves: Message[] = [];
    if (text.length > 0 || files.length > 0) {
        leaves.push({
            kind: 'user-text',
            id: message.id,
            localId: message.id,
            createdAt: message.createdAt,
            text,
            ...(files.length > 0 ? { files } : {}),
        } satisfies UserTextMessage);
    }
    leaves.push(...extraFiles);
    return leaves;
}

function agentMessageLeaves(message: AgentWireMessage): Message[] {
    const leaves: Message[] = [];
    let textIndex = 0;
    const content = Array.isArray(message.content) ? message.content : [];
    for (let index = 0; index < content.length; index += 1) {
        const block = content[index];
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'text' || block.type === 'reasoning') {
            textIndex += 1;
            leaves.push({
                kind: 'agent-text',
                id: `${message.id}:text:${textIndex}`,
                localId: null,
                createdAt: message.createdAt,
                text: block.text,
                ...(block.type === 'reasoning' ? { isThinking: true } : {}),
            } satisfies AgentTextMessage);
            continue;
        }
        if (block.type === 'tool_call') {
            const leaf: HappyHarnessToolCallMessage = {
                kind: 'tool-call',
                id: `${message.id}:tool:${block.id}:${index}`,
                localId: null,
                createdAt: message.createdAt,
                tool: {
                    name: block.name,
                    callId: block.id,
                    state: toolState(block.status),
                    input: toolInput(block.arguments),
                    description: null,
                    createdAt: message.createdAt,
                    startedAt: message.createdAt,
                    completedAt: block.status === 'running' ? null : message.createdAt,
                    ...(block.result !== undefined ? { result: block.result } : {}),
                },
                children: [],
                agentApi: true,
                ...(block.presentation ? { presentation: block.presentation } : {}),
                ...(typeof block.elevated === 'boolean' ? { elevated: block.elevated } : {}),
                ...(block.review ? { review: block.review } : {}),
            };
            leaves.push(leaf);
            continue;
        }
        if (block.type === 'tool_call_request') {
            const leaf: HappyHarnessToolCallMessage = {
                kind: 'tool-call',
                id: `${message.id}:tool-request:${index}`,
                localId: null,
                createdAt: message.createdAt,
                tool: {
                    name: block.name,
                    state: 'running',
                    input: block.arguments ?? {},
                    description: null,
                    createdAt: message.createdAt,
                    startedAt: message.createdAt,
                    completedAt: null,
                },
                children: [],
                agentApi: true,
            };
            leaves.push(leaf);
            continue;
        }
        if (block.type === 'image' && typeof block.data === 'string' && block.data.length > 0) {
            const mimeType = block.mimeType;
            const name = `image-${index + 1}.${imageExtension(mimeType)}`;
            const data = block.data;
            const presentation = {
                type: 'media',
                items: [{
                    kind: 'image',
                    name,
                    mimeType,
                    size: Math.max(0, Math.floor(data.length * 3 / 4)),
                    ...(typeof block.width === 'number' ? { width: block.width } : {}),
                    ...(typeof block.height === 'number' ? { height: block.height } : {}),
                    data,
                }],
                layout: { type: 'columns', columns: 1 },
            } as unknown as AgentWirePresentation;
            const leaf: HappyHarnessToolCallMessage = {
                kind: 'tool-call',
                id: `${message.id}:image:${index}`,
                localId: null,
                createdAt: message.createdAt,
                tool: {
                    name: 'media',
                    state: 'completed',
                    input: {},
                    description: null,
                    createdAt: message.createdAt,
                    startedAt: message.createdAt,
                    completedAt: message.createdAt,
                },
                children: [],
                agentApi: true,
                presentation,
            };
            leaves.push(leaf);
            continue;
        }
        if (block.type === 'compaction') {
            leaves.push(eventMessage(message, {
                type: 'compaction',
                compactionId: message.id.startsWith('compaction:') ? message.id.slice('compaction:'.length) : message.id,
                status: block.status,
                trigger: block.trigger,
                ...(block.tokensBefore !== null ? { tokensBefore: Math.max(0, block.tokensBefore) } : {}),
                ...(block.tokensAfter !== null ? { tokensAfter: Math.max(0, block.tokensAfter) } : {}),
                ...(block.failureReason !== null ? { failureReason: block.failureReason } : {}),
                ...(typeof block.startedAt === 'number' ? { startedAt: Math.max(0, block.startedAt) } : {}),
                ...(typeof block.completedAt === 'number' ? { completedAt: Math.max(0, block.completedAt) } : {}),
            }, String(index)));
            continue;
        }
        if (block.type === 'configuration') {
            const changes = configurationChanges(block.before, block.after);
            if (changes.length > 0) {
                leaves.push(eventMessage(message, { type: 'configuration', changes }, String(index)));
            }
            continue;
        }
        if (block.type === 'file') {
            leaves.push(fileToolMessage(message, block, String(index)));
            continue;
        }
        if (block.type === 'ui' || block.type === 'action' || block.type === 'quick_replies') {
            const raw = block as unknown as Record<string, unknown>;
            const opaqueLeaf: HappyHarnessToolCallMessage = {
                kind: 'tool-call',
                id: `${message.id}:opaque:${index}`,
                localId: null,
                createdAt: message.createdAt,
                tool: {
                    name: block.type,
                    callId: `${message.id}:opaque:${index}`,
                    state: 'completed',
                    input: raw,
                    description: null,
                    createdAt: message.createdAt,
                    startedAt: message.createdAt,
                    completedAt: message.createdAt,
                },
                children: [],
                agentApi: true,
                opaqueBlock: { type: block.type, raw },
            };
            leaves.push(opaqueLeaf);
            continue;
        }
    }
    return leaves;
}

function serviceMessageLeaves(message: AgentWireMessage): Message[] {
    const leaves: Message[] = [];
    const content = Array.isArray(message.content) ? message.content : [];
    for (let index = 0; index < content.length; index += 1) {
        const block = content[index];
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'compaction') {
            leaves.push(eventMessage(message, {
                type: 'compaction',
                compactionId: message.id.startsWith('compaction:') ? message.id.slice('compaction:'.length) : message.id,
                status: block.status,
                trigger: block.trigger,
                ...(block.tokensBefore !== null ? { tokensBefore: Math.max(0, block.tokensBefore) } : {}),
                ...(block.tokensAfter !== null ? { tokensAfter: Math.max(0, block.tokensAfter) } : {}),
                ...(block.failureReason !== null ? { failureReason: block.failureReason } : {}),
                ...(typeof block.startedAt === 'number' ? { startedAt: Math.max(0, block.startedAt) } : {}),
                ...(typeof block.completedAt === 'number' ? { completedAt: Math.max(0, block.completedAt) } : {}),
            }, String(index)));
            continue;
        }
        if (block.type === 'text') {
            const failure = asRecord(message.failure);
            leaves.push(eventMessage(message, {
                type: 'message',
                message: block.text,
                ...(failure ? { failure: failureFromWire(failure) } : {}),
            }, String(index)));
        }
    }
    return leaves;
}

function messageLeaves(message: AgentWireMessage): Message[] {
    if (message.role === 'user') return userMessageLeaves(message);
    if (message.role === 'service') return serviceMessageLeaves(message);
    if (message.role === 'agent') return agentMessageLeaves(message);
    if (message.role === 'system') return serviceMessageLeaves(message);
    return [];
}

const QUESTION_TOOL_NAMES = new Set(['askuserquestion', 'request_user_input', 'ask_user_question']);
const DELEGATION_TOOL_NAMES = new Set(['create_agent', 'spawn_agent', 'spawn_subagent', 'create_subtask', 'task', 'agent']);
/**
 * A closed settled turn keeps result steps visible, as desktop and native clients do: media,
 * published artifacts, Gen UI, pages/previews, delegations and questions stand on their own
 * while ordinary tool calls fold behind the turn's trace control.
 */
function keepsClosedTool(message: HappyHarnessToolCallMessage): boolean {
    if (message.opaqueBlock || message.tool.name === 'file') return true;
    const name = message.tool.name.toLowerCase();
    if (QUESTION_TOOL_NAMES.has(name) || DELEGATION_TOOL_NAMES.has(name)) return true;
    const type = message.presentation?.type;
    return type === 'agent_spawn'
        || type === 'user_input'
        || type === 'media'
        || type === 'artifact'
        || type === 'gen_ui'
        || type === 'page'
        || type === 'preview';
}

function copyTextForRun(run: AgentWireRun): string | undefined {
    let text: string | undefined;
    for (const message of run.messages ?? []) {
        if (message.role !== 'agent') continue;
        const content = Array.isArray(message.content) ? message.content : [];
        for (const block of content) {
            if (!block || typeof block !== 'object') continue;
            if (block.type === 'text' && block.text.trim().length > 0) {
                text = block.text.trim();
            }
        }
    }
    return text;
}

/**
 * Total tokens reported by one run. The wire run keeps the legacy turn-end usage object
 * (`input_tokens`, `output_tokens`, cache fields); newer daemons may also send the official
 * provider/model breakdown, so both shapes are summed here.
 */
function happyHarnessRunTotalTokens(run: AgentWireRun): number {
    const usage = asRecord(run.usage);
    if (!usage) return 0;
    let total = 0;
    const add = (value: unknown): void => {
        if (typeof value === 'number' && Number.isFinite(value) && value > 0) total += value;
    };
    add(usage.input_tokens);
    add(usage.output_tokens);
    add(usage.cache_read_input_tokens);
    add(usage.cache_creation_input_tokens);
    add(usage.input);
    add(usage.output);
    add(usage.cacheRead);
    add(usage.cacheWrite);
    for (const models of Object.values(usage)) {
        const providerModels = asRecord(models);
        if (!providerModels) continue;
        for (const counts of Object.values(providerModels)) {
            const countRecord = asRecord(counts);
            if (!countRecord) continue;
            add(countRecord.input);
            add(countRecord.output);
            add(countRecord.cacheRead);
            add(countRecord.cacheWrite);
        }
    }
    return total;
}

/**
 * Build the chronological display rows for one Happy Harness Agent API snapshot.
 *
 * Consecutive tool calls inside one run collapse into a section; a settled run closes with
 * its turn summary. Rows are chronological; the inverted list reverses them for display.
 */
export type HappyHarnessRowOptions = {
    /** Runs whose trace disclosure the reader opened. */
    shownRunIds?: ReadonlySet<string>;
    /**
     * Kept for older callers. Both desktop and iOS keep every reply the agent wrote; only tool
     * work folds.
     */
    isIOS?: boolean;
};

const EMPTY_RUN_IDS: ReadonlySet<string> = new Set();

function isVisibleAgentText(row: HappyHarnessRow): row is HappyHarnessMessageRow {
    return row.kind === 'message'
        && row.message.kind === 'agent-text'
        && !row.message.isThinking
        && row.message.text.trim().length > 0;
}

function isAgentOwnedRow(row: HappyHarnessRow): boolean {
    if (row.kind === 'tool-section') return true;
    if (row.kind !== 'message') return false;
    return row.message.kind !== 'user-text';
}

/**
 * Build the chronological display rows for one Happy Harness Agent API snapshot.
 *
 * Every run keeps its author identity row and turn summary; every assistant reply stays visible
 * (desktop keeps prose even when the turn folds), while settled tool work folds behind the trace
 * control. Calls are individual single-line rows — the desktop default — so a streaming call does
 * not change style when its presentation arrives and a finished turn never collapses into a
 * summary-only row. Rows are chronological; the inverted list reverses them for display.
 */
export function buildHappyHarnessRows(
    state: AgentApiSessionState,
    options: HappyHarnessRowOptions = {},
): HappyHarnessRow[] {
    const shownRunIds = options.shownRunIds ?? EMPTY_RUN_IDS;
    const rows: HappyHarnessRow[] = [];
    for (const run of state.runs) {
        const runLive = run.status === 'running';
        let toolCount = 0;
        let hasAgentOrService = false;
        const runRows: HappyHarnessRow[] = [];
        for (const message of run.messages ?? []) {
            if (message.role === 'agent' || message.role === 'service' || message.role === 'system') {
                hasAgentOrService = true;
            }
            const leaves = messageLeaves(message);
            for (const leaf of leaves) {
                if (leaf.kind === 'tool-call') {
                    toolCount += 1;
                    runRows.push({
                        kind: 'tool-section',
                        id: `tool-section:${run.id}:${leaf.id}`,
                        runId: run.id,
                        runLive,
                        messages: [leaf],
                    });
                    continue;
                }
                runRows.push({
                    kind: 'message',
                    id: leaf.id,
                    runId: run.id,
                    runLive,
                    message: leaf,
                });
            }
        }

        const settled = !runLive
            && run.kind !== 'standalone'
            && typeof run.endedAt === 'number'
            && hasAgentOrService;
        const visibleTextRows = runRows.filter(isVisibleAgentText);
        const finalTextRow = visibleTextRows[visibleTextRows.length - 1];

        let retainedToolMessageId: string | undefined;
        if (!finalTextRow) {
            // A tool-only settled turn keeps its last real step standing, matching the legacy fold.
            for (let index = runRows.length - 1; index >= 0 && retainedToolMessageId === undefined; index -= 1) {
                const row = runRows[index]!;
                if (row.kind === 'tool-section') {
                    retainedToolMessageId = row.messages[row.messages.length - 1]?.id;
                }
            }
        }

        const hasHiddenTool = toolCount > 0 && runRows.some((row) =>
            row.kind === 'tool-section'
            && row.messages.some((tool) => !keepsClosedTool(tool) && tool.id !== retainedToolMessageId));
        const hasTraces = settled && hasHiddenTool;
        const traceHidden = hasTraces && !shownRunIds.has(run.id);

        let visibleRunRows: HappyHarnessRow[];
        if (traceHidden) {
            visibleRunRows = [];
            for (const row of runRows) {
                if (row.kind === 'tool-section') {
                    const keptMessages = row.messages.filter((tool) =>
                        keepsClosedTool(tool) || tool.id === retainedToolMessageId);
                    if (keptMessages.length === 0) continue;
                    visibleRunRows.push(keptMessages.length === row.messages.length
                        ? row
                        : { ...row, id: `${row.id}:retained`, messages: keptMessages });
                    continue;
                }
                visibleRunRows.push(row);
            }
        } else {
            visibleRunRows = runRows;
        }

        const totalTokens = hasTraces ? happyHarnessRunTotalTokens(run) : 0;
        const agentOwnedIndex = visibleRunRows.findIndex(isAgentOwnedRow);
        if (hasAgentOrService || toolCount > 0) {
            const firstAgentCreatedAt = (run.messages ?? [])
                .find((message) => message.role !== 'user')?.createdAt;
            const createdAt = typeof run.startedAt === 'number'
                ? run.startedAt
                : (firstAgentCreatedAt ?? run.messages?.[0]?.createdAt ?? Date.now());
            const agentTurn: HappyHarnessAgentTurnRow = {
                kind: 'agent-turn',
                id: `agent-turn:${run.id}`,
                runId: run.id,
                createdAt,
                ...(hasTraces
                    ? {
                        traces: {
                            hidden: traceHidden,
                            toolCount,
                            ...(totalTokens > 0 ? { totalTokens } : {}),
                        },
                    }
                    : {}),
            };
            if (agentOwnedIndex >= 0) {
                visibleRunRows.splice(agentOwnedIndex, 0, agentTurn);
            } else if (!runLive) {
                visibleRunRows.push(agentTurn);
            }
        }

        rows.push(...visibleRunRows);

        if (settled) {
            const durationMs = typeof run.startedAt === 'number' && run.endedAt! >= run.startedAt
                ? run.endedAt! - run.startedAt
                : undefined;
            const reason = run.reason
                ?? (run.status === 'failed' ? 'failed' : run.status === 'settled' ? 'aborted' : undefined);
            const copyText = copyTextForRun(run);
            rows.push({
                kind: 'turn-summary',
                id: `turn-summary:${run.id}`,
                runId: run.id,
                ...(durationMs !== undefined ? { durationMs } : {}),
                ...(reason ? { reason } : {}),
                ...(copyText ? { copyText } : {}),
            });
        }
    }
    for (const pending of state.pending ?? []) {
        const localSend = (pending as AgentApiPendingMessage).localSend;
        for (const leaf of messageLeaves(pending)) {
            rows.push({
                kind: 'message',
                id: leaf.id,
                runId: 'pending',
                runLive: false,
                message: leaf,
                sendStatus: localSend?.status === 'failed' ? 'failed' : 'sending',
                ...(localSend?.error ? { sendError: localSend.error } : {}),
            });
        }
    }
    return rows;
}

/**
 * Find one message leaf by id across the whole snapshot, including tool calls hidden inside a
 * folded turn. Detail screens resolve their message from here so they follow the same fold and
 * presentation data as the transcript.
 */
export function findHappyHarnessMessage(
    state: AgentApiSessionState,
    messageId: string,
): Message | null {
    for (const run of state.runs) {
        for (const message of run.messages ?? []) {
            const leaves = messageLeaves(message);
            for (const leaf of leaves) {
                if (leaf.id === messageId) return leaf;
            }
        }
    }
    for (const pending of state.pending ?? []) {
        for (const leaf of messageLeaves(pending)) {
            if (leaf.id === messageId) return leaf;
        }
    }
    return null;
}

/** The most recent running run, used for the live turn line at the visual bottom. */
export function liveHappyHarnessRun(state: AgentApiSessionState): AgentWireRun | null {
    for (let index = state.runs.length - 1; index >= 0; index -= 1) {
        const run = state.runs[index]!;
        if (run.status === 'running') return run;
    }
    return null;
}
