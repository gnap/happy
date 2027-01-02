import { PassThrough } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    capabilities: {} as Record<string, unknown>,
    connection: null as any,
}));

vi.mock('@agentclientprotocol/sdk', () => {
    class MockClientSideConnection {
        client: any;
        constructor(clientFactory: (agent: unknown) => unknown) {
            this.client = clientFactory({});
            mocks.connection = this;
        }
        initialize = vi.fn(async () => ({ agentCapabilities: mocks.capabilities }));
        authenticate = vi.fn(async () => ({}));
        unstable_resumeSession = vi.fn(async (params: { sessionId: string }) => ({
            configOptions: [],
            modes: { availableModes: [], currentModeId: 'default' },
            models: { availableModels: [], currentModelId: 'default' },
        }));
        loadSession = vi.fn(async (params: { sessionId: string }) => {
            this.client.sessionUpdate({
                update: {
                    sessionUpdate: 'agent_message_chunk',
                    content: { type: 'text', text: 'replayed history must be suppressed' },
                },
            });
            return { configOptions: [] };
        });
        newSession = vi.fn(async () => ({ sessionId: 'fresh-session', configOptions: [] }));
        cancel = vi.fn(async () => {});
    }
    return {
        ClientSideConnection: MockClientSideConnection,
        ndJsonStream: vi.fn(() => ({})),
    };
});

vi.mock('node:child_process', () => ({
    spawn: vi.fn(() => {
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        const child = {
            stdin,
            stdout,
            stderr,
            on: vi.fn(),
            once: vi.fn((event: string, callback: () => void) => {
                if (event === 'exit') queueMicrotask(callback);
            }),
            kill: vi.fn(() => true),
            exited: false,
        };
        return child;
    }),
}));

vi.mock('@/ui/logger', () => ({
    logger: { debug: vi.fn(), warn: vi.fn(), info: vi.fn(), error: vi.fn() },
}));

import { AcpBackend } from './AcpBackend';

function makeBackend() {
    return new AcpBackend({
        agentName: 'gemini',
        cwd: '/tmp',
        command: 'fake-acp',
        args: [],
        verbose: false,
    });
}

describe('AcpBackend sessions', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.capabilities = {};
        mocks.connection = null;
    });

    it('returns the actual ACP session id when it creates a new session', async () => {
        const backend = makeBackend();
        await expect(backend.startSession()).resolves.toEqual({ sessionId: 'fresh-session' });
        expect(mocks.connection.newSession).toHaveBeenCalledTimes(1);
        await backend.dispose();
    });

    it('resumes an existing session when session/resume is advertised', async () => {
        mocks.capabilities = { sessionCapabilities: { resume: {} }, loadSession: true };
        const backend = makeBackend();
        await expect(backend.startSession(undefined, { resumeSessionId: 'old-session' }))
            .resolves.toEqual({ sessionId: 'old-session' });
        expect(mocks.connection.unstable_resumeSession).toHaveBeenCalledWith(expect.objectContaining({
            sessionId: 'old-session',
            cwd: '/tmp',
        }));
        expect(mocks.connection.loadSession).not.toHaveBeenCalled();
        expect(mocks.connection.newSession).not.toHaveBeenCalled();
        await backend.dispose();
    });

    it('loads a legacy session without replaying its history', async () => {
        mocks.capabilities = { loadSession: true };
        const backend = makeBackend();
        const messages: any[] = [];
        backend.onMessage((message) => messages.push(message));
        await expect(backend.startSession(undefined, { resumeSessionId: 'old-session' }))
            .resolves.toEqual({ sessionId: 'old-session' });
        expect(mocks.connection.loadSession).toHaveBeenCalledTimes(1);
        expect(messages.some((message) => message.type === 'model-output')).toBe(false);
        await backend.dispose();
    });

    it('rejects a resume request when the agent advertises neither resume nor load', async () => {
        const backend = makeBackend();
        await expect(backend.startSession(undefined, { resumeSessionId: 'old-session' }))
            .rejects.toThrow('does not support session resume/load');
        expect(mocks.connection.newSession).not.toHaveBeenCalled();
        await backend.dispose();
    });
});
