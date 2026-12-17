/**
 * Sessions List Cache Service
 *
 * High-level orchestration for the session list cache. Persists the decrypted
 * session list locally so the App can show cached sessions immediately on open.
 *
 * Mirrors the messageCache.ts pattern: load on cold start, save after each
 * successful fetch, clear on logout.
 */

import { Platform } from 'react-native';
import { getSessionCacheDB } from './sessionCacheDB';
import { getSyncStore } from './hotWindow';
import type { Session } from '../storageTypes';
import { log } from '@/log';

/** The synchronous copy the home screen draws before SQLite answers. */
const SESSIONS_LIST_HOT_KEY = 'sessions-list-hot-v1';
/**
 * How large the synchronous copy may be, on web, where the same store is the browser's.
 *
 * It is one of three tenants of a 5MB localStorage — the hot windows keep their own budget — and a
 * large account's list can take a third of it. Past this the list still loads on cold start, from
 * IndexedDB rather than synchronously; correctness is unaffected, and in exchange the writes that
 * must not fail (settings, drafts, the profile) keep room.
 */
const SESSIONS_LIST_HOT_MAX_BYTES = 1_000_000;

type SessionListEntry = Omit<Session, 'presence'> & { presence?: Session['presence'] };

/**
 * A session's `thinking` is runtime state of the process that wrote it, not a property of the
 * conversation. Persisting it made a cold start read the last App's working flag as the current
 * one; the server's list has no thinking field, so every refresh preserved the stale `true` and a
 * session that had restarted or finished while the App was away stayed "Working". The cache keeps
 * everything that describes the session and drops the two fields that describe a process.
 */
function withoutRuntimeThinking(session: SessionListEntry): SessionListEntry {
    return { ...session, thinking: false, thinkingAt: 0 };
}

/** Cached encryption keys: sessionId → dataEncryptionKey (base64). Keys are immutable per session. */
export type CachedEncryptionKeys = Record<string, string>;

// ---------------------------------------------------------------------------
// Preload
// ---------------------------------------------------------------------------

/**
 * Preload the session cache DB so the first read doesn't block on native module
 * load. Call once at app startup alongside preloadSessionCacheDB().
 */
export async function preloadSessionsListCache(): Promise<void> {
    const start = Date.now();
    try {
        const db = getSessionCacheDB();
        await db.initialize();
        const ms = Date.now() - start;
        log.log(`📦 sessionsListCache: DB preloaded in ${ms}ms`);
    } catch (e) {
        const ms = Date.now() - start;
        log.log(`📦 sessionsListCache: preload failed after ${ms}ms (non-fatal): ${e}`);
    }
}

// ---------------------------------------------------------------------------
// Load
// ---------------------------------------------------------------------------

/**
 * Try to load the cached session list. Returns null if empty or unavailable.
 */
export async function loadSessionsListCache(): Promise<{ sessions: SessionListEntry[]; cachedAt: number; encryptionKeys: CachedEncryptionKeys } | null> {
    // The synchronous copy first. The home screen is drawn from this list; asking SQLite for it —
    // and waiting behind whatever else the JS thread is doing — is the cold-start delay this
    // cache exists to remove.
    const store = getSyncStore();
    if (store) {
        const raw = store.getString(SESSIONS_LIST_HOT_KEY);
        if (raw) {
            try {
                const hot = JSON.parse(raw) as {
                    sessions?: SessionListEntry[];
                    cachedAt?: number;
                    encryptionKeys?: CachedEncryptionKeys;
                };
                if (Array.isArray(hot.sessions)) {
                    console.warn(`📦 sessionsListCache: hot copy — ${hot.sessions.length} sessions`);
                    return {
                        sessions: hot.sessions.map(withoutRuntimeThinking),
                        cachedAt: Number(hot.cachedAt) || 0,
                        encryptionKeys: hot.encryptionKeys ?? {},
                    };
                }
            } catch {
                // Fall through to the archive; a corrupt synchronous copy is not a reason to be
                // without a list.
            }
        }
    }
    try {
        const db = getSessionCacheDB();
        const row = await db.getSessionsListCache();
        if (!row || !row.sessionsJson) {
            console.warn('📦 sessionsListCache: load — no cache row');
            return null;
        }
        const sessions = (JSON.parse(row.sessionsJson) as SessionListEntry[]).map(withoutRuntimeThinking);
        let encryptionKeys: CachedEncryptionKeys = {};
        if (row.encryptionKeysJson) {
            try {
                encryptionKeys = JSON.parse(row.encryptionKeysJson);
            } catch { /* ignore corrupt keys */ }
        }
        console.warn(`📦 sessionsListCache: loaded ${sessions.length} sessions (cachedAt=${row.cachedAt}, keys=${Object.keys(encryptionKeys).length})`);
        return { sessions, cachedAt: row.cachedAt, encryptionKeys };
    } catch (err) {
        console.warn(`📦 sessionsListCache: load error: ${err}`);
        return null;
    }
}

// ---------------------------------------------------------------------------
// Save
// ---------------------------------------------------------------------------

/**
 * Persist the decrypted session list after a successful fetch.
 */
export async function saveSessionsListCache(sessions: SessionListEntry[], encryptionKeys?: CachedEncryptionKeys): Promise<void> {
    const startedAt = Date.now();
    const cachedAt = Date.now();
    const keysJson = encryptionKeys && Object.keys(encryptionKeys).length > 0
        ? JSON.stringify(encryptionKeys) : undefined;
    // Synchronous copy first: the next cold start draws the list from it, and the database write
    // below is the archive rather than the source of the first frame.
    const store = getSyncStore();
    const hotStartedAt = Date.now();
    if (store) {
        const hotJson = JSON.stringify({
            sessions,
            cachedAt,
            encryptionKeys: encryptionKeys ?? {},
        });
        try {
            if (Platform.OS === 'web' && hotJson.length > SESSIONS_LIST_HOT_MAX_BYTES) {
                // Too big to keep beside the other writes. Drop any older copy as well: leaving it
                // would keep the space taken by a list that no longer matches what was just saved.
                store.delete(SESSIONS_LIST_HOT_KEY);
            } else {
                store.set(SESSIONS_LIST_HOT_KEY, hotJson);
            }
        } catch {
            // The archive below still has it; the next start pays the asynchronous path.
        }
    }
    const hotMs = Date.now() - hotStartedAt;
    try {
        const db = getSessionCacheDB();
        // On native this is the cold-start SQLite open/schema exec. The save is fire-and-forget,
        // so this wait is not UI time; splitting it out keeps the lane from reading 1.4s of
        // database startup as a 1.4s write.
        const initStartedAt = Date.now();
        await db.initialize();
        const initMs = Date.now() - initStartedAt;
        const serializeStartedAt = Date.now();
        const sessionsJson = JSON.stringify(sessions);
        const serializeMs = Date.now() - serializeStartedAt;
        const writeStartedAt = Date.now();
        await db.saveSessionsListCache({
            sessionsJson,
            cachedAt,
            encryptionKeysJson: keysJson,
        });
        const writeMs = Date.now() - writeStartedAt;
        console.warn(
            `📦 sessionsListCache: saved ${sessions.length} sessions ` +
            `(keys=${encryptionKeys ? Object.keys(encryptionKeys).length : 0}) in ${Date.now() - startedAt}ms ` +
            `(hot ${hotMs}ms, db init ${initMs}ms, serialize ${serializeMs}ms, write ${writeMs}ms)`
        );
    } catch (err) {
        console.warn(`📦 sessionsListCache: save error: ${err}`);
    }
}

// ---------------------------------------------------------------------------
// Clear
// ---------------------------------------------------------------------------

/**
 * Clear the session list cache. Called on logout.
 */
export async function clearSessionsListCache(): Promise<void> {
    const store = getSyncStore();
    if (store) {
        try {
            store.delete(SESSIONS_LIST_HOT_KEY);
        } catch {
            // ignore
        }
    }
    try {
        const db = getSessionCacheDB();
        await db.clearSessionsListCache();
        log.log('📦 sessionsListCache: cleared');
    } catch (err) {
        log.log(`📦 sessionsListCache: clear error: ${err}`);
    }
}
