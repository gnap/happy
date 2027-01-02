import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
    const session = {
        sessionId: 'uid-local-1',
        onUserMessage: vi.fn(),
        setThinking: vi.fn(),
        getPresence: vi.fn(() => ({ thinking: false, thinkingAt: 0, startedAt: 0 })),
        sendSessionProtocolMessage: vi.fn(),
        sendSessionEvent: vi.fn(),
        updateMetadata: vi.fn(async () => {}),
        updateAgentState: vi.fn(),
        getMetadata: vi.fn(() => ({})),
        getAgentState: vi.fn(() => ({})),
        sendSessionDeath: vi.fn(),
        flush: vi.fn(async () => {}),
        close: vi.fn(async () => {}),
        rpcHandlerManager: { registerHandler: vi.fn() },
    };
    return {
        session,
        mockReadSettings: vi.fn(async () => ({ machineId: 'machine-1' })),
        mockApiCreate: vi.fn(),
        mockSetupOfflineReconnection: vi.fn(),
        mockNotifyDaemonSessionStarted: vi.fn(async (..._args: any[]) => ({})),
        mockNotifyDaemonSessionEnding: vi.fn(async () => {}),
        mockStartUnixSocketClient: vi.fn((..._args: any[]) => () => {}),
        mockReportLanDelivery: vi.fn(),
        mockStartHappyServer: vi.fn(async () => ({ url: 'http://127.0.0.1:9999', stop: vi.fn() })),
        mockRegisterKillSessionHandler: vi.fn((_rpc: unknown, handler: () => Promise<void>) => {
            mocks.killHandler = handler;
        }),
        killHandler: null as null | (() => Promise<void>),
        mockLogger: { debug: vi.fn(), debugLargeJson: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), getLogPath: vi.fn(() => '/tmp/log') },
    };
});

vi.mock('ink', () => ({ render: vi.fn(() => ({ unmount: vi.fn() })) }));
vi.mock('@/configuration', () => ({
    configuration: { happyHomeDir: '/tmp/happy-test', serverUrl: 'http://127.0.0.1:1', currentCliVersion: 'test' },
}));
vi.mock('@/ui/logger', () => ({ logger: mocks.mockLogger }));
vi.mock('@/persistence', () => ({
    readSettings: mocks.mockReadSettings,
    writeSessionPidFile: vi.fn(),
    removeSessionPidFile: vi.fn(),
}));
vi.mock('@/daemon/run', () => ({ initialMachineMetadata: { host: 'host', platform: 'darwin', happyCliVersion: 'test', homeDir: '/tmp', happyHomeDir: '/tmp/.happy', happyLibDir: '/tmp/happy' } }));
vi.mock('@/utils/createSessionMetadata', () => ({
    createSessionMetadata: vi.fn(() => ({
        state: { controlledByUser: false },
        metadata: { path: '/tmp/repo', host: 'host', version: 'test', os: 'darwin', machineId: 'machine-1' },
    })),
}));
vi.mock('./profileCodexHome', () => ({
    adoptCodexHomeContents: vi.fn(),
    findCodexHomeForThread: vi.fn(() => undefined),
    profileCodexAuthHomeDir: vi.fn(() => '/tmp/auth'),
    readProfileCodexConfig: vi.fn(() => undefined),
    writeProfileCodexHome: vi.fn(() => '/tmp/codex-home'),
}));
vi.mock('./codexAppServerClient', () => ({
    CodexAppServerClient: class {
        sandboxEnabled = false;
        threadId = undefined;
        async connect() {}
        async disconnect() {}
        async interruptTurn() {}
        setApprovalHandler() {}
        setEventHandler() {}
        hasActiveThread() { return false; }
        supportsGoalActions() { return false; }
        async listBackgroundTerminals() { return []; }
        async listSkills() { return { skills: [] }; }
        async startThread() { return { threadId: 'thread-1' }; }
        async resumeThread() { return { threadId: 'thread-1' }; }
        async sendTurnAndWait() { return {}; }
        async compactThread() {}
        async startReview() { return {}; }
        async getGoal() { return { goal: null }; }
        async setGoal() { return { goal: null }; }
        async clearGoal() {}
    },
}));
vi.mock('./utils/permissionHandler', () => ({
    CodexPermissionHandler: class {
        updateSession() {}
        approvePending() {}
        reset() {}
        async handleToolCall() { return { behavior: 'allow' }; }
    },
}));
vi.mock('./utils/reasoningProcessor', () => ({
    ReasoningProcessor: class { abort() {} processDelta() {} },
}));
vi.mock('./utils/diffProcessor', () => ({
    DiffProcessor: class { reset() {} processDiff() {} },
}));
vi.mock('@/utils/MessageQueue2', () => ({
    MessageQueue2: class {
        setOnSizeChange() {}
        push() {}
        pushIsolated() {}
        close() {}
        size() { return 0; }
        async waitForMessagesAndGetAsString() { return null; }
    },
}));
vi.mock('@/projectPath', () => ({ projectPath: () => '/tmp/happy' }));
vi.mock('@/utils/networkProxy', () => ({
    applyNetworkProxyPolicy: vi.fn(),
    networkProxySettled: vi.fn(async () => {}),
    reassertNetworkProxy: vi.fn(),
    resetNetworkProxyPolicy: vi.fn(async () => {}),
}));
vi.mock('@/utils/profileEnv', () => ({ initialProfileIdFromEnv: () => null, initialSmartProfileIdFromEnv: () => undefined }));
vi.mock('@/claude/utils/startHappyServer', () => ({ startHappyServer: mocks.mockStartHappyServer }));
vi.mock('@/daemon/controlClient', () => ({
    notifyDaemonSessionStarted: mocks.mockNotifyDaemonSessionStarted,
    notifyDaemonSessionEnding: mocks.mockNotifyDaemonSessionEnding,
}));
vi.mock('@/daemon/unixSocketClient', () => ({
    startUnixSocketClient: mocks.mockStartUnixSocketClient,
    reportLanDelivery: mocks.mockReportLanDelivery,
}));
vi.mock('@/claude/registerKillSessionHandler', () => ({
    registerKillSessionHandler: mocks.mockRegisterKillSessionHandler,
}));
vi.mock('@/utils/caffeinate', () => ({ stopCaffeinate: vi.fn() }));
vi.mock('@/utils/setupOfflineReconnection', () => ({
    setupOfflineReconnection: mocks.mockSetupOfflineReconnection,
}));
vi.mock('@/bridge/adapter', () => ({
    BridgeSessionAdapter: class {
        token = null;
        start() {}
        async stop() {}
    },
}));
vi.mock('@/api/api', () => ({
    ApiClient: { create: mocks.mockApiCreate },
}));

import { runCodex } from './runCodex';

describe('runCodex local-first startup', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.killHandler = null;
        process.env.HAPPY_LOCAL_FIRST = '1';
        delete process.env.OPENAI_API_KEY;
        delete process.env.CODEX_API_KEY;
        mocks.mockSetupOfflineReconnection.mockImplementation(() => ({
            session: mocks.session,
            reconnectionHandle: { cancel: vi.fn() },
            isOffline: true,
        }));
    });

    it('starts from loadLocalSession without waiting for server create and reports local identity', async () => {
        const localSession = {
            id: 'uid-local-1',
            sessionUid: 'uid-local-1',
            tag: 'tag-local-1',
            site: 'machine-1',
            localFirst: true,
            seq: 0,
            metadata: { path: '/tmp/repo' },
            metadataVersion: 0,
            agentState: null,
            agentStateVersion: 0,
            encryptionKey: new Uint8Array(32),
            encryptionVariant: 'legacy' as const,
        };
        const loadLocalSession = vi.fn(() => localSession);
        const getOrCreateSession = vi.fn(() => new Promise(() => {}));
        mocks.mockApiCreate.mockResolvedValue({
            getOrCreateMachine: vi.fn(async () => ({})),
            getOrCreateSession,
            loadLocalSession,
        });

        const previousLocalFirst = process.env.HAPPY_LOCAL_FIRST;
        try {
            await runCodex({
                credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
                startedBy: 'daemon',
                noSandbox: true,
            });
        } finally {
            if (previousLocalFirst === undefined) delete process.env.HAPPY_LOCAL_FIRST;
            else process.env.HAPPY_LOCAL_FIRST = previousLocalFirst;
        }

        expect(loadLocalSession).toHaveBeenCalled();
        expect(getOrCreateSession).toHaveBeenCalled();
        expect(mocks.mockSetupOfflineReconnection).toHaveBeenCalledWith(expect.objectContaining({
            response: localSession,
            localFirst: true,
        }));
        const hello = mocks.mockStartUnixSocketClient.mock.calls.at(-1)?.[0];
        expect(hello).toMatchObject({
            sessionUid: 'uid-local-1',
            localFirst: true,
        });
        expect(hello?.adopted).toBeUndefined();
        expect(mocks.mockNotifyDaemonSessionStarted.mock.calls.at(-1)?.[2]).toMatchObject({
            sessionUid: 'uid-local-1',
            localFirst: true,
        });
    });
});
