import { describe, expect, it } from 'vitest';
import { overrideHotWindowStore, type HotWindowStore } from '../cache/hotWindow';
import { clearAllAgentApiCache, loadAgentApiCachedState, overrideAgentApiCacheLimitsForTests, saveAgentApiCachedState } from './cache';
import type { AgentApiSessionState } from './store';

class MemoryStore implements HotWindowStore {
    readonly data = new Map<string, string>();
    getString(key: string): string | undefined { return this.data.get(key); }
    set(key: string, value: string): void { this.data.set(key, value); }
    delete(key: string): void { this.data.delete(key); }
    getAllKeys(): string[] { return [...this.data.keys()]; }
}

function memoryStore(): MemoryStore {
    return new MemoryStore();
}

function state(sessionId: string, runIds: string[]): AgentApiSessionState {
    return {
        sessionId,
        availability: 'available',
        bootstrap: {
            agent: { id: sessionId, workspaceId: '/work', status: 'idle' },
            mode: { providerId: 'happy', modelId: 'm', effort: 'medium', serviceTier: null, permissionMode: 'auto' },
            draft: null,
            pending: [],
            subagents: [],
            context: null,
            slashCommands: [],
            cursor: '1',
        },
        runs: runIds.map((id) => ({ id, status: 'completed' as const, startedAt: 1, endedAt: 2, messages: [] })),
        pending: [],
        questions: {},
        loading: false,
        error: null,
        lastCursor: '1',
        lastSyncedAt: 10,
        messageEventSeq: {},
        hasMore: false,
        loadingOlder: false,
        olderError: null,
    };
}

describe('Agent API snapshot cache', () => {
    it('round-trips the last snapshot without the transient loading flags', () => {
        const store = memoryStore();
        overrideHotWindowStore(store);
        overrideAgentApiCacheLimitsForTests(null);
        const withConfig = {
            ...state('s1', ['r1', 'r2']),
            config: { capabilities: ['route-switch'], providers: {} },
        };
        const cached = saveAgentApiCachedState('s1', withConfig);
        expect(cached).toBeUndefined();
        const restored = loadAgentApiCachedState('s1');
        expect(restored).toMatchObject({
            sessionId: 's1',
            availability: 'available',
            config: { capabilities: ['route-switch'], providers: {} },
            runs: [{ id: 'r1' }, { id: 'r2' }],
            loading: false,
            loadingOlder: false,
            olderError: null,
        });
        clearAllAgentApiCache();
        expect(loadAgentApiCachedState('s1')).toBeNull();
        overrideHotWindowStore(null);
    });

    it('retires v1 snapshots that may contain Latin-1 mojibake', () => {
        const store = memoryStore();
        overrideHotWindowStore(store);
        store.data.set('agent-api-state:s1', JSON.stringify({
            v: 1,
            savedAt: 1,
            state: {
                sessionId: 's1',
                availability: 'available',
                bootstrap: state('s1', []).bootstrap,
                runs: [],
                pending: [],
                questions: {},
                lastCursor: '1',
                lastSyncedAt: 1,
                messageEventSeq: {},
                hasMore: false,
            },
        }));
        expect(loadAgentApiCachedState('s1')).toBeNull();
        overrideHotWindowStore(null);
    });

    it('drops older runs when a snapshot exceeds its per-session budget', () => {
        const store = memoryStore();
        overrideHotWindowStore(store);
        overrideAgentApiCacheLimitsForTests({ sessions: 8, bytes: 1_000_000, perSession: 850 });
        const big = state('s1', ['old-1', 'old-2', 'new']);
        big.runs[2]!.messages = [{ id: 'm', role: 'agent', createdAt: 1, metadata: {}, content: [{ type: 'text', text: 'x'.repeat(200) }] }] as never;
        saveAgentApiCachedState('s1', big);
        const restored = loadAgentApiCachedState('s1');
        expect(restored?.runs.map((run) => run.id)).toEqual(['new']);
        overrideHotWindowStore(null);
        overrideAgentApiCacheLimitsForTests(null);
    });
});
