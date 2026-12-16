import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const state = vi.hoisted(() => ({ happyHome: '/tmp/happy-setup-offline-test' }));

vi.mock('@/configuration', () => ({
    configuration: {
        serverUrl: 'https://server.test',
        get happyHomeDir() {
            return state.happyHome;
        },
    },
    serverHttpsAgent: {},
}));

vi.mock('@/utils/time', () => ({
    delay: vi.fn(async () => undefined),
}));

vi.mock('@/ui/logger', () => ({
    logger: { debug: vi.fn(), debugLargeJson: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import type { ApiClient } from '@/api/api';
import type { ApiSessionClient } from '@/api/apiSession';
import type { AgentState, Metadata, Session } from '@/api/types';
import { setupOfflineReconnection } from './setupOfflineReconnection';

const KEY = new Uint8Array(32).fill(7);

function metadata(paths: Partial<Metadata> = {}): Metadata {
    return {
        path: '/tmp/repo',
        host: 'dev',
        homeDir: '/tmp',
        happyHomeDir: '/tmp/.happy',
        happyLibDir: '/tmp/.happy/lib',
        happyToolsDir: '/tmp/.happy/tools',
        ...paths,
    } as Metadata;
}

function makeSession(overrides: Partial<Session> = {}): Session {
    return {
        id: 'server-1',
        tag: 'tag-1',
        site: 'machine-1',
        sessionUid: 'uid-1',
        serverSessionId: 'server-1',
        seq: 5,
        metadata: metadata(),
        metadataVersion: 2,
        agentState: { controlledByUser: false },
        agentStateVersion: 3,
        encryptionKey: KEY,
        encryptionVariant: 'legacy',
        ...overrides,
    };
}

async function waitFor(check: () => void, timeoutMs = 2000) {
    const startedAt = Date.now();
    let lastError: unknown;
    while (Date.now() - startedAt < timeoutMs) {
        try {
            check();
            return;
        } catch (error) {
            lastError = error;
            await new Promise((resolve) => setTimeout(resolve, 5));
        }
    }
    throw lastError;
}

describe('setupOfflineReconnection', () => {
    let happyHome: string;

    beforeEach(() => {
        happyHome = mkdtempSync(join(tmpdir(), 'happy-setup-offline-'));
        state.happyHome = happyHome;
        vi.clearAllMocks();
    });

    afterEach(() => {
        rmSync(happyHome, { recursive: true, force: true });
    });

    it('starts local-first on the stub and adopts the server session with the state it accumulated', async () => {
        let resolveServer!: (session: Session | null) => void;
        const serverAnswer = new Promise<Session | null>((resolve) => { resolveServer = resolve; });
        const local = makeSession({
            id: 'uid-1',
            serverSessionId: undefined,
            localFirst: true,
            metadata: metadata({ path: '/tmp/local' }),
            agentState: { lanSocket: true },
        });
        const server = makeSession();
        const getOrCreateSession = vi.fn();
        const sessionSyncClient = vi.fn(() => ({ sessionId: 'server-1' }) as unknown as ApiSessionClient);
        const api = {
            getOrCreateSession,
            sessionSyncClient,
            resolveSessionEncryption: () => ({ encryptionKey: KEY, encryptionVariant: 'legacy' as const }),
        } as unknown as ApiClient;
        const onSessionSwap = vi.fn();

        const result = setupOfflineReconnection({
            api,
            sessionTag: 'tag-1',
            metadata: local.metadata,
            state: local.agentState!,
            response: local,
            serverAnswer,
            localFirst: true,
            site: 'machine-1',
            onSessionSwap,
        });

        expect(result.session.sessionId).toBe('uid-1');
        result.session.updateMetadata((current) => ({ ...current, currentModelCode: 'sonnet' }));
        result.session.updateAgentState((current) => ({ ...current, lanSocket: true }));

        resolveServer(server);
        await waitFor(() => expect(onSessionSwap).toHaveBeenCalledTimes(1));

        expect(getOrCreateSession).not.toHaveBeenCalled();
        expect(sessionSyncClient).toHaveBeenCalledTimes(1);
        const [adopted, websocketOnly] = sessionSyncClient.mock.calls[0] as unknown as [Session, boolean];
        expect(websocketOnly).toBe(true);
        expect(adopted.id).toBe('server-1');
        expect(adopted.metadata).toMatchObject({ currentModelCode: 'sonnet' });
        expect(adopted.agentState).toMatchObject({ lanSocket: true });
        expect(result.isOffline).toBe(true);
    });

    it('retries the create when the first answer is still pending', async () => {
        const local = makeSession({
            id: 'uid-1',
            serverSessionId: undefined,
            localFirst: true,
        });
        const server = makeSession();
        const getOrCreateSession = vi.fn(async () => server);
        const sessionSyncClient = vi.fn(() => ({ sessionId: 'server-1' }) as unknown as ApiSessionClient);
        const api = {
            getOrCreateSession,
            sessionSyncClient,
            resolveSessionEncryption: () => ({ encryptionKey: KEY, encryptionVariant: 'legacy' as const }),
        } as unknown as ApiClient;
        const onSessionSwap = vi.fn();

        setupOfflineReconnection({
            api,
            sessionTag: 'tag-1',
            metadata: local.metadata,
            state: local.agentState!,
            response: local,
            serverAnswer: Promise.resolve(null),
            localFirst: true,
            site: 'machine-1',
            onSessionSwap,
        });

        await waitFor(() => expect(onSessionSwap).toHaveBeenCalledTimes(1));
        expect(getOrCreateSession).toHaveBeenCalledTimes(1);
        const [opts] = getOrCreateSession.mock.calls[0] as unknown as [{ metadata: Metadata; state: AgentState | null }];
        expect(opts.metadata.path).toBe('/tmp/repo');
    });
});
