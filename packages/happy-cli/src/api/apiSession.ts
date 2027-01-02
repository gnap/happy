import { logger } from '@/ui/logger'
import { BUILD_VERSION } from '../version'
import { detectWorktree } from '../utils/createSessionMetadata'
import { EventEmitter } from 'node:events'
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createTwoFilesPatch } from 'diff'
import { io, Socket } from 'socket.io-client'
import { AgentState, A2AInboxMessage, A2AInboxState, ClientToServerEvents, MessageMeta, Metadata, ServerToClientEvents, Session, Update, UserMessage, UserMessageSchema, Usage, buildSyncedSessionMetadata, sanitizeSessionMetadataForApp, shouldSyncSessionMetadata } from './types'
import { decodeBase64, decrypt, encodeBase64, encrypt } from './encryption';
import { backoff, delay } from '@/utils/time';
import { configuration, serverHttpsAgent } from '@/configuration';
import { RawJSONLines } from '@/claude/types';
import { randomUUID } from 'node:crypto';
import { AsyncLock } from '@/utils/lock';
import { isNode } from '@/utils/runtime';
import { RpcHandlerManager } from './rpc/RpcHandlerManager';
import { registerCommonHandlers } from '../modules/common/registerCommonHandlers';
import { calculateCost } from '@/utils/pricing';
import { forwardSessionEventToDaemon } from '@/daemon/unixSocketClient';
import { WorktreeStatusWatcher, changesWorktree, readWorktreeStatus, type WorktreeStatus } from '@/utils/worktreeStatus';
import { createEnvelope, type SessionEnvelope, type SessionTurnEndStatus } from '@slopus/happy-wire';
import {
    closeClaudeTurnWithStatus,
    hydrateClaudeSubagentState,
    mapClaudeLogMessageToSessionEnvelopes,
    suppressNextUserText,
    takeClaudeSubagentMetadata,
    type ClaudeSessionProtocolState,
} from '@/claude/utils/sessionProtocolMapper';
import { InvalidateSync } from '@/utils/sync';
import axios from 'axios';
import { resolveSessionLastSeq } from './sessionLastSeq';
import { sessionEnvelopeForWire } from './sessionWireCompat';
import { loadOutbox, outboxPath, pruneOutboxes, saveOutbox } from './outboxPersistence';
import { appendSessionLog, pruneSessionLogs, sessionLogDir, sessionLogIdentity, type SessionLogEntry } from './sessionLog';
import { SubagentRegistry, isTerminalSubagentStatus, type SubagentPatch } from './subagents';
import { rememberSessionMetadata } from './sessionBinding';
import {
    buildAgentMessagePayload,
    buildCodexPayload,
    buildCursorPayload,
    buildLifecyclePayload,
    buildOutputFormatPayload,
    buildSessionEventPayload,
    buildSessionProtocolPayload,
    stampAgentRecord,
    type SessionEventPayload,
    type SessionRecord,
} from './sessionPayloads';
import {
    cloneA2AInboxState,
    extractLegacyInboxFromAgentState,
    getServerA2AUnreadCount,
    listA2AInboxMessages,
    markA2AInboxMessageRead,
    markA2AInboxMessagesRead,
    shouldScheduleA2AInboxTurn,
    pruneA2AInboxState,
    loadLocalA2AInbox,
    saveLocalA2AInbox,
    toServerA2AInboxSnapshot,
    upsertA2AInboxMessage,
} from '@/a2a/inbox';

/**
 * ACP (Agent Communication Protocol) message data types.
 * This is the unified format for all agent messages - CLI adapts each provider's format to ACP.
 */
export type ACPMessageData =
    // Core message types
    | { type: 'message'; message: string }
    | { type: 'reasoning'; message: string }
    | { type: 'thinking'; text: string }
    // Tool interactions
    | { type: 'tool-call'; callId: string; name: string; input: unknown; id: string }
    | { type: 'tool-result'; callId: string; output: unknown; id: string; isError?: boolean }
    // File operations
    | { type: 'file-edit'; description: string; filePath: string; diff?: string; oldContent?: string; newContent?: string; id: string }
    // Terminal/command output
    | { type: 'terminal-output'; data: string; callId: string }
    // Task lifecycle events
    | { type: 'task_started'; id: string }
    | { type: 'task_complete'; id: string }
    | { type: 'turn_aborted'; id: string }
    // Permissions
    | { type: 'permission-request'; permissionId: string; toolName: string; description: string; options?: unknown }
    // Usage/metrics
    | { type: 'token_count';[key: string]: unknown };

export type ACPProvider = 'gemini' | 'codex' | 'claude' | 'opencode' | 'grok';

/** Legacy Claude "output" format data shape for old App compatibility. App requires uuid or message is dropped. */
export type OutputFormatData =
    | { type: 'assistant'; uuid: string; parentUuid?: string | null; message: { role: 'assistant'; model: string; content: Array<{ type: 'text'; text: string } | { type: 'tool_use'; id: string; name: string; input: unknown }> } }
    | { type: 'user'; uuid: string; parentUuid?: string | null; message: { role: 'user'; content: string } }
    | { type: 'user'; uuid: string; parentUuid?: string | null; message: { role: 'user'; content: Array<{ type: 'tool_result'; tool_use_id: string; content: unknown; is_error?: boolean }> } };

type V3SessionMessage = {
    id: string;
    seq: number;
    content: { t: 'encrypted'; c: string };
    localId: string | null;
    createdAt: number;
    updatedAt: number;
};

type V3GetSessionMessagesResponse = {
    messages: V3SessionMessage[];
    hasMore: boolean;
};

type V3PostSessionMessagesResponse = {
    messages: Array<{
        id: string;
        seq: number;
        localId: string | null;
        createdAt: number;
        updatedAt: number;
    }>;
};

// ---------------------------------------------------------------------------
// Lazy tool content: truncate large diff fields on the wire, serve full
// content from memory via RPC (enabled by HAPPY_LAZY_TOOL_CONTENT=1).
// ---------------------------------------------------------------------------

const LAZY_TOOL_CONTENT_ENABLED = process.env.HAPPY_LAZY_TOOL_CONTENT !== '0';

/**
 * Only Cursor tools are lazy-encoded. Their inputs carry full file content
 * (old_string/new_string/streamContent for CursorEdit; content for CursorWrite)
 * which can be many KBs. Claude's Edit/Write use small code-snippet diffs.
 */
const LAZY_DIFF_TOOL_NAMES = new Set(['CursorEdit', 'CursorWrite']);

/** Per-tool: which top-level string fields to truncate in the tool input. */
const LAZY_DIFF_TOOL_FIELDS: Record<string, string[]> = {
    CursorEdit: ['old_string', 'new_string', 'streamContent'],
    CursorWrite: ['content', 'streamContent'],
};

/**
 * Per-tool: which fields inside result.success (or top-level result) to strip entirely
 * (set to undefined) on the wire. Full content is persisted and served via RPC.
 * These are large full-file snapshots only needed by the detail (full) view.
 */
const LAZY_RESULT_STRIP_FIELDS_BY_TOOL: Record<string, string[]> = {
    CursorEdit: ['beforeFullFileContent', 'afterFullFileContent'],
    CursorWrite: ['afterFullFileContent'],
};

/**
 * Per-tool: which fields inside result.success to truncate to a short preview for the
 * compact (message-list) view. diffString is a pre-computed unified diff; keeping the
 * first LAZY_DIFF_STRING_MAX_LINES lines gives enough context for the 4-line card.
 */
const LAZY_RESULT_PREVIEW_FIELDS_BY_TOOL: Record<string, string[]> = {
    CursorEdit: ['diffString'],
    CursorWrite: ['diffString'],
    // A command's output is the reason to open the card, not something the transcript shows — and
    // it is the largest single field in a Claude session's message stream. The first lines stay for
    // the card's context; the rest is fetched when the detail view opens.
    Bash: ['stdout', 'stderr'],
};

/**
 * Preview fields nested inside a wrapper object.
 *
 * A read's result is `{ file: { content } }`, not a flat payload — the same rule as the top-level
 * preview, which cannot reach inside it. The content is the whole file the App shows only when the
 * detail view is opened.
 */
const LAZY_RESULT_NESTED_PREVIEW_FIELDS_BY_TOOL: Record<string, [string, string][]> = {
    Read: [['file', 'content']],
};

function isRecord(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object';
}

function extractA2ATextFromParts(parts: unknown): string | null {
    if (!Array.isArray(parts)) {
        return null;
    }

    const texts: string[] = [];
    for (const part of parts) {
        if (typeof part === 'string') {
            if (part.trim().length > 0) {
                texts.push(part);
            }
            continue;
        }

        if (!isRecord(part)) {
            continue;
        }

        if (typeof part.text === 'string' && part.text.trim().length > 0) {
            texts.push(part.text);
            continue;
        }

        if (typeof part.message === 'string' && part.message.trim().length > 0) {
            texts.push(part.message);
        }
    }

    if (texts.length === 0) {
        return null;
    }

    return texts.join('\n');
}

/** Max lines kept in the compact preview. */
const LAZY_DIFF_STRING_MAX_LINES = 15;
/**
 * Max characters kept in a preview field.
 *
 * The line bound alone does nothing for output that has no newlines — a minified JSON body or a
 * one-line trace is a single "line" however long it is.
 */
const LAZY_PREVIEW_MAX_CHARS = 2_000;

/**
 * Characters per field kept in the compact (wire) copy for non-diff fields.
 * ~400 chars covers ~4-8 lines of typical code — enough for the compact 4-line preview.
 * Full content is served via RPC when the detail view opens.
 */
const LAZY_CONTENT_THRESHOLD = 400;

/**
 * Total serialised size above which a tool input or result is lazily encoded whatever its name.
 *
 * The per-tool maps below exist because their fields are known and the preview can be shaped for
 * their views. Everything else — an MCP response, a fetched page, a pasted screenshot — used to
 * travel whole and was then cached, reduced and rendered whole too. One threshold over the whole
 * payload is what keeps the transcript and the cache bounded without having to know the tool.
 */
const LAZY_GENERIC_TOTAL_THRESHOLD = 8_000;
/** Items kept from a long array in the compact copy; the detail view fetches the rest. */
const LAZY_ARRAY_PREVIEW_ITEMS = 100;
/** The size a compact payload is brought down to when one pass cannot get there. */
const LAZY_GENERIC_COMPACT_TARGET = 8_000;
/** The compact form of one string: line-bounded first, then character-bounded. */
function previewString(s: string, maxChars: number): string {
    const byLines = truncateByLines(s, LAZY_DIFF_STRING_MAX_LINES);
    return byLines.length > maxChars ? byLines.slice(0, maxChars) : byLines;
}

interface CompactLimits {
    maxChars: number;
    maxItems: number;
}

/**
 * Shape-preserving preview of a large payload.
 *
 * Strings over the preview bound are shortened and long arrays are cut, but the object keeps its
 * fields and the order that the compact card and known-tool helpers read. Returns the original
 * value wherever nothing needed shortening, so an untouched payload is not copied.
 */
function compactLargeContent(value: unknown, seen: Set<object>, changed: { value: boolean }, limits: CompactLimits): unknown {
    if (typeof value === 'string') {
        if (value.length <= limits.maxChars) return value;
        changed.value = true;
        return previewString(value, limits.maxChars);
    }
    if (Array.isArray(value)) {
        if (seen.has(value)) return value;
        seen.add(value);
        const bounded = value.length > limits.maxItems ? value.slice(0, limits.maxItems) : value;
        if (bounded !== value) changed.value = true;
        let copy: unknown[] | null = null;
        bounded.forEach((item, index) => {
            const next = compactLargeContent(item, seen, changed, limits);
            if (next !== item) {
                if (!copy) copy = [...bounded];
                copy[index] = next;
            }
        });
        return copy ?? bounded;
    }
    if (value && typeof value === 'object') {
        if (seen.has(value)) return value;
        seen.add(value);
        let copy: Record<string, unknown> | null = null;
        for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
            const next = compactLargeContent(child, seen, changed, limits);
            if (next !== child) {
                if (!copy) copy = { ...(value as Record<string, unknown>) };
                copy[key] = next;
            }
        }
        return copy ?? value;
    }
    return value;
}

/**
 * The compact copy of a payload over the total-size threshold.
 *
 * One pass is enough when a single large string dominates — the usual shape of a command's output
 * or a fetched page. A payload made of many medium strings or a long array can still be large
 * after it, so a second, tighter pass runs while the result is over the target. Both passes keep
 * the object's keys, which is what the compact card reads.
 */
function compactLargePayload<T>(payload: T, originalSize: number): { compact: T; changed: boolean } {
    if (originalSize <= LAZY_GENERIC_TOTAL_THRESHOLD) {
        return { compact: payload, changed: false };
    }
    let compact: unknown = payload;
    let changedAny = false;
    const passes: CompactLimits[] = [
        { maxChars: LAZY_PREVIEW_MAX_CHARS, maxItems: LAZY_ARRAY_PREVIEW_ITEMS },
        { maxChars: 512, maxItems: 50 },
        { maxChars: 128, maxItems: 20 },
    ];
    for (const limits of passes) {
        const size = serializedSize(compact);
        if (size === null || size <= LAZY_GENERIC_COMPACT_TARGET) break;
        const changed = { value: false };
        const narrowed = compactLargeContent(compact, new Set(), changed, limits);
        if (changed.value) {
            compact = narrowed;
            changedAny = true;
        }
        // A pass that changed nothing means the size is carried by short strings or many object
        // keys; the next, tighter pass is what makes progress on the latter shape.
    }
    return { compact: compact as T, changed: changedAny };
}

/** Serialised size, or null for a value JSON cannot describe (never expected for tool payloads). */
function serializedSize(value: unknown): number | null {
    try {
        return JSON.stringify(value)?.length ?? 0;
    } catch {
        return null;
    }
}

/** Truncate a string at a line boundary, keeping at most maxLines lines. */
function truncateByLines(s: string, maxLines: number): string {
    let pos = 0;
    let lineCount = 0;
    while (pos < s.length && lineCount < maxLines) {
        const nl = s.indexOf('\n', pos);
        if (nl === -1) { pos = s.length; lineCount++; break; }
        pos = nl + 1;
        lineCount++;
    }
    return s.slice(0, pos);
}

function truncateDiffArgs(
    name: string,
    args: Record<string, unknown>,
): { truncated: Record<string, unknown>; wasTruncated: boolean } {
    let wasTruncated = false;
    const truncated: Record<string, unknown> = { ...args };

    const fields = LAZY_DIFF_TOOL_FIELDS[name] ?? [];
    for (const field of fields) {
        if (typeof args[field] === 'string' && (args[field] as string).length > LAZY_CONTENT_THRESHOLD) {
            truncated[field] = (args[field] as string).slice(0, LAZY_CONTENT_THRESHOLD);
            wasTruncated = true;
        }
    }

    if (wasTruncated) {
        truncated._lazy = true;
    }

    return { truncated, wasTruncated };
}

/** A decrypted incoming message plus the wire metadata the local log needs. */
type IncomingMessage = {
    body: unknown;
    seq?: number;
    /** base64 ciphertext exactly as it crossed the wire. */
    ct?: string | null;
    id?: string | null;
    localId?: string | null;
};

/**
 * How often a session may tell LAN readers its log grew. Long enough that a burst of writes costs
 * one hint instead of one per write, short enough that a reader which missed a frame recovers
 * within a poll interval.
 */
const LOG_GROW_MIN_INTERVAL_MS = 2_000;

/**
 * How often the server is told the session is still there.
 *
 * The server's online model is a heartbeat with a ten-minute timeout, so transitions are sent
 * immediately and this is only the liveness floor. It started at 15 s; a later loop refactor made
 * it 2 s, which is thirty times more than the contract needs and keeps the phone's radio awake.
 */
const SESSION_HEARTBEAT_INTERVAL_MS = 60_000;

export class ApiSessionClient extends EventEmitter {
    private readonly token: string;
    /** Server-assigned session id. Distinct from `sid` below. */
    readonly sessionId: string;
    /** Client-owned session identity (`Session.tag`), stamped onto outgoing envelopes as `sid`. */
    private readonly sid: string;
    /** Writer identity (`Session.site`), stamped onto outgoing envelopes as `site`. */
    private readonly site: string | undefined;
    /**
     * Entries restored from disk at construction. They must drain over the confirmed
     * HTTP path: the WS path removes optimistically with no server ack, which would
     * re-lose exactly the messages this persistence exists to save.
     */
    private seededRemaining = 0;
    /**
     * Next value of the per-writer envelope counter, stamped as `n`. Persisted in the
     * session writer-state file so it survives a restart -- a counter that restarted would
     * reissue values a reader sorts on.
     */
    private nextN = 0;
    private metadata: Metadata | null;
    private metadataVersion: number;
    private agentState: AgentState | null;
    private agentStateVersion: number;
    /** Full inbox rows; persisted under ~/.happy/a2a-inbox-state/, not on the server. */
    private a2aInbox: A2AInboxState;
    private socket: Socket<ServerToClientEvents, ClientToServerEvents>;
    /**
     * The state this session tells the server and the machine's own readers about.
     *
     * Absolute and deduped: `setThinking` sends only on a transition, and the socket's connect
     * handler sends this same value as the reconnect snapshot. There is no timer; a session that
     * is not changing is not transmitting.
     */
    private presence: { thinking: boolean; thinkingAt: number; startedAt: number } = {
        thinking: false,
        thinkingAt: 0,
        startedAt: Date.now(),
    };
    private presenceHeartbeat: ReturnType<typeof setInterval> | null = null;
    private pendingMessages: UserMessage[] = [];
    private pendingMessageCallback: ((message: UserMessage) => void) | null = null;
    readonly rpcHandlerManager: RpcHandlerManager;
    private agentStateLock = new AsyncLock();
    /**
     * Metadata writes the server has not acknowledged yet, replayed on top of the last
     * acknowledged value whenever the local view or the outgoing write is computed. This is
     * what lets this session's own metadata move without the server channel — and what lets
     * a version mismatch merge concurrent edits instead of clobbering them.
     */
    private pendingMetadataWrites: Array<(metadata: Metadata) => Metadata> = [];
    /** The batch currently being written to the server; still part of the local view. */
    private metadataWriteInFlight: Array<(metadata: Metadata) => Metadata> | null = null;
    private metadataSyncRunning = false;
    private encryptionKey: Uint8Array;
    private encryptionVariant: 'legacy' | 'dataKey';
    private requestedMetadata: Metadata | null = null;
    /** The AES session key; exposed so callers can persist it after offline reconnection. */
    get sessionEncryptionKey(): Uint8Array { return this.encryptionKey; }
    /** True once we have received at least one metadata push from the server after connecting.
     *  Static sync is deferred until then so we don't overwrite server-side fields with a
     *  snapshot that was captured before the server's authoritative metadata arrived. */
    private serverMetadataReceived = false;
    private routedMessageIds = new Set<string>();
    private routedA2ASessionEnvelopeIds = new Set<string>();
    /**
     * The sub-agent identity of a message this session wrote, by local id.
     *
     * The outbound entry can be stamped from the plaintext envelope; the server's echo of it is
     * only ciphertext, so the same id is looked up here when the `in` copy is logged. Bounded:
     * an echo arrives within seconds, and an id older than a couple of thousand writes is one
     * the log will simply carry untagged.
     */
    private logIdentityByLocalId = new Map<string, { subagent?: string; taskCall?: string }>();
    /**
     * The canonical sub-agent list this process publishes in `agentState.subagents`.
     *
     * Envelopes supply the stream id; the runners supply the readable metadata by `taskCall`.
     * The same record is mirrored beside the log entries, so the agents page and the transcript
     * name one thing instead of two.
     */
    private readonly subagents = new SubagentRegistry();
    private subagentTracking = false;
    /** Trigger ids already drained; blocks fetch/reconnect replay from re-opening the inbox. */
    private consumedA2ATriggerIds = new Set<string>();
    private a2aInboxStateSyncTimer: ReturnType<typeof setTimeout> | null = null;
    /** Replace legacy server blob (full messages) with unreadCount-only snapshot. */
    private a2aInboxNeedsServerUnreadSync = false;
    /** Directory where full tool-call args are persisted across session restarts. */
    private get toolContentDir(): string {
        const base = this.metadata?.path ?? process.cwd();
        return join(base, '.happy', 'tool-content');
    }

    private persistToolCallContent(callId: string, args: Record<string, unknown>): void {
        try {
            mkdirSync(this.toolContentDir, { recursive: true });
            writeFileSync(
                join(this.toolContentDir, `${callId}.json`),
                JSON.stringify(args),
                'utf8',
            );
        } catch (err) {
            logger.debug('[lazy] Failed to persist tool content to disk', { callId, err });
        }
    }

    private async loadToolCallContentFromDisk(callId: string): Promise<Record<string, unknown> | null> {
        try {
            const raw = await readFile(join(this.toolContentDir, `${callId}.json`), 'utf8');
            return JSON.parse(raw) as Record<string, unknown>;
        } catch {
            return null;
        }
    }

    private persistToolCallResult(callId: string, result: unknown): void {
        try {
            mkdirSync(this.toolContentDir, { recursive: true });
            writeFileSync(
                join(this.toolContentDir, `${callId}_result.json`),
                JSON.stringify(result),
                'utf8',
            );
        } catch (err) {
            logger.debug('[lazy] Failed to persist tool result to disk', { callId, err });
        }
    }

    private async loadToolCallResultFromDisk(callId: string): Promise<unknown | null> {
        try {
            const raw = await readFile(join(this.toolContentDir, `${callId}_result.json`), 'utf8');
            return JSON.parse(raw);
        } catch {
            return null;
        }
    }

    /**
     * For CursorEdit / CursorWrite tool results:
     * - Strip large full-file fields (beforeFullFileContent, afterFullFileContent) entirely
     *   from the wire payload; they are persisted to disk and served via RPC for the full view.
     * - Truncate diffString to LAZY_DIFF_STRING_MAX_LINES lines for the compact card preview.
     *
     * @returns The encoded output to embed in the wire message.
     */
    maybeLazyEncodeResult(toolName: string, callId: string, output: unknown): unknown {
        if (!LAZY_TOOL_CONTENT_ENABLED) return output;
        const stripFields = LAZY_RESULT_STRIP_FIELDS_BY_TOOL[toolName];
        const previewFields = LAZY_RESULT_PREVIEW_FIELDS_BY_TOOL[toolName];
        const nestedFields = LAZY_RESULT_NESTED_PREVIEW_FIELDS_BY_TOOL[toolName];
        if (!output || typeof output !== 'object') return output;

        const r = output as Record<string, unknown>;
        const successKey = 'success' in r ? 'success' : null;
        const successObj = successKey ? (r[successKey] as Record<string, unknown>) : r;
        if (!successObj || typeof successObj !== 'object') return output;

        let wasTruncated = false;
        let compactSuccess: Record<string, unknown> = { ...successObj };
        // Full diffString with proper @@ headers to persist alongside the full result,
        // so that when lazy content is resolved the compact view still gets correct line numbers.
        let recomputedDiffBody: string | null = null;

        // Strip full-file fields entirely (available via RPC)
        for (const field of stripFields ?? []) {
            if (typeof successObj[field] === 'string' && (successObj[field] as string).length > 0) {
                delete compactSuccess[field];
                wasTruncated = true;
            }
        }

        // Truncate diffString to first LAZY_DIFF_STRING_MAX_LINES lines
        for (const field of previewFields ?? []) {
            if (typeof successObj[field] === 'string') {
                const original = successObj[field] as string;
                const byLines = truncateByLines(original, LAZY_DIFF_STRING_MAX_LINES);
                const truncated = byLines.length > LAZY_PREVIEW_MAX_CHARS
                    ? byLines.slice(0, LAZY_PREVIEW_MAX_CHARS)
                    : byLines;
                if (truncated.length < original.length) {
                    compactSuccess[field] = truncated;
                    wasTruncated = true;
                }
            }
        }

        // Nested previews (a read's file contents) use the same bounds as the flat ones.
        for (const [outer, inner] of nestedFields ?? []) {
            const container = successObj[outer];
            if (!isRecord(container) || typeof container[inner] !== 'string') {
                continue;
            }
            const original = container[inner] as string;
            const byLines = truncateByLines(original, LAZY_DIFF_STRING_MAX_LINES);
            const preview = byLines.length > LAZY_PREVIEW_MAX_CHARS
                ? byLines.slice(0, LAZY_PREVIEW_MAX_CHARS)
                : byLines;
            if (preview.length < original.length) {
                compactSuccess[outer] = { ...container, [inner]: preview };
                wasTruncated = true;
            }
        }

        // For CursorEdit: re-compute diffString from full file contents before they are stripped,
        // replacing Cursor's no-hunk-header format with a standard unified diff that includes
        // @@ -N,N +N,N @@ headers so the App can display absolute line numbers.
        // This must run AFTER the previewFields loop above so the recomputed (correct) diffString
        // overwrites any truncated copy of Cursor's original headerless diffString.
        if (toolName === 'CursorEdit') {
            const before = typeof successObj['beforeFullFileContent'] === 'string' ? successObj['beforeFullFileContent'] as string : null;
            const after = typeof successObj['afterFullFileContent'] === 'string' ? successObj['afterFullFileContent'] as string : null;
            const filePath = typeof successObj['path'] === 'string' ? successObj['path'] as string : 'file';
            if (before !== null && after !== null) {
                try {
                    // Strip Index:/====/---/+++ file headers; keep from first @@ header onwards
                    // so all 15 compact lines are actual diff content.
                    const patch = createTwoFilesPatch(filePath, filePath, before, after, '', '', { context: 3 });
                    const patchLines = patch.split('\n');
                    const hunkStart = patchLines.findIndex(l => l.startsWith('@@ -'));
                    recomputedDiffBody = hunkStart >= 0 ? patchLines.slice(hunkStart).join('\n') : patch;
                    compactSuccess['diffString'] = truncateByLines(recomputedDiffBody, LAZY_DIFF_STRING_MAX_LINES);
                    wasTruncated = true;
                } catch (e) {
                    logger.debug('[lazy] Failed to compute unified diff', { callId, err: e });
                }
            }
        }

        // Anything the per-tool rules did not name: an MCP response, a fetched page, a long array.
        // The same total-size rule bounds it, keeping the shape the compact view reads.
        const payloadSize = serializedSize(successObj);
        if (payloadSize !== null) {
            const generic = compactLargePayload(compactSuccess, payloadSize);
            if (generic.changed) {
                compactSuccess = generic.compact;
                wasTruncated = true;
            }
        }

        if (!wasTruncated) return output;

        compactSuccess._lazyResult = true;
        // Persist with the recomputed diffString (full, not truncated) so that when the lazy
        // result is resolved back into the store, the compact view still has correct @@ headers
        // and absolute line numbers instead of falling back to Cursor's headerless format.
        const persistSuccess = recomputedDiffBody !== null
            ? { ...successObj, diffString: recomputedDiffBody }
            : successObj;
        const persistOutput = successKey ? { ...r, [successKey]: persistSuccess } : persistSuccess;
        this.persistToolCallResult(callId, persistOutput);
        logger.debug('[lazy] Encoded result for', { toolName, callId: callId.slice(0, 8) });
        return successKey ? { ...r, [successKey]: compactSuccess } : compactSuccess;
    }

    private claudeSessionProtocolState: ClaudeSessionProtocolState = {
        currentTurnId: null,
        uuidToProviderSubagent: new Map<string, string>(),
        taskPromptToSubagents: new Map<string, string[]>(),
        providerSubagentToSessionSubagent: new Map<string, string>(),
        subagentTitles: new Map<string, string>(),
        bufferedSubagentMessages: new Map<string, RawJSONLines[]>(),
        hiddenParentToolCalls: new Set<string>(),
        startedSubagents: new Set<string>(),
        activeSubagents: new Set<string>(),
    };
    private lastSeq: number;
    /**
     * True while this client was built from a cached binding and the server has not yet said where
     * "now" is. `lastSeq` is meaningless in that window, so nothing may read from, or advance, the
     * server cursor; the LAN path and the outbox are unaffected because neither depends on it.
     */
    private serverCursorPending = false;
    private initialLastSeqHint: number | undefined;
    private pendingOutbox: Array<{ content: string; localId: string }> = [];
    private readonly sendSync: InvalidateSync;
    private readonly receiveSync: InvalidateSync;
    private fallbackPollInterval: ReturnType<typeof setInterval> | null = null;
    /** Set in close() so disconnect/connect_error do not re-start fallback poll and leave the process hanging. */
    private closing = false;
    /** Outbound transport: HTTP until first socket connect; WS preferred when connected and not in backoff. */
    private outboundMode: 'ws' | 'http' = 'http';
    private wsOutboundBackoffUntil = 0;
    private wsOutboundFailureStreak = 0;
    private wsUptimeStartedAt: number | null = null;
    private wsUptimeAccumMs = 0;
    private wsDowntimeAccumMs = 0;
    private lastWsUptimeMarkMs = Date.now();
    /** When set, fetchMessages stops once this seq is reached (socket seq-gap catch-up). */
    private receiveCatchUpUntilSeq: number | null = null;
    private receiveHealthInterval: ReturnType<typeof setInterval> | null = null;
    private static readonly RECEIVE_HEALTH_INTERVAL_MS = 120_000;

    getMetadata(): Metadata | null {
        return this.localMetadataView();
    }

    constructor(
        token: string,
        session: Session,
        private websocketOnly: boolean = true,
        opts?: { initialLastSeq?: number; serverCursorPending?: boolean },
    ) {
        super()
        this.token = token;
        this.sessionId = session.id;
        this.sid = session.tag;
        this.site = session.site;
        this.metadata = session.metadata;
        this.metadataVersion = session.metadataVersion;
        this.agentState = session.agentState;
        this.agentStateVersion = session.agentStateVersion;
        this.subagents.hydrate(session.agentState?.subagents);
        hydrateClaudeSubagentState(this.claudeSessionProtocolState, session.agentState?.subagents);
        const legacyFromServer = extractLegacyInboxFromAgentState(session.agentState);
        const localInbox = loadLocalA2AInbox(session.id);
        if (localInbox.messages.length === 0 && legacyFromServer && legacyFromServer.messages.length > 0) {
            this.a2aInbox = legacyFromServer;
            saveLocalA2AInbox(session.id, this.a2aInbox);
            this.a2aInboxNeedsServerUnreadSync = true;
            logger.debug(
                `[API] Migrated ${legacyFromServer.messages.length} legacy A2A inbox row(s) from server agentState to local storage`,
            );
        } else {
            this.a2aInbox = localInbox;
        }
        if (this.a2aInbox.consumedTriggerIds?.length) {
            for (const id of this.a2aInbox.consumedTriggerIds) {
                this.consumedA2ATriggerIds.add(id);
            }
        }
        this.requestedMetadata = session.requestedMetadata ?? null;
        this.encryptionKey = session.encryptionKey;
        this.encryptionVariant = session.encryptionVariant;
        this.initialLastSeqHint = opts?.initialLastSeq;
        this.serverCursorPending = opts?.serverCursorPending === true;
        this.lastSeq = this.serverCursorPending ? 0 : resolveSessionLastSeq(session.seq, opts?.initialLastSeq);
        if (opts?.initialLastSeq !== undefined && this.lastSeq !== opts.initialLastSeq) {
            logger.debug(
                `[API] Session ${session.id} resume cursor adjusted: requested=${opts.initialLastSeq}, `
                + `effective=${this.lastSeq} (server session.seq=${session.seq ?? 0})`,
            );
        } else if (opts?.initialLastSeq !== undefined && opts.initialLastSeq !== session.seq) {
            logger.debug(
                `[API] Session ${session.id} initial lastSeq=${opts.initialLastSeq} (server session.seq=${session.seq ?? 0})`,
            );
        }
        this.sendSync = new InvalidateSync(() => this.flushOutbox());
        this.receiveSync = new InvalidateSync(() => this.fetchMessages());

        // Initialize RPC handler manager
        this.rpcHandlerManager = new RpcHandlerManager({
            scopePrefix: this.sessionId,
            encryptionKey: this.encryptionKey,
            encryptionVariant: this.encryptionVariant,
            logger: (msg, data) => logger.debug(msg, data)
        });
        const workingDir = this.metadata?.path ?? process.cwd();
        registerCommonHandlers(this.rpcHandlerManager, workingDir);
        // RPC so callers (e.g. server or app) can get this session's id (e.g. to map connection → sessionId)
        this.rpcHandlerManager.registerHandler('getSessionId', () => ({ sessionId: this.sessionId }));
        // Lazy tool content: serve full args and/or result from disk
        this.rpcHandlerManager.registerHandler<
            { callId: string },
            { success: boolean; args?: Record<string, unknown>; result?: unknown; error?: string }
        >('getToolCallFullContent', async (req) => {
            const [args, result] = await Promise.all([
                this.loadToolCallContentFromDisk(req.callId),
                this.loadToolCallResultFromDisk(req.callId),
            ]);
            if (args || result) {
                return { success: true, ...(args ? { args } : {}), ...(result !== null ? { result } : {}) };
            }
            return { success: false, error: 'Content not found' };
        });

        //
        // Create socket
        //

        this.socket = io(configuration.serverUrl, {
            auth: {
                token: this.token,
                clientType: 'session-scoped' as const,
                sessionId: this.sessionId
            },
            path: '/v1/updates',
            reconnection: true,
            reconnectionAttempts: Infinity,
            reconnectionDelay: 1000,
            reconnectionDelayMax: 5000,
            // A connection attempt that never completes has to be torn down: left alone it stays an
            // ESTABLISHED socket the OS holds, and an unreachable server plus an infinite reconnect
            // loop turns that into thousands of them until no ephemeral ports are left.
            timeout: 20_000,
            // Engine.IO's own bound for a hanging polling request, for the transports that use it.
            requestTimeout: 30_000,
            transports: this.websocketOnly ? ['websocket'] : ['polling', 'websocket'],
            withCredentials: true,
            autoConnect: false,
            ...(isNode() && { agent: serverHttpsAgent as any }),
        });

        // Restore the session's writer state. Entries are stored already encrypted, so they
        // are resendable as-is; the server dedupes on localId.
        const restoredOutbox = loadOutbox(this.sid);
        if (restoredOutbox.entries.length > 0) {
            this.pendingOutbox = restoredOutbox.entries;
            this.seededRemaining = restoredOutbox.entries.length;
            logger.debug(`[API] restored ${restoredOutbox.entries.length} unsent message(s) from disk`);
            this.sendSync.invalidate();
        }
        // A message in the outbox was already handed to the agent -- by this process before a
        // restart, or by the offline stub this client may have just adopted. The server's echo of
        // it carries the same localId, and without this the receive path would treat that echo as
        // a new user turn and answer twice.
        for (const entry of restoredOutbox.entries) {
            this.routedMessageIds.add(`local:${entry.localId}`);
        }
        // Seed the counter even when the queue came back empty -- that is precisely why it
        // is stored apart from the entries.
        const writerChanged = restoredOutbox.site !== undefined && restoredOutbox.site !== this.site;
        if (writerChanged) {
            // Same tag, different machine: inheriting the count would interleave two
            // writers' `n` ranges under one session. Reset, so the divergence is at least
            // visible rather than silently corrupting the order.
            logger.warn('[API] session writer changed; restarting the envelope counter', {
                session: this.sid,
                previousSite: restoredOutbox.site,
                site: this.site,
            });
        }
        this.nextN = writerChanged ? 0 : restoredOutbox.nextN;
        pruneOutboxes({ keepPath: outboxPath(this.sid) });
        pruneSessionLogs({ keepDir: sessionLogDir(this.sid, this.site) });

        //
        // Handlers
        //

        this.socket.on('connect', () => {
            logger.debug('Socket connected successfully');
            this.markWsConnected();
            // Reconnect snapshot: the server may have restarted or missed a transition while this
            // socket was down, and absolute state is what makes that harmless.
            this.sendPresence();
            this.tryPreferWsOutbound('socket_connect');
            this.stopFallbackPoll();
            this.rpcHandlerManager.onSocketConnect(this.socket);
            // The badge should be live before the first edit too, and stay fresh if something
            // outside the agent changes the tree. The watcher is single-flight and rate-limited;
            // starting it here (and on tool results) only schedules one coalesced read.
            if (this.metadata?.path) {
                this.worktreeStatusWatcher().start();
            }
            // Sync CLI version and git info (projectPath, branchName, isWorktree) on every connect.
            this.updateMetadata((metadata) => {
                // Detect git info from the process's real cwd — the daemon pins
                // it to the session directory at spawn (run.ts `cwd: directory`)
                // and it never changes for the life of the process. Do NOT derive
                // it from metadata.path: when resuming an existing server session
                // the server pushes back its stored (possibly stale) metadata, so
                // metadata.path can still point at the session's previous directory.
                // Using it would stamp the wrong branch/worktree — e.g. a session
                // relocated to a new repo kept reporting its old worktree branch
                // even though the process was already running in the new directory.
                const git = detectWorktree(process.cwd());
                // Strip previous git fields so stale values don't persist.
                const { projectPath: _pp, branchName: _bn, isWorktree: _iw, worktreeBranch: _wb, ...rest } = metadata as any;
                return {
                    ...(rest as Metadata),
                    version: BUILD_VERSION,
                    ...(git ? {
                        projectPath: git.projectPath,
                        branchName: git.branchName,
                        isWorktree: git.isWorktree,
                    } : {}),
                };
            }).catch((error) => {
                logger.debug('[API] Failed to sync CLI version/git-info on connect:', error);
            });
            // Static sync (requestedMetadata) is deferred to after the first
            // server metadata push so we don't overwrite App-side fields with
            // a snapshot captured before the authoritative metadata arrived.
            this.serverMetadataReceived = false;
            this.receiveSync.invalidate();
            // Fallback: if no metadata push arrives within 3 s (e.g. brand-new session),
            // run the static sync anyway so CLI version/git info reaches the server.
            setTimeout(() => {
                if (!this.serverMetadataReceived && this.requestedMetadata && shouldSyncSessionMetadata(this.metadata, this.requestedMetadata)) {
                    logger.debug('[API] Session metadata fallback sync (no server push received)');
                    this.updateMetadata((currentMetadata) => buildSyncedSessionMetadata(currentMetadata, this.requestedMetadata as Metadata)).catch(() => {});
                }
            }, 3000);
            this.startReceiveHealthPoll();
            if (this.a2aInboxNeedsServerUnreadSync) {
                this.a2aInboxNeedsServerUnreadSync = false;
                this.scheduleA2AInboxAgentStateSync({ immediate: true });
            }
        })

        // Set up global RPC request handler
        this.socket.on('rpc-request', async (data: { method: string, params: string }, callback: (response: string) => void) => {
            callback(await this.rpcHandlerManager.handleRequest(data));
        })

        this.socket.on('disconnect', (reason) => {
            logger.debug('[API] Socket disconnected:', reason);
            this.markWsDisconnected();
            this.destroyFailedTransport();
            this.forceHttpOutbound('socket_disconnect');
            this.rpcHandlerManager.onSocketDisconnect();
            if (!this.closing) this.startFallbackPoll();
        })

        this.socket.on('connect_error', (error) => {
            const msg = error?.message ?? String(error);
            logger.debug('[API] Socket connection error:', msg);
            this.markWsDisconnected();
            // engine.io closes a failed transport, and `ws.close()` only sends a FIN. Against a
            // server that has stopped answering, that leaves the socket in FIN-WAIT-1 holding its
            // local port until the kernel gives up retransmitting — and an infinite reconnect loop
            // then eats the ephemeral range (measured on one host: ~11k sockets from a single
            // session). `terminate()` destroys it now.
            this.destroyFailedTransport();
            this.forceHttpOutbound('socket_connect_error');
            if (msg && msg.length < 200) {
                logger.debug('[API] If running remotely (SSH/devcontainer), ensure outbound HTTPS/WSS to server is allowed. Using HTTP fallback for messages.');
            }
            this.rpcHandlerManager.onSocketDisconnect();
            if (!this.closing) this.startFallbackPoll();
        })

        // Server events
        this.socket.on('update', (data: Update) => {
            try {
                logger.debugLargeJson('[SOCKET] [UPDATE] Received update:', data);

                if (!data.body) {
                    logger.debug('[SOCKET] [UPDATE] [ERROR] No body in update!');
                    return;
                }

                // Mirror every update onto the daemon's LAN socket, before any branching — a body
                // this session does not recognise should still reach a LAN reader, since the
                // daemon re-wraps it untouched and the App decides what it means. This is the one
                // place the session holds the server's own shape, which is what the LAN channel
                // needs to stay transparent; it never sees a frame the daemon would have to
                // re-derive. Fire-and-forget: the LAN is a mirror and must not affect this path.
                forwardSessionEventToDaemon(data.body as unknown as Record<string, unknown>);

                if (data.body.t === 'new-message') {
                    if (this.serverCursorPending) {
                        // Anything pushed before the cursor is known sits at or below "now", which is
                        // where a restart deliberately picks up from; it would be skipped anyway.
                        return;
                    }
                    const messageSeq = data.body.message?.seq;
                    const isEncrypted = data.body.message?.content?.t === 'encrypted';
                    const acceptSeq = typeof messageSeq === 'number' && this.lastSeq > 0 && messageSeq === this.lastSeq + 1;
                    if (isEncrypted && acceptSeq) {
                        const body = decrypt(this.encryptionKey, this.encryptionVariant, decodeBase64(data.body.message.content.c));
                        logger.debugLargeJson('[SOCKET] [UPDATE] Received update:', body);
                        if (body == null || typeof body !== 'object') {
                            logger.debug('[API] new-message decrypted to null or non-object (encryption key mismatch or bad payload), will fetch via HTTP', {
                                sessionId: this.sessionId,
                                messageSeq,
                                bodyType: body === null ? 'null' : typeof body,
                            });
                            this.receiveSync.invalidate();
                            return;
                        }
                        this.routeIncomingMessage({
                            body,
                            seq: messageSeq,
                            ct: data.body.message.content.c,
                            id: data.body.message.id,
                            localId: data.body.message.localId,
                        });
                        this.lastSeq = messageSeq;
                        return;
                    }
                    if (typeof messageSeq === 'number' && messageSeq <= this.lastSeq) {
                        logger.debug('[API] new-message ignored (seq already applied via HTTP or outbox)', {
                            messageSeq,
                            lastSeq: this.lastSeq,
                            reason: messageSeq === this.lastSeq ? 'duplicate' : 'stale',
                        });
                        return;
                    }

                    if (typeof messageSeq !== 'number') {
                        logger.debug('[API] new-message missing seq, will fetch via HTTP', {
                            lastSeq: this.lastSeq,
                        });
                        this.receiveSync.invalidate();
                    } else {
                        if (messageSeq > this.lastSeq + 1) {
                            logger.debug('[API] new-message seq gap, will fetch via HTTP', {
                                messageSeq,
                                lastSeq: this.lastSeq,
                                expectedNext: this.lastSeq + 1,
                                gap: messageSeq - this.lastSeq,
                            });
                        } else if (!isEncrypted) {
                            logger.debug('[API] new-message not encrypted, will fetch via HTTP', {
                                messageSeq,
                                lastSeq: this.lastSeq,
                            });
                        } else {
                            logger.debug('[API] new-message needs HTTP catch-up', {
                                messageSeq,
                                lastSeq: this.lastSeq,
                            });
                        }
                        // Steady-state: advance local lastSeq via fetchMessages, stop at this notification.
                        this.requestReceiveCatchUp(messageSeq);
                    }
                    return;
                } else if (data.body.t === 'update-session') {
                    if (data.body.metadata && data.body.metadata.version > this.metadataVersion) {
                        const decrypted = decrypt(this.encryptionKey, this.encryptionVariant, decodeBase64(data.body.metadata.value));
                        this.metadata = decrypted ? (sanitizeSessionMetadataForApp(decrypted) as Metadata) : decrypted;
                        this.metadataVersion = data.body.metadata.version;
                        rememberSessionMetadata(this.sid, data.body.metadata.value, data.body.metadata.version);
                        this.emit('metadata-updated', this.metadata);
                        // First metadata push after (re)connect: now safe to sync static fields
                        // without clobbering App-side fields that arrived in this push.
                        if (!this.serverMetadataReceived) {
                            this.serverMetadataReceived = true;
                            if (this.requestedMetadata && shouldSyncSessionMetadata(this.metadata, this.requestedMetadata)) {
                                logger.debug('[API] Session metadata changed, syncing static metadata to server');
                                this.updateMetadata((currentMetadata) => buildSyncedSessionMetadata(currentMetadata, this.requestedMetadata as Metadata)).catch((error) => {
                                    logger.debug('[API] Failed to sync session metadata on connect:', error);
                                });
                            }
                        }
                    }
                    if (data.body.agentState && data.body.agentState.version > this.agentStateVersion) {
                        this.agentState = data.body.agentState.value ? decrypt(this.encryptionKey, this.encryptionVariant, decodeBase64(data.body.agentState.value)) : null;
                        this.agentStateVersion = data.body.agentState.version;
                        hydrateClaudeSubagentState(this.claudeSessionProtocolState, this.agentState?.subagents);
                        this.reconcileLocalA2AInboxWithServerAgentState();
                        this.stripServerInboxFromAgentState();
                    }
                } else if (data.body.t === 'update-machine') {
                    // Session clients shouldn't receive machine updates - log warning
                    logger.debug(`[SOCKET] WARNING: Session client received unexpected machine update - ignoring`);
                } else {
                    // If not a user message, it might be a permission response or other message type
                    this.emit('message', data.body);
                }
            } catch (error) {
                logger.debug('[SOCKET] [UPDATE] [ERROR] Error handling update', { error });
            }
        });

        // DEATH
        this.socket.on('error', (error) => {
            logger.debug('[API] Socket error:', error);
        });

        //
        // Connect (after short delay to give a time to add handlers)
        //

        this.socket.connect();

        // The server's liveness floor. Transitions and reconnects carry the state; this only
        // keeps an idle session from being expired by the server's ten-minute sweep.
        this.presenceHeartbeat = setInterval(() => this.sendPresence(), SESSION_HEARTBEAT_INTERVAL_MS);
        this.presenceHeartbeat.unref?.();

        // Trigger an initial HTTP poll so we get any messages already on the server (e.g. user sent
        // from App before socket connected). Otherwise we only fetch after socket 'connect' or
        // after connect_error (fallback poll every 8s), so new sessions can appear unresponsive.
        this.receiveSync.invalidate();
    }

    /**
     * Take the server's answer for a client that started without it.
     *
     * Only the cursor is settled here, because it is the one value a stale copy cannot stand in
     * for. Versions are raised, never lowered: a newer one only means the server saw writes this
     * process has not, and a lower one would turn the next update into a guaranteed mismatch.
     * Metadata and agentState content are not replaced -- the server pushes them on connect, and
     * overwriting a local edit made during the outage would lose it.
     *
     * Returns false when the server names a different session than the one this client was
     * addressed to, which the caller must treat as fatal: everything keyed on the old id is wrong.
     */
    resolveServerSession(fresh: Session): boolean {
        if (fresh.id !== this.sessionId) {
            logger.warn('[API] server session id differs from the cached one', { cached: this.sessionId, fresh: fresh.id });
            return false;
        }
        this.metadataVersion = Math.max(this.metadataVersion, fresh.metadataVersion);
        this.agentStateVersion = Math.max(this.agentStateVersion, fresh.agentStateVersion);
        if (this.serverCursorPending) {
            this.lastSeq = resolveSessionLastSeq(fresh.seq, this.initialLastSeqHint);
            this.serverCursorPending = false;
            logger.debug(`[API] Session ${this.sessionId} server cursor resolved: lastSeq=${this.lastSeq} (server seq=${fresh.seq ?? 0})`);
            this.receiveSync.invalidate();
        }
        return true;
    }

    onUserMessage(callback: (data: UserMessage) => void) {
        this.pendingMessageCallback = callback;
        while (this.pendingMessages.length > 0) {
            callback(this.pendingMessages.shift()!);
        }
    }

    /**
     * A user message that arrived over the LAN rather than from the server.
     *
     * Routed through the same path a server-delivered message takes — decrypt, record, hand to
     * the CLI — so the session cannot tell which channel carried it. The CLI's agent output
     * never re-emits user text (the App is what normally writes it to the server), so this
     * method also queues the ciphertext for the server under the same localId. That keeps the
     * App sending on one channel only while every other client still sees the message.
     *
     * Returns false when the payload does not decrypt. That is a caller problem rather than a
     * transient one, so there is nothing to retry.
     */
    deliverLanUserMessage(payload: { localId: string; content: string }): boolean {
        const body = decrypt(this.encryptionKey, this.encryptionVariant, decodeBase64(payload.content));
        if (body == null || typeof body !== 'object') {
            logger.debug('[API] LAN user message did not decrypt; dropping', { sessionId: this.sessionId });
            return false;
        }
        const alreadySeen = this.routedMessageIds.has(`local:${payload.localId}`);
        this.routeIncomingMessage({
            body,
            // No seq: the server assigns that, and this message has not been there yet. Its echo
            // will carry one, and the localId dedup is what stops that echo routing it twice.
            seq: undefined,
            ct: payload.content,
            id: undefined,
            localId: payload.localId,
        });
        if (!alreadySeen) {
            // Same ciphertext the App produced; the server dedupes on localId, so a retry or the
            // App's own server-side send cannot create a second row.
            this.pendingOutbox.push({ content: payload.content, localId: payload.localId });
            this.persistOutboxNow();
            this.sendSync.invalidate();
        }
        return true;
    }

    /**
     * A user message delivered through the Happy Harness Agent API.
     *
     * The Agent API carries plaintext over the authenticated machine channel, while the legacy
     * session path carries the App's ciphertext. This method closes that gap: it builds the same
     * encrypted user record the App would have written, routes it through the normal incoming
     * path (so the session log, legacy log-entry mirror and agent delivery all see it), and
     * queues the ciphertext for the server so older clients keep receiving the conversation.
     */
    /**
   * A follow-up user message for one Happy Harness child agent.
   *
   * It is written to the same durable local log under the child's plaintext `subagent` tag so
   * the Agent API's child history projects it after a reload. It deliberately does not enter the
   * server outbox: the child stream is local Happy Harness data and must not surface as a main
   * conversation row in a legacy client.
   */
  deliverHarnessSubagentUserMessage(
    subagent: string,
    taskCall: string | undefined,
    message: UserMessage,
    localId: string,
  ): void {
    const raw: UserMessage = {
      ...message,
      role: 'user',
      localKey: localId,
    };
    const ct = encodeBase64(encrypt(this.encryptionKey, this.encryptionVariant, raw));
    this.routedMessageIds.add(`local:${localId}`);
    const entry: SessionLogEntry = {
      id: localId,
      localId,
      dir: 'in',
      at: Date.now(),
      c: ct,
      subagent,
      ...(taskCall ? { taskCall } : {}),
      ...(this.subagents.logMetadata(subagent) ?? {}),
    };
    const anchor = appendSessionLog(this.sid, this.site, entry);
    this.noteLogHead(anchor);
    forwardSessionEventToDaemon({ t: 'log-entry', id: this.sessionId, entry, anchor });
    this.announceLogGrowth();
  }

  deliverApiUserMessage(message: UserMessage, localId: string): boolean {
        const alreadySeen = this.routedMessageIds.has(`local:${localId}`);
        const raw: UserMessage = {
            ...message,
            role: 'user',
            localKey: localId,
        };
        const ct = encodeBase64(encrypt(this.encryptionKey, this.encryptionVariant, raw));
        this.routeIncomingMessage({
            body: raw,
            seq: undefined,
            ct,
            id: localId,
            localId,
        });
        if (!alreadySeen) {
            this.pendingOutbox.push({ content: ct, localId });
            this.persistOutboxNow();
            this.sendSync.invalidate();
        }
        return true;
    }

    private authHeaders() {
        return {
            'Authorization': `Bearer ${this.token}`,
            'Content-Type': 'application/json'
        };
    }

    private ingestA2AInboxFromTrigger(raw: unknown): string | undefined {
        if (!isRecord(raw) || raw.role !== 'user') {
            return undefined;
        }

        const meta = isRecord(raw.meta) ? raw.meta : null;
        if (meta?.origin !== 'a2a' && meta?.a2aTrigger !== true) {
            return undefined;
        }

        const inboxMessage = isRecord(raw.a2aInboxMessage) ? raw.a2aInboxMessage : null;
        if (!inboxMessage || typeof inboxMessage.text !== 'string' || inboxMessage.text.trim().length === 0) {
            return undefined;
        }

        const triggerId = typeof raw.localKey === 'string' && raw.localKey.trim().length > 0 ? raw.localKey : randomUUID();
        if (this.consumedA2ATriggerIds.has(triggerId)) {
            logger.debug(`[API] Ignoring duplicate A2A inbox trigger id=${triggerId}`);
            return triggerId;
        }
        this.recordA2AMessage({
            id: triggerId,
            title: typeof inboxMessage.title === 'string' && inboxMessage.title.trim().length > 0 ? inboxMessage.title.trim() : undefined,
            text: inboxMessage.text.trim(),
            createdAt: typeof inboxMessage.createdAt === 'number' ? inboxMessage.createdAt : Date.now(),
        });
        return triggerId;
    }

    private withA2AInboxMessageMeta<T extends { meta?: MessageMeta; localKey?: string }>(
        message: T,
        triggerInboxMessageId?: string,
    ): T {
        if (!triggerInboxMessageId) {
            return message;
        }
        return {
            ...message,
            meta: {
                ...(message.meta ?? {}),
                a2aInboxMessageId: triggerInboxMessageId,
            },
        };
    }

    private routeIncomingMessage(incoming: IncomingMessage) {
        // `body` is the decrypted payload the routing branches below expect; the rest is the
        // wire metadata the local log needs, carried alongside because the ciphertext is gone
        // once this method is entered.
        const { body: message, seq } = incoming;
        // The server's echo can omit the wire `localId` while keeping the sender's localKey inside
        // the decrypted body. Recover it here so the same message cannot be logged and routed a
        // second time (and so two log copies collapse under one localId for history projection).
        const bodyLocalId = message && typeof message === 'object'
            && typeof (message as { localKey?: unknown }).localKey === 'string'
            && (message as { localKey: string }).localKey.length > 0
            ? (message as { localKey: string }).localKey
            : null;
        const localId = incoming.localId ?? bodyLocalId;

        // Deduplicate across the two ways one message can arrive twice. `seq` catches a WebSocket
        // push racing an HTTP fetch. `localId` catches the same user message arriving first over
        // the LAN — which carries no server seq, because the server has not seen it yet — and then
        // again as the server's echo of the CLI's own sync. Without the second key the CLI would
        // hand the same message to the agent twice, which reads as the agent answering twice.
        const dedupKeys = [
            typeof seq === 'number' ? String(seq) : null,
            localId ? `local:${localId}` : null,
        ].filter((key): key is string => key !== null);
        if (dedupKeys.some((key) => this.routedMessageIds.has(key))) {
            return;
        }
        for (const key of dedupKeys) {
            this.routedMessageIds.add(key);
        }
        if (this.routedMessageIds.size > 1000) {
            this.routedMessageIds.clear();
        }

        // Logged here rather than at the call sites on purpose: the dedup above runs after
        // them, so a message that arrives on the socket fast path and is later re-fetched over
        // HTTP would otherwise be logged twice.
        if (incoming.ct) {
            const identity = localId ? this.logIdentityByLocalId.get(localId) : undefined;
            const entry: SessionLogEntry = {
                id: incoming.id ?? localId ?? String(seq ?? ''),
                localId: localId ?? null,
                dir: 'in',
                at: Date.now(),
                c: incoming.ct,
                ...(identity ?? {}),
                ...(identity?.subagent !== undefined ? this.subagents.logMetadata(identity.subagent) ?? {} : {}),
            };
            const anchor = appendSessionLog(this.sid, this.site, entry);
            this.noteLogHead(anchor);
            // The entry itself, not just the hint. A reader whose cursor is already at the head
            // because it applied the agent's out entries skips the `log-grew` hint as covered —
            // and with it the user message that shares the log but not the pushed stream. That is
            // why a message sent from one App was visible only on that App: its own optimistic
            // copy, while every other reader never fetched the `in` entry. Pushing it here makes
            // the user message arrive like any other entry, and `localId` dedup absorbs the copy
            // the sender already holds.
            forwardSessionEventToDaemon({ t: 'log-entry', id: this.sessionId, entry, anchor });
            this.announceLogGrowth();
        }

        const triggerInboxMessageId = this.ingestA2AInboxFromTrigger(message);
        // When an A2A trigger was ingested into the local inbox, it is an
        // internal CLI notification — not a user text message for Claude.
        // Skip user message routing so the inbox turn controller picks it up
        // via its own peekInbox / scheduleA2ATurnIfNeeded cycle instead of
        // injecting it mid-turn as a stray user turn.
        if (triggerInboxMessageId) {
            return;
        }

        const userResult = UserMessageSchema.safeParse(message);
        if (userResult.success) {
            logger.debug('[API] User message from app received, routing to CLI');
            const routed = this.withA2AInboxMessageMeta(userResult.data, triggerInboxMessageId);
            if (this.pendingMessageCallback) {
                this.pendingMessageCallback(routed);
            } else {
                this.pendingMessages.push(routed);
            }
            return;
        }
        // Relaxed fallback: if it looks like a user text message (e.g. app sends content.type !== 'text'), normalize and route
        const relaxed = this.normalizeToUserMessage(message);
        if (relaxed) {
            logger.debug(`[API] User message from ${relaxed.meta?.origin === 'a2a' ? 'A2A compat' : 'relaxed'} parse, routing to CLI`);
            const routed = this.withA2AInboxMessageMeta(relaxed, triggerInboxMessageId);
            if (this.pendingMessageCallback) {
                this.pendingMessageCallback(routed);
            } else {
                this.pendingMessages.push(routed);
            }
            return;
        }
        // Message from app didn't match UserMessageSchema - CLI won't show reply flow; log for debugging
        logger.debug('[API] Incoming message not parsed as user message (no reply will be triggered)', {
            parseError: userResult.error?.message,
            receivedKeys: message && typeof message === 'object' ? Object.keys(message as object) : [],
            contentType: message && typeof message === 'object' && (message as any).content ? (message as any).content?.type : undefined,
        });
        this.emit('message', message);
    }

    /** Normalize app payload to UserMessage when strict schema fails (e.g. content.type is 'input', parts[] payload, or missing). */
    private normalizeToUserMessage(raw: unknown): UserMessage | null {
        const a2aSessionMessage = this.normalizeA2ASessionEnvelopeToUserMessage(raw);
        if (a2aSessionMessage) {
            return a2aSessionMessage;
        }

        if (!isRecord(raw) || raw.role !== 'user') return null;

        const localKey = typeof raw.localKey === 'string' ? raw.localKey : undefined;
        const meta = isRecord(raw.meta) ? (raw.meta as UserMessage['meta']) : undefined;

        const content = raw.content;
        const text = typeof content === 'string'
            ? content
            : isRecord(content) && typeof content.text === 'string'
                ? content.text
                : isRecord(content) && content.type === 'content' && Array.isArray(content.blocks)
                    ? content.blocks.filter((b: any) => b?.type === 'text').map((b: any) => b.text).join('\n')
                    : extractA2ATextFromParts(content)
                ?? (isRecord(content) && 'parts' in content ? extractA2ATextFromParts(content.parts) : null)
                ?? extractA2ATextFromParts(raw.parts);

        if (text === null) return null;

        const isA2A = Array.isArray(raw.parts) || Array.isArray(content) || (isRecord(content) && Array.isArray(content.parts));
        return {
            role: 'user',
            content: { type: 'text', text },
            localKey,
            meta: isA2A
                ? { ...(meta ?? {}), origin: 'a2a', a2aTrigger: true }
                : meta,
        };
    }

    private normalizeA2ASessionEnvelopeToUserMessage(raw: unknown): UserMessage | null {
        if (!isRecord(raw) || raw.role !== 'session') return null;

        const meta = isRecord(raw.meta) ? raw.meta : null;
        if (meta?.origin !== 'a2a') return null;

        const content = isRecord(raw.content) ? raw.content : null;
        if (!content || content.role !== 'agent') return null;
        const envelopeId = typeof content.id === 'string' ? content.id : null;
        if (envelopeId && this.routedA2ASessionEnvelopeIds.has(envelopeId)) {
            return null;
        }

        const ev = isRecord(content.ev) ? content.ev : null;
        if (!ev || ev.t !== 'text' || typeof ev.text !== 'string' || ev.text.trim().length === 0) {
            return null;
        }

        if (envelopeId) {
            this.routedA2ASessionEnvelopeIds.add(envelopeId);
            if (this.routedA2ASessionEnvelopeIds.size > 1000) {
                this.routedA2ASessionEnvelopeIds.clear();
                this.routedA2ASessionEnvelopeIds.add(envelopeId);
            }
        }

        this.recordA2AMessage({
            id: envelopeId ?? randomUUID(),
            text: ev.text.trim(),
            createdAt: typeof content.time === 'number' ? content.time : Date.now(),
        });
        return null;
    }

    getAgentState(): AgentState | null {
        if (!this.agentState) {
            return null;
        }
        return {
            ...this.agentState,
            a2aInbox: toServerA2AInboxSnapshot(this.a2aInbox),
        };
    }

    getA2AInbox() {
        return cloneA2AInboxState(this.a2aInbox);
    }

    getServerA2AUnreadCount(): number | undefined {
        return getServerA2AUnreadCount(this.agentState);
    }

    shouldEnqueueA2AInboxTurn(): boolean {
        return shouldScheduleA2AInboxTurn(
            this.a2aInbox,
            getServerA2AUnreadCount(this.agentState),
            { consumedTriggerIds: this.consumedA2ATriggerIds },
        );
    }

    noteA2ATriggersConsumed(ids: string[]): void {
        for (const id of ids) {
            this.rememberConsumedA2ATriggerId(id);
        }
    }

    /** Force-clear local unread when server already reports unreadCount=0 (stuck drain loop). */
    abandonLocalA2AInboxWhenServerDrained(): number {
        if (getServerA2AUnreadCount(this.agentState) !== 0) {
            return 0;
        }
        const unread = listA2AInboxMessages(this.a2aInbox, { unreadOnly: true });
        if (unread.length === 0) {
            return 0;
        }
        this.noteA2ATriggersConsumed(unread.map((message) => message.id));
        this.markA2AMessagesRead(unread.map((message) => message.id));
        logger.debug(
            `[API] Abandoned ${unread.length} local A2A unread message(s) `
            + '(server unreadCount=0, inbox drain gave up)',
        );
        return unread.length;
    }

    /**
     * Drop ghost local unread rows that were already consumed while server unreadCount=0.
     */
    reconcileLocalA2AInboxWithServerAgentState(): number {
        if (getServerA2AUnreadCount(this.agentState) !== 0) {
            return 0;
        }
        const ghosts = listA2AInboxMessages(this.a2aInbox, { unreadOnly: true })
            .filter((message) => this.consumedA2ATriggerIds.has(message.id));
        if (ghosts.length === 0) {
            return 0;
        }
        this.markA2AMessagesRead(ghosts.map((message) => message.id));
        logger.debug(
            `[API] Reconciled ${ghosts.length} ghost local A2A unread message(s) `
            + '(server unreadCount=0, trigger already consumed)',
        );
        return ghosts.length;
    }

    private rememberConsumedA2ATriggerId(id: string): void {
        this.consumedA2ATriggerIds.add(id);
        if (this.consumedA2ATriggerIds.size > 2000) {
            this.consumedA2ATriggerIds.clear();
            this.consumedA2ATriggerIds.add(id);
        }
        this.a2aInbox = {
            ...this.a2aInbox,
            consumedTriggerIds: [...this.consumedA2ATriggerIds],
        };
    }

    private stripServerInboxFromAgentState(): void {
        if (!this.agentState) {
            return;
        }
        this.agentState = {
            ...this.agentState,
            a2aInbox: toServerA2AInboxSnapshot(this.a2aInbox),
        };
    }

    private applyA2AInboxLocally(): void {
        this.a2aInbox = pruneA2AInboxState(this.a2aInbox);
        saveLocalA2AInbox(this.sessionId, this.a2aInbox);
    }

    private scheduleA2AInboxAgentStateSync(options?: { immediate?: boolean }): void {
        this.applyA2AInboxLocally();
        if (options?.immediate) {
            if (this.a2aInboxStateSyncTimer !== null) {
                clearTimeout(this.a2aInboxStateSyncTimer);
                this.a2aInboxStateSyncTimer = null;
            }
            this.flushA2AInboxAgentStateSync();
            return;
        }
        if (this.a2aInboxStateSyncTimer !== null) {
            return;
        }
        this.a2aInboxStateSyncTimer = setTimeout(() => {
            this.a2aInboxStateSyncTimer = null;
            this.flushA2AInboxAgentStateSync();
        }, 400);
    }

    private flushA2AInboxAgentStateSync(): void {
        const snapshot = toServerA2AInboxSnapshot(this.a2aInbox);
        const localCount = this.a2aInbox.messages.length;
        const localUnread = this.a2aInbox.messages.filter((m) => !m.readAt).length;
        logger.debug(
            `[API] Syncing A2A inbox to server: unreadCount=${snapshot.unreadCount} `
            + `(local messages=${localCount}, unread=${localUnread}, ids=${this.a2aInbox.messages.map((m) => `${m.id.slice(-12)}:${m.readAt ? 'R' : 'U'}`).join(',')})`,
        );
        this.updateAgentState((currentState) => ({
            ...currentState,
            a2aInbox: snapshot,
        }));
    }

    recordA2AMessage(message: A2AInboxMessage): void {
        this.a2aInbox = upsertA2AInboxMessage(this.a2aInbox, message);
        this.scheduleA2AInboxAgentStateSync();
        // Notify listeners so inbox turns can be scheduled even when the session
        // is idle (i.e. the launcher while-loop is blocked in nextMessage()).
        this.emit('a2aMessageReceived');
    }

    markA2AMessageRead(id: string): void {
        this.rememberConsumedA2ATriggerId(id);
        this.a2aInbox = markA2AInboxMessageRead(this.a2aInbox, id);
        this.scheduleA2AInboxAgentStateSync({ immediate: true });
    }

    markA2AMessagesRead(ids: string[]): void {
        for (const id of ids) {
            this.rememberConsumedA2ATriggerId(id);
        }
        this.a2aInbox = markA2AInboxMessagesRead(this.a2aInbox, ids);
        this.scheduleA2AInboxAgentStateSync({ immediate: true });
    }

    /** For debugging: whether the real-time socket to the server is connected (vs HTTP fallback polling). */
    isSocketConnected(): boolean {
        return this.socket?.connected === true;
    }

    /** Rolling WS uptime ratio since session client construction (0–1). */
    getWsUptimeRatio(): number {
        this.accumulateWsUptimeSample();
        const total = this.wsUptimeAccumMs + this.wsDowntimeAccumMs;
        if (total <= 0) {
            return this.socket.connected ? 1 : 0;
        }
        return this.wsUptimeAccumMs / total;
    }

    getOutboundTransportMode(): 'ws' | 'http' {
        return this.outboundMode;
    }

    private accumulateWsUptimeSample() {
        const now = Date.now();
        const delta = now - this.lastWsUptimeMarkMs;
        if (delta <= 0) {
            return;
        }
        if (this.socket.connected) {
            this.wsUptimeAccumMs += delta;
        } else {
            this.wsDowntimeAccumMs += delta;
        }
        this.lastWsUptimeMarkMs = now;
    }

    private markWsConnected() {
        this.accumulateWsUptimeSample();
        this.wsUptimeStartedAt = Date.now();
    }

    private markWsDisconnected() {
        this.accumulateWsUptimeSample();
        this.wsUptimeStartedAt = null;
    }

    /**
     * Destroy the TCP socket behind a connection attempt that has already failed.
     *
     * engine.io closes its transport on error and timeout, but that is `ws.close()` — a FIN, not a
     * teardown. A server that stopped answering never ACKs it, so the socket waits in FIN-WAIT-1
     * holding its local port until the kernel gives up on the retransmits; with an infinite
     * reconnect loop on a long-lived session those accumulate into the ephemeral range (one host
     * had ~22k established plus ~5.5k FIN-WAIT-1 per server address, which then made every new
     * connection — the daemon's own startup request included — fail with EADDRNOTAVAIL).
     * `terminate()` sends an RST and frees the port immediately. It is a no-op when the socket is
     * already gone or the implementation has no terminate (a browser WebSocket).
     */
    private destroyFailedTransport() {
        const transport = (this.socket as unknown as {
            io?: { engine?: { transport?: { ws?: { terminate?: () => void } } } };
        })?.io?.engine?.transport;
        const ws = transport?.ws;
        if (ws && typeof ws.terminate === 'function') {
            try {
                ws.terminate();
            } catch {
                // Already destroyed, or a socket that never opened. Nothing to do.
            }
        }
    }

    private tryPreferWsOutbound(reason: string) {
        if (Date.now() < this.wsOutboundBackoffUntil) {
            logger.debug('[API] outbound: staying on HTTP (WS backoff)', {
                reason,
                backoffMsRemaining: this.wsOutboundBackoffUntil - Date.now(),
                wsUptimeRatio: this.getWsUptimeRatio(),
            });
            return;
        }
        this.outboundMode = 'ws';
        this.wsOutboundFailureStreak = 0;
        logger.debug('[API] outbound: WS preferred', {
            reason,
            wsUptimeRatio: this.getWsUptimeRatio(),
        });
    }

    private forceHttpOutbound(reason: string) {
        this.outboundMode = 'http';
        logger.debug('[API] outbound: forced HTTP', { reason, wsUptimeRatio: this.getWsUptimeRatio() });
    }

    private switchToHttpOutboundAfterWsFailure(reason: string, error?: unknown) {
        this.outboundMode = 'http';
        this.wsOutboundFailureStreak += 1;
        const backoffMs = Math.min(
            60_000,
            ApiSessionClient.WS_OUTBOUND_BACKOFF_BASE_MS * Math.pow(2, this.wsOutboundFailureStreak - 1),
        );
        this.wsOutboundBackoffUntil = Date.now() + backoffMs;
        logger.debug('[API] outbound: WS send failed, using HTTP with backoff', {
            reason,
            backoffMs,
            error: error instanceof Error ? error.message : error,
            wsUptimeRatio: this.getWsUptimeRatio(),
        });
    }

    private shouldFlushOutboxViaWs(): boolean {
        return this.outboundMode === 'ws'
            && this.seededRemaining === 0
            && this.socket.connected
            && Date.now() >= this.wsOutboundBackoffUntil;
    }

    private requestReceiveCatchUp(targetSeq: number) {
        this.receiveCatchUpUntilSeq = this.receiveCatchUpUntilSeq === null
            ? targetSeq
            : Math.max(this.receiveCatchUpUntilSeq, targetSeq);
        this.receiveSync.invalidate();
    }

    private startReceiveHealthPoll() {
        if (this.receiveHealthInterval !== null || this.closing) {
            return;
        }
        this.receiveHealthInterval = setInterval(() => {
            if (!this.socket.connected || this.closing) {
                return;
            }
            this.receiveSync.invalidate();
        }, ApiSessionClient.RECEIVE_HEALTH_INTERVAL_MS);
    }

    private stopReceiveHealthPoll() {
        if (this.receiveHealthInterval !== null) {
            clearInterval(this.receiveHealthInterval);
            this.receiveHealthInterval = null;
        }
    }

    private async fetchMessages() {
        if (this.serverCursorPending) {
            return;
        }
        const untilSeq = this.receiveCatchUpUntilSeq;
        const startLastSeq = this.lastSeq;
        let afterSeq = this.lastSeq;
        let pages = 0;
        // Absolute deadline: axios `timeout` only covers socket inactivity and can fail to fire
        // on reused keep-alive connections, leaving the request permanently hung. AbortController
        // enforces a hard wall-clock limit so fetchMessages always completes.
        const abort = new AbortController();
        const abortTimer = setTimeout(() => abort.abort(), 90000);
        logger.debug('[API] fetchMessages start', {
            sessionId: this.sessionId,
            afterSeq,
            untilSeq,
            lastSeq: this.lastSeq,
        });
        try {
            while (true) {
                pages += 1;
                const response = await axios.get<V3GetSessionMessagesResponse>(
                    `${configuration.serverUrl}/v3/sessions/${encodeURIComponent(this.sessionId)}/messages`,
                    {
                        params: {
                            after_seq: afterSeq,
                            limit: 100
                        },
                        headers: this.authHeaders(),
                        timeout: 60000,
                        httpsAgent: serverHttpsAgent,
                        signal: abort.signal,
                    }
                );

                const messages = Array.isArray(response.data.messages) ? response.data.messages : [];
                let maxSeq = afterSeq;

                for (const message of messages) {
                    if (message.seq > maxSeq) {
                        maxSeq = message.seq;
                    }

                    if (message.content?.t !== 'encrypted') {
                        continue;
                    }

                    try {
                        const body = decrypt(this.encryptionKey, this.encryptionVariant, decodeBase64(message.content.c));
                        if (body == null || typeof body !== 'object') {
                            logger.debug('[API] Fetched message decrypted to null or non-object (encryption key mismatch or bad payload)', {
                                sessionId: this.sessionId,
                                seq: message.seq,
                                bodyType: body === null ? 'null' : typeof body,
                            });
                            continue;
                        }
                        this.routeIncomingMessage({
                            body,
                            seq: message.seq,
                            ct: message.content.c,
                            id: message.id,
                            localId: message.localId,
                        });
                    } catch (error) {
                        logger.debug('[API] Failed to decrypt fetched message', {
                            sessionId: this.sessionId,
                            seq: message.seq,
                            error
                        });
                    }
                }

                this.lastSeq = Math.max(this.lastSeq, maxSeq);
                const hasMore = !!response.data.hasMore;
                if (hasMore && maxSeq === afterSeq) {
                    logger.debug('[API] fetchMessages pagination stalled, stopping to avoid infinite loop', {
                        sessionId: this.sessionId,
                        afterSeq
                    });
                    break;
                }
                afterSeq = maxSeq;
                if (untilSeq !== null && maxSeq >= untilSeq) {
                    this.receiveCatchUpUntilSeq = null;
                    break;
                }
                if (!hasMore) {
                    break;
                }
            }
        } catch (error) {
            logger.debug('[API] fetchMessages failed', {
                sessionId: this.sessionId,
                afterSeq,
                untilSeq,
                pages,
                error: error instanceof Error ? error.message : error,
            });
            throw error;
        } finally {
            clearTimeout(abortTimer);
            const catchUpTarget = untilSeq;
            if (catchUpTarget !== null && this.lastSeq < catchUpTarget) {
                logger.debug('[API] fetchMessages stopped before catch-up target (will retry on next sync)', {
                    sessionId: this.sessionId,
                    lastSeq: this.lastSeq,
                    untilSeq: catchUpTarget,
                });
            }
            logger.debug('[API] fetchMessages done', {
                sessionId: this.sessionId,
                pages,
                startLastSeq,
                endLastSeq: this.lastSeq,
                untilSeq: this.receiveCatchUpUntilSeq,
            });
        }
    }

    private static readonly MAX_BATCH_SIZE = 80;
    // 404 is included: /v3/sessions/{id}/messages can transiently 404 during server deploys/routing issues
    private static readonly FLUSH_RETRY_STATUSES = [404, 502, 503, 504];
    private static readonly FLUSH_RETRY_MAX = 3;
    private static readonly FLUSH_RETRY_BASE_MS = 1000;
    private static readonly WS_OUTBOUND_BACKOFF_BASE_MS = 2000;

    /**
     * Drain outbox head-of-line: one transport per chunk, never WS+HTTP in parallel.
     * WS success skips HTTP for that chunk; WS failure continues with HTTP on the current queue head only.
     */
    private async flushOutbox() {
        if (this.pendingOutbox.length === 0) {
            return;
        }

        const total = this.pendingOutbox.length;

        while (this.pendingOutbox.length > 0) {
            const chunk = this.pendingOutbox.slice(0, ApiSessionClient.MAX_BATCH_SIZE);
            if (this.shouldFlushOutboxViaWs()) {
                try {
                    await this.flushOutboxViaWs(chunk);
                    continue;
                } catch (error) {
                    this.switchToHttpOutboundAfterWsFailure('ws_flush_failed', error);
                    if (this.pendingOutbox.length === 0) {
                        continue;
                    }
                }
            }
            const httpChunk = this.pendingOutbox.slice(0, ApiSessionClient.MAX_BATCH_SIZE);
            if (httpChunk.length === 0) {
                continue;
            }
            await this.flushOutboxViaHttp(httpChunk);
        }

        if (total > ApiSessionClient.MAX_BATCH_SIZE) {
            logger.debug(`[API] flushOutbox chunked: ${total} messages in ${Math.ceil(total / ApiSessionClient.MAX_BATCH_SIZE)} batches`);
        }
    }

    private async flushOutboxViaWs(chunk: Array<{ content: string; localId: string }>) {
        let sent = 0;
        try {
            for (const message of chunk) {
                if (!this.socket.connected) {
                    throw new Error('ws_disconnected_mid_flush');
                }
                this.socket.emit('message', {
                    sid: this.sessionId,
                    message: message.content,
                    localId: message.localId,
                });
                sent += 1;
            }
        } finally {
            if (sent > 0) {
                this.pendingOutbox.splice(0, sent);
                this.persistOutboxNow();
                logger.debug(`[API] flushOutbox via WS (optimistic): sent ${sent} message(s) to server (replies visible in app)`);
                // WS send has no seq ack — pull receive cursor forward via HTTP (health poll is backup).
                this.receiveSync.invalidate();
            }
        }
        if (sent < chunk.length) {
            throw new Error('ws_disconnected_mid_flush');
        }
    }

    private async flushOutboxViaHttp(chunk: Array<{ content: string; localId: string }>) {
        let flushed = 0;
        const total = this.pendingOutbox.length;
        for (let attempt = 0; attempt <= ApiSessionClient.FLUSH_RETRY_MAX; attempt++) {
            try {
                if (attempt > 0) {
                    const delayMs = ApiSessionClient.FLUSH_RETRY_BASE_MS * Math.pow(2, attempt - 1);
                    logger.debug(`[API] flushOutbox HTTP retry ${attempt}/${ApiSessionClient.FLUSH_RETRY_MAX} after ${delayMs}ms`);
                    await new Promise((r) => setTimeout(r, delayMs));
                }
                const response = await axios.post<V3PostSessionMessagesResponse>(
                    `${configuration.serverUrl}/v3/sessions/${encodeURIComponent(this.sessionId)}/messages`,
                    {
                        messages: chunk
                    },
                    {
                        headers: this.authHeaders(),
                        timeout: 120000, // 2 min so slow server or large cursor reply can complete; timeout is retried
                        httpsAgent: serverHttpsAgent,
                    }
                );

                this.pendingOutbox.splice(0, chunk.length);
                this.seededRemaining = Math.max(0, this.seededRemaining - chunk.length);
                this.persistOutboxNow();
                flushed += chunk.length;

                const messages = Array.isArray(response.data.messages) ? response.data.messages : [];
                const seqs = messages
                    .map((message) => message.seq)
                    .filter((seq): seq is number => typeof seq === 'number');
                const maxSeq = seqs.length > 0 ? Math.max(...seqs) : this.lastSeq;
                const minSeq = seqs.length > 0 ? Math.min(...seqs) : undefined;
                if (!this.serverCursorPending) {
                    if (minSeq !== undefined && minSeq > this.lastSeq + 1) {
                        // Another writer's message took the sequence just after the cursor while
                        // this batch was being allocated. Advancing to the batch's max would skip
                        // that message forever; leave the cursor and read the gap — the batch's
                        // own entries are in that range too and dedupe on localId.
                        logger.debug(
                            `[API] outbox batch starts at seq ${minSeq} but the cursor is ${this.lastSeq}; reading the gap first`,
                        );
                        this.receiveSync.invalidate();
                    } else if (maxSeq > this.lastSeq) {
                        this.lastSeq = maxSeq;
                    }
                }
                logger.debug(`[API] flushOutbox via HTTP: sent ${chunk.length} message(s) to server (replies visible in app)`);
                return;
            } catch (error: unknown) {
                const status = axios.isAxiosError(error) ? error.response?.status : undefined;
                const isTimeout = axios.isAxiosError(error) && error.code === 'ECONNABORTED';
                const isNetworkReset = axios.isAxiosError(error) && error.code === 'ECONNRESET';
                const isRetryableStatus = status !== undefined && ApiSessionClient.FLUSH_RETRY_STATUSES.includes(status);
                const isRetryable = isRetryableStatus || (isTimeout && attempt < ApiSessionClient.FLUSH_RETRY_MAX) || isNetworkReset;
                if (!isRetryable || attempt === ApiSessionClient.FLUSH_RETRY_MAX) {
                    const data = axios.isAxiosError(error) ? error.response?.data : undefined;
                    logger.debug('[API] flushOutbox HTTP failed', { sessionId: this.sessionId, batchLength: chunk.length, flushed, total, status, isTimeout, data, error });
                    logger.warn(`[API] Failed to send ${chunk.length} reply message(s) to server (will retry). Check network and server.`, { status, isTimeout, sessionId: this.sessionId });
                    throw error;
                }
                logger.debug('[API] flushOutbox HTTP retryable error (will retry)', { status, isTimeout, attempt: attempt + 1, maxRetries: ApiSessionClient.FLUSH_RETRY_MAX });
            }
        }
    }

    /**
     * Stamp this client's writer identity onto an outgoing envelope.
     *
     * `sid` / `site` ride inside the envelope, so the AEAD covers them: a relay can
     * neither forge nor alter them, and cannot transplant an envelope into another
     * session without the mismatch becoming detectable. Conditional spreads keep the
     * keys absent (rather than `undefined`) when unset, matching `createEnvelope`.
     */
    private withWriterIdentity(envelope: SessionEnvelope): SessionEnvelope {
        return {
            ...envelope,
            ...(this.sid ? { sid: this.sid } : {}),
            ...(this.site ? { site: this.site } : {}),
        };
    }

    /**
     * Mirror the queue to disk.
     *
     * Synchronous by design: the file may hold MORE entries than memory (extras are
     * resent and deduped by the server) but never fewer, so the enqueue path cannot
     * defer this to a timer. Callers that shrink the queue may call it freely.
     */
    private persistOutboxNow(): void {
        saveOutbox(this.sid, { entries: this.pendingOutbox, nextN: this.nextN, site: this.site });
    }

    private enqueueMessage(content: unknown, invalidate: boolean = true, localId?: string) {
        const encrypted = encodeBase64(encrypt(this.encryptionKey, this.encryptionVariant, content));
        const resolvedLocalId = localId ?? randomUUID();
        this.pendingOutbox.push({
            content: encrypted,
            localId: resolvedLocalId
        });
        // The sub-agent id is plaintext metadata for the log only: the reader pages a sub-agent's
        // stream separately, and the daemon cannot filter by a value that exists only inside the
        // ciphertext. Remembered by local id so the server's echo of this message — which carries
        // none of the plaintext — is stamped with the same tag when it is logged below.
        const identity = sessionLogIdentity(content);
        if (identity.subagent !== undefined || identity.taskCall !== undefined) {
            this.logIdentityByLocalId.set(resolvedLocalId, identity);
            if (this.logIdentityByLocalId.size > 2048) {
                const oldest = this.logIdentityByLocalId.keys().next().value;
                if (oldest !== undefined) {
                    this.logIdentityByLocalId.delete(oldest);
                }
            }
        }
        // Built once and handed to both stores, so a LAN reader can never be given an entry that
        // differs from the one on disk — including its timestamp.
        const entry: SessionLogEntry = {
            id: resolvedLocalId,
            localId: resolvedLocalId,
            dir: 'out',
            at: Date.now(),
            c: encrypted,
            ...identity,
            ...(identity.subagent !== undefined ? this.subagents.logMetadata(identity.subagent) ?? {} : {}),
        };
        // Same synchronous block and the same ciphertext string as the outbox push, so the two
        // stores can never disagree about what the bytes were.
        const anchor = appendSessionLog(this.sid, this.site, entry);
        this.noteLogHead(anchor);
        // The entry itself, not only the hint that one exists. `log-grew` tells a LAN reader there
        // is something to read, which still costs it a round trip to find out what — so a session
        // on the LAN would trail one on the server by a fetch for every message, and an agent
        // message would never reach the socket at all. The mirror cannot see this write on its own:
        // it hooks the updates the session *receives*, and the server never echoes a session's own
        // writes back to it.
        //
        // The entry is the same ciphertext the log holds, so a reader that applies it and a reader
        // that reads it from the log converge on identical bytes; `localId` is what they dedupe on.
        // Addressed by the server session id, not the tag the log is filed under: the App demuxes
        // the machine-wide socket on it, exactly as it does for the server channel.
        // The position travels with the entry, so a reader can say "I am up to date" without
        // asking: the daemon's own log is the authority on where it ends, and the reader has just
        // been told.
        forwardSessionEventToDaemon({ t: 'log-entry', id: this.sessionId, entry, anchor });
        this.announceLogGrowth();
        this.persistOutboxNow();
        if (invalidate) {
            this.sendSync.invalidate();
        }
    }

    /**
     * If HAPPY_LAZY_TOOL_CONTENT is set, intercept tool-call-start envelopes for
     * diff-type tools, truncate large string fields, and cache the full args.
     */
    private maybeLazyEncodeEnvelope(envelope: SessionEnvelope): SessionEnvelope {
        if (!LAZY_TOOL_CONTENT_ENABLED) return envelope;
        const ev = envelope.ev as Record<string, unknown>;
        if (ev.t !== 'tool-call-start') return envelope;
        const name = ev.name as string;
        const callId = ev.call as string;
        const args = ev.args as Record<string, unknown>;
        if (!isRecord(args)) return envelope;

        // Known diff tools get their field-shaped preview first; everything else is considered on
        // total size. A Write's whole file and a pasted image are the same problem as a diff's
        // old/new strings, and the same disk-backed fetch answers both.
        let compact: Record<string, unknown> = args;
        let wasTruncated = false;
        if (LAZY_DIFF_TOOL_NAMES.has(name)) {
            const specific = truncateDiffArgs(name, args);
            compact = specific.truncated;
            wasTruncated = specific.wasTruncated;
        }
        const size = serializedSize(args);
        if (size !== null) {
            const generic = compactLargePayload(compact, size);
            if (generic.changed && isRecord(generic.compact)) {
                compact = generic.compact;
                wasTruncated = true;
            }
        }
        if (!wasTruncated) return envelope;
        this.persistToolCallContent(callId, args);
        const markedArgs: Record<string, unknown> = { ...compact, _lazy: true };
        return { ...envelope, ev: { ...ev, args: markedArgs } } as SessionEnvelope;
    }

    /**
     * Send message to session
     * @param body - Message body (can be MessageContent or raw content for agent messages)
     */
    /**
     * Names the app prompt that will open the next Claude turn.
     *
     * The mapper creates the turn when the first assistant record arrives, which is after the
     * launcher has handed the prompt to the SDK. Carrying the prompt id across that gap is what
     * lets a queued prompt be attached to the turn it actually opens instead of the one that was
     * running when it was sent.
     */
    noteTurnPrompt(promptId: string | null | undefined): void {
        this.claudeSessionProtocolState.turnPromptId = promptId ?? null;
    }

    /** Marks the running turn as steered, so its turn-end reason is `steering`. */
    noteTurnSteer(): void {
        this.claudeSessionProtocolState.turnWasSteered = true;
    }

    /**
     * Whether a Claude turn is open right now.
     *
     * A prompt handed to the SDK while this is true is injected into the running turn; one
     * handed over while it is false starts a new turn. The launcher uses this instead of its
     * own launch-scoped `modeHash`: that flag stayed set across a result, so a prompt sent just
     * after the turn had ended was still labelled "steered". `pendingTurnOrigin` marks the
     * window where a turn is already under way but its first assistant record has not opened
     * it yet (a background-task wake-up starts exactly this way).
     */
    hasOpenClaudeTurn(): boolean {
        return this.claudeSessionProtocolState.currentTurnId !== null
            || this.claudeSessionProtocolState.pendingTurnOrigin !== undefined;
    }

    sendClaudeSessionMessage(body: RawJSONLines): void | Promise<void> {
        const mapped = mapClaudeLogMessageToSessionEnvelopes(body, this.claudeSessionProtocolState);
        this.claudeSessionProtocolState.currentTurnId = mapped.currentTurnId;
        // Prompt/model facts come from parent Task/Agent blocks and child assistant records;
        // merge them before publishing so the mirror on the first envelope already has them.
        for (const metadata of takeClaudeSubagentMetadata(this.claudeSessionProtocolState)) {
            this.updateSubagentById(metadata.id, {
                ...(metadata.prompt !== undefined ? { prompt: metadata.prompt } : {}),
                ...(metadata.startModel !== undefined ? { startModel: metadata.startModel } : {}),
                ...(metadata.model !== undefined ? { model: metadata.model } : {}),
            });
        }
        for (const envelope of mapped.envelopes) {
            this.sendSessionProtocolMessage(envelope);
            // Mirror the latest /goal status into agentState so a client can query
            // existence + status without replaying the event stream.
            if (envelope.ev.t === 'goal-status') {
                const ev = envelope.ev;
                const status: 'pending' | 'met' | 'failed' =
                    ev.iterations !== undefined ? (ev.met ? 'met' : 'failed') : 'pending';
                this.updateAgentState((s) => ({
                    ...s,
                    activeGoal: {
                        condition: ev.condition,
                        status,
                        reason: ev.reason,
                        iterations: ev.iterations,
                        updatedAt: Date.now(),
                    },
                }));
            }
        }
        // Track usage from assistant messages
        if (body.type === 'assistant' && body.message?.usage) {
            try {
                this.sendUsageData(body.message.usage, body.message.model);
            } catch (error) {
                logger.debug('[SOCKET] Failed to send usage data:', error);
            }
        }

        // Update metadata with summary if this is a summary message (await so change_title can report failure)
        if (body.type === 'summary' && 'summary' in body && 'leafUuid' in body) {
            return this.updateMetadata((metadata) => ({
                ...metadata,
                summary: {
                    text: body.summary,
                    updatedAt: Date.now()
                }
            }));
        }
    }

    closeClaudeSessionTurn(status: SessionTurnEndStatus = 'completed', extras?: Record<string, unknown>) {
        const mapped = closeClaudeTurnWithStatus(this.claudeSessionProtocolState, status, extras);
        this.claudeSessionProtocolState.currentTurnId = mapped.currentTurnId;
        for (const envelope of mapped.envelopes) {
            // Use the lifecycle path for turn-end so the App stops the thinking timer
            // (same shape Cursor uses; otherwise the timer can stick on after a long turn).
            const isTurnEnd = (envelope.ev as { t?: string }).t === 'turn-end';
            if (isTurnEnd) {
                this.sendSessionLifecycleEnvelope(envelope);
            } else {
                this.sendSessionProtocolMessage(envelope);
            }
        }
    }

    /**
     * Enqueue a legacy `role:'agent'` record, which carries no envelope to stamp.
     *
     * The counter is issued on the line above the write, as in the session-protocol path: a
     * value handed out without a matching durable write would be a permanent gap. Without
     * this these records reach the log with no writer identity at all, which reads as missing
     * messages to a reader doing gap detection over `n`.
     */
    private enqueueAgentRecord(record: SessionRecord): void {
        this.enqueueMessage(stampAgentRecord(record, { sid: this.sid, site: this.site, n: this.nextN++ }));
    }

    sendCodexMessage(body: any) {
        this.enqueueAgentRecord(buildCodexPayload(body));
    }

    /** Same shape as codex but type: 'cursor' so the app normalizes thinking as thinking (no dependency on session.metadata.flavor). */
    sendCursorMessage(body: Parameters<ApiSessionClient['sendCodexMessage']>[0]) {
        this.enqueueAgentRecord(buildCursorPayload(body));
    }

    /**
     * Send message in legacy Claude "output" format (role: 'agent', content.type: 'output', data: body).
     * Used for old App compatibility; dual-send alongside session protocol when needed.
     */
    sendOutputFormatMessage(data: OutputFormatData) {
        this.enqueueAgentRecord(buildOutputFormatPayload(data));
    }

    private enqueueSessionProtocolEnvelope(envelope: SessionEnvelope, invalidate: boolean = true, extraMeta?: Record<string, unknown>) {
        // Issue the counter on the line above the enqueue: an `n` handed out without a
        // matching durable write would be a permanent gap, so the two stay adjacent. Do not
        // move this into withWriterIdentity -- that runs further from the write, and any
        // early return between the two would burn a value.
        const withN: SessionEnvelope = { ...envelope, n: this.nextN++ };
        // Use envelope.id as localId so server dedupes by localId; same envelope sent multiple times becomes one row.
        this.enqueueMessage(buildSessionProtocolPayload(withN, extraMeta), invalidate, withN.id);
    }

    /** Count of envelopes sent this process (for trace log); resets only by process restart. */
    private _envelopeSendCount = 0;

    /** Suppress the next N non-sidechain user text envelopes produced by the mapper.
     *  Call before injecting an internal CLI prompt (e.g. inbox turn notification) so it
     *  does not appear as a user bubble in the App. */
    suppressNextMapperUserText(count = 1): void {
        suppressNextUserText(this.claudeSessionProtocolState, count);
    }

    /** Tool call id → name, from the start envelope that named it to the end that returned. */
    private pendingToolNames = new Map<string, string>();
    /** The session's working tree, once a tool has made it worth asking about. */
    private worktreeStatus: WorktreeStatusWatcher | null = null;

    /**
     * Encode a tool result at the same exit point the arguments are encoded at.
     *
     * The result envelope names no tool — it carries only the call id — so the name is remembered
     * from the start envelope that preceded it. Claude's results were the ones missing this: the
     * cursor and ACP loops encode before sending, while the Claude mapper emitted the provider's
     * result whole, command output and all.
     */
    private maybeLazyEncodeToolResult(envelope: SessionEnvelope, toolName: string | undefined): SessionEnvelope {
        if (!LAZY_TOOL_CONTENT_ENABLED) return envelope;
        const ev = envelope.ev as Record<string, unknown>;
        if (ev.t !== 'tool-call-end' || !toolName || !('result' in ev)) return envelope;
        const call = typeof ev.call === 'string' ? ev.call : null;
        if (!call) return envelope;
        const encoded = this.maybeLazyEncodeResult(toolName, call, ev.result);
        return encoded === ev.result ? envelope : { ...envelope, ev: { ...ev, result: encoded } } as SessionEnvelope;
    }

    /**
     * The tool name an envelope carries, and the one place a result's consequences start.
     *
     * A result envelope names no tool, so the name is remembered from the start envelope that
     * preceded it and dropped with the result. Two things read it: the lazy encoder, and the
     * working-tree watcher — a tool that can write is the signal that the tree may have moved.
     */
    private noteToolEnvelope(ev: Record<string, unknown>): string | undefined {
        const call = typeof ev.call === 'string' ? ev.call : null;
        if (ev.t === 'tool-call-start') {
            const name = typeof ev.name === 'string' ? ev.name : null;
            if (call && name) {
                this.pendingToolNames.set(call, name);
            }
            return name ?? undefined;
        }
        if (ev.t === 'tool-call-end') {
            if (!call) return undefined;
            const name = this.pendingToolNames.get(call);
            this.pendingToolNames.delete(call);
            if (changesWorktree(name)) {
                this.worktreeStatusWatcher().start();
            }
            return name;
        }
        return undefined;
    }

    /** The session's own working tree, asked only after something that can write to it. */
    private worktreeStatusWatcher(): WorktreeStatusWatcher {
        if (!this.worktreeStatus) {
            const cwd = this.metadata?.path ?? process.cwd();
            this.worktreeStatus = new WorktreeStatusWatcher({
                read: () => readWorktreeStatus(cwd),
                publish: (status) => { void this.publishWorktreeStatus(status); },
            });
        }
        return this.worktreeStatus;
    }

    private async publishWorktreeStatus(status: WorktreeStatus): Promise<void> {
        try {
            // The App draws its badge from this; it is a normal metadata field, so it travels the
            // same way the rest of the session's state does.
            await this.updateMetadata((metadata) => ({ ...metadata, gitStatus: status }));
        } catch (error) {
            logger.debug('[worktree-status] publish failed', { error });
        }
    }

    sendSessionProtocolMessage(envelope: SessionEnvelope, extraMeta?: Record<string, unknown>) {
        // Apply lazy encoding at the single exit point so all code paths
        // (Claude via sendClaudeSessionMessage, Cursor via direct call, etc.) are covered.
        const toolName = this.noteToolEnvelope(envelope.ev as Record<string, unknown>);
        const finalEnvelope = sessionEnvelopeForWire(
            this.withWriterIdentity(this.maybeLazyEncodeEnvelope(this.maybeLazyEncodeToolResult(envelope, toolName))),
        );
        if (finalEnvelope.role === 'user' && finalEnvelope.ev.t === 'text') {
            const stack = new Error().stack?.split('\n').slice(1, 4).map(s => s.trim()).join(' <- ');
            logger.debug(`[API] USER ENVELOPE: "${(finalEnvelope.ev as any).text?.slice(0,50)}" callstack: ${stack}`);
        }
        if (process.env.HAPPY_CURSOR_TRACE_ENVELOPES === '1') {
            this._envelopeSendCount += 1;
            const ev = finalEnvelope.ev as { t?: string; text?: string; call?: string };
            const textLen = ev.t === 'text' && typeof ev.text === 'string' ? ev.text.length : 0;
            const line = `[envelope #${this._envelopeSendCount}] id=${finalEnvelope.id} role=${finalEnvelope.role} ev.t=${ev.t}${textLen ? ` textLen=${textLen}` : ''}${ev.call ? ` call=${String(ev.call).slice(0, 8)}` : ''}`;
            console.error(line);
            try {
                appendFileSync(process.env.HAPPY_CURSOR_TRACE_LOG ?? '/tmp/cursor-envelope-trace.log', `${line}\n`);
            } catch { /* ignore */ }
        }
        this.recordMainTurnEnd(finalEnvelope);
        // Observe before the log write: the registry's metadata is mirrored beside this entry.
        // Tracking is lazy so a session that never had a sub-agent neither pays for an extra
        // agentState write nor changes the client's constructor behaviour.
        if (finalEnvelope.subagent !== undefined) {
            this.ensureSubagentTracking();
            this.subagents.observeEnvelope(finalEnvelope);
        }
        this.enqueueSessionProtocolEnvelope(finalEnvelope, true, extraMeta);
    }

    /**
     * Publishes the end of the main conversation's latest turn, for readers that label a session
     * by "last active".
     *
     * A turn-end event is the only moment that means the agent stopped working; a message or a
     * record write does not. The timestamp travels in the session's encrypted metadata, so every
     * client and every machine's roster sees the same value without a server schema change.
     * Sub-agent turn-ends are their own streams and must not move the conversation's clock.
     */
    private recordMainTurnEnd(envelope: SessionEnvelope): void {
        if (envelope.ev.t !== 'turn-end' || envelope.subagent !== undefined) {
            return;
        }
        const at = typeof envelope.time === 'number' && Number.isFinite(envelope.time)
            ? envelope.time
            : Date.now();
        void this.updateMetadata((metadata) => ({ ...metadata, lastTurnEndAt: at }));
    }

    /**
     * Send a turn-end (or turn-start) session envelope in the shape the app expects for
     * lifecycle/thinking timer: content.content.type === 'session' and content.content.data.ev.t.
     * Use this only for turn-end/turn-start so the mobile app stops the timer; other session
     * messages keep the normal envelope shape.
     */
    sendSessionLifecycleEnvelope(envelope: SessionEnvelope) {
        envelope = sessionEnvelopeForWire(this.withWriterIdentity(envelope));
        if (process.env.HAPPY_CURSOR_TRACE_ENVELOPES === '1') {
            this._envelopeSendCount += 1;
            const ev = envelope.ev as { t?: string; status?: string };
            const line = `[envelope #${this._envelopeSendCount} lifecycle] id=${envelope.id} ev.t=${ev.t} status=${ev.status ?? ''}`;
            console.error(line);
            try {
                appendFileSync(process.env.HAPPY_CURSOR_TRACE_LOG ?? '/tmp/cursor-envelope-trace.log', `${line}\n`);
            } catch { /* ignore */ }
        }
        this.recordMainTurnEnd(envelope);
        const withN: SessionEnvelope = { ...envelope, n: this.nextN++ };
        this.enqueueMessage(buildLifecyclePayload(withN), true, withN.id);
    }

    /**
     * Send a generic agent message to the session using ACP (Agent Communication Protocol) format.
     * Works for any agent type (Gemini, Codex, Claude, etc.) - CLI normalizes to unified ACP format.
     * 
     * @param provider - The agent provider sending the message (e.g., 'gemini', 'codex', 'claude')
     * @param body - The message payload (type: 'message' | 'reasoning' | 'tool-call' | 'tool-result')
     */
    sendAgentMessage(provider: ACPProvider, body: ACPMessageData) {
        logger.debug(`[SOCKET] Sending ACP message from ${provider}:`, { type: body.type, hasMessage: 'message' in body });

        this.enqueueAgentRecord(buildAgentMessagePayload(provider, body));
    }

    sendSessionEvent(event: SessionEventPayload, id?: string) {
        this.enqueueAgentRecord(buildSessionEventPayload(id ?? randomUUID(), event));
    }

    /**
     * Records a turn transition. Same value in, nothing out — the 2 s fleet's repetition is what
     * this replaces.
     */
    setThinking(thinking: boolean): boolean {
        if (thinking === this.presence.thinking) {
            return false;
        }
        this.presence.thinking = thinking;
        this.presence.thinkingAt = thinking ? Date.now() : 0;
        this.sendPresence();
        return true;
    }

    /** The current state, for a daemon hello or a reconnect snapshot. */
    getPresence(): { thinking: boolean; thinkingAt: number; startedAt: number } {
        return { ...this.presence };
    }

    /**
     * Sends the current state.
     *
     * While the server socket is down the frame is deliberately dropped instead of buffered:
     * socket.io would replay a stale state on reconnect, and the connect handler sends the truth
     * anyway. The daemon's mirror is kept current regardless, since it is a separate transport.
     */
    private sendPresence(): void {
        const payload = {
            sid: this.sessionId,
            time: Date.now(),
            thinking: this.presence.thinking,
            thinkingAt: this.presence.thinkingAt,
            startedAt: this.presence.startedAt,
        };
        if (this.socket.connected) {
            this.socket.emit('session-alive', payload);
        }
        forwardSessionEventToDaemon({ t: 'session-alive', ...payload });
    }

    /**
     * Send session death message
     */
    sendSessionDeath() {
        const at = Date.now();
        this.socket.emit('session-end', { sid: this.sessionId, time: at });
        // The LAN has no server to hear this from; the daemon turns it into an offline activity
        // frame instead of waiting for the child-exit path.
        forwardSessionEventToDaemon({ t: 'session-end', id: this.sessionId, time: at });
    }

    /**
     * Send usage data to the server
     */
    sendUsageData(usage: Usage, model?: string) {
        // Calculate total tokens
        const totalTokens = usage.input_tokens + usage.output_tokens + (usage.cache_creation_input_tokens || 0) + (usage.cache_read_input_tokens || 0);

        const costs = calculateCost(usage, model);

        // Transform Claude usage format to backend expected format
        const usageReport = {
            key: 'claude-session',
            sessionId: this.sessionId,
            tokens: {
                total: totalTokens,
                input: usage.input_tokens,
                output: usage.output_tokens,
                cache_creation: usage.cache_creation_input_tokens || 0,
                cache_read: usage.cache_read_input_tokens || 0
            },
            cost: {
                total: costs.total,
                input: costs.input,
                output: costs.output
            },
            // Real provider-reported model (from the assistant message itself), for
            // debugging/attribution. Best-effort: current server schema doesn't persist
            // this field yet, but the CLI should still report it.
            ...(model ? { model } : {}),
        }
        logger.debugLargeJson('[SOCKET] Sending usage data:', usageReport)
        this.socket.emit('usage-report', usageReport, (ack: { success?: boolean; error?: string }) => {
            if (ack && !ack.success) {
                logger.warn('[SOCKET] usage-report ack error:', ack.error);
            }
        });
    }

    /**
     * Send Cursor IDE quota/usage to the server (monitor-only; key: 'cursor-ide').
     * Payload must have tokens: { total, ... }, cost: { total, ... } (see cursorQuotaFetcher.buildCursorUsageReportPayload).
     */
    sendCursorQuotaReport(payload: { tokens: { total: number; [key: string]: number }; cost: { total: number; [key: string]: number } }) {
        const usageReport = {
            key: 'cursor-ide',
            sessionId: this.sessionId,
            tokens: payload.tokens,
            cost: payload.cost,
        };
        logger.debug('[SOCKET] Sending Cursor quota report');
        this.socket.emit('usage-report', usageReport, (ack: { success?: boolean; error?: string }) => {
            if (ack && ack.success) {
                logger.debug('[SOCKET] Cursor quota report saved by server');
            } else if (ack && !ack.success) {
                logger.warn('[SOCKET] Cursor quota report ack error:', ack.error);
            }
        });
    }

    /**
     * Update session metadata.
     *
     * The session's own view and the daemon mirror move at once; the server write follows in
     * the background and retries until it lands. The server is one channel, not the gate this
     * metadata has to pass: making the call wait for its acknowledgment meant that during an
     * outage it hung or rejected, and every fire-and-forget caller turned the rejection into
     * an unhandled one that killed the session.
     */
    updateMetadata(handler: (metadata: Metadata) => Metadata): Promise<void> {
        const previousView = this.localMetadataView();
        this.pendingMetadataWrites.push(handler);
        const view = this.localMetadataView();
        if (
            view?.expectedStatus !== undefined &&
            view.expectedStatus !== previousView?.expectedStatus &&
            this.requestedMetadata !== null
        ) {
            // The process's initial metadata is replayed on reconnects; keep its expectation in
            // step with a later transition (offline at pause/archive/exit) so a reconnect does
            // not restore the startup expectation over the newer one. Only a write that actually
            // changes the status counts: ordinary metadata updates made while the server's stored
            // record still says offline (for example the git info sync on connect) must not copy
            // that offline status over the process's requested online status.
            this.requestedMetadata = {
                ...this.requestedMetadata,
                expectedStatus: view.expectedStatus,
                ...(view.expectedStatusSince !== undefined
                    ? { expectedStatusSince: view.expectedStatusSince }
                    : {}),
            };
        }
        this.publishLocalMetadata();
        this.syncMetadataInBackground();
        return Promise.resolve();
    }

    /** The last acknowledged metadata with every unacknowledged write replayed on top. */
    private localMetadataView(): Metadata | null {
        let view = this.metadata;
        for (const handler of [...(this.metadataWriteInFlight ?? []), ...this.pendingMetadataWrites]) {
            if (view === null) break;
            view = sanitizeSessionMetadataForApp(handler(view)) as Metadata;
        }
        return view;
    }

    /**
     * Publish this session's own view of its metadata on the LAN channel: mirrored to the
     * daemon, whose readers treat the value as the session's current state, and emitted for
     * in-process readers. Carries the last version the server acknowledged — the numbered
     * update that follows supersedes it, which keeps this a mirror rather than an authority.
     */
    private publishLocalMetadata(): void {
        const view = this.localMetadataView();
        if (!view) return;
        this.mirrorStateToDaemon({
            metadata: {
                version: this.metadataVersion,
                value: encodeBase64(encrypt(this.encryptionKey, this.encryptionVariant, view)),
            },
        });
        this.emit('metadata-updated', view);
    }

    private syncMetadataInBackground(): void {
        if (this.metadataSyncRunning || this.closing) return;
        this.metadataSyncRunning = true;
        void this.flushMetadataWrites().then((drained) => {
            this.metadataSyncRunning = false;
            // A write that arrived while the pass was finishing still needs its turn; a pass
            // that could not send waits for the next connection or write instead of spinning.
            if (drained && this.pendingMetadataWrites.length > 0 && !this.closing) {
                this.syncMetadataInBackground();
            }
        });
    }

    /**
     * Write queued metadata to the server, one batch at a time. A version mismatch means
     * someone else wrote in between — adopt the server's state and replay the batch on top of
     * it, so concurrent edits merge rather than clobber. A batch that cannot be sent stays
     * queued for the next connection or the next write.
     *
     * @returns whether the queue drained (false when a batch was left pending).
     */
    private async flushMetadataWrites(): Promise<boolean> {
        while (this.pendingMetadataWrites.length > 0 && !this.closing) {
            if (!this.socket.connected) {
                await this.waitForSocketReconnect();
                continue;
            }
            const batch = this.pendingMetadataWrites.splice(0);
            this.metadataWriteInFlight = batch;
            let acked = false;
            try {
                await backoff(async () => {
                    if (!this.socket.connected) {
                        await this.waitForSocketReconnect();
                    }
                    let updated = this.metadata!; // Weird state if metadata is null - should never happen but here we are
                    for (const handler of batch) {
                        updated = sanitizeSessionMetadataForApp(handler(updated)) as Metadata;
                    }
                    const answer = await this.socket.emitWithAck('update-metadata', { sid: this.sessionId, expectedVersion: this.metadataVersion, metadata: encodeBase64(encrypt(this.encryptionKey, this.encryptionVariant, updated)) });
                    if (answer.result === 'success') {
                        const decrypted = decrypt(this.encryptionKey, this.encryptionVariant, decodeBase64(answer.metadata));
                        this.metadata = decrypted ? (sanitizeSessionMetadataForApp(decrypted) as Metadata) : decrypted;
                        this.metadataVersion = answer.version;
                        rememberSessionMetadata(this.sid, answer.metadata, answer.version);
                        this.mirrorStateToDaemon({ metadata: { version: answer.version, value: answer.metadata } });
                        acked = true;
                        return;
                    }
                    if (answer.result === 'version-mismatch') {
                        if (answer.version > this.metadataVersion) {
                            this.metadataVersion = answer.version;
                            const decrypted = decrypt(this.encryptionKey, this.encryptionVariant, decodeBase64(answer.metadata));
                            this.metadata = decrypted ? (sanitizeSessionMetadataForApp(decrypted) as Metadata) : decrypted;
                            rememberSessionMetadata(this.sid, answer.metadata, answer.version);
                        }
                        throw new Error('Metadata version mismatch');
                    }
                    throw new Error('Server rejected metadata update');
                });
            } catch (error) {
                logger.debug('[API] Metadata write did not reach the server; keeping it pending', error);
            } finally {
                this.metadataWriteInFlight = null;
                if (!acked) {
                    this.pendingMetadataWrites.unshift(...batch);
                }
            }
            if (!acked) {
                return false;
            }
            this.emit('metadata-updated', this.localMetadataView() ?? this.metadata);
        }
        return true;
    }

    /** Resolves on the next socket connect, or at once when already connected or closed. */
    private waitForSocketReconnect(): Promise<void> {
        if (this.socket.connected || this.closing) {
            return Promise.resolve();
        }
        return new Promise<void>((resolve) => {
            const done = () => {
                this.socket.off('connect', done);
                resolve();
            };
            this.socket.on('connect', done);
        });
    }

    /**
     * Mirrors this session's own state change onto the daemon's LAN socket, in the server's
     * `update-session` shape. The server never echoes a session's own writes back to it, so the
     * `update` handler's mirror cannot see them — and without this a LAN reader learns nothing
     * about agentState or metadata until the server's slow session list says so.
     */
    /** Tells LAN readers there is something new to read; the entries themselves stay in the log. */
    /**
     * Tells LAN readers that the log grew — at most once per window, plus one trailing hint.
     *
     * The entry itself is pushed as it is written (`log-entry`), so this is only the safety net for
     * a reader that missed frames; acting on it costs that reader a full round trip. Sending one
     * per append made every written entry cost every reader a fetch, and the fetch found nothing
     * because the entry had already arrived — a session under load was read several times a second
     * for no new bytes. The trailing hint matters more than the leading one: it is what a reader
     * that missed the last frame recovers from, and it would be lost if coalescing only kept the
     * first.
     */
    /** The end of the log, as the last append named it; what a hint reports as the head. */
    private lastLogAnchor: string | null = null;

    private noteLogHead(anchor: string | null): void {
        if (anchor) {
            this.lastLogAnchor = anchor;
        }
    }

    private announceLogGrowth(): void {
        const now = Date.now();
        const since = now - this.lastLogGrewAt;
        if (since >= LOG_GROW_MIN_INTERVAL_MS) {
            this.lastLogGrewAt = now;
            forwardSessionEventToDaemon({ t: 'log-grew', id: this.sessionId, head: this.lastLogAnchor });
            return;
        }
        if (this.logGrewTimer) {
            return;
        }
        this.logGrewTimer = setTimeout(() => {
            this.logGrewTimer = null;
            this.lastLogGrewAt = Date.now();
            forwardSessionEventToDaemon({ t: 'log-grew', id: this.sessionId, head: this.lastLogAnchor });
        }, LOG_GROW_MIN_INTERVAL_MS - since);
        this.logGrewTimer.unref?.();
    }

    /** When the last `log-grew` hint went out, and the pending trailing one. */
    private lastLogGrewAt = 0;
    private logGrewTimer: ReturnType<typeof setTimeout> | null = null;

    private mirrorStateToDaemon(change: { metadata?: { version: number; value: string }; agentState?: { version: number; value: string | null } }): void {
        forwardSessionEventToDaemon({ t: 'update-session', id: this.sessionId, ...change });
    }

    /**
     * Update session agent state
     * @param handler - Handler function that returns the updated agent state
     */
    /** Publish or update one canonical sub-agent record (Codex collab calls, external providers). */
    updateSubagent(record: import('./types').SubagentState): void {
        this.ensureSubagentTracking();
        this.subagents.upsert(record);
    }

    /** Merge mapper-derived launch/actual model metadata into one sub-agent by stream id. */
    updateSubagentById(id: string, patch: SubagentPatch): void {
        this.ensureSubagentTracking();
        this.subagents.updateById(id, patch);
    }

    /** Join provider task metadata to a sub-agent stream by the tool call that spawned it. */
    updateSubagentByTaskCall(taskCall: string | undefined, patch: SubagentPatch, options?: { onlyIfActive?: boolean }): void {
        this.ensureSubagentTracking();
        const before = new Map(
            this.subagents.listByTaskCall(taskCall).map((record) => [record.id, record.status] as const),
        );
        this.subagents.updateByTaskCall(taskCall, patch, options);
        if (!isTerminalSubagentStatus(patch.status)) return;
        // The canonical status moved, but the mirrored log entries still carry the last status
        // written while the child was running. A completed background sub-agent has no tool
        // result to emit its stop envelope, so the daemon's stream listing would keep reading
        // `running` after the process is gone. Emit the stop marker now: it is not rendered as
        // chat content, and it writes the terminal metadata beside the ciphertext.
        for (const record of this.subagents.listByTaskCall(taskCall)) {
            const prior = before.get(record.id);
            if (prior === undefined || isTerminalSubagentStatus(prior) || !isTerminalSubagentStatus(record.status)) {
                continue;
            }
            this.sendSessionProtocolMessage(createEnvelope('agent', { t: 'stop' }, {
                subagent: record.id,
                ...(record.taskCall !== undefined ? { taskCall: record.taskCall } : {}),
            }));
        }
    }

    /** Drop every record; a new conversation or a new process has no sub-agents yet. */
    clearSubagents(): void {
        this.ensureSubagentTracking();
        this.subagents.clear();
    }

    private ensureSubagentTracking(): void {
        if (this.subagentTracking) return;
        this.subagentTracking = true;
        // A restarted process inherits the previous process's settled sub-agents in agentState.
        // Seed the registry before attaching its listener so the first publish keeps that history
        // instead of replacing it with an empty list.
        this.subagents.hydrate(this.agentState?.subagents);
        hydrateClaudeSubagentState(this.claudeSessionProtocolState, this.agentState?.subagents);
        this.subagents.setListener((subagents) => {
            this.updateAgentState((state) => ({ ...state, subagents }));
        });
    }

    updateAgentState(handler: (metadata: AgentState) => AgentState) {
        logger.debugLargeJson('Updating agent state', this.agentState);
        this.agentStateLock.inLock(async () => {
            await backoff(async () => {
                let updated = handler(this.agentState || {});
                const encryptedState = updated
                    ? encodeBase64(encrypt(this.encryptionKey, this.encryptionVariant, updated))
                    : null;
                // The machine owns this session and its readers need the new state now, not after
                // the server confirms a version. Mirroring the intended state immediately is what
                // lets a LAN/relay reader learn `lanSocket` while the server is slow or
                // unreachable; the authoritative version below replaces this one when it answers.
                this.mirrorStateToDaemon({ agentState: { version: this.agentStateVersion + 1, value: encryptedState } });
                const answer = await this.socket.emitWithAck('update-state', { sid: this.sessionId, expectedVersion: this.agentStateVersion, agentState: encryptedState });
                if (answer.result === 'success') {
                    this.agentState = answer.agentState ? decrypt(this.encryptionKey, this.encryptionVariant, decodeBase64(answer.agentState)) : null;
                    this.agentStateVersion = answer.version;
                    hydrateClaudeSubagentState(this.claudeSessionProtocolState, this.agentState?.subagents);
                    this.stripServerInboxFromAgentState();
                    this.mirrorStateToDaemon({ agentState: { version: answer.version, value: answer.agentState } });
                    logger.debug('Agent state updated', this.agentState);
                } else if (answer.result === 'version-mismatch') {
                    if (answer.version > this.agentStateVersion) {
                        this.agentStateVersion = answer.version;
                        this.agentState = answer.agentState ? decrypt(this.encryptionKey, this.encryptionVariant, decodeBase64(answer.agentState)) : null;
                        hydrateClaudeSubagentState(this.claudeSessionProtocolState, this.agentState?.subagents);
                        this.stripServerInboxFromAgentState();
                    }
                    throw new Error('Agent state version mismatch');
                } else if (answer.result === 'error') {
                    // console.error('Agent state update error', answer);
                    // Hard error - ignore
                }
            });
        });
    }

    /**
     * Wait for socket buffer to flush
     */
    async flush(): Promise<void> {
        await Promise.race([
            this.sendSync.invalidateAndAwait(),
            delay(10000)
        ]);
        if (!this.socket.connected) {
            return;
        }
        await new Promise<void>((resolve) => {
            this.socket.emit('ping', () => {
                resolve();
            });
            setTimeout(() => {
                resolve();
            }, 10000);
        });
        // After flushing outbox, kick off one receive-sync so lastSeq is current before
        // we go idle. This way the next user message's socket event will always hit the
        // fast path (seq === lastSeq + 1) instead of falling back to an HTTP catch-up
        // that could batch it with a second message sent in frustration.
        this.receiveSync.invalidate();
    }

    private startFallbackPoll() {
        if (this.fallbackPollInterval !== null) return;
        const intervalMs = 8000;
        logger.debug(`[API] Socket disconnected, starting fallback HTTP poll every ${intervalMs}ms`);
        this.receiveSync.invalidate();
        this.fallbackPollInterval = setInterval(() => {
            if (this.socket.connected) {
                this.stopFallbackPoll();
                return;
            }
            this.receiveSync.invalidate();
        }, intervalMs);
    }

    private stopFallbackPoll() {
        if (this.fallbackPollInterval !== null) {
            clearInterval(this.fallbackPollInterval);
            this.fallbackPollInterval = null;
            logger.debug('[API] Stopped fallback HTTP poll');
        }
    }

    async close() {
        this.worktreeStatus?.stop();
        this.worktreeStatus = null;
        logger.debug('[API] socket.close() called');
        this.closing = true;
        if (this.a2aInboxStateSyncTimer !== null) {
            clearTimeout(this.a2aInboxStateSyncTimer);
            this.a2aInboxStateSyncTimer = null;
        }
        this.applyA2AInboxLocally();
        this.flushA2AInboxAgentStateSync();
        this.stopFallbackPoll();
        this.stopReceiveHealthPoll();
        if (this.presenceHeartbeat) {
            clearInterval(this.presenceHeartbeat);
            this.presenceHeartbeat = null;
        }
        this.sendSync.stop();
        this.receiveSync.stop();
        this.socket.close();
        // The session writer-state file is deliberately NOT deleted here. It holds the
        // envelope counter as well as any undelivered entries, and a resumed tag must
        // continue the count rather than reissue values a reader sorts on. Age-based
        // pruning in the constructor bounds accumulation.
    }
}
