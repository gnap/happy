import { createId } from '@paralleldrive/cuid2';
import { createEnvelope, type SessionCompactionStatus, type SessionCompactionTrigger, type SessionConfigurationChange, type SessionEnvelope, type SessionTurnEndReason, type SessionTurnEndStatus } from '@slopus/happy-wire';
import type { SessionEvent, SessionOutputBlock, SessionTokens } from '@slopus/happy-providers';

const MAX_PREFLIGHT_ARGUMENT_LENGTH = 2000;

function oneLine(value: string): string {
    const line = value.trim().replace(/\s+/g, ' ');
    return line.length > 80 ? `${line.slice(0, 77)}...` : line;
}

/**
 * The legacy session protocol has no typed failure field, so a provider error reaches
 * the App as a service `Error:` message. Keep the context-overflow wording in the
 * class the App recognizes as non-retryable ("New chat" instead of "Retry").
 */
function happyErrorText(event: Extract<SessionEvent, { type: 'done'; state: 'error' }>): string {
    if (event.kind === 'context_overflow') {
        return 'Error: This conversation is too long for the selected model, even after a reset.';
    }
    const message = event.message.trim();
    if (!message) {
        return 'Error: The model request failed.';
    }
    return /^Error:/i.test(message) ? message : `Error: ${message}`;
}

export type HappyHarnessFailureContext = {
    providerId?: string;
    modelId?: string;
};

function happyFailure(
    event: Extract<SessionEvent, { type: 'done'; state: 'error' }>,
    context: HappyHarnessFailureContext,
): {
    kind: string;
    retryable: boolean;
    providerId?: string;
    modelId?: string;
} {
    return {
        kind: event.kind === 'context_overflow' ? 'context_too_long' : event.kind,
        retryable: event.kind !== 'context_overflow',
        ...(context.providerId ? { providerId: context.providerId } : {}),
        ...(context.modelId ? { modelId: context.modelId } : {}),
    };
}

/**
 * The one-line title a tool card shows. Happy Agent's tools name their subject in an argument
 * (`command`, `path`, `pattern`, or the sub-agent description) rather than in a description
 * field, so the bare tool name is not enough for a reader.
 */
function happyToolTitle(name: string, args: Record<string, unknown>): string {
    const text = (key: string): string | null => {
        const value = args[key];
        return typeof value === 'string' && value.trim().length > 0 ? value : null;
    };
    if (name === 'create_agent') {
        const description = text('description');
        if (description) return oneLine(description);
        const prompt = text('prompt')?.split(/\r?\n/)[0];
        if (prompt && prompt.trim()) return oneLine(prompt);
    }
    if (name === 'apply_patch') {
        const patch = text('patch') ?? text('input');
        if (patch) {
            const files = [...patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)]
                .map((match) => match[1]?.trim())
                .filter((file): file is string => !!file);
            if (files.length === 1) return oneLine(files[0]!);
            if (files.length > 1) return oneLine(`${files[0]} +${String(files.length - 1)}`);
        }
    }
    for (const key of ['command', 'file_path', 'path', 'pattern', 'cmd', 'query', 'url', 'description']) {
        const value = text(key);
        if (value) return oneLine(value);
    }
    return name;
}

function parseToolArguments(raw: string, fallbackName: string): Record<string, unknown> {
    const trimmed = raw.trim();
    if (!trimmed) {
        return {};
    }
    try {
        const parsed: unknown = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return parsed as Record<string, unknown>;
        }
        return { value: parsed };
    } catch {
        if (fallbackName === 'apply_patch') {
            return { patch: trimmed };
        }
        return { [fallbackName]: trimmed.slice(0, MAX_PREFLIGHT_ARGUMENT_LENGTH) };
    }
}

function resultFromBlocks(blocks: readonly SessionOutputBlock[]): string | undefined {
    const text = blocks
        .filter((block): block is Extract<SessionOutputBlock, { type: 'text' }> => block.type === 'text')
        .map((block) => block.text)
        .join('\n')
        .trim();
    return text.length > 0 ? text : undefined;
}

function imagePayloadFromBlocks(blocks: readonly SessionOutputBlock[]): {
    mime_type: string;
    data: string;
    bytes: number;
    text?: string;
} | undefined {
    const image = blocks.find((block): block is Extract<SessionOutputBlock, { type: 'image' }> => block.type === 'image');
    if (!image) return undefined;
    const text = resultFromBlocks(blocks);
    const bytesMatch = text?.match(/\((\d+) bytes\)/);
    const bytes = bytesMatch ? Number(bytesMatch[1]) : Math.floor(image.data.length * 3 / 4);
    return {
        mime_type: image.mimeType,
        data: image.data,
        bytes,
        ...(text === undefined ? {} : { text }),
    };
}

/**
 * Translates Agent Base's provider events into the Happy session protocol.
 *
 * Agent Base owns the durable loop and emits provider-neutral `SessionEvent`s. This mapper is
 * the only place that knows the Happy envelope shapes for one harness: text and reasoning are
 * buffered between flushes, tool calls are announced once their validated arguments arrive, and
 * one Base turn becomes one `turn-start` / `turn-end` pair.
 */
export type HappyHarnessMapperOptions = {
    /** Sub-agent id stamped on every envelope; absent for the main conversation. */
    readonly subagent?: string;
    /** Tool call that spawned this sub-agent, joined by SubagentRegistry. */
    readonly taskCall?: string;
};

export class HappyHarnessSessionMapper {
    private readonly subagent: string | undefined;
    private readonly taskCall: string | undefined;
    private started = false;
    private turnId: string | null = null;
    private lastTime = 0;
    private outputText = '';
    private thinkingText = '';
    private outputStream: string | null = null;
    private thinkingStream: string | null = null;
    private outputFlushed = false;
    private thinkingFlushed = false;
    /** The provider-reported model for the response in progress; absent until reported. */
    private reportedModel: string | undefined;
    private readonly toolNames = new Map<string, string>();
    private readonly toolArguments = new Map<string, string>();
    private readonly announcedTools = new Set<string>();
    private inferenceTokens: SessionTokens | undefined;

    constructor(options: HappyHarnessMapperOptions = {}) {
        this.subagent = options.subagent;
        this.taskCall = options.taskCall;
    }

    private envelopeOptions(turn?: string, time?: number, extra?: { delivery?: 'steer' | 'queue' }): {
        turn?: string;
        time: number;
        subagent?: string;
        taskCall?: string;
        delivery?: 'steer' | 'queue';
    } {
        return {
            ...(turn === undefined ? {} : { turn }),
            time: time ?? this.nextTime(),
            ...(this.subagent === undefined ? {} : { subagent: this.subagent }),
            ...(this.taskCall === undefined ? {} : { taskCall: this.taskCall }),
            ...(extra?.delivery === undefined ? {} : { delivery: extra.delivery }),
        };
    }

    private nextTime(): number {
        this.lastTime = Math.max(this.lastTime + 1, Date.now());
        return this.lastTime;
    }

    private whenTurnStarted(): { turn: string; time: number; subagent?: string; taskCall?: string } | null {
        if (this.turnId === null) {
            return null;
        }
        return {
            turn: this.turnId,
            time: this.nextTime(),
            ...(this.subagent === undefined ? {} : { subagent: this.subagent }),
            ...(this.taskCall === undefined ? {} : { taskCall: this.taskCall }),
        };
    }

    startSession(): SessionEnvelope[] {
        if (this.started) {
            return [];
        }
        this.started = true;
        return [createEnvelope('agent', { t: 'start' }, this.envelopeOptions(undefined, this.nextTime()))];
    }

    startTurn(): SessionEnvelope[] {
        if (this.turnId !== null) {
            return [];
        }
        this.turnId = createId();
        this.inferenceTokens = undefined;
        this.toolNames.clear();
        this.toolArguments.clear();
        this.announcedTools.clear();
        this.closeStreams();
        return [createEnvelope('agent', { t: 'turn-start' }, this.envelopeOptions(this.turnId, this.nextTime()))];
    }

    private closeOutputStream(): void {
        this.outputStream = null;
        this.outputFlushed = false;
    }

    private closeThinkingStream(): void {
        this.thinkingStream = null;
        this.thinkingFlushed = false;
    }

    private closeStreams(): void {
        this.closeOutputStream();
        this.closeThinkingStream();
    }

    hasOpenTurn(): boolean {
        return this.turnId !== null;
    }

    noteInferenceTokens(tokens: SessionTokens | undefined): void {
        if (tokens !== undefined) {
            this.inferenceTokens = tokens;
        }
    }

    flush(): SessionEnvelope[] {
        const when = this.whenTurnStarted();
        if (when === null) {
            this.outputText = '';
            this.thinkingText = '';
            this.closeStreams();
            return [];
        }
        const envelopes: SessionEnvelope[] = [];
        if (this.thinkingText.length > 0) {
            this.thinkingStream ??= createId();
            envelopes.push(createEnvelope('agent', {
                t: 'text',
                text: this.thinkingText,
                thinking: true,
                stream: this.thinkingStream,
            }, when));
            this.thinkingText = '';
            this.thinkingFlushed = true;
        }
        if (this.outputText.length > 0) {
            this.outputStream ??= createId();
            envelopes.push(createEnvelope('agent', {
                t: 'text',
                text: this.outputText,
                stream: this.outputStream,
            }, when));
            this.outputText = '';
            this.outputFlushed = true;
        }
        return envelopes;
    }

    /**
     * Flush buffered text tentatively; used by the runner's periodic text timer.
     * A later `block_reset` can replace the stream's text with the committed prefix.
     */
    flushText(): SessionEnvelope[] {
        return this.flush();
    }

    /** Remember the model the provider actually served for this turn. */
    noteModel(model: string | undefined): void {
        const trimmed = model?.trim();
        if (trimmed) this.reportedModel = trimmed;
    }

    mapEvent(event: SessionEvent, failureContext: HappyHarnessFailureContext = {}): SessionEnvelope[] {
        if ((event as { type: string }).type === 'session_model') {
            const model = (event as { model?: unknown }).model;
            if (typeof model === 'string') this.noteModel(model);
            return [];
        }
        if (event.type === 'text_delta') {
            if (event.delta.length > 0) {
                this.outputText += event.delta;
            }
            return [];
        }
        if (event.type === 'text_end') {
            const flushed = this.flush();
            this.closeOutputStream();
            return flushed;
        }
        if (event.type === 'reasoning_delta') {
            this.thinkingText += event.delta;
            return [];
        }
        if (event.type === 'reasoning_end') {
            const flushed = this.flush();
            this.closeThinkingStream();
            return flushed;
        }
        if (event.type === 'block_reset') {
            // A provider retry rewinds tentative output. If the periodic timer
            // already streamed some of this block, clear that stream first so
            // the retry replaces it instead of appending to stale text.
            const when = this.whenTurnStarted();
            const envelopes: SessionEnvelope[] = [];
            if (when !== null) {
                if (this.thinkingFlushed && this.thinkingStream !== null) {
                    envelopes.push(createEnvelope('agent', {
                        t: 'text',
                        text: '',
                        thinking: true,
                        stream: this.thinkingStream,
                        reset: true,
                    }, when));
                }
                if (this.outputFlushed && this.outputStream !== null) {
                    envelopes.push(createEnvelope('agent', {
                        t: 'text',
                        text: '',
                        stream: this.outputStream,
                        reset: true,
                    }, when));
                }
            }
            this.outputText = '';
            this.thinkingText = '';
            this.outputFlushed = false;
            this.thinkingFlushed = false;
            return envelopes;
        }
        if (event.type === 'toolcall_start') {
            const flushed = this.flush();
            this.closeStreams();
            this.toolNames.set(event.callId, event.name);
            this.toolArguments.set(event.callId, '');
            return flushed;
        }
        if (event.type === 'toolcall_delta') {
            this.toolArguments.set(event.callId, (this.toolArguments.get(event.callId) ?? '') + event.delta);
            return [];
        }
        if (event.type === 'toolcall_end') {
            const flushed = this.flush();
            this.closeStreams();
            const when = this.whenTurnStarted();
            if (when === null) {
                return flushed;
            }
            const name = this.toolNames.get(event.callId) ?? 'tool';
            const args = parseToolArguments(event.arguments, name);
            if (this.announcedTools.has(event.callId)) {
                return flushed;
            }
            this.announcedTools.add(event.callId);
            const title = happyToolTitle(name, args);
            return [
                ...flushed,
                createEnvelope('agent', {
                    t: 'tool-call-start',
                    call: event.callId,
                    name,
                    title,
                    description: title,
                    args,
                }, when),
            ];
        }
        if (event.type === 'toolcall_result_end') {
            const flushed = this.flush();
            this.closeStreams();
            const when = this.whenTurnStarted();
            if (when === null) {
                return flushed;
            }
            const result = this.resultPayload(event.callId, event.content);
            return [
                ...flushed,
                createEnvelope('agent', {
                    t: 'tool-call-end',
                    call: event.callId,
                    ...(result === undefined ? {} : { result }),
                }, when),
            ];
        }
        if (event.type === 'done') {
            if (event.state === 'error') {
                const flushed = this.flush();
                this.closeStreams();
                const when = this.whenTurnStarted();
                if (when === null) {
                    return flushed;
                }
                return [
                    ...flushed,
                    createEnvelope('agent', {
                        t: 'service',
                        text: happyErrorText(event),
                        failure: happyFailure(event, failureContext),
                    }, when),
                ];
            }
            if (event.state !== 'cancelled') {
                this.noteInferenceTokens(event.tokens);
            }
            return [];
        }
        return [];
    }

    /** Emit the durable mode changes a turn ran under, before its reply starts. */
    configuration(changes: readonly SessionConfigurationChange[]): SessionEnvelope[] {
        if (changes.length === 0) {
            return [];
        }
        const when = this.whenTurnStarted();
        return [createEnvelope('agent', {
            t: 'configuration',
            changes: [...changes],
        }, when ?? { time: this.nextTime() })];
    }

    /**
     * Emit one compaction attempt's lifecycle row. Status updates share `compactionId` so the
     * App updates the same activity line instead of appending a new one.
     */
    compaction(compaction: {
        compactionId: string;
        status: SessionCompactionStatus;
        trigger: SessionCompactionTrigger;
        startedAt: number;
        tokensBefore?: number;
        tokensAfter?: number;
        failureReason?: string;
        completedAt?: number;
    }): SessionEnvelope[] {
        const flushed = this.flush();
        this.closeStreams();
        const when = this.whenTurnStarted();
        return [
            ...flushed,
            createEnvelope('agent', {
                t: 'compaction',
                compactionId: compaction.compactionId,
                status: compaction.status,
                trigger: compaction.trigger,
                startedAt: compaction.startedAt,
                ...(compaction.tokensBefore === undefined ? {} : { tokensBefore: compaction.tokensBefore }),
                ...(compaction.tokensAfter === undefined ? {} : { tokensAfter: compaction.tokensAfter }),
                ...(compaction.failureReason === undefined ? {} : { failureReason: compaction.failureReason }),
                ...(compaction.completedAt === undefined ? {} : { completedAt: compaction.completedAt }),
            }, when ?? { time: this.nextTime() }),
        ];
    }

    /**
     * The legacy protocol carries tool results as one value. Text-only results keep their
     * string; image output (view_image / media tools) becomes the structured media shape the
     * App's media card reads, with the call's path attached when its arguments named one.
     */
    private resultPayload(
        callId: string,
        content: readonly SessionOutputBlock[],
        isError?: boolean,
    ): unknown {
        const image = imagePayloadFromBlocks(content);
        if (image !== undefined) {
            const name = this.toolNames.get(callId) ?? 'tool';
            const args = parseToolArguments(this.toolArguments.get(callId) ?? '', name);
            const path = typeof args.path === 'string' && args.path.length > 0 ? args.path : undefined;
            const result = {
                ...(path === undefined ? {} : { path }),
                ...image,
            };
            return isError ? { isError: true, result } : result;
        }
        const result = resultFromBlocks(content);
        if (result === undefined) {
            return isError ? { isError: true } : undefined;
        }
        return isError ? { isError: true, result } : result;
    }

    /** Emit the result half of a client-owned tool call once Base has committed it. */
    toolResult(callId: string, content: readonly SessionOutputBlock[], isError?: boolean): SessionEnvelope[] {
        const flushed = this.flush();
        this.closeStreams();
        const when = this.whenTurnStarted();
        if (when === null) {
            return flushed;
        }
        const payload = this.resultPayload(callId, content, isError);
        return [
            ...flushed,
            createEnvelope('agent', {
                t: 'tool-call-end',
                call: callId,
                ...(payload === undefined ? {} : { result: payload }),
            }, when),
        ];
    }

    /**
     * Emit a one-shot service notice. When a turn is open the notice belongs to that turn (after
     * any buffered assistant output), so live clients and the history projection place it inside
     * the run instead of creating a turn-less standalone row that can outlive its turn.
     */
    serviceNotice(text: string): SessionEnvelope[] {
        const flushed = this.flush();
        const when = this.whenTurnStarted();
        return [
            ...flushed,
            createEnvelope('agent', { t: 'service', text }, when ?? this.envelopeOptions(undefined, this.nextTime())),
        ];
    }

    endTurn(
        status: SessionTurnEndStatus,
        options?: {
            reason?: SessionTurnEndReason;
            usage?: SessionTokens;
            contextWindowTokens?: number;
        },
    ): SessionEnvelope[] {
        const flushed = this.flush();
        this.closeStreams();
        if (this.turnId === null) {
            return flushed;
        }
        const turnId = this.turnId;
        this.turnId = null;
        const tokens = options?.usage ?? this.inferenceTokens;
        const contextWindowTokens = options?.contextWindowTokens;
        const usage = tokens === undefined && contextWindowTokens === undefined
            ? undefined
            : {
                  ...(tokens === undefined
                      ? {}
                      : {
                            input_tokens: tokens.input,
                            output_tokens: tokens.output,
                            context_size: tokens.input + tokens.output,
                        }),
                  ...(contextWindowTokens === undefined
                      ? {}
                      : { context_window_tokens: contextWindowTokens }),
                  ...(this.reportedModel === undefined
                      ? {}
                      : { model: this.reportedModel, model_key: this.reportedModel }),
              };
        return [
            ...flushed,
            createEnvelope('agent', {
                t: 'turn-end',
                status,
                ...(options?.reason === undefined ? {} : { reason: options.reason }),
                ...(usage === undefined ? {} : { usage }),
            }, this.envelopeOptions(turnId, this.nextTime())),
        ];
    }
}
