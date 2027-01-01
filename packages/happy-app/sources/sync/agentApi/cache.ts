import type { AgentApiSessionState } from './store';
import type { AgentHarnessConfig } from './config';
import { dedupeAgentWireRuns } from './runDedupe';
import { getSyncStore, type HotWindowStore } from '../cache/hotWindow';

/**
 * The last Happy Harness Agent API snapshot per session, kept in the same synchronous store as the
 * legacy hot window.
 *
 * The legacy message cache cannot feed this transcript: its reducer rows are a different model and
 * already show a different history. Without a copy of the Agent API snapshot, returning to a
 * session (or reopening the App) painted the loading spinner until the daemon answered, which made
 * switching back feel like a blank reload even when the conversation was just on screen. The store
 * is memory-mapped and synchronous, so the first frame of the transcript is the one we already had;
 * the controller's fresh snapshot then replaces it as usual.
 */
// v1 snapshots could contain Latin-1 mojibake from hub-http unary responses (whatwg-fetch
// `Response.text()` on a Uint8Array). Retire them so devices refetch clean UTF-8 snapshots.
const VERSION = 2;
const KEY_PREFIX = 'agent-api-state:';
const INDEX_KEY = 'agent-api-state-index';
const MAX_STATE_BYTES_WEB = 1_000_000;
const MAX_STATE_BYTES_NATIVE = 4_000_000;

type StoredState = {
    v: number;
    savedAt: number;
    state: Pick<
        AgentApiSessionState,
        | 'sessionId'
        | 'availability'
        | 'bootstrap'
        | 'runs'
        | 'pending'
        | 'questions'
        | 'lastCursor'
        | 'lastSyncedAt'
        | 'messageEventSeq'
        | 'hasMore'
    > & {
        /** Secret-free provider directory; optional on snapshots saved before it existed. */
        config?: AgentHarnessConfig | null;
    };
};

type IndexEntry = { at: number; bytes: number };
type Index = Record<string, IndexEntry>;

let limits: { sessions: number; bytes: number; perSession: number } | null = null;

export function overrideAgentApiCacheLimitsForTests(limit: { sessions: number; bytes: number; perSession: number } | null): void {
    limits = limit;
}

function getLimits(): { sessions: number; bytes: number; perSession: number } {
    if (limits) return limits;
    try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { Platform } = require('react-native') as { Platform: { OS: string } };
        limits = Platform.OS === 'web'
            ? { sessions: 8, bytes: 1_000_000, perSession: MAX_STATE_BYTES_WEB }
            : { sessions: 24, bytes: 8_000_000, perSession: MAX_STATE_BYTES_NATIVE };
    } catch {
        limits = { sessions: 24, bytes: 8_000_000, perSession: MAX_STATE_BYTES_NATIVE };
    }
    return limits;
}

function keyFor(sessionId: string): string {
    return `${KEY_PREFIX}${sessionId}`;
}

function readIndex(mmkv: HotWindowStore): Index {
    const raw = mmkv.getString(INDEX_KEY);
    if (!raw) return {};
    try {
        const parsed = JSON.parse(raw) as unknown;
        if (!parsed || typeof parsed !== 'object') return {};
        const index: Index = {};
        for (const [sessionId, value] of Object.entries(parsed as Record<string, unknown>)) {
            if (typeof value === 'number') {
                index[sessionId] = { at: value, bytes: mmkv.getString(keyFor(sessionId))?.length ?? 0 };
            } else if (value && typeof value === 'object') {
                const entry = value as { at?: unknown; bytes?: unknown };
                index[sessionId] = { at: Number(entry.at) || 0, bytes: Number(entry.bytes) || 0 };
            }
        }
        return index;
    } catch {
        return {};
    }
}

function writeIndex(mmkv: HotWindowStore, index: Index): void {
    try {
        mmkv.set(INDEX_KEY, JSON.stringify(index));
    } catch {
        // The snapshots themselves are still there; only future eviction order is lost.
    }
}

function serializableState(state: AgentApiSessionState): StoredState['state'] {
    return {
        sessionId: state.sessionId,
        availability: state.bootstrap !== null ? 'available' : 'unavailable',
        bootstrap: state.bootstrap,
        config: state.config ?? null,
        runs: dedupeAgentWireRuns(state.runs),
        pending: state.pending,
        questions: state.questions,
        lastCursor: state.lastCursor,
        lastSyncedAt: state.lastSyncedAt,
        messageEventSeq: state.messageEventSeq,
        hasMore: state.hasMore,
    };
}

/** The last snapshot for a session, or null when none was saved. */
export function loadAgentApiCachedState(sessionId: string): AgentApiSessionState | null {
    const mmkv = getSyncStore();
    if (!mmkv) return null;
    let raw: string | undefined;
    try {
        raw = mmkv.getString(keyFor(sessionId));
    } catch {
        return null;
    }
    if (!raw) return null;
    try {
        const parsed = JSON.parse(raw) as StoredState;
        if (!parsed || parsed.v !== VERSION || !parsed.state || !parsed.state.bootstrap) {
            return null;
        }
        const stored = parsed.state;
        return {
            sessionId,
            availability: stored.availability === 'available' ? 'available' : 'unavailable',
            bootstrap: stored.bootstrap,
            config: stored.config && typeof stored.config === 'object' ? stored.config : null,
            runs: Array.isArray(stored.runs) ? dedupeAgentWireRuns(stored.runs) : [],
            pending: Array.isArray(stored.pending) ? stored.pending : [],
            questions: stored.questions && typeof stored.questions === 'object' ? stored.questions : {},
            loading: false,
            error: null,
            lastCursor: typeof stored.lastCursor === 'string' ? stored.lastCursor : null,
            lastSyncedAt: typeof stored.lastSyncedAt === 'number' ? stored.lastSyncedAt : null,
            messageEventSeq: stored.messageEventSeq && typeof stored.messageEventSeq === 'object'
                ? stored.messageEventSeq
                : {},
            hasMore: stored.hasMore === true,
            loadingOlder: false,
            olderError: null,
        };
    } catch {
        return null;
    }
}

/** Save the newest snapshot for a session, dropping older runs if the budget requires it. */
export function saveAgentApiCachedState(sessionId: string, state: AgentApiSessionState): void {
    const mmkv = getSyncStore();
    if (!mmkv || !state.bootstrap) return;
    const { sessions: maxSessions, bytes: maxBytes, perSession: maxPerSession } = getLimits();
    const snapshot = serializableState(state);
    const savedAt = Date.now();
    let stored: StoredState = { v: VERSION, savedAt, state: snapshot };
    let finalJson = JSON.stringify(stored);
    if (finalJson.length > maxPerSession && snapshot.runs.length > 1) {
        // Keep the newest runs; an older page is the first thing to lose when one session's
        // snapshot is too large for the synchronous cache.
        while (snapshot.runs.length > 1) {
            snapshot.runs = snapshot.runs.slice(1);
            stored = { v: VERSION, savedAt, state: snapshot };
            finalJson = JSON.stringify(stored);
            if (finalJson.length <= maxPerSession) break;
        }
    }
    if (finalJson.length > maxPerSession) return;
    try {
        mmkv.set(keyFor(sessionId), finalJson);
    } catch {
        return;
    }

    const index = readIndex(mmkv);
    index[sessionId] = { at: savedAt, bytes: finalJson.length };
    let count = Object.keys(index).length;
    let bytes = Object.values(index).reduce((sum, entry) => sum + entry.bytes, 0);
    const oldestFirst = Object.entries(index).sort(([, a], [, b]) => a.at - b.at);
    for (const [id, entry] of oldestFirst) {
        if (count <= maxSessions && bytes <= maxBytes) break;
        if (id === sessionId) continue;
        delete index[id];
        count -= 1;
        bytes -= entry.bytes;
        try {
            mmkv.delete(keyFor(id));
        } catch {
            // ignore
        }
    }
    writeIndex(mmkv, index);
}

export function clearAgentApiCachedState(sessionId: string): void {
    const mmkv = getSyncStore();
    if (!mmkv) return;
    try {
        mmkv.delete(keyFor(sessionId));
    } catch {
        // ignore
    }
    const index = readIndex(mmkv);
    if (sessionId in index) {
        delete index[sessionId];
        writeIndex(mmkv, index);
    }
}

/** Drop every cached Agent API snapshot — logout, or a full cache clear. */
export function clearAllAgentApiCache(): void {
    const mmkv = getSyncStore();
    if (!mmkv) return;
    for (const key of mmkv.getAllKeys()) {
        if (!key.startsWith(KEY_PREFIX)) continue;
        try {
            mmkv.delete(key);
        } catch {
            // ignore
        }
    }
    try {
        mmkv.delete(INDEX_KEY);
    } catch {
        // ignore
    }
}
