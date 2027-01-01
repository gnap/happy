import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { overrideExpoSqliteForTests } from '@/test-utils/expoSqliteStub';
import { overrideHotWindowStore } from './hotWindow';
import { getSessionCacheDB, resetSessionCacheDB } from './sessionCacheDB';
import { loadMessageCache, loadOlderCachedMessages, saveMessageCache } from './messageCache';
import { createReducer } from '../reducer/reducer';
import { messageIdentityKey } from '../messageIdentity';
import type { Session } from '../storageTypes';
import type { Message } from '../typesMessage';

vi.mock('@/log', () => ({ log: { log: vi.fn() } }));

function makeSession(): Session {
    return {
        id: 'sess-sqlite-cold',
        seq: 250,
        createdAt: 1_000,
        updatedAt: 2_000,
        active: false,
        activeAt: 900,
        thinking: false,
        thinkingAt: 0,
        presence: 900,
        metadataVersion: 1,
        agentStateVersion: 1,
        agentState: null,
        metadata: { path: '/work', host: 'localhost', flavor: 'claude' },
    };
}

function makeTimeline(count: number): Message[] {
    return Array.from({ length: count }, (_, index) => {
        const createdAt = 10_000 + index;
        const seq = index + 1;
        if (index % 2 === 0) {
            return {
                kind: 'user-text' as const,
                id: `m${index}`,
                localId: `local-${index}`,
                createdAt,
                seq,
                text: `User ${index}`,
            };
        }
        return {
            kind: 'agent-text' as const,
            id: `m${index}`,
            localId: null,
            createdAt,
            seq,
            text: `Agent ${index}`,
        };
    });
}

type SqliteBindable = string | number | bigint | Uint8Array | null;

function wrapDatabase(): {
    execAsync: (sql: string) => Promise<void>;
    getAllAsync: (sql: string, params?: SqliteBindable[]) => Promise<Record<string, unknown>[]>;
    getFirstAsync: (sql: string, params?: SqliteBindable[]) => Promise<Record<string, unknown> | null>;
    runAsync: (sql: string, params?: SqliteBindable[]) => Promise<{ changes: number; lastInsertRowid: number }>;
    closeAsync: () => Promise<void>;
} {
    const db = database!;
    return {
        execAsync: async (sql: string) => { db.exec(sql); },
        getAllAsync: async (sql: string, params: SqliteBindable[] = []) =>
            db.prepare(sql).all(...params) as Record<string, unknown>[],
        getFirstAsync: async (sql: string, params: SqliteBindable[] = []) =>
            (db.prepare(sql).get(...params) as Record<string, unknown> | undefined) ?? null,
        runAsync: async (sql: string, params: SqliteBindable[] = []) => {
            const result = db.prepare(sql).run(...params);
            return { changes: Number(result.changes), lastInsertRowid: Number(result.lastInsertRowid) };
        },
        closeAsync: async () => { db.close(); },
    };
}

let database: DatabaseSync | null = null;
const tempDirs: string[] = [];

beforeEach(() => {
    overrideHotWindowStore(null);
    overrideExpoSqliteForTests(null);
    resetSessionCacheDB();
});

afterEach(() => {
    try { database?.close(); } catch { /* already closed */ }
    database = null;
    overrideExpoSqliteForTests(null);
    resetSessionCacheDB();
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('real SQLite cache path', () => {
    it('restores a cold window and pages older user messages through the real SQLite statements', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'happy-cache-sqlite-'));
        tempDirs.push(dir);
        const file = join(dir, 'happy_message_cache_v2.db');

        const open = (): void => {
            database = new DatabaseSync(file);
            overrideExpoSqliteForTests(() => wrapDatabase());
        };
        const coldRestart = (): void => {
            try { database?.close(); } catch { /* already closed */ }
            database = null;
            resetSessionCacheDB();
            open();
        };

        open();
        const session = makeSession();
        const timeline = makeTimeline(250);
        await saveMessageCache(session, timeline, createReducer(), 250, 1, true);

        // First cold load: the newest 60 messages are hydrated from the actual SQLite rows.
        const firstLoad = await loadMessageCache(session);
        expect(firstLoad?.messages).toHaveLength(60);
        expect(firstLoad?.messages[0]?.id).toBe('m190');
        expect(firstLoad?.messages[firstLoad.messages.length - 1]?.id).toBe('m249');

        // The cold load's own save writes the narrower 60-message window. It must preserve the
        // earlier coverage range so the 190 older rows on disk remain reachable.
        await saveMessageCache(
            session,
            firstLoad!.messages,
            firstLoad!.reducerState,
            250,
            firstLoad!.oldestSeq,
            firstLoad!.hasOlderMessages,
        );
        const savedRow = await getSessionCacheDB().getSessionCache(session.id);
        expect(savedRow?.coverageOldestCreatedAt).toBe(10_000);
        expect(savedRow?.coverageNewestCreatedAt).toBe(10_249);

        // Cold restart with a new SQLite connection to the same file.
        coldRestart();
        const secondLoad = await loadMessageCache(session);
        expect(secondLoad?.messages).toHaveLength(60);
        const oldestLoaded = secondLoad!.messages[0]!;

        const older = await loadOlderCachedMessages(
            session.id,
            { createdAt: oldestLoaded.createdAt, messageId: messageIdentityKey(oldestLoaded) },
            100,
        );
        expect(older?.messages).toHaveLength(100);
        expect(older?.messages[0]?.id).toBe('m90');
        expect(older?.messages[older.messages.length - 1]?.id).toBe('m189');
        expect(older?.hasMore).toBe(true);
        expect(older?.messages[0]).toMatchObject({ kind: 'user-text', localId: 'local-90' });

        // The newest coverage edge is persisted in SQLite too, so the next save stays interval-aware.
        const reopenedRow = await getSessionCacheDB().getSessionCache(session.id);
        expect(reopenedRow?.coverageOldestMessageId).toBe('local-0');
        expect(reopenedRow?.coverageNewestMessageId).toBe('m249');
        const allRows = await getSessionCacheDB().getSessionMessages(session.id);
        expect(allRows).toHaveLength(250);
    });

    it('does not hydrate an older retained window across a gap after a disjoint save', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'happy-cache-sqlite-gap-'));
        tempDirs.push(dir);
        const file = join(dir, 'happy_message_cache_v2.db');

        const open = (): void => {
            database = new DatabaseSync(file);
            overrideExpoSqliteForTests(() => wrapDatabase());
        };
        open();
        const session = makeSession();
        const oldWindow = makeTimeline(50);
        await saveMessageCache(session, oldWindow, createReducer(), 50, 1, true);

        const newWindow: Message[] = Array.from({ length: 10 }, (_, index) => ({
            kind: 'user-text' as const,
            id: `new-${index}`,
            localId: `local-new-${index}`,
            createdAt: 20_000 + index,
            seq: 51 + index,
            text: `New ${index}`,
        }));
        await saveMessageCache(session, newWindow, createReducer(), 60, 51, false);

        // SQLite keeps both sets of rows; only the coverage interval describes the live window.
        const stored = await getSessionCacheDB().getSessionMessages(session.id);
        expect(stored).toHaveLength(60);

        try { database?.close(); } catch { /* already closed */ }
        database = null;
        resetSessionCacheDB();
        open();

        const loaded = await loadMessageCache(session);
        expect(loaded?.messages.map((message) => message.id)).toEqual(
            Array.from({ length: 10 }, (_, index) => `new-${index}`),
        );
        // The old rows are not contiguous with the new window, so cache-first paging must refuse.
        const oldest = loaded!.messages[0]!;
        const older = await loadOlderCachedMessages(
            session.id,
            { createdAt: oldest.createdAt, messageId: messageIdentityKey(oldest) },
            100,
        );
        expect(older).toBeNull();
    });
});
