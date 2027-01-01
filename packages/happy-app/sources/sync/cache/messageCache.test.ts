import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
    isCacheEnabled,
    loadMessageCache,
    loadOlderCachedMessages,
    saveMessageCache,
    clearMessageCache,
    clearAllMessageCaches,
} from './messageCache';
import { MemorySessionCacheDB, overrideSessionCacheDB, resetSessionCacheDB } from './sessionCacheDB';
import { overrideHotWindowStore, saveHotWindow, type HotWindowStore } from './hotWindow';
import { createReducer } from '../reducer/reducer';
import { serializeReducerStateToJson, SERIALIZER_SCHEMA_VERSION } from './reducerStateSerializer';
import type { Session } from '../storageTypes';
import type { Message } from '../typesMessage';

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

// Silence log output during tests
vi.mock('@/log', () => ({ log: { log: vi.fn() } }));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeSession(flavor: string | null | undefined): Session {
    return {
        id: 'sess-123',
        seq: 1,
        createdAt: 1000,
        updatedAt: 2000,
        active: false,
        activeAt: 900,
        thinking: false,
        thinkingAt: 0,
        presence: 900,
        metadataVersion: 1,
        agentStateVersion: 1,
        agentState: null,
        metadata: flavor !== undefined ? {
            path: '/work',
            host: 'localhost',
            flavor,
        } : null,
    };
}

function makeMessages(count: number): Message[] {
    return Array.from({ length: count }, (_, i) => ({
        id: `m${i}`,
        localId: null,
        createdAt: 1000 + i,
        kind: 'user-text' as const,
        text: `Message ${i}`,
    }));
}

class HotStore implements HotWindowStore {
    private values = new Map<string, string>();
    getString(key: string): string | undefined { return this.values.get(key); }
    set(key: string, value: string): void { this.values.set(key, value); }
    delete(key: string): void { this.values.delete(key); }
    getAllKeys(): string[] { return [...this.values.keys()]; }
}

/** Mirrors the native/IndexedDB backends: a save adds rows and never discards ones already stored. */
class RetainingSessionCacheDB extends MemorySessionCacheDB {
    override async saveSessionCache(row: Parameters<MemorySessionCacheDB['saveSessionCache']>[0], messages: Message[]): Promise<void> {
        const existing = await this.getSessionMessages(row.sessionId);
        const byIdentity = new Map<string, Message>();
        for (const message of existing) byIdentity.set(message.localId ?? message.id, message);
        for (const message of messages) byIdentity.set(message.localId ?? message.id, message);
        await super.saveSessionCache(row, [...byIdentity.values()]);
    }
}

// ---------------------------------------------------------------------------
// isCacheEnabled
// ---------------------------------------------------------------------------

describe('isCacheEnabled', () => {
    it('returns true for cursor sessions', () => {
        expect(isCacheEnabled(makeSession('cursor'))).toBe(true);
    });

    it('returns true for claude and acp-cursor sessions', () => {
        expect(isCacheEnabled(makeSession('claude'))).toBe(true);
        expect(isCacheEnabled(makeSession('acp-cursor'))).toBe(true);
    });

    it('caches Codex sessions', () => {
        expect(isCacheEnabled(makeSession('codex'))).toBe(true);
    });

    it('caches every other harness too — the cache is a projection, not a wire format', () => {
        expect(isCacheEnabled(makeSession('gemini'))).toBe(true);
        expect(isCacheEnabled(makeSession('Cursor'))).toBe(true);
    });

    it('caches a session whose metadata has not been decrypted yet', () => {
        // On a cold start the flavor is not available yet. That must not be the difference
        // between showing the rows that are on disk and showing an empty conversation.
        expect(isCacheEnabled(makeSession(undefined))).toBe(true);
        expect(isCacheEnabled(makeSession(null))).toBe(true);
        expect(isCacheEnabled(makeSession(undefined), true)).toBe(true);
    });

    it('returns false only when there is no session at all', () => {
        expect(isCacheEnabled(null, true)).toBe(false);
        expect(isCacheEnabled(null)).toBe(false);
        expect(isCacheEnabled(undefined)).toBe(false);
    });
});

// ---------------------------------------------------------------------------
// loadMessageCache / saveMessageCache / clearMessageCache
// ---------------------------------------------------------------------------

describe('loadMessageCache', () => {
    let db: MemorySessionCacheDB;

    beforeEach(() => {
        db = new MemorySessionCacheDB();
        overrideSessionCacheDB(db);
    });

    afterEach(() => {
        resetSessionCacheDB();
        overrideHotWindowStore(null);
    });

    it('answers from the hot window without waiting on the database', async () => {
        const session = { ...makeSession('cursor'), id: 'sess-hot' };
        overrideHotWindowStore(new HotStore());
        // The window keeps the reducer state; the messages are materialised from it, so the state
        // has to be the one that describes them.
        const state = createReducer();
        state.messages.set('m0', { id: 'm0', realID: null, createdAt: 1000, role: 'user', text: 'Message 0', event: null, tool: null });
        state.messages.set('m1', { id: 'm1', realID: null, createdAt: 1001, role: 'user', text: 'Message 1', event: null, tool: null });
        saveHotWindow(session.id, {
            reducerStateJson: serializeReducerStateToJson(state),
            messages: null,
            messageCount: 2,
            lastSeq: 9,
            oldestSeq: 1,
            hasOlderMessages: false,
        });
        // A database read at this point is a failure: the hot path exists precisely so that a tap
        // does not wait for SQLite — or for the JS thread to get to its callback.
        const failing = new MemorySessionCacheDB();
        failing.getSessionCache = async () => { throw new Error('database must not be read'); };
        failing.getSessionMessages = async () => { throw new Error('database must not be read'); };
        overrideSessionCacheDB(failing);

        const result = await loadMessageCache(session);

        expect(result).not.toBeNull();
        // Newest first: the order the window has always stored, and the store sorts on apply.
        expect(result!.messages.map((message) => message.id)).toEqual(['m1', 'm0']);
        expect(result!.lastSeq).toBe(9);
        expect(result!.oldestSeq).toBe(1);
    });

    it('reads the rows when the hot state no longer covers its window', async () => {
        const session = { ...makeSession('cursor'), id: 'sess-stale' };
        overrideHotWindowStore(new HotStore());
        // Saving with a state that holds none of the window's messages is exactly the mismatch a
        // changed shape or a partial write leaves behind. A shorter window is not what it means.
        await saveMessageCache(session, makeMessages(2), createReducer(), 9);

        const result = await loadMessageCache(session);

        expect(result).not.toBeNull();
        expect(result!.messages.map((message) => message.id)).toEqual(['m0', 'm1']);
    });

    it('materialises a tool call from the state the window kept', async () => {
        const session = makeSession('cursor');
        overrideHotWindowStore(new HotStore());
        const state = createReducer();
        state.messages.set('t1', {
            id: 't1', realID: 'r1', createdAt: 2000, role: 'agent', text: null, event: null,
            tool: {
                name: 'Bash', state: 'completed', input: { command: 'ls' },
                createdAt: 2000, startedAt: 2000, completedAt: 2001,
                description: null, result: 'ok',
            },
        });
        const toolMessage: Message = {
            kind: 'tool-call', id: 't1', localId: null, createdAt: 2000,
            tool: state.messages.get('t1')!.tool!, children: [],
        };

        await saveMessageCache(session, [toolMessage], state, 5);
        const loaded = await loadMessageCache(session);

        // The window stored the state and nothing else; the tool call a screen draws is its
        // projection, and it has to survive the round trip with its input and result.
        expect(loaded?.messages).toHaveLength(1);
        expect(loaded!.messages[0]).toMatchObject({ kind: 'tool-call', id: 't1' });
        const tool = (loaded!.messages[0] as Extract<Message, { kind: 'tool-call' }>).tool;
        expect(tool.name).toBe('Bash');
        expect(tool.result).toBe('ok');
    });

    it('keeps the messages when the state is too large to store', async () => {
        const session = makeSession('cursor');
        overrideHotWindowStore(new HotStore());
        const state = createReducer();
        // Trimmed to the window, but still past the size the cache is willing to deserialise on
        // open. The messages become the window; the state is the copy that is let go.
        state.messages.set('m0', {
            id: 'm0', realID: null, createdAt: 1000, role: 'agent',
            text: 'x'.repeat(300_000), event: null, tool: null,
        });
        await saveMessageCache(session, makeMessages(1), state, 5);

        const result = await loadMessageCache(session);

        expect(result?.messages.map((message) => message.id)).toEqual(['m0']);
    });

    it('does not drop window messages a merged reducer state never reduced', async () => {
        const session = makeSession('cursor');
        overrideHotWindowStore(new HotStore());
        const state = createReducer();
        // Hydrating a cached window plus an adjacent live push leaves the cached reducer state
        // without the newer message; the hot copy must still return the whole window.
        state.messages.set('m0', {
            id: 'm0', realID: null, createdAt: 1000, role: 'user', text: 'Message 0', event: null, tool: null,
        });
        await saveMessageCache(session, makeMessages(2), state, 5);

        const result = await loadMessageCache(session);

        // Hot windows are newest-first, like the reducer materialisation path.
        expect(result?.messages.map((message) => message.id)).toEqual(['m1', 'm0']);
    });

    it('returns null when there is no cache entry', async () => {
        const session = makeSession('cursor');
        const result = await loadMessageCache(session);
        expect(result).toBeNull();
    });

    it('hydrates a Codex session from the rows the cache wrote', async () => {
        const session = makeSession('codex');
        await saveMessageCache(session, makeMessages(2), createReducer(), 12);

        const result = await loadMessageCache(session);

        expect(result?.messages.map((message) => message.id)).toEqual(['m0', 'm1']);
        expect(result?.lastSeq).toBe(12);
    });

    it('hydrates when the message rows survived but the cache row did not', async () => {
        // The rows are written before the row that describes them. A reload, a failed last
        // statement or a build that did not know about the row leaves exactly this shape; the
        // conversation is on disk and must not open blank.
        const session = makeSession('claude');
        await db.saveSessionCache(
            {
                sessionId: session.id,
                lastSeq: 42,
                oldestSeq: 7,
                hasOlderMessages: true,
                schemaVersion: SERIALIZER_SCHEMA_VERSION,
                cachedAt: Date.now(),
                reducerStateJson: serializeReducerStateToJson(createReducer()),
            },
            makeMessages(2),
        );
        // What a torn save leaves: the rows, no row to describe them.
        db.getSessionCache = async () => null;

        const result = await loadMessageCache(session);

        expect(result?.messages.map((message) => message.id)).toEqual(['m0', 'm1']);
        expect(result?.reducerState).toEqual(createReducer());
    });

    it('returns cached messages, reducerState, and lastSeq', async () => {
        const session = makeSession('cursor');
        const messages = makeMessages(3);
        const reducerState = createReducer();
        reducerState.lastThinkingMessageId = 'think1';
        await saveMessageCache(session, messages, reducerState, 77);

        const result = await loadMessageCache(session);
        expect(result).not.toBeNull();
        expect(result!.lastSeq).toBe(77);
        expect(result!.messages).toHaveLength(3);
        expect(result!.reducerState.lastThinkingMessageId).toBe('think1');
    });

    it("reports the edges of the rows it actually holds, not a stale row window", async () => {
        // A torn or older save can leave a metadata row whose edges describe a much larger window
        // than the message rows that survived. Carrying those edges into the store makes the next
        // paging read start past the messages that are actually missing.
        const session = { ...makeSession('claude'), id: 'sess-edges' };
        const held: Message[] = [
            { kind: 'user-text', id: 'm101', localId: null, createdAt: 101, seq: 101, text: 'a' },
            { kind: 'user-text', id: 'm102', localId: null, createdAt: 102, seq: 102, text: 'b' },
        ];
        await db.saveSessionCache(
            {
                sessionId: session.id,
                lastSeq: 500,
                oldestSeq: 1,
                hasOlderMessages: false,
                schemaVersion: SERIALIZER_SCHEMA_VERSION,
                cachedAt: Date.now(),
                reducerStateJson: serializeReducerStateToJson(createReducer()),
            },
            held,
        );

        const result = await loadMessageCache(session);

        expect(result?.oldestSeq).toBe(101);
        expect(result?.lastSeq).toBe(102);
    });

    it('keeps the raw tail position for hydration seam matching across a hidden slot', async () => {
        const session = { ...makeSession('claude'), id: 'sess-raw-tail' };
        const held: Message[] = [
            { kind: 'user-text', id: 'm1', localId: null, createdAt: 101, seq: 1, text: 'a' },
            { kind: 'user-text', id: 'm2', localId: null, createdAt: 102, seq: 2, text: 'b' },
        ];
        await saveMessageCache(session, held, createReducer(), 3, 1, false);

        const result = await loadMessageCache(session);

        expect(result?.lastSeq).toBe(2);
        expect(result?.rawLastSeq).toBe(3);
    });

    it('keeps the messages but restarts the reducer when schemaVersion is mismatched', async () => {
        const session = makeSession('cursor');
        // Manually plant a row written by an older serializer.
        await db.saveSessionCache(
            {
                sessionId: session.id,
                lastSeq: 10,
                oldestSeq: 0,
                hasOlderMessages: false,
                schemaVersion: SERIALIZER_SCHEMA_VERSION + 999,
                cachedAt: Date.now(),
                reducerStateJson: JSON.stringify({ schemaVersion: SERIALIZER_SCHEMA_VERSION + 999 }),
            },
            makeMessages(2),
        );

        const result = await loadMessageCache(session);

        // The version describes the reducer state, not the messages. Discarding the row would
        // blank the screen and refetch everything — for every session at once, since the version
        // is global — which is the cold-start jank the cache exists to prevent.
        expect(result).not.toBeNull();
        expect(result!.messages).toHaveLength(2);
        expect(result!.lastSeq).toBe(10);
        // The reducer starts fresh rather than from the unreadable state.
        expect(result!.reducerState).toEqual(createReducer());
        // And the row is kept, not deleted.
        expect(await db.getSessionCache(session.id)).not.toBeNull();
    });

    it('hands back one message when a row was stored per wire direction, and repairs the rows', async () => {
        // What a page of wire entries used to be saved as: the queued copy under its local id,
        // and the server's echo under the server id — the same message, twice.
        const session = { ...makeSession('cursor'), id: 'sess-duplicated' };
        const queued: Message = { kind: 'user-text', id: 'local-1', localId: 'local-1', createdAt: 1000, text: 'hello' };
        const echoed: Message = { kind: 'user-text', id: 'server-1', localId: 'local-1', createdAt: 1000, text: 'hello' };
        const other: Message = { kind: 'user-text', id: 'local-2', localId: 'local-2', createdAt: 2000, text: 'later' };
        await db.saveSessionCache(
            {
                sessionId: session.id,
                lastSeq: 10,
                oldestSeq: 0,
                hasOlderMessages: false,
                schemaVersion: SERIALIZER_SCHEMA_VERSION,
                cachedAt: Date.now(),
                reducerStateJson: serializeReducerStateToJson(createReducer()),
            },
            [queued, echoed, other],
        );

        const result = await loadMessageCache(session);

        expect(result).not.toBeNull();
        expect(result!.messages.map((message) => message.id)).toEqual(['server-1', 'local-2']);
        // The redundant row is gone from disk as well, so it cannot return on the next open. The
        // repair runs after the window so an open never waits on it.
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect((await db.getSessionMessages(session.id)).map((message) => message.id)).toEqual(['server-1', 'local-2']);
    });

    it('falls back to empty reducerState when reducerStateJson is invalid', async () => {
        const session = makeSession('cursor');
        await db.saveSessionCache(
            {
                sessionId: session.id,
                lastSeq: 5,
                oldestSeq: 0,
                hasOlderMessages: false,
                schemaVersion: SERIALIZER_SCHEMA_VERSION,
                cachedAt: Date.now(),
                reducerStateJson: 'invalid-json!!!',
            },
            makeMessages(1),
        );

        const result = await loadMessageCache(session);
        expect(result).not.toBeNull();
        expect(result!.reducerState.toolIdToMessageId.size).toBe(0);
        expect(result!.lastSeq).toBe(5);
    });
});

describe('loadOlderCachedMessages', () => {
    let db: MemorySessionCacheDB;

    beforeEach(() => {
        db = new MemorySessionCacheDB();
        overrideSessionCacheDB(db);
    });

    afterEach(() => {
        resetSessionCacheDB();
    });

    it('serves the pages behind the hydrated window from the cache', async () => {
        const session = { ...makeSession('claude'), id: 'sess-older' };
        await saveMessageCache(session, makeMessages(250), createReducer(), 250);

        const first = await loadOlderCachedMessages(
            session.id,
            { createdAt: 1000 + 190, messageId: 'm190' },
            100,
        );

        expect(first?.messages.map((message) => message.id)).toEqual(
            Array.from({ length: 100 }, (_, i) => `m${90 + i}`),
        );
        expect(first?.hasMore).toBe(true);

        const second = await loadOlderCachedMessages(
            session.id,
            { createdAt: 1000 + 90, messageId: 'm90' },
            100,
        );
        expect(second?.messages.map((message) => message.id)).toEqual(
            Array.from({ length: 90 }, (_, i) => `m${i}`),
        );
        expect(second?.hasMore).toBe(false);
    });

    it('refuses old cached rows when the held window is newer than the coverage edge', async () => {
        const session = { ...makeSession('claude'), id: 'sess-coverage-edge' };
        await saveMessageCache(session, makeMessages(50), createReducer(), 50, 1, true);

        // A disjoint replacement page has become the window, but its cache save has not landed
        // yet: the row still covers the old window. Those rows are not contiguous with the new
        // window, so cache-first paging must decline and leave the server cursor to fill the gap.
        const older = await loadOlderCachedMessages(
            session.id,
            { createdAt: 20_000, messageId: 'new-0' },
            100,
        );
        expect(older).toBeNull();
    });

    it('returns null when the saved window has no coverage edge', async () => {
        const session = { ...makeSession('claude'), id: 'sess-no-coverage' };
        await db.saveSessionCache(
            {
                sessionId: session.id,
                lastSeq: 1,
                oldestSeq: 1,
                hasOlderMessages: false,
                schemaVersion: SERIALIZER_SCHEMA_VERSION,
                cachedAt: Date.now(),
                reducerStateJson: serializeReducerStateToJson(createReducer()),
            },
            makeMessages(2),
        );

        const page = await loadOlderCachedMessages(
            session.id,
            { createdAt: 2000, messageId: 'later' },
            100,
        );
        expect(page).toBeNull();
    });

    it('keeps older cached rows reachable when a cold load saves its narrower window', async () => {
        const retaining = new RetainingSessionCacheDB();
        overrideSessionCacheDB(retaining);
        const session = { ...makeSession('claude'), id: 'sess-narrow-save' };
        await saveMessageCache(session, makeMessages(250), createReducer(), 250, 1, true);

        const loaded = await loadMessageCache(session);
        expect(loaded?.messages).toHaveLength(60);
        const oldestLoaded = loaded!.messages[0]!;

        // A cold load hydrates only the newest 60; its cache save must not move the coverage floor
        // past the 190 older rows still in the database.
        await saveMessageCache(
            session,
            loaded!.messages,
            loaded!.reducerState,
            250,
            oldestLoaded.seq ?? 0,
            true,
        );
        const row = await retaining.getSessionCache(session.id);
        expect(row?.coverageOldestCreatedAt).toBe(1000);
        expect(row?.coverageNewestCreatedAt).toBe(1000 + 249);

        const older = await loadOlderCachedMessages(
            session.id,
            { createdAt: oldestLoaded.createdAt, messageId: oldestLoaded.id },
            100,
        );
        expect(older?.messages.map((message) => message.id)).toEqual(
            Array.from({ length: 100 }, (_, i) => `m${90 + i}`),
        );
        expect(older?.hasMore).toBe(true);
    });

    it('does not bridge a gap when a disjoint newer window is saved', async () => {
        const retaining = new RetainingSessionCacheDB();
        overrideSessionCacheDB(retaining);
        const session = { ...makeSession('claude'), id: 'sess-disjoint-save' };
        await saveMessageCache(session, makeMessages(50), createReducer(), 50, 1, true);
        const newer: Message[] = Array.from({ length: 10 }, (_, i) => ({
            id: `new-${i}`,
            localId: null,
            createdAt: 10_000 + i,
            kind: 'user-text' as const,
            text: `New ${i}`,
        }));
        await saveMessageCache(session, newer, createReducer(), 60, 51, false);
        const row = await retaining.getSessionCache(session.id);
        expect(row?.coverageOldestCreatedAt).toBe(10_000);
        expect(row?.coverageNewestCreatedAt).toBe(10_009);

        // The database keeps rows from the previous window, but the saved coverage says they are
        // not part of the current window. A cold load must not fill its sixty slots with them
        // across the gap.
        const loaded = await loadMessageCache(session);
        expect(loaded?.messages.map((message) => message.id)).toEqual(
            Array.from({ length: 10 }, (_, i) => `new-${i}`),
        );
    });
});

describe('saveMessageCache', () => {
    let db: MemorySessionCacheDB;

    beforeEach(() => {
        db = new MemorySessionCacheDB();
        overrideSessionCacheDB(db);
    });

    afterEach(() => {
        resetSessionCacheDB();
    });

    it('saves Codex sessions', async () => {
        const session = makeSession('codex');
        await saveMessageCache(session, makeMessages(5), createReducer(), 10);
        const row = await db.getSessionCache(session.id);
        expect(row?.lastSeq).toBe(10);
        expect(await db.getSessionMessages(session.id)).toHaveLength(5);
    });

    it('saves a session before its metadata is available', async () => {
        const session = makeSession(undefined);
        await saveMessageCache(session, makeMessages(2), createReducer(), 3);
        expect(await db.getSessionCache(session.id)).not.toBeNull();
    });

    it('saves messages and reducerState for cursor sessions', async () => {
        const session = makeSession('cursor');
        const messages = makeMessages(4);
        await saveMessageCache(session, messages, createReducer(), 50);

        const row = await db.getSessionCache(session.id);
        expect(row?.lastSeq).toBe(50);
        expect(row?.schemaVersion).toBe(SERIALIZER_SCHEMA_VERSION);

        const stored = await db.getSessionMessages(session.id);
        expect(stored).toHaveLength(4);
    });

    it('keeps only the newest queue-depth event', async () => {
        const session = { ...makeSession('claude'), id: 'sess-queue-events' };
        const messages: Message[] = [
            { kind: 'agent-event', id: 'queue-3', createdAt: 1400, event: { type: 'queue', size: 3 } },
            { kind: 'agent-text', id: 'reply-2', localId: null, createdAt: 1300, text: 'working' },
            { kind: 'agent-event', id: 'queue-2', createdAt: 1200, event: { type: 'queue', size: 2 } },
            { kind: 'agent-event', id: 'queue-1', createdAt: 1100, event: { type: 'queue', size: 1 } },
            { kind: 'user-text', id: 'prompt-1', localId: null, createdAt: 1000, text: 'start' },
        ];

        await saveMessageCache(session, messages, createReducer(), 5);

        const stored = await db.getSessionMessages(session.id);
        const queues = stored.filter((message) => message.kind === 'agent-event' && message.event.type === 'queue');
        expect(queues).toHaveLength(1);
        expect(queues[0]).toMatchObject({ id: 'queue-3', event: { type: 'queue', size: 3 } });
    });

    it('rewrites a message that grew without changing the window shape', async () => {
        // Claude streams into one message: the id, count and seq stay put while the text grows.
        // The cache must follow the text, not treat the save as a no-op.
        const session = { ...makeSession('claude'), id: 'sess-stream' };
        const messages = makeMessages(2);
        await saveMessageCache(session, messages, createReducer(), 10);
        const grown: Message = { ...(messages[0] as Extract<Message, { kind: 'user-text' }>), text: 'Message 0, now much longer' };
        await saveMessageCache(session, [grown, messages[1]], createReducer(), 10);

        const stored = await db.getSessionMessages(session.id);
        expect((stored.find((message) => message.id === 'm0') as { text?: string } | undefined)?.text)
            .toBe('Message 0, now much longer');
    });

    it('rewrites when a message gains seq or settles its pending marker', async () => {
        const session = { ...makeSession('claude'), id: 'sess-fingerprint-fields' };
        const messages = makeMessages(1);
        await saveMessageCache(session, messages, createReducer(), 5);
        const settled: Message = { ...(messages[0] as Extract<Message, { kind: 'user-text' }>), seq: 5, pending: true };
        await saveMessageCache(session, [settled], createReducer(), 5);

        const stored = await db.getSessionMessages(session.id);
        expect(stored[0]).toMatchObject({ seq: 5, pending: true });
    });

    it('overwrites previous cache on second call', async () => {
        const session = makeSession('cursor');
        await saveMessageCache(session, makeMessages(3), createReducer(), 10);
        await saveMessageCache(session, makeMessages(7), createReducer(), 20);

        const row = await db.getSessionCache(session.id);
        expect(row?.lastSeq).toBe(20);
        expect(await db.getSessionMessages(session.id)).toHaveLength(7);
    });
});

describe('clearMessageCache', () => {
    let db: MemorySessionCacheDB;

    beforeEach(() => {
        db = new MemorySessionCacheDB();
        overrideSessionCacheDB(db);
    });

    afterEach(() => {
        resetSessionCacheDB();
    });

    it('clears an existing cursor session cache', async () => {
        const session = makeSession('cursor');
        await saveMessageCache(session, makeMessages(5), createReducer(), 30);
        await clearMessageCache(session.id);
        expect(await db.getSessionCache(session.id)).toBeNull();
        expect(await db.getSessionMessages(session.id)).toEqual([]);
    });

    it('writes again after a clear even when the rebuilt window matches the previous one', async () => {
        const session = makeSession('cursor');
        await saveMessageCache(session, makeMessages(2), createReducer(), 3);
        await clearMessageCache(session.id);
        await saveMessageCache(session, makeMessages(2), createReducer(), 3);
        expect(await db.getSessionCache(session.id)).not.toBeNull();
        expect(await db.getSessionMessages(session.id)).toHaveLength(2);
    });

    it('is safe to call when there is nothing to clear', async () => {
        await expect(clearMessageCache('nonexistent-session')).resolves.toBeUndefined();
    });

    it('only clears the targeted session', async () => {
        const sess1 = makeSession('cursor');
        const sess2 = { ...makeSession('cursor'), id: 'sess-456' };

        await saveMessageCache(sess1, makeMessages(3), createReducer(), 5);
        await saveMessageCache(sess2, makeMessages(2), createReducer(), 6);

        await clearMessageCache(sess1.id);

        expect(await db.getSessionCache(sess1.id)).toBeNull();
        expect(await db.getSessionCache(sess2.id)).not.toBeNull();
    });
});

describe('clearAllMessageCaches', () => {
    let db: MemorySessionCacheDB;

    beforeEach(() => {
        db = new MemorySessionCacheDB();
        overrideSessionCacheDB(db);
    });

    afterEach(() => {
        resetSessionCacheDB();
    });

    it('clears all cached sessions', async () => {
        for (let i = 0; i < 4; i++) {
            const s = { ...makeSession('cursor'), id: `sess-${i}` };
            await saveMessageCache(s, makeMessages(i + 1), createReducer(), i);
        }

        await clearAllMessageCaches();

        for (let i = 0; i < 4; i++) {
            expect(await db.getSessionCache(`sess-${i}`)).toBeNull();
        }
    });
});

// ---------------------------------------------------------------------------
// Load → save → load round-trip with live ReducerState
// ---------------------------------------------------------------------------

describe('load → save → load round-trip', () => {
    let db: MemorySessionCacheDB;

    beforeEach(() => {
        db = new MemorySessionCacheDB();
        overrideSessionCacheDB(db);
    });

    afterEach(() => {
        resetSessionCacheDB();
    });

    it('preserves the ReducerState Maps of the messages it saves', async () => {
        const session = makeSession('cursor');
        const reducerState = createReducer();
        // `m1` is one of the two messages saved, so its entries survive; `msgA` is not, and the
        // entry goes with it — a state entry for a message the window does not hold describes
        // nothing the load can use, and it is what made the stored state as long as the session.
        reducerState.toolIdToMessageId.set('toolA', 'm1');
        reducerState.toolIdToMessageId.set('toolB', 'msgA');
        reducerState.lastThinkingMessageId = 'thinkX';
        reducerState.tracerState.processedIds.add('m1');
        reducerState.tracerState.processedIds.add('processed1');

        await saveMessageCache(session, makeMessages(2), reducerState, 99);
        const loaded = await loadMessageCache(session);

        expect(loaded?.reducerState.toolIdToMessageId.get('toolA')).toBe('m1');
        expect(loaded?.reducerState.toolIdToMessageId.has('toolB')).toBe(false);
        expect(loaded?.reducerState.lastThinkingMessageId).toBe('thinkX');
        expect(loaded?.reducerState.tracerState.processedIds.has('m1')).toBe(true);
        expect(loaded?.reducerState.tracerState.processedIds.has('processed1')).toBe(false);
        expect(loaded?.lastSeq).toBe(99);
        expect(loaded?.messages).toHaveLength(2);
    });

    it('preserves running tool call state for cross-request continuity', async () => {
        const session = makeSession('cursor');
        const reducerState = createReducer();
        reducerState.messages.set('m1', {
            id: 'm1',
            realID: 'r1',
            createdAt: 500,
            role: 'agent',
            text: null,
            event: null,
            tool: {
                name: 'Bash',
                state: 'running',
                input: { command: 'sleep 5' },
                createdAt: 500,
                startedAt: 501,
                completedAt: null,
                description: null,
                result: undefined,
            },
        });
        reducerState.toolIdToMessageId.set('r1', 'm1');

        // The window it is saved with, because that is what the state is kept against: `m1` is in
        // it, so its running tool survives the round trip.
        await saveMessageCache(session, makeMessages(2), reducerState, 10);
        const loaded = await loadMessageCache(session);

        const tool = loaded?.reducerState.messages.get('m1')?.tool;
        expect(tool?.state).toBe('running');
        expect(tool?.name).toBe('Bash');
        expect(loaded?.reducerState.toolIdToMessageId.get('r1')).toBe('m1');
    });
});
