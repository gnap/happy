/**
 * Message Cache Service
 *
 * High-level orchestration for the session message cache.
 *
 * The cache stores the projected conversation, not the wire format of any one agent. It is
 * therefore independent of the session's flavor: Claude, Codex, Cursor and the other harnesses
 * all produce the same `Message` shape by the time it reaches this module. Gating the cache on
 * `metadata.flavor` was wrong twice over — it excluded Codex entirely, and it skipped Claude on
 * a cold start before the session metadata had been decrypted.
 *
 * Responsibilities:
 *  - Determine whether caching is enabled for a session
 *  - Load cached messages + ReducerState on cold start
 *  - Save updated messages + ReducerState after each fetch cycle
 *  - Clear the cache for a single session (rebuild) or all sessions (logout)
 */

import { getSessionCacheDB } from './sessionCacheDB';
import {
    serializeReducerStateToJson,
    trimReducerState,
    deserializeReducerStateFromJson,
    deserializeReducerStateOrCreate,
    identityOnlyReducerState,
    SERIALIZER_SCHEMA_VERSION,
} from './reducerStateSerializer';
import { clearAllHotWindows, clearHotWindow, loadHotWindow, saveHotWindow } from './hotWindow';
import { clearAllAgentApiCache } from '../agentApi/cache';
import { MAX_CACHED_MESSAGES, MAX_REDUCER_STATE_BYTES } from './limits';
import { ensureReducerMessages, materializeReducerMessages, type ReducerState } from '../reducer/reducer';
import type { Message } from '../typesMessage';
import type { Session } from '../storageTypes';
import { collapseDuplicateMessages, messageIdentityKey } from '../messageIdentity';
import { log } from '@/log';
import { bump } from '../metrics';

// ---------------------------------------------------------------------------
// Guard: only Cursor sessions use the cache
// ---------------------------------------------------------------------------

/**
 * Whether the message cache should be used for this session.
 *
 * It always should, for any session the store has. The cache is a projection of the conversation,
 * not of a particular agent's wire format, and the flavor is a *server*-decrypted field that is
 * absent on a cold start and on sessions known only through the daemon. A gate that insists on it
 * either refuses a conversation whose rows are already on disk or, for Codex, refuses it always.
 * The only session that cannot use the cache is the one that does not exist yet.
 */
export function isCacheEnabled(session: Session | null | undefined, _servedByDaemon = false): boolean {
    return session !== null && session !== undefined;
}

// ---------------------------------------------------------------------------
// Loaded cache result
// ---------------------------------------------------------------------------

/**
 * How many messages one open reads back from the cache.
 *
 * What a screen needs, not a window to keep: the rest of the rows stay where they are, and scrolling
 * back walks them over the channel that owns the log — the daemon's log or the server's seqs — which
 * is where paging belongs. It is parsing JSON on the JS thread that costs here, not the query, so
 * this number is what an open costs; sixty messages is several screens and tens of milliseconds.
 */
const HYDRATE_MESSAGE_LIMIT = 60;

/**
 * Sessions whose rows have already been straightened in this evaluation of the module.
 *
 * The cache older than the projection fix may hold the same message twice — the queued copy and
 * the server's echo — because a page of wire entries was stored before the boundary collapsed
 * them. Left on disk, those rows come back on every open forever, and the user's only escape is
 * "rebuild cache", which is a manual wipe standing in for a correctness property. The repair is
 * a delete, not a wipe: one row survives per message.
 */
const repairedSessions = new Set<string>();

export interface LoadedCache {
    messages: Message[];
    reducerState: ReducerState;
    lastSeq: number;
    /**
     * The raw server position the cache row ended at, including non-display slots. `lastSeq` stays
     * the edge of the rows that survived; hydration uses this one to prove a live push is adjacent
     * across a hidden tail slot.
     */
    rawLastSeq: number;
    oldestSeq: number;
    hasOlderMessages: boolean;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Preload the session cache DB (and expo-sqlite) so the first open of a session
 * doesn't block on native module load. Call once at app startup (e.g. in sync init).
 */
export async function preloadSessionCacheDB(): Promise<void> {
    const start = Date.now();
    try {
        const db = getSessionCacheDB();
        await db.initialize();
        const ms = Date.now() - start;
        log.log(`📦 messageCache: session cache DB preloaded in ${ms}ms`);
    } catch (e) {
        const ms = Date.now() - start;
        log.log(`📦 messageCache: preloadSessionCacheDB failed after ${ms}ms (non-fatal): ${e}`);
    }
}

/**
 * Try to load the cached messages and reducer state for a session.
 * Returns null if the cache is empty, stale, or disabled for this session.
 */
export async function loadMessageCache(session: Session, servedByDaemon = false): Promise<LoadedCache | null> {
    if (!session) {
        console.warn(`📦 messageCache: skip load (no session)`);
        return null;
    }
    if (!isCacheEnabled(session, servedByDaemon)) {
        console.warn(`📦 messageCache: skip load (no session)`);
        return null;
    }

    // The synchronous window first. It is what makes opening a conversation independent of both
    // the database's queue and the JS thread's queue: the messages a screen needs are already in
    // memory-mapped storage, and the return happens before the first await. SQLite below is the
    // fallback for sessions with no hot copy and the archive for everything older.
    const hotStartedAt = Date.now();
    const hot = loadHotWindow(session.id);
    if (!hot) {
        // Says why an open is about to pay the asynchronous path: no window for this session yet
        // (never saved by this build), evicted, or the store is unavailable.
        log.log(`📦 messageCache: hot miss for ${session.id}; falling back to SQLite`);
    }
    if (hot) {
        // The window keeps one copy: the reducer state when it covers the window, and the messages
        // themselves when the state was too large — or was missing some of the window (a merged
        // live slice the cached state never reduced). An explicit message copy is authoritative.
        if (hot.reducerStateJson && !hot.messages) {
            const storedState = deserializeReducerStateFromJson(hot.reducerStateJson);
            const materialized = storedState ? materializeReducerMessages(storedState) : [];
            // The state's projection is the window: a few reducer entries can legitimately have no
            // display form (a streamed chunk folded into another message), so the count can come out
            // slightly lower than the messages that were saved. Only an empty projection means the
            // state is not this window at all — a changed shape, or a write that did not land.
            if (storedState && materialized.length > 0) {
                const messages = collapseDuplicateMessages(materialized);
                const reducerState = trimReducerState(
                    storedState,
                    new Set(messages.map((message) => message.id)),
                );
                ensureReducerMessages(reducerState, messages);
                log.log(
                    `📦 messageCache: hot window ${messages.length} messages for ${session.id}` +
                    ` in ${Date.now() - hotStartedAt}ms (${hot.bytes}b)`
                );
                return {
                    messages,
                    reducerState,
                    lastSeq: hot.lastSeq,
                    rawLastSeq: hot.lastSeq,
                    oldestSeq: hot.oldestSeq,
                    hasOlderMessages: hot.hasOlderMessages,
                };
            }
            log.log(
                `📦 messageCache: hot state for ${session.id} holds ${materialized.length} of ${hot.messageCount}` +
                ' messages; falling back to the copy in the window'
            );
        }
        if (hot.messages) {
            const messages = collapseDuplicateMessages(hot.messages);
            if (messages.length === hot.messageCount) {
                // The messages were written because the state was too large, or because it did not
                // cover every message in the window. What was saved beside them is still the state
                // the next ingest needs to recognise these messages if the channel delivers them
                // again (identity-only when the full state was dropped as oversized).
                const reducerState = trimReducerState(
                    deserializeReducerStateOrCreate(hot.reducerStateJson ?? undefined),
                    new Set(messages.map((message) => message.id)),
                );
                ensureReducerMessages(reducerState, messages);
                log.log(
                    `📦 messageCache: hot messages ${messages.length} for ${session.id}` +
                    ` in ${Date.now() - hotStartedAt}ms (${hot.bytes}b)`
                );
                return {
                    messages,
                    reducerState,
                    lastSeq: hot.lastSeq,
                    rawLastSeq: hot.lastSeq,
                    oldestSeq: hot.oldestSeq,
                    hasOlderMessages: hot.hasOlderMessages,
                };
            }
        }
        log.log(`📦 messageCache: hot window for ${session.id} did not cover its ${hot.messageCount} messages; reading the rows`);
    }

    try {
        const db = getSessionCacheDB();
        // Straighten rows written before the projection collapsed the two wire directions of one
        // message. Idempotent and local: it deletes the redundant row, never the cache. Scheduled
        // *after* the read below, because an open must not wait on housekeeping — on a reload the
        // connection is shared with a context that is gone, and every extra statement costs the
        // busy timeout. The read is clean either way: the projection collapses the window.
        const repair = !repairedSessions.has(session.id);
        if (repair) {
            repairedSessions.add(session.id);
        }
        const tStart = Date.now();
        // Awaited, not raced against a timer. The timer used to return `null` at three seconds,
        // which — on a busy JS thread — fired after the query had already done its work and threw
        // the result away, turning a slow open into an empty one that waited for the network. A
        // local read has no useful deadline; the caller has the hot window for the fast path.
        const cacheRow = await db.getSessionCache(session.id);
        const tRow = Date.now();

        // The messages are what the screen needs; the row is only the metadata that describes the
        // window they were saved with. They are written in that order and can therefore be left
        // behind by a reload, a failed save or an older build. Reading only when the row exists
        // turned that safe ordering into an empty conversation: the rows were on disk, the gate
        // was not. Read both, and let the rows stand on their own.
        //
        // Rows outside the saved coverage interval are a different window. They stay in the
        // database because rows are never deleted, so taking the newest sixty rows regardless of
        // coverage fills short windows with old rows and joins two disjoint ranges across a gap.
        const coverageFloor: CacheOrderCursor | null =
            cacheRow?.coverageOldestCreatedAt !== undefined && cacheRow.coverageOldestCreatedAt > 0
                ? { createdAt: cacheRow.coverageOldestCreatedAt, messageId: cacheRow.coverageOldestMessageId ?? '' }
                : null;
        const coverageCeil: CacheOrderCursor | null =
            cacheRow?.coverageNewestCreatedAt !== undefined && cacheRow.coverageNewestCreatedAt > 0
                ? { createdAt: cacheRow.coverageNewestCreatedAt, messageId: cacheRow.coverageNewestMessageId ?? '' }
                : null;
        let messages: Message[];
        if (coverageFloor && coverageCeil && compareCacheCursors(coverageFloor, coverageCeil) <= 0) {
            messages = await db.getSessionMessagesBefore(
                session.id,
                { createdAt: coverageCeil.createdAt + 1, messageId: '' },
                coverageFloor,
                HYDRATE_MESSAGE_LIMIT + 1,
            );
            messages = messages.filter((message) => {
                const cursor = { createdAt: message.createdAt, messageId: messageIdentityKey(message) };
                return compareCacheCursors(cursor, coverageFloor) >= 0
                    && compareCacheCursors(cursor, coverageCeil) <= 0;
            });
        } else {
            messages = await db.getSessionMessages(session.id, HYDRATE_MESSAGE_LIMIT + 1);
            if (coverageFloor) {
                messages = messages.filter((message) => compareCacheCursors(
                    { createdAt: message.createdAt, messageId: messageIdentityKey(message) },
                    coverageFloor,
                ) >= 0);
            }
        }
        const tMessages = Date.now();
        if (messages.length === 0) {
            log.log(`📦 messageCache: no message rows for ${session.id}${cacheRow ? ' (cache row present)' : ''}`);
            return null;
        }
        if (!cacheRow) {
            log.log(`📦 messageCache: ${messages.length} message rows without a cache row for ${session.id}; hydrating from the rows`);
        }

        // The version belongs to the *reducer state* serializer, not to the message rows, which are
        // stored separately and are already-reduced plain data this build still knows how to read.
        // `deserializeReducerStateOrCreate` below already falls back to a fresh state on a mismatch,
        // so the messages are still worth hydrating. Discarding the row instead — as this used to,
        // deleting it for good measure — blanks the screen and refetches everything, for *every*
        // session at once and on every serializer change: precisely the cold-start jank the cache
        // exists to prevent, inflicted wholesale by a version bump.
        if (cacheRow && cacheRow.schemaVersion !== SERIALIZER_SCHEMA_VERSION) {
            log.log(
                `📦 messageCache: reducer schema v${cacheRow.schemaVersion} != v${SERIALIZER_SCHEMA_VERSION} for ${session.id};` +
                ' keeping the messages, restarting the reducer'
            );
        }
        // The rows were written from a page of wire entries, where one message can be two (the
        // queued copy and the server's echo). Collapse before taking the window, so the window is
        // sixty *messages* rather than sixty rows — and so a duplicate that survived on disk is
        // never what the store is handed.
        const collapsed = collapseDuplicateMessages(messages);
        // The read is cut when it returns more rows than the window; the collapse can bring the
        // count back down without changing that fact.
        const truncated = messages.length > HYDRATE_MESSAGE_LIMIT || collapsed.length > HYDRATE_MESSAGE_LIMIT;
        const hydrating = collapsed.length > HYDRATE_MESSAGE_LIMIT ? collapsed.slice(-HYDRATE_MESSAGE_LIMIT) : collapsed;
        const tDeserialize = Date.now();
        // Trimmed to the window this load hands back: the persisted state was written by a window
        // that may have contained a row the collapse just removed, and a state entry naming a
        // message the store does not hold is a reference nothing can resolve.
        const storedStateJson = cacheRow?.reducerStateJson ?? '{}';
        const reducerState = trimReducerState(
            deserializeReducerStateOrCreate(storedStateJson),
            new Set(hydrating.map((message) => message.id)),
        );
        ensureReducerMessages(reducerState, hydrating);
        // Where the milliseconds of an open actually go. The row read, the message rows and the
        // reducer state are three different sizes — one row, sixty rows, one blob whose size is the
        // session's history — and the totals so far say the messages are not the expensive part.
        log.log(
            `📦 messageCache: kind=${truncated ? 'truncated' : 'whole'} session=${session.id} ` +
            `row=${tRow - tStart}ms messages=${tMessages - tRow}ms(${hydrating.length}) ` +
            `reducerState=${Date.now() - tDeserialize}ms(${storedStateJson.length}b)`
        );

        // Where the window this read hands back actually starts. The row's own `oldestSeq` describes
        // the window that *wrote* it, which reaches further back than this one does — reporting that
        // would tell the store it holds messages it does not, and the paging that follows would skip
        // everything between.
        //
        // Without a row there is no such claim to trust: the rows themselves are the only evidence,
        // so the floor is the oldest message held and the last position is the newest one. A cache
        // left behind by an interrupted save has to be able to answer an open on its own.
        const floors = hydrating.map((message) => message.seq).filter((seq): seq is number => typeof seq === 'number');
        const floorComplete = floors.length === hydrating.length;
        const declaredOldest = cacheRow?.oldestSeq ?? 0;
        const declaredLast = cacheRow?.lastSeq ?? 0;
        // The rows that are actually in this read are the window. The saved row describes the
        // window that *wrote* them, which can reach further back or further forward than the
        // rows that survived; reporting either edge instead of the one held is how the next
        // paging read skips the gap between the two. A daemon-sourced window has no seqs to
        // read, so its declared edges remain the only ones available.
        const oldestSeq = floorComplete ? Math.min(...floors) : declaredOldest;
        const lastSeq = floorComplete ? Math.max(...floors) : declaredLast;
        // A truncated window proves older rows exist. Without a row the window being full is the
        // same evidence, and an oldest seq above 1 says so directly. When neither is true the
        // channel can prove it either way; claiming "no older" here would strand the scrollback.
        const hasOlderMessages = (cacheRow?.hasOlderMessages ?? false)
            || truncated
            || (!cacheRow && hydrating.length >= HYDRATE_MESSAGE_LIMIT)
            || oldestSeq > 1;

        log.log(`📦 messageCache: loaded ${hydrating.length} messages for ${session.id} (lastSeq=${lastSeq}, oldestSeq=${oldestSeq}, hasOlderMessages=${hasOlderMessages}, truncated=${truncated}, row=${cacheRow ? 'yes' : 'no'})`);
        // Seed the synchronous copy from the archive. A window used to become hot only when a
        // save wrote it, and a session whose history does not change never saves — so every open
        // of it paid SQLite. Seeding after a successful hydration is what makes the *next* open
        // the one the hot window exists for. Deferred so this open's bytes are not delayed by
        // serialising the window.
        const hotSeed = {
            reducerStateJson: null,
            messages: hydrating,
            messageCount: hydrating.length,
            lastSeq,
            oldestSeq,
            hasOlderMessages,
        };
        setTimeout(() => {
            try {
                // A save may have written a newer window while this read was in flight; that one
                // is closer to the present than the archive this read came from.
                if (!loadHotWindow(session.id)) {
                    saveHotWindow(session.id, hotSeed);
                }
            } catch {
                // The archive is still there; the next open simply pays it again.
            }
        }, 0);
        if (repair) {
            void db.dedupeSessionMessages(session.id)
                .then((dropped) => {
                    if (dropped > 0) {
                        log.log(`📦 messageCache: repaired ${dropped} duplicate rows for ${session.id}`);
                    }
                })
                .catch((e) => {
                    // Not fatal: the window above is already clean.
                    log.log(`📦 messageCache: duplicate repair failed for ${session.id}: ${e}`);
                });
        }
        return {
            messages: hydrating,
            reducerState,
            lastSeq,
            rawLastSeq: declaredLast > 0 ? declaredLast : lastSeq,
            oldestSeq,
            // A window that does not reach the bottom of what is held has older messages by
            // definition, whatever the row says — the row was written by a window that did reach it.
            hasOlderMessages,
        };
    } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg === 'cache load timeout') {
            log.log(`📦 messageCache: skip load for ${session.id} (DB not ready in time, will fetch from server)`);
        } else {
            log.log(`📦 messageCache: load error for ${session.id}: ${msg}`);
        }
        return null;
    }
}

/**
 * Reads the page immediately older than `before` from the local cache.
 *
 * The cache-first companion to the channel's paging. It is bounded by the coverage edge the save
 * wrote, so rows left behind by an earlier window can never be joined across a hole. Returns null
 * when the cache has nothing contiguous to offer; the caller then uses the source cursor.
 */
export async function loadOlderCachedMessages(
    sessionId: string,
    before: { createdAt: number; messageId: string },
    limit = 100,
): Promise<{ messages: Message[]; hasMore: boolean } | null> {
    try {
        const db = getSessionCacheDB();
        const row = await db.getSessionCache(sessionId);
        if (!row || row.coverageOldestCreatedAt === undefined || row.coverageOldestCreatedAt <= 0) {
            return null;
        }
        const floor = {
            createdAt: row.coverageOldestCreatedAt,
            messageId: row.coverageOldestMessageId ?? '',
        };
        // The cache is only a page source inside its covered interval. If the window on screen
        // starts past the coverage's newest edge, the rows still in the database belong to an
        // older, discarded window with a hole between them and the held one; joining them would
        // hide the missing range and leave the server cursor behind.
        if (row.coverageNewestCreatedAt !== undefined && row.coverageNewestCreatedAt > 0) {
            const ceiling = {
                createdAt: row.coverageNewestCreatedAt,
                messageId: row.coverageNewestMessageId ?? '',
            };
            if (compareCacheCursors(ceiling, before) < 0) {
                return null;
            }
        }
        const rows = await db.getSessionMessagesBefore(sessionId, before, floor, limit + 1);
        if (rows.length === 0) {
            return null;
        }
        // The read is oldest→newest and one row over the limit is the proof there is more. The
        // page the reader wants is the newest `limit` of those rows: the ones immediately above
        // what is already on screen.
        const hasMore = rows.length > limit;
        const messages = collapseDuplicateMessages(hasMore ? rows.slice(-limit) : rows);
        log.log(`📦 messageCache: cache-first ${messages.length} older messages for ${sessionId} (hasMore=${hasMore})`);
        return { messages, hasMore };
    } catch (error) {
        log.log(`📦 messageCache: cache-first read failed for ${sessionId}: ${String(error)}`);
        return null;
    }
}

// ---------------------------------------------------------------------------
// Cache progress subscription (for UI to show real-time "已缓存最新 seq")
// ---------------------------------------------------------------------------

export type CachedLastSeqListener = (sessionId: string, lastSeq: number | null) => void;
const cachedLastSeqListeners: CachedLastSeqListener[] = [];

export function subscribeToCachedLastSeq(listener: CachedLastSeqListener): () => void {
    cachedLastSeqListeners.push(listener);
    return () => {
        const i = cachedLastSeqListeners.indexOf(listener);
        if (i !== -1) cachedLastSeqListeners.splice(i, 1);
    };
}

function notifyCachedLastSeq(sessionId: string, lastSeq: number | null): void {
    for (const fn of cachedLastSeqListeners) {
        try {
            fn(sessionId, lastSeq);
        } catch (e) {
            log.log(`📦 messageCache: listener error: ${e}`);
        }
    }
}

/**
 * Return the cached lastSeq for a session (from DB), or null if no cache row.
 * Used by UI to show "已缓存最新 seq" in rebuild-cache quick action.
 */
export async function getCachedLastSeq(sessionId: string): Promise<number | null> {
    try {
        const db = getSessionCacheDB();
        const row = await Promise.race([
            db.getSessionCache(sessionId),
            new Promise<null>((_, reject) =>
                setTimeout(() => reject(new Error('timeout')), 3000)
            ),
        ]);
        return row?.lastSeq ?? null;
    } catch {
        return null;
    }
}

/**
 * Persist the current messages and reducer state for a session after a fetch cycle.
 * No-op if caching is disabled for this session.
 */
/** False when the rows did not land, so a caller that stores something *about* them can hold off. */
/** What the last save of each session wrote, so an unchanged one costs nothing. */
const lastSaveFingerprints = new Map<string, string>();

/**
 * A cheap, content-sensitive digest of the messages a save would write.
 *
 * Counting messages and remembering the oldest id was not enough: Claude streams into one
 * message, so a turn can grow from ten words to a page without changing the count, the last seq
 * or the window edges. The save then looked like a no-op and the cache kept the first ten words
 * until the next turn added a message. The digest includes the text and the tool state that
 * actually change during a turn; it is intentionally not the full JSON, which the database
 * layer already encodes when it does write.
 */
/**
 * Keeps only the newest queue-depth event in a cache window.
 *
 * Queue depth changes on every push/dequeue. Persisting each one turns a control signal into
 * history: it consumes the 500-row budget, appears in hydration, and has no value once a later
 * event has the current count. The newest one is kept so a cold start still has a number.
 * Messages are newest-first, as the store keeps them.
 */
export function compactCacheMessages(messages: Message[]): Message[] {
    let keptQueueEvent = false;
    return messages.filter((message) => {
        if (message.kind !== 'agent-event' || message.event.type !== 'queue') {
            return true;
        }
        if (keptQueueEvent) {
            return false;
        }
        keptQueueEvent = true;
        return true;
    });
}

function messagesFingerprint(messages: Message[], lastSeq: number, oldestSeq: number, hasOlderMessages: boolean): string {
    let hash = 2166136261;
    const mix = (value: string): void => {
        for (let i = 0; i < value.length; i += 1) {
            hash ^= value.charCodeAt(i);
            hash = Math.imul(hash, 16777619);
        }
        // Separator so adjacent fields cannot alias.
        hash ^= 0x1f;
        hash = Math.imul(hash, 16777619);
    };
    const mixValue = (value: unknown): void => {
        if (value === undefined) {
            mix('undefined');
            return;
        }
        if (typeof value === 'string') {
            mix(value);
            return;
        }
        try {
            mix(JSON.stringify(value) ?? String(value));
        } catch {
            mix(String(value));
        }
    };
    for (const message of messages) {
        mix(message.id);
        mix(String(message.createdAt));
        mix(message.kind);
        mix(String(message.seq ?? ''));
        mix(message.pending ? 'pending' : 'settled');
        mixValue(message.realId);
        if (message.writer) {
            mix(`${message.writer.site}:${message.writer.n}`);
        }
        if (message.kind === 'user-text' || message.kind === 'agent-text') {
            mix(message.text);
            if (message.kind === 'agent-text') {
                mix(message.isThinking ? 'thinking' : 'text');
            } else if (message.files) {
                for (const file of message.files) {
                    mixValue({ name: file.name, size: file.size, mimeType: file.mimeType, ref: file.ref });
                }
            }
        } else if (message.kind === 'tool-call') {
            mix(message.tool.name);
            mix(message.tool.callId ?? '');
            mix(message.tool.title ?? '');
            mix(message.tool.description ?? '');
            mix(message.tool.state);
            mix(String(message.tool.completedAt ?? ''));
            mix(message.tool.permission?.status ?? '');
            mixValue(message.tool.permission);
            mixValue(message.tool.input);
            mixValue(message.tool.result);
        } else {
            mixValue(message.event);
            mixValue(message.usage);
        }
    }
    return `${messages.length}|${messages[0]?.id ?? ''}|${messages[messages.length - 1]?.id ?? ''}|${lastSeq}|${oldestSeq}|${hasOlderMessages}|${hash >>> 0}`;
}

type CacheOrderCursor = { createdAt: number; messageId: string };

function compareCacheCursors(a: CacheOrderCursor, b: CacheOrderCursor): number {
    if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
    return a.messageId < b.messageId ? -1 : a.messageId > b.messageId ? 1 : 0;
}

function oldestCursor(messages: readonly Message[]): CacheOrderCursor | null {
    return messages.reduce<CacheOrderCursor | null>((oldest, message) => {
        const cursor = { createdAt: message.createdAt, messageId: messageIdentityKey(message) };
        return !oldest || compareCacheCursors(cursor, oldest) < 0 ? cursor : oldest;
    }, null);
}

function newestCursor(messages: readonly Message[]): CacheOrderCursor | null {
    return messages.reduce<CacheOrderCursor | null>((newest, message) => {
        const cursor = { createdAt: message.createdAt, messageId: messageIdentityKey(message) };
        return !newest || compareCacheCursors(cursor, newest) > 0 ? cursor : newest;
    }, null);
}

export async function saveMessageCache(
    session: Session,
    messages: Message[],
    reducerState: ReducerState,
    lastSeq: number,
    oldestSeq: number = 0,
    hasOlderMessages: boolean = false,
    servedByDaemon = false,
): Promise<boolean> {
    if (!isCacheEnabled(session, servedByDaemon)) {
        log.log(`📦 messageCache: skip save for ${session.id} (no session)`);
        return false;
    }

    // A save of exactly what the last one wrote is not worth its serialisation. The reducer state
    // is a projection of the messages (it is only ever mutated by reducing them), so the message
    // set plus the window edges describe everything the row would say — and the expensive part of
    // a save was measured as exactly this no-op: re-serialising a ~500KB state on every tick for
    // a session whose store had not changed, only to drop it for size again.
    //
    // The fingerprint includes content, not just shape: a streaming Claude message keeps its id,
    // count and seq while its text grows, and treating that as "nothing changed" is how the cache
    // came back truncated a sentence into the turn.
    try {
        const started = Date.now();
        const db = getSessionCacheDB();
        // The cache is a window, not the store. Enforced here as well as at the caller: one path
        // that forgot the bound is how sessions reached 968-1033 rows on a device even after the
        // window was introduced, and those rows were then read and migrated forever.
        const cacheMessages = compactCacheMessages(messages);
        const bounded = cacheMessages.length > MAX_CACHED_MESSAGES
            ? [...cacheMessages].sort((a, b) => b.createdAt - a.createdAt).slice(0, MAX_CACHED_MESSAGES)
            : cacheMessages;
        const fingerprint = messagesFingerprint(bounded, lastSeq, oldestSeq, hasOlderMessages);
        if (lastSaveFingerprints.get(session.id) === fingerprint) {
            return true;
        }
        // Trimmed to the window a load hands back, so what is written is what will be read: see
        // `trimReducerState`. The window's own state is untouched — this is the copy that goes to
        // disk.
        const newest = [...bounded].sort((a, b) => b.createdAt - a.createdAt).slice(0, HYDRATE_MESSAGE_LIMIT);
        const trimmedState = trimReducerState(reducerState, new Set(newest.map((message) => message.id)));
        let reducerStateJson = serializeReducerStateToJson(trimmedState);
        let stateDropped = false;
        if (reducerStateJson.length > MAX_REDUCER_STATE_BYTES) {
            // The state is a projection of the window; past this size it is carrying something the
            // trim does not take, and deserialising it costs more than rebuilding it from the
            // messages. Do not drop it entirely though: its identity maps are what let a
            // redelivery of a cached message resolve to the bubble already on screen instead of
            // allocating a new id (the cold-load duplicates). They are tiny, so they stay.
            log.log(
                `📦 messageCache: dropping oversized reducer state for ${session.id}` +
                ` (${reducerStateJson.length}b > ${MAX_REDUCER_STATE_BYTES}b), keeping identities`
            );
            reducerStateJson = serializeReducerStateToJson(identityOnlyReducerState(trimmedState));
            stateDropped = true;
        }
        const stateMs = Date.now() - started;
        // A state merged from two sources can be missing some of the window's newer messages even
        // though it is small enough to keep. Materialising it on open would then drop those
        // messages, so write the explicit window copy whenever the state does not cover it.
        const stateIds = new Set<string>();
        for (const message of trimmedState.messages.values()) stateIds.add(message.id);
        const stateCoversWindow = newest.every((message) => stateIds.has(message.id));
        // The window's own floor, not the store's: the hot copy holds sixty messages, and reporting
        // the oldest seq the *store* reached would make the next paging read skip everything
        // between the two. Same rule the database load applies to a truncated window.
        const floors = newest.map((message) => message.seq).filter((seq): seq is number => typeof seq === 'number');
        const truncated = messages.length > newest.length;
        const hotOldestSeq = truncated && floors.length === newest.length ? Math.min(...floors) : oldestSeq;
        // The synchronous copy a tap reads, written before the database on purpose: the next open
        // must not depend on this connection being free, or on the JS thread getting to the SQLite
        // callback in time. It is the same window and the same state the row below describes.
        // One copy, never two: the state when it covers the window, and the messages themselves
        // when the state was dropped for size or misses part of the window.
        saveHotWindow(session.id, {
            // When the full state was too large this is the identity-only state; the messages
            // beside it are then the window itself. Both are needed: the state lets the next
            // ingest recognise the cached bubbles, the messages are what the screen draws.
            reducerStateJson,
            messages: stateDropped || (!stateCoversWindow && stateIds.size > 0) ? newest : null,
            messageCount: newest.length,
            lastSeq,
            oldestSeq: hotOldestSeq,
            hasOlderMessages,
        });
        // The local coverage edges, independent of the source's seq. Rows outside the saved
        // window stay in the database, so a save of the smaller cold-load window must not move
        // the floor past them: cache-first paging would then skip every older row the last
        // window had written. Preserve the previous contiguous interval when this save's window
        // overlaps it; a disjoint newer window starts a new interval rather than bridging a gap.
        let coverageOldest = oldestCursor(bounded);
        let coverageNewest = newestCursor(bounded);
        try {
            const previous = await db.getSessionCache(session.id);
            if (coverageOldest && coverageNewest
                && previous?.coverageOldestCreatedAt !== undefined
                && previous.coverageOldestCreatedAt > 0) {
                const previousOldest: CacheOrderCursor = {
                    createdAt: previous.coverageOldestCreatedAt,
                    messageId: previous.coverageOldestMessageId ?? '',
                };
                let previousNewest: CacheOrderCursor | null = null;
                if (previous.coverageNewestCreatedAt !== undefined && previous.coverageNewestCreatedAt > 0) {
                    previousNewest = {
                        createdAt: previous.coverageNewestCreatedAt,
                        messageId: previous.coverageNewestMessageId ?? '',
                    };
                } else {
                    // Rows written before the newest edge was persisted: the newest stored row was
                    // inside the previous covered interval, so it can stand in for that edge once.
                    const newestStored = await db.getSessionMessages(session.id, 1);
                    const newest = newestStored[newestStored.length - 1];
                    if (newest) {
                        previousNewest = {
                            createdAt: newest.createdAt,
                            messageId: messageIdentityKey(newest),
                        };
                    }
                }
                if (previousNewest
                    && compareCacheCursors(coverageOldest, previousNewest) <= 0
                    && compareCacheCursors(coverageNewest, previousOldest) >= 0) {
                    if (compareCacheCursors(previousOldest, coverageOldest) < 0) {
                        coverageOldest = previousOldest;
                    }
                    if (compareCacheCursors(previousNewest, coverageNewest) > 0) {
                        coverageNewest = previousNewest;
                    }
                }
            } else if (!coverageOldest && !coverageNewest
                && previous?.coverageOldestCreatedAt !== undefined
                && previous.coverageOldestCreatedAt > 0) {
                coverageOldest = {
                    createdAt: previous.coverageOldestCreatedAt,
                    messageId: previous.coverageOldestMessageId ?? '',
                };
                if (previous.coverageNewestCreatedAt !== undefined && previous.coverageNewestCreatedAt > 0) {
                    coverageNewest = {
                        createdAt: previous.coverageNewestCreatedAt,
                        messageId: previous.coverageNewestMessageId ?? '',
                    };
                }
            }
        } catch {
            // Coverage is an optimization for cache-first paging; the messages still save.
        }
        const row = {
            sessionId: session.id,
            lastSeq,
            oldestSeq,
            hasOlderMessages,
            schemaVersion: SERIALIZER_SCHEMA_VERSION,
            cachedAt: Date.now(),
            reducerStateJson,
            coverageOldestCreatedAt: coverageOldest?.createdAt ?? 0,
            coverageOldestMessageId: coverageOldest?.messageId ?? '',
            coverageNewestCreatedAt: coverageNewest?.createdAt ?? 0,
            coverageNewestMessageId: coverageNewest?.messageId ?? '',
        };
        // The bounded window, not the store's: `messages` grows as the reader pages back, and the
        // database's save diffs and inserts every message it is handed. Handing it the unbounded
        // window is how sessions reached rows past the stated 500-message retention and why the
        // first save after a cold load could rewrite hundreds of rows.
        await db.saveSessionCache(row, bounded);
        bump('cacheSaves');
        // The state is serialised per save because it is a field of the same row; this is what makes
        // its size visible, since it is the part of a save that scales with the window.
        bump('cacheBytes', reducerStateJson.length);
        const totalMs = Date.now() - started;
        log.log(`📦 messageCache: saved ${messages.length} messages for ${session.id} (lastSeq=${lastSeq}, oldestSeq=${oldestSeq}, hasOlderMessages=${hasOlderMessages}) in ${totalMs}ms (reducer state ${stateMs}ms)`);
        notifyCachedLastSeq(session.id, lastSeq);
        lastSaveFingerprints.set(session.id, fingerprint);
        return true;
    } catch (err) {
        log.log(`📦 messageCache: save error for ${session.id}: ${err}`);
        return false;
    }
}

/**
 * Clear the cache for a single session. Used by "Rebuild Message Cache" and
 * when a session is deleted.
 */
export async function clearMessageCache(sessionId: string): Promise<void> {
    // The synchronous copy goes first: a rebuild that cleared SQLite but left the hot window would
    // reopen to the very conversation it was rebuilding away from.
    clearHotWindow(sessionId);
    lastSaveFingerprints.delete(sessionId);
    try {
        const db = getSessionCacheDB();
        await db.clearSessionCache(sessionId);
        log.log(`📦 messageCache: cleared cache for ${sessionId}`);
        notifyCachedLastSeq(sessionId, null);
    } catch (err) {
        log.log(`📦 messageCache: clear error for ${sessionId}: ${err}`);
    }
}

/**
 * Clear all session caches. Used on logout.
 */
export async function clearAllMessageCaches(): Promise<void> {
    clearAllHotWindows();
    clearAllAgentApiCache();
    lastSaveFingerprints.clear();
    try {
        const db = getSessionCacheDB();
        await db.clearAllCaches();
        log.log('📦 messageCache: cleared all caches');
    } catch (err) {
        log.log(`📦 messageCache: clearAll error: ${err}`);
    }
}
