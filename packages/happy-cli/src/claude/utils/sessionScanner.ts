import { InvalidateSync } from "@/utils/sync";
import { RawJSONLines, RawJSONLinesSchema } from "../types";
import { join } from "node:path";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import { logger } from "@/ui/logger";
import { startFileWatcher } from "@/modules/watcher/startFileWatcher";
import { getProjectPath } from "./path";

/**
 * Known internal Claude Code event types that should be silently skipped.
 * These are written to session JSONL files by Claude Code but are not
 * actual conversation messages - they're internal state/tracking events.
 */
const INTERNAL_CLAUDE_EVENT_TYPES = new Set([
    'file-history-snapshot',
    'change',
    'queue-operation',
]);

/**
 * Where scanning has reached in one session file.
 *
 * `offset` is the byte position of the first line not consumed yet (an unterminated last line
 * is re-read on the next pass instead of being parsed half-written). `ino` and `validCount`
 * let a replaced or truncated file start over, and feed the summary log.
 */
interface SessionFileCursor {
    offset: number;
    ino: number;
    validCount: number;
}

export async function createSessionScanner(opts: {
    sessionId: string | null,
    workingDirectory: string
    onMessage: (message: RawJSONLines) => void
}) {

    // Resolve project directory
    const projectDir = getProjectPath(opts.workingDirectory);

    // Finished, pending finishing and current session
    let finishedSessions = new Set<string>();
    let pendingSessions = new Set<string>();
    let currentSessionId: string | null = null;
    let watchers = new Map<string, (() => void)>();
    let processedMessageKeys = new Set<string>();
    let cursors = new Map<string, SessionFileCursor>();

    const cursorFor = (sessionId: string): SessionFileCursor => {
        let cursor = cursors.get(sessionId);
        if (!cursor) {
            cursor = { offset: 0, ino: 0, validCount: 0 };
            cursors.set(sessionId, cursor);
        }
        return cursor;
    };

    // Mark existing messages as processed and start watching the initial session
    if (opts.sessionId) {
        let count = 0;
        for await (let message of readNewMessages(sessionFilePath(projectDir, opts.sessionId), cursorFor(opts.sessionId))) {
            processedMessageKeys.add(messageKey(message));
            count++;
        }
        logger.debug(`[SESSION_SCANNER] Marking ${count} existing messages as processed from session ${opts.sessionId}`);
        // IMPORTANT: Also start watching the initial session file because Claude Code
        // may continue writing to it even after creating a new session with --resume
        // (agent tasks and other updates can still write to the original session file)
        currentSessionId = opts.sessionId;
    }

    // Main sync function
    const sync = new InvalidateSync(async () => {
        // logger.debug(`[SESSION_SCANNER] Syncing...`);

        // Collect session ids - include ALL sessions that have watchers
        // This ensures we continue processing sessions that Claude Code may still write to
        let sessions: string[] = [];
        for (let p of pendingSessions) {
            sessions.push(p);
        }
        if (currentSessionId && !pendingSessions.has(currentSessionId)) {
            sessions.push(currentSessionId);
        }
        // Also process sessions that have active watchers (they may still receive updates)
        for (let [sessionId] of watchers) {
            if (!sessions.includes(sessionId)) {
                sessions.push(sessionId);
            }
        }

        // Process sessions: each read only consumes bytes appended since the previous pass.
        for (let session of sessions) {
            const cursor = cursorFor(session);
            let skipped = 0;
            let sent = 0;
            for await (let file of readNewMessages(sessionFilePath(projectDir, session), cursor)) {
                let key = messageKey(file);
                if (processedMessageKeys.has(key)) {
                    skipped++;
                    continue;
                }
                processedMessageKeys.add(key);
                logger.debug(`[SESSION_SCANNER] Sending new message: type=${file.type}, uuid=${file.type === 'summary' ? file.leafUuid : file.uuid}`);
                opts.onMessage(file);
                sent++;
            }
            // Only when something actually moved. This runs on a timer against every known
            // session, so reporting the unchanged case writes a line every few seconds for as
            // long as the process lives -- which is what the scraper used to drown its own log
            // in, burying the lines that matter.
            if (sent > 0) {
                logger.debug(`[SESSION_SCANNER] Session ${session}: found=${cursor.validCount}, skipped=${skipped}, sent=${sent}`);
            }
        }

        // Move pending sessions to finished sessions (but keep processing them via watchers)
        for (let p of sessions) {
            if (pendingSessions.has(p)) {
                pendingSessions.delete(p);
                finishedSessions.add(p);
            }
        }

        // Update watchers for all sessions
        for (let p of sessions) {
            if (!watchers.has(p)) {
                logger.debug(`[SESSION_SCANNER] Starting watcher for session: ${p}`);
                watchers.set(p, startFileWatcher(join(projectDir, `${p}.jsonl`), () => { sync.invalidate(); }));
            }
        }
    });
    await sync.invalidateAndAwait();

    // Periodic sync
    const intervalId = setInterval(() => { sync.invalidate(); }, 3000);

    // Public interface
    return {
        cleanup: async () => {
            clearInterval(intervalId);
            for (let w of watchers.values()) {
                w();
            }
            watchers.clear();
            await sync.invalidateAndAwait();
            sync.stop();
        },
        onNewSession: (sessionId: string) => {
            if (currentSessionId === sessionId) {
                logger.debug(`[SESSION_SCANNER] New session: ${sessionId} is the same as the current session, skipping`);
                return;
            }
            if (finishedSessions.has(sessionId)) {
                logger.debug(`[SESSION_SCANNER] New session: ${sessionId} is already finished, skipping`);
                return;
            }
            if (pendingSessions.has(sessionId)) {
                logger.debug(`[SESSION_SCANNER] New session: ${sessionId} is already pending, skipping`);
                return;
            }
            if (currentSessionId) {
                pendingSessions.add(currentSessionId);
            }
            logger.debug(`[SESSION_SCANNER] New session: ${sessionId}`)
            currentSessionId = sessionId;
            sync.invalidate();
        },
    };
}

export type SessionScanner = ReturnType<typeof createSessionScanner>;

//
// Helpers
//

function sessionFilePath(projectDir: string, sessionId: string): string {
    return join(projectDir, `${sessionId}.jsonl`);
}

function messageKey(message: RawJSONLines): string {
    if (message.type === 'user') {
        return message.uuid;
    } else if (message.type === 'assistant') {
        return message.uuid;
    } else if (message.type === 'summary') {
        return 'summary: ' + message.leafUuid + ': ' + message.summary;
    } else if (message.type === 'system') {
        return message.uuid;
    } else if (message.type === 'attachment') {
        return message.uuid;
    } else {
        throw Error() // Impossible
    }
}

function parseSessionLine(line: string): RawJSONLines | null {
    if (line.trim() === '') {
        return null;
    }
    try {
        let message = JSON.parse(line);

        // Silently skip known internal Claude Code events
        // These are state/tracking events, not conversation messages
        if (message.type && INTERNAL_CLAUDE_EVENT_TYPES.has(message.type)) {
            return null;
        }

        let parsed = RawJSONLinesSchema.safeParse(message);
        if (!parsed.success) {
            // Unknown message types are silently skipped
            // They will be tracked by processedMessageKeys to avoid reprocessing
            return null;
        }
        return parsed.data;
    } catch (e) {
        logger.debug(`[SESSION_SCANNER] Error processing message: ${e}`);
        return null;
    }
}

/**
 * Streams the session file's messages appended since the cursor's last position.
 *
 * Reading the whole file on every pass was quadratic in practice: a long session's transcript
 * reached hundreds of megabytes and was re-parsed every three seconds. Now only new bytes are
 * read; an incomplete trailing line waits for its newline, and a truncated or replaced file
 * (different inode or smaller size) starts over -- previously seen messages are then deduped
 * by `processedMessageKeys`, not re-delivered.
 */
async function* readNewMessages(filePath: string, cursor: SessionFileCursor): AsyncGenerator<RawJSONLines> {
    let info;
    try {
        info = await stat(filePath);
    } catch {
        cursor.offset = 0;
        cursor.ino = 0;
        cursor.validCount = 0;
        return;
    }

    const ino = info.ino ?? 0;
    const replaced = cursor.ino !== 0 && ino !== 0 && cursor.ino !== ino;
    if (replaced || info.size < cursor.offset) {
        cursor.offset = 0;
        cursor.validCount = 0;
    }
    if (ino !== 0) {
        cursor.ino = ino;
    }
    if (info.size <= cursor.offset) {
        return;
    }

    const start = cursor.offset;
    let totalRead = 0;
    let buffer = '';
    const decoder = new StringDecoder('utf8');
    const stream = createReadStream(filePath, { start });
    try {
        for await (const chunk of stream) {
            const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk as Buffer;
            totalRead += bytes.length;
            buffer += decoder.write(bytes);
            let newline = buffer.indexOf('\n');
            while (newline !== -1) {
                const line = buffer.slice(0, newline);
                buffer = buffer.slice(newline + 1);
                const message = parseSessionLine(line);
                if (message) {
                    cursor.validCount += 1;
                    yield message;
                }
                newline = buffer.indexOf('\n');
            }
        }
        buffer += decoder.end();
    } finally {
        // Complete lines are consumed; the unterminated tail (if any) starts at the new offset
        // and is read again next time.
        cursor.offset = start + totalRead - Buffer.byteLength(buffer, 'utf8');
    }
}
