import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const sessionHandlers = new Map<string, (params: any) => Promise<any> | any>();
  let userMessageHandler: ((message: any) => void) | null = null;
  let killHandler: (() => Promise<void>) | null = null;
  let agentState: Record<string, unknown> = {};
  let sessionMetadata: Record<string, unknown> | null = null;

  const mockSession = {
    sessionId: 'session-1',
    getMetadata: vi.fn(() => sessionMetadata),
    onUserMessage: vi.fn((handler: (message: any) => void) => {
      userMessageHandler = handler;
    }),
    setThinking: vi.fn(),
    getPresence: vi.fn(() => ({ thinking: false, thinkingAt: 0, startedAt: 0 })),
    sendSessionProtocolMessage: vi.fn(),
    sendSessionEvent: vi.fn(),
    updateMetadata: vi.fn((..._args: any[]) => Promise.resolve()),
    updateSubagent: vi.fn(),
    sendSessionDeath: vi.fn(),
    flush: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    updateAgentState: vi.fn((handler: (state: Record<string, unknown>) => Record<string, unknown>) => {
      agentState = handler(agentState);
    }),
    rpcHandlerManager: {
      registerHandler: vi.fn((name: string, handler: (params: any) => Promise<any> | any) => {
        sessionHandlers.set(name, handler);
      }),
    },
  };

  const backendState = {
    listeners: [] as Array<(message: any) => void>,
    prompts: [] as Array<{ sessionId: string; prompt: string }>,
    setConfigOptionCalls: [] as Array<{ configId: string; value: string }>,
    setModeCalls: [] as string[],
    setModelCalls: [] as string[],
    startSessionMessages: [] as any[],
    startSessionCalls: 0,
    startSessionOptions: [] as Array<{ resumeSessionId?: string } | undefined>,
    failStartSessionWhenResuming: false,
    failStartSessionAttempts: 0,
    cancelCalls: [] as string[],
    disposeCalls: 0,
    constructorArgs: null as any,
    /** When true, sendPrompt stays pending until releasePrompt is called. */
    holdPrompt: false,
    releasePrompt: null as null | (() => void),
  };

  return {
    mockReadSettings: vi.fn(async () => ({ machineId: 'machine-1', sandboxConfig: undefined })),
    mockApiCreate: vi.fn(),
    mockGetOrCreateMachine: vi.fn(async () => ({})),
    mockGetOrCreateSession: vi.fn(async () => ({ id: 'session-1' })),
    mockSetupOfflineReconnection: vi.fn(),
    mockNotifyDaemonSessionStarted: vi.fn(async () => ({ error: null })),
    mockResolveDaemonProfile: vi.fn(async () => null),
    mockSelectDaemonSmartProfileDetailed: vi.fn(async (): Promise<any> => null),
    mockStartHappyServer: vi.fn(),
    mockBridgeConstructor: vi.fn(),
    mockBridgeStart: vi.fn(),
    mockBridgeStop: vi.fn(async () => {}),
    mockBridgeTurnStarted: vi.fn(),
    mockBridgeTurnCompleted: vi.fn(),
    mockBridgeTurnFailed: vi.fn(),
    mockProjectPath: vi.fn(() => '/tmp/happy'),
    mockSetBackend: vi.fn(),
    mockKillRegister: vi.fn((_rpc: unknown, handler: () => Promise<void>) => {
      killHandler = handler;
    }),
    mockStartUnixSocketClient: vi.fn(() => vi.fn()),
    mockReportLanDelivery: vi.fn(),
    getAgentState: () => agentState,
    resetAgentState: () => { agentState = {}; },
    setSessionMetadata: (metadata: Record<string, unknown> | null) => { sessionMetadata = metadata; },
    mockLoggerDebug: vi.fn(),
    mockConsoleLog: vi.spyOn(console, 'log').mockImplementation(() => {}),
    sessionHandlers,
    getUserMessageHandler: () => userMessageHandler,
    setUserMessageHandler: (handler: ((message: any) => void) | null) => {
      userMessageHandler = handler;
    },
    getKillHandler: () => killHandler,
    setKillHandler: (handler: (() => Promise<void>) | null) => {
      killHandler = handler;
    },
    mockSession,
    backendState,
  };
});

vi.mock('@/persistence', async () => {
  const actual = await vi.importActual<typeof import('@/persistence')>('@/persistence');
  return {
    ...actual,
    readSettings: mocks.mockReadSettings,
  };
});

vi.mock('@/api/api', () => ({
  ApiClient: {
    create: mocks.mockApiCreate,
  },
}));

vi.mock('@/daemon/run', () => ({
  initialMachineMetadata: { host: 'host', platform: 'darwin', happyCliVersion: 'test', homeDir: '/tmp', happyHomeDir: '/tmp/.happy', happyLibDir: '/tmp/happy' },
}));

vi.mock('@/utils/setupOfflineReconnection', () => ({
  setupOfflineReconnection: mocks.mockSetupOfflineReconnection,
}));

vi.mock('@/daemon/controlClient', () => ({
  notifyDaemonSessionStarted: mocks.mockNotifyDaemonSessionStarted,
}));

vi.mock('@/daemon/unixSocketClient', () => ({
  startUnixSocketClient: mocks.mockStartUnixSocketClient,
  reportLanDelivery: mocks.mockReportLanDelivery,
  resolveDaemonProfile: mocks.mockResolveDaemonProfile,
  selectDaemonSmartProfileDetailed: mocks.mockSelectDaemonSmartProfileDetailed,
}));

vi.mock('@/claude/registerKillSessionHandler', () => ({
  registerKillSessionHandler: mocks.mockKillRegister,
}));

vi.mock('@/claude/utils/startHappyServer', () => ({
  startHappyServer: mocks.mockStartHappyServer,
}));

vi.mock('@/bridge/adapter', () => ({
  BridgeSessionAdapter: class MockBridgeSessionAdapter {
    token: string | null = 'bridge-token';

    constructor(options: any) {
      mocks.mockBridgeConstructor(options);
    }

    start = mocks.mockBridgeStart;
    stop = mocks.mockBridgeStop;
    turnStarted = mocks.mockBridgeTurnStarted;
    turnCompleted = mocks.mockBridgeTurnCompleted;
    turnFailed = mocks.mockBridgeTurnFailed;
  },
}));

vi.mock('@/projectPath', () => ({
  projectPath: mocks.mockProjectPath,
}));

vi.mock('@/utils/serverConnectionErrors', () => ({
  connectionState: {
    setBackend: mocks.mockSetBackend,
  },
}));

vi.mock('@/ui/logger', () => ({
  logger: {
    debug: mocks.mockLoggerDebug,
  },
}));

vi.mock('./AcpBackend', () => ({
  AcpBackend: class MockAcpBackend {
    constructor(args: any) {
      mocks.backendState.constructorArgs = args;
    }

    onMessage(handler: (message: any) => void) {
      mocks.backendState.listeners.push(handler);
    }

    offMessage(handler: (message: any) => void) {
      mocks.backendState.listeners = mocks.backendState.listeners.filter((item) => item !== handler);
    }

    async startSession(_initialPrompt?: string, options?: { resumeSessionId?: string }) {
      mocks.backendState.startSessionCalls += 1;
      mocks.backendState.startSessionOptions.push(options);
      if (options?.resumeSessionId && mocks.backendState.failStartSessionWhenResuming) {
        throw new Error('resume failed');
      }
      if (mocks.backendState.failStartSessionAttempts > 0) {
        mocks.backendState.failStartSessionAttempts -= 1;
        const error = new Error('Authentication required — Antigravity needs GEMINI_API_KEY in its profile, or a Google login in agy');
        for (const listener of mocks.backendState.listeners) {
          listener({ type: 'status', status: 'error', detail: error.message });
        }
        throw error;
      }
      for (const message of mocks.backendState.startSessionMessages) {
        for (const listener of mocks.backendState.listeners) {
          listener(message);
        }
      }
      return { sessionId: options?.resumeSessionId ?? 'acp-session-1' };
    }

    async sendPrompt(sessionId: string, prompt: string) {
      mocks.backendState.prompts.push({ sessionId, prompt });
      for (const listener of mocks.backendState.listeners) {
        listener({ type: 'status', status: 'running' });
      }
      if (mocks.backendState.holdPrompt) {
        await new Promise<void>((resolve) => {
          mocks.backendState.releasePrompt = resolve;
        });
      }
      for (const listener of mocks.backendState.listeners) {
        listener({ type: 'model-output', textDelta: 'hello' });
        listener({ type: 'tool-call', toolName: 'ReadFile', args: { path: 'README.md' }, callId: 'tool-1' });
        listener({ type: 'tool-result', toolName: 'ReadFile', result: { ok: true }, callId: 'tool-1' });
        listener({ type: 'status', status: 'idle' });
      }
    }

    async setSessionConfigOption(configId: string, value: string) {
      mocks.backendState.setConfigOptionCalls.push({ configId, value });
      return true;
    }

    async setSessionMode(modeId: string) {
      mocks.backendState.setModeCalls.push(modeId);
      return true;
    }

    async setSessionModel(modelId: string) {
      mocks.backendState.setModelCalls.push(modelId);
      return true;
    }

    async cancel(sessionId: string) {
      mocks.backendState.cancelCalls.push(sessionId);
      for (const listener of mocks.backendState.listeners) {
        listener({ type: 'status', status: 'stopped' });
      }
    }

    async dispose() {
      mocks.backendState.disposeCalls += 1;
    }
  },
}));

import { configuration } from '@/configuration';
import { isAcpAutoApproveMode, runAcp } from './runAcp';

describe('runAcp', () => {
  const stripAnsi = (line: string) => line.replace(/\u001b\[[0-9;]*m/g, '');
  const stripLogPrefix = (line: string) => stripAnsi(line).replace(/^\[\d{2}:\d{2}\] /, '');
  const consoleLines = () => mocks.mockConsoleLog.mock.calls
    .map((args) => args.map((arg) => String(arg)).join(' '))
    .map(stripLogPrefix);

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.sessionHandlers.clear();
    mocks.setUserMessageHandler(null);
    mocks.setKillHandler(null);
    mocks.resetAgentState();
    mocks.setSessionMetadata(null);
    mocks.backendState.listeners = [];
    mocks.backendState.prompts = [];
    mocks.backendState.setConfigOptionCalls = [];
    mocks.backendState.setModeCalls = [];
    mocks.backendState.setModelCalls = [];
    mocks.backendState.startSessionMessages = [];
    mocks.backendState.startSessionCalls = 0;
    mocks.backendState.startSessionOptions = [];
    mocks.backendState.failStartSessionWhenResuming = false;
    mocks.backendState.failStartSessionAttempts = 0;
    mocks.backendState.cancelCalls = [];
    mocks.backendState.disposeCalls = 0;
    mocks.backendState.constructorArgs = null;
    mocks.backendState.holdPrompt = false;
    mocks.backendState.releasePrompt = null;

    mocks.mockApiCreate.mockResolvedValue({
      getOrCreateMachine: mocks.mockGetOrCreateMachine,
      getOrCreateSession: mocks.mockGetOrCreateSession,
    });
    mocks.mockSetupOfflineReconnection.mockImplementation(() => ({
      session: mocks.mockSession,
      reconnectionHandle: { cancel: vi.fn() },
      isOffline: false,
    }));
    mocks.mockStartHappyServer.mockResolvedValue({
      url: 'http://127.0.0.1:9876',
      stop: vi.fn(),
    });
  });

  it('wires backend messages through mapper into session envelopes', async () => {
    const runPromise = runAcp({
      credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
      agentName: 'opencode',
      command: 'opencode',
      args: ['--acp'],
    });

    await vi.waitFor(() => {
      expect(mocks.getUserMessageHandler()).toBeTypeOf('function');
    });

    mocks.getUserMessageHandler()!({
      role: 'user',
      content: { type: 'text', text: 'Build a test plan' },
    });

    await vi.waitFor(() => {
      expect(mocks.backendState.prompts).toHaveLength(1);
    });

    await mocks.getKillHandler()!();
    await runPromise;

    expect(mocks.backendState.constructorArgs.command).toBe('opencode');
    expect(mocks.backendState.constructorArgs.args).toEqual(['--acp']);
    expect(mocks.backendState.prompts[0]).toEqual({
      sessionId: 'acp-session-1',
      prompt: 'Build a test plan',
    });

    const envelopeTypes = mocks.mockSession.sendSessionProtocolMessage.mock.calls.map(([envelope]) => envelope.ev.t);
    expect(envelopeTypes).toEqual(['turn-start', 'text', 'tool-call-start', 'tool-call-end', 'turn-end']);
    expect(mocks.mockSession.sendSessionEvent).toHaveBeenCalledWith({ type: 'ready' });
    expect(mocks.mockSession.close).toHaveBeenCalled();
    expect(consoleLines()).toEqual(expect.arrayContaining([
      'Happy Session ID: session-1',
      'Incoming prompt: Build a test plan',
      'Status: running',
      'Outgoing message: "hello"',
      'Tool: ReadFile started (callId=tool-1)',
      'Tool: ReadFile completed (callId=tool-1)',
      'Status: idle',
    ]));
  });

  it('joins the daemon LAN socket and declares lanSocket', async () => {
    const runPromise = runAcp({
      credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
      agentName: 'agy',
      command: 'agy',
      args: ['acp'],
    });

    await vi.waitFor(() => {
      expect(mocks.mockStartUnixSocketClient).toHaveBeenCalled();
    });
    expect((mocks.mockStartUnixSocketClient.mock.calls[0] as unknown[])[0]).toMatchObject({
      sessionId: 'session-1',
      pid: process.pid,
      sessionTag: expect.any(String),
    });
    expect(mocks.getAgentState()).toMatchObject({ lanSocket: true });

    await mocks.getKillHandler()!();
    await runPromise;
  });

  it('registers abort handler that cancels the ACP backend session', async () => {
    const runPromise = runAcp({
      credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
      agentName: 'gemini',
      command: 'gemini',
      args: ['--experimental-acp'],
    });

    await vi.waitFor(() => {
      expect(mocks.backendState.startSessionCalls).toBe(1);
    });

    const abortHandler = mocks.sessionHandlers.get('abort');
    expect(abortHandler).toBeTypeOf('function');

    await abortHandler!({});
    await vi.waitFor(() => {
      expect(mocks.backendState.cancelCalls).toEqual(['acp-session-1']);
    });

    await mocks.getKillHandler()!();
    await runPromise;
  });

  it('ends a cancelled turn with status cancelled, not failed', async () => {
    mocks.backendState.holdPrompt = true;
    const runPromise = runAcp({
      credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
      agentName: 'agy',
      command: 'agy',
      args: ['acp'],
    });

    await vi.waitFor(() => {
      expect(mocks.getUserMessageHandler()).toBeTypeOf('function');
    });

    mocks.getUserMessageHandler()!({
      role: 'user',
      content: { type: 'text', text: 'Take a long time' },
      meta: { permissionMode: 'yolo' },
    });
    await vi.waitFor(() => {
      expect(mocks.backendState.prompts).toHaveLength(1);
    });

    const abortHandler = mocks.sessionHandlers.get('abort');
    expect(abortHandler).toBeTypeOf('function');
    await abortHandler!({});
    // The real backend resolves sendPrompt when the cancel lands; release the mock the same way.
    mocks.backendState.releasePrompt?.();

    await vi.waitFor(() => {
      const statuses = mocks.mockSession.sendSessionProtocolMessage.mock.calls
        .map((call: any[]) => call[0]?.ev)
        .filter((ev: any) => ev?.t === 'turn-end')
        .map((ev: any) => ev.status);
      expect(statuses).toContain('cancelled');
      expect(statuses).not.toContain('failed');
    });

    await mocks.getKillHandler()!();
    await runPromise;
  });

  it('interrupts the running turn when the App sends a steering prompt', async () => {
    mocks.backendState.holdPrompt = true;
    const runPromise = runAcp({
      credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
      agentName: 'agy',
      command: 'agy',
      args: ['acp'],
    });

    await vi.waitFor(() => {
      expect(mocks.getUserMessageHandler()).toBeTypeOf('function');
    });

    mocks.getUserMessageHandler()!({
      role: 'user',
      content: { type: 'text', text: 'First prompt' },
      meta: { permissionMode: 'yolo' },
    });
    await vi.waitFor(() => {
      expect(mocks.backendState.prompts).toHaveLength(1);
    });

    mocks.getUserMessageHandler()!({
      role: 'user',
      content: { type: 'text', text: 'Steering prompt' },
      meta: { permissionMode: 'yolo', steering: true },
    });

    await vi.waitFor(() => {
      expect(mocks.backendState.cancelCalls).toHaveLength(1);
    });

    // Let the interrupted sendPrompt unwind; the queued steering prompt then becomes a turn.
    mocks.backendState.releasePrompt?.();
    await vi.waitFor(() => {
      const prompts = mocks.backendState.prompts.map((prompt) => prompt.prompt);
      expect(prompts).toHaveLength(2);
      // Antigravity has no generic system-prompt field; the first turn carries the memory
      // preamble. Steering cancelled and restarted the ACP session, so the new session gets
      // its own preamble with the steering prompt.
      expect(prompts[0]).toContain('Happy memory');
      expect(prompts[0]).toContain('First prompt');
      expect(prompts[1]).toContain('Happy memory');
      expect(prompts[1]).toContain('Steering prompt');
      const statuses = mocks.mockSession.sendSessionProtocolMessage.mock.calls
        .map((call: any[]) => call[0]?.ev)
        .filter((ev: any) => ev?.t === 'turn-end')
        .map((ev: any) => ev.status);
      expect(statuses).toContain('cancelled');
    });

    mocks.backendState.releasePrompt?.();
    await mocks.getKillHandler()!();
    await runPromise;
  });

  it('registers Antigravity with the bridge and queues inbound turns through ACP', async () => {
    const runPromise = runAcp({
      credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
      agentName: 'agy',
      command: 'agy',
      args: ['acp'],
    });

    await vi.waitFor(() => {
      expect(mocks.getUserMessageHandler()).toBeTypeOf('function');
      expect(mocks.mockStartHappyServer).toHaveBeenCalled();
    });

    const serverOptions = mocks.mockStartHappyServer.mock.calls[0][1] as any;
    const adapterOptions = mocks.mockBridgeConstructor.mock.calls[0][0];
    expect(adapterOptions).toMatchObject({
      peerId: expect.any(String),
      agent: 'agy',
      inboundUrl: 'http://127.0.0.1:9876',
      directory: process.cwd(),
    });
    expect(serverOptions.bridge).toMatchObject({ peerId: adapterOptions.peerId });
    expect(mocks.mockBridgeStart).toHaveBeenCalledTimes(1);

    const turn = {
      msgId: 'bridge-msg-1',
      from: { peerId: 'claude-peer', agent: 'claude', directory: '/repo' },
      text: 'Check the build',
    };
    const accepted = await serverOptions.bridge.onTurn(turn);
    expect(accepted).toEqual({ accepted: true, queued: true });
    const duplicate = await serverOptions.bridge.onTurn(turn);
    expect(duplicate).toEqual({ accepted: true, queued: false });

    await vi.waitFor(() => {
      expect(mocks.backendState.prompts).toHaveLength(1);
      expect(mocks.mockBridgeTurnCompleted).toHaveBeenCalledWith('bridge-msg-1');
    });
    expect(mocks.backendState.prompts[0].prompt).toContain(
      '[Happy bridge] message bridge-msg-1 from claude at /repo (peer claude-peer).'
    );
    expect(mocks.backendState.prompts[0].prompt).toContain('Check the build');
    expect(mocks.mockBridgeTurnStarted).toHaveBeenCalledWith('bridge-msg-1');

    await mocks.getKillHandler()!();
    await runPromise;

    expect(mocks.backendState.prompts).toHaveLength(1);
    expect(mocks.mockBridgeStop).toHaveBeenCalledTimes(1);
  });

  it('reports a failed bridge turn when its Antigravity turn is cancelled', async () => {
    mocks.backendState.holdPrompt = true;
    const runPromise = runAcp({
      credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
      agentName: 'agy',
      command: 'agy',
      args: ['acp'],
    });

    await vi.waitFor(() => {
      expect(mocks.getUserMessageHandler()).toBeTypeOf('function');
      expect(mocks.mockStartHappyServer).toHaveBeenCalled();
    });
    const serverOptions = mocks.mockStartHappyServer.mock.calls[0][1] as any;
    await serverOptions.bridge.onTurn({
      msgId: 'bridge-msg-2',
      from: { peerId: 'claude-peer', agent: 'claude' },
      text: 'Cancel me',
    });
    await vi.waitFor(() => {
      expect(mocks.backendState.prompts).toHaveLength(1);
    });

    await mocks.sessionHandlers.get('abort')!({});
    mocks.backendState.releasePrompt?.();

    await vi.waitFor(() => {
      expect(mocks.mockBridgeTurnFailed).toHaveBeenCalledWith('bridge-msg-2', 'agy turn cancelled');
    });

    await mocks.getKillHandler()!();
    await runPromise;
  });

  it('does not attach non-Antigravity ACP runners to the bridge', async () => {
    const runPromise = runAcp({
      credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
      agentName: 'opencode',
      command: 'opencode',
      args: ['acp'],
    });

    await vi.waitFor(() => {
      expect(mocks.getUserMessageHandler()).toBeTypeOf('function');
      expect(mocks.mockStartHappyServer).toHaveBeenCalled();
    });
    const serverOptions = mocks.mockStartHappyServer.mock.calls[0][1] as any;
    expect(serverOptions.bridge).toBeUndefined();
    expect(mocks.mockBridgeConstructor).not.toHaveBeenCalled();
    expect(mocks.mockBridgeStart).not.toHaveBeenCalled();

    await mocks.getKillHandler()!();
    await runPromise;
  });

  it('emits thinking messages in default mode', async () => {
    const runPromise = runAcp({
      credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
      agentName: 'opencode',
      command: 'opencode',
      args: ['--acp'],
    });

    await vi.waitFor(() => {
      expect(mocks.getUserMessageHandler()).toBeTypeOf('function');
    });

    const listener = mocks.backendState.listeners[0];
    const prompts = mocks.backendState.prompts;
    if (!listener) {
      throw new Error('Expected backend listener to be registered');
    }

    mocks.getUserMessageHandler()!({
      role: 'user',
      content: { type: 'text', text: 'Think first' },
    });

    await vi.waitFor(() => {
      expect(mocks.backendState.prompts).toHaveLength(1);
    });

    listener({ type: 'event', name: 'thinking', payload: { text: 'Analyzing request' } });

    await mocks.getKillHandler()!();
    await runPromise;

    expect(prompts).toHaveLength(1);
    expect(consoleLines()).toEqual(expect.arrayContaining([
      'Thinking: "Analyzing request"',
    ]));
  });

  it('emits raw backend and envelope logs when verbose is enabled', async () => {
    const runPromise = runAcp({
      credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
      agentName: 'opencode',
      command: 'opencode',
      args: ['acp'],
      verbose: true,
    });

    await vi.waitFor(() => {
      expect(mocks.getUserMessageHandler()).toBeTypeOf('function');
    });

    mocks.getUserMessageHandler()!({
      role: 'user',
      content: { type: 'text', text: 'Run the command' },
    });

    await vi.waitFor(() => {
      expect(mocks.backendState.prompts).toHaveLength(1);
    });

    await mocks.getKillHandler()!();
    await runPromise;

    const lines = consoleLines();
    expect(lines.some((line) => line.startsWith('Outgoing raw backend message from opencode: '))).toBe(true);
    expect(lines.some((line) => line.startsWith('Incoming raw envelope for opencode: '))).toBe(true);
    expect(lines).toEqual(expect.arrayContaining([
      'Outgoing message: "hello"',
      'Tool: ReadFile started (callId=tool-1)',
    ]));
  });

  it('logs slash commands, modes, and models line by line when verbose is enabled', async () => {
    mocks.backendState.startSessionMessages = [
      {
        type: 'event',
        name: 'available_commands',
        payload: [
          { name: 'init', description: 'create/update AGENTS.md' },
          { name: 'review', description: 'review uncommitted changes' },
        ],
      },
      {
        type: 'event',
        name: 'modes_update',
        payload: {
          availableModes: [
            { id: 'build', name: 'build', description: 'Executes tools' },
            { id: 'plan', name: 'plan', description: 'Disallows edit tools' },
          ],
          currentModeId: 'build',
        },
      },
      {
        type: 'event',
        name: 'models_update',
        payload: {
          currentModelId: 'gemini-2.5-pro',
          availableModels: [
            { modelId: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
            { modelId: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' },
          ],
        },
      },
    ];

    const runPromise = runAcp({
      credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
      agentName: 'gemini',
      command: 'gemini',
      args: ['--experimental-acp'],
      verbose: true,
    });

    await vi.waitFor(() => {
      expect(mocks.backendState.startSessionCalls).toBe(1);
    });

    await mocks.getKillHandler()!();
    await runPromise;

    const lines = consoleLines();
    expect(lines).toEqual(expect.arrayContaining([
      'Outgoing slash commands from gemini (2):',
      '  /init - create/update AGENTS.md',
      '  /review - review uncommitted changes',
      'Outgoing modes from gemini (2), current=build:',
      '  mode=build name=build - Executes tools',
      '  mode=plan name=plan - Disallows edit tools',
      'Outgoing models from gemini (2), current=gemini-2.5-pro:',
      '  model=gemini-2.5-pro name=Gemini 2.5 Pro',
      '  model=gemini-2.5-flash name=Gemini 2.5 Flash',
    ]));
  });

  it('exits when backend reports terminal startup status', async () => {
    mocks.backendState.startSessionMessages = [
      { type: 'status', status: 'error', detail: 'spawn opencode ENOENT' },
    ];

    await runAcp({
      credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
      agentName: 'opencode',
      command: 'opencode',
      args: ['acp'],
    });

    expect(consoleLines()).toContain('Status: error: spawn opencode ENOENT');
    expect(mocks.mockSession.close).toHaveBeenCalled();
    expect(mocks.backendState.disposeCalls).toBe(1);
  });

  it('updates session metadata with ACP config options (models and operating modes)', async () => {
    mocks.backendState.startSessionMessages = [
      {
        type: 'event',
        name: 'config_options_update',
        payload: {
          configOptions: [
            {
              type: 'select',
              id: 'mode',
              name: 'Mode',
              category: 'mode',
              currentValue: 'code',
              options: [
                { value: 'ask', name: 'Ask', description: 'Q&A mode' },
                { value: 'code', name: 'Code', description: 'Implementation mode' },
              ],
            },
            {
              type: 'select',
              id: 'model',
              name: 'Model',
              category: 'model',
              currentValue: 'claude-sonnet',
              options: [
                { value: 'claude-sonnet', name: 'Claude Sonnet', description: 'Balanced model' },
                { value: 'claude-opus', name: 'Claude Opus', description: 'Deep reasoning model' },
              ],
            },
          ],
        },
      },
    ];

    const runPromise = runAcp({
      credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
      agentName: 'opencode',
      command: 'opencode',
      args: ['acp'],
    });

    await vi.waitFor(() => {
      expect(mocks.backendState.startSessionCalls).toBe(1);
    });

    await mocks.getKillHandler()!();
    await runPromise;

    const metadataHandlers = mocks.mockSession.updateMetadata.mock.calls.map((call) => call[0]);
    const baseMetadata = {
      path: '/repo',
      host: 'host',
      homeDir: '/home/user',
      happyHomeDir: '/home/user/.happy',
      happyLibDir: '/repo/.happy/lib',
      happyToolsDir: '/repo/.happy/tools',
    };
    const appliedMetadata = metadataHandlers.map((handler) => handler(baseMetadata));

    expect(appliedMetadata).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          currentModelCode: 'claude-sonnet',
          currentOperatingModeCode: 'code',
          models: [
            { code: 'claude-sonnet', value: 'Claude Sonnet', description: 'Balanced model' },
            { code: 'claude-opus', value: 'Claude Opus', description: 'Deep reasoning model' },
          ],
          operatingModes: [
            { code: 'ask', value: 'Ask', description: 'Q&A mode' },
            { code: 'code', value: 'Code', description: 'Implementation mode' },
          ],
        }),
      ]),
    );
  });

  it('switches ACP model and permission mode when requested values match config options', async () => {
    mocks.backendState.startSessionMessages = [
      {
        type: 'event',
        name: 'config_options_update',
        payload: {
          configOptions: [
            {
              type: 'select',
              id: 'permission-mode',
              name: 'Permission Mode',
              category: 'mode',
              currentValue: 'ask',
              options: [
                { value: 'ask', name: 'Ask' },
                { value: 'code', name: 'Code' },
              ],
            },
            {
              type: 'select',
              id: 'model',
              name: 'Model',
              category: 'model',
              currentValue: 'claude-sonnet',
              options: [
                { value: 'claude-sonnet', name: 'Claude Sonnet' },
                { value: 'claude-opus', name: 'Claude Opus' },
              ],
            },
          ],
        },
      },
    ];

    const runPromise = runAcp({
      credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
      agentName: 'opencode',
      command: 'opencode',
      args: ['acp'],
    });

    await vi.waitFor(() => {
      expect(mocks.getUserMessageHandler()).toBeTypeOf('function');
    });

    mocks.getUserMessageHandler()!({
      role: 'user',
      content: { type: 'text', text: 'Apply settings then run' },
      meta: {
        permissionMode: 'Code',
        model: 'claude-opus',
      },
    });

    await vi.waitFor(() => {
      expect(mocks.backendState.prompts).toHaveLength(1);
    });

    await mocks.getKillHandler()!();
    await runPromise;

    expect(mocks.backendState.setConfigOptionCalls).toEqual([
      { configId: 'permission-mode', value: 'code' },
      { configId: 'model', value: 'claude-opus' },
    ]);
    expect(mocks.backendState.setModeCalls).toEqual([]);
    expect(mocks.backendState.setModelCalls).toEqual([]);
  });

  it('maps the App\'s acceptEdits key to Antigravity\'s accept-edits mode', async () => {
    mocks.backendState.startSessionMessages = [
      {
        type: 'event',
        name: 'config_options_update',
        payload: {
          configOptions: [
            {
              type: 'select',
              id: 'mode',
              name: 'Mode',
              category: 'mode',
              currentValue: 'default',
              options: [
                { value: 'default', name: 'Default' },
                { value: 'accept-edits', name: 'Accept edits' },
                { value: 'plan', name: 'Plan' },
              ],
            },
          ],
        },
      },
    ];

    const runPromise = runAcp({
      credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
      agentName: 'agy',
      command: 'agy',
      args: ['acp'],
    });

    await vi.waitFor(() => {
      expect(mocks.getUserMessageHandler()).toBeTypeOf('function');
    });

    mocks.getUserMessageHandler()!({
      role: 'user',
      content: { type: 'text', text: 'Edit this' },
      meta: { permissionMode: 'acceptEdits' },
    });

    await vi.waitFor(() => {
      expect(mocks.backendState.prompts).toHaveLength(1);
    });

    await mocks.getKillHandler()!();
    await runPromise;

    expect(mocks.backendState.setConfigOptionCalls).toEqual([
      { configId: 'mode', value: 'accept-edits' },
    ]);
  });

  it('maps Antigravity safe-yolo to accept-edits', async () => {
    mocks.backendState.startSessionMessages = [
      {
        type: 'event',
        name: 'config_options_update',
        payload: {
          configOptions: [
            {
              type: 'select',
              id: 'mode',
              name: 'Mode',
              category: 'mode',
              currentValue: 'default',
              options: [
                { value: 'default', name: 'Default' },
                { value: 'accept-edits', name: 'Accept edits' },
                { value: 'plan', name: 'Plan' },
              ],
            },
          ],
        },
      },
    ];

    const runPromise = runAcp({
      credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
      agentName: 'agy',
      command: 'agy',
      args: ['acp'],
    });

    await vi.waitFor(() => {
      expect(mocks.getUserMessageHandler()).toBeTypeOf('function');
    });

    mocks.getUserMessageHandler()!({
      role: 'user',
      content: { type: 'text', text: 'Edit this' },
      meta: { permissionMode: 'safe-yolo' },
    });

    await vi.waitFor(() => {
      expect(mocks.backendState.prompts).toHaveLength(1);
    });

    await mocks.getKillHandler()!();
    await runPromise;

    expect(mocks.backendState.setConfigOptionCalls).toEqual([
      { configId: 'mode', value: 'accept-edits' },
    ]);
  });

  it('selects Antigravity mode even when model config option is listed first', async () => {
    mocks.backendState.startSessionMessages = [
      {
        type: 'event',
        name: 'config_options_update',
        payload: {
          configOptions: [
            {
              type: 'select',
              id: 'model',
              name: 'Model',
              category: 'model',
              currentValue: 'gemini-4-neon',
              options: [
                { value: 'gemini-4-neon', name: 'Gemini Neon' },
                { value: 'gemini-4-carbon', name: 'Gemini Carbon' },
              ],
            },
            {
              type: 'select',
              id: 'thought_level',
              name: 'Thinking Level',
              category: 'thought_level',
              currentValue: 'high',
              options: [
                { value: 'low', name: 'Low' },
                { value: 'high', name: 'High' },
              ],
            },
            {
              type: 'select',
              id: 'mode',
              name: 'Mode',
              category: 'mode',
              currentValue: 'default',
              options: [
                { value: 'default', name: 'Default' },
                { value: 'accept-edits', name: 'Accept edits' },
                { value: 'plan', name: 'Plan' },
              ],
            },
          ],
        },
      },
    ];

    const runPromise = runAcp({
      credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
      agentName: 'agy',
      command: 'agy',
      args: ['acp'],
    });

    await vi.waitFor(() => {
      expect(mocks.getUserMessageHandler()).toBeTypeOf('function');
    });

    mocks.getUserMessageHandler()!({
      role: 'user',
      content: { type: 'text', text: 'Edit this' },
      meta: { permissionMode: 'acceptEdits', model: 'gemini-4-carbon' },
    });

    await vi.waitFor(() => {
      expect(mocks.backendState.prompts).toHaveLength(1);
    });

    await mocks.getKillHandler()!();
    await runPromise;

    expect(mocks.backendState.setConfigOptionCalls).toEqual([
      { configId: 'mode', value: 'accept-edits' },
      { configId: 'model', value: 'gemini-4-carbon' },
    ]);
  });

  it('persists Antigravity yolo in metadata and does not let native accept-edits overwrite it', async () => {
    const configOptions = [
      {
        type: 'select',
        id: 'model',
        name: 'Model',
        category: 'model',
        currentValue: 'gemini-4-neon',
        options: [
          { value: 'gemini-4-neon', name: 'Gemini Neon' },
          { value: 'gemini-4-carbon', name: 'Gemini Carbon' },
        ],
      },
      {
        type: 'select',
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        currentValue: 'default',
        options: [
          { value: 'default', name: 'Default' },
          { value: 'accept-edits', name: 'Accept edits' },
          { value: 'plan', name: 'Plan' },
        ],
      },
    ];
    mocks.backendState.startSessionMessages = [
      {
        type: 'event',
        name: 'config_options_update',
        payload: { configOptions },
      },
    ];

    const runPromise = runAcp({
      credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
      agentName: 'agy',
      command: 'agy',
      args: ['acp'],
    });

    await vi.waitFor(() => {
      expect(mocks.getUserMessageHandler()).toBeTypeOf('function');
    });

    mocks.getUserMessageHandler()!({
      role: 'user',
      content: { type: 'text', text: 'Run freely' },
      meta: { permissionMode: 'yolo' },
    });

    await vi.waitFor(() => {
      expect(mocks.backendState.prompts).toHaveLength(1);
    });

    const metadataHandlers = () => mocks.mockSession.updateMetadata.mock.calls.map((call: any[]) => call[0]);
    const applyMetadata = () => {
      let metadata: Record<string, unknown> = {
        path: '/repo',
        host: 'host',
        homeDir: '/home/user',
        happyHomeDir: '/home/user/.happy',
        happyLibDir: '/repo/.happy/lib',
        happyToolsDir: '/repo/.happy/tools',
      };
      for (const handler of metadataHandlers()) {
        metadata = handler(metadata);
      }
      return metadata;
    };

    await vi.waitFor(() => {
      expect(applyMetadata().currentOperatingModeCode).toBe('yolo');
    });

    for (const listener of mocks.backendState.listeners) {
      listener({
        type: 'event',
        name: 'config_options_update',
        payload: {
          configOptions: configOptions.map((option) =>
            option.id === 'mode' ? { ...option, currentValue: 'accept-edits' } : option,
          ),
        },
      });
    }

    expect(applyMetadata().currentOperatingModeCode).toBe('yolo');

    await mocks.getKillHandler()!();
    await runPromise;

    expect(mocks.backendState.setConfigOptionCalls).toEqual([
      { configId: 'mode', value: 'accept-edits' },
    ]);
  });

  it.each(['yolo', 'safe-yolo'] as const)(
    'restores Antigravity %s permission mode from session metadata after restart',
    async (restoredMode) => {
      mocks.setSessionMetadata({ currentOperatingModeCode: restoredMode });
      mocks.backendState.startSessionMessages = [
        {
          type: 'event',
          name: 'config_options_update',
          payload: {
            configOptions: [
              {
                type: 'select',
                id: 'model',
                name: 'Model',
                category: 'model',
                currentValue: 'gemini-4-neon',
                options: [
                  { value: 'gemini-4-neon', name: 'Gemini Neon' },
                ],
              },
              {
                type: 'select',
                id: 'mode',
                name: 'Mode',
                category: 'mode',
                currentValue: 'default',
                options: [
                  { value: 'default', name: 'Default' },
                  { value: 'accept-edits', name: 'Accept edits' },
                  { value: 'plan', name: 'Plan' },
                ],
              },
            ],
          },
        },
      ];

      const runPromise = runAcp({
        credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
        agentName: 'agy',
        command: 'agy',
        args: ['acp'],
      });

      await vi.waitFor(() => {
        expect(mocks.getUserMessageHandler()).toBeTypeOf('function');
      });
      await vi.waitFor(() => {
        expect(mocks.backendState.setConfigOptionCalls).toEqual([
          { configId: 'mode', value: 'accept-edits' },
        ]);
      });

      mocks.getUserMessageHandler()!({
        role: 'user',
        content: { type: 'text', text: 'Continue after restart' },
      });

      await vi.waitFor(() => {
        expect(mocks.backendState.prompts).toHaveLength(1);
      });

      let metadata: Record<string, unknown> = {
        path: '/repo',
        host: 'host',
        homeDir: '/home/user',
        happyHomeDir: '/home/user/.happy',
        happyLibDir: '/repo/.happy/lib',
        happyToolsDir: '/repo/.happy/tools',
      };
      for (const call of mocks.mockSession.updateMetadata.mock.calls) {
        metadata = call[0](metadata);
      }
      expect(metadata.currentOperatingModeCode).toBe(restoredMode);

      await mocks.getKillHandler()!();
      await runPromise;

      expect(mocks.backendState.setConfigOptionCalls).toEqual([
        { configId: 'mode', value: 'accept-edits' },
      ]);
    },
  );

  it('persists Grok permission mode metadata for yolo and restores it after restart', async () => {
    const runPromise = runAcp({
      credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
      agentName: 'grok',
      command: 'grok',
      args: ['agent', 'stdio'],
    });

    await vi.waitFor(() => {
      expect(mocks.getUserMessageHandler()).toBeTypeOf('function');
    });

    mocks.getUserMessageHandler()!({
      role: 'user',
      content: { type: 'text', text: 'Run freely' },
      meta: { permissionMode: 'bypassPermissions' },
    });

    await vi.waitFor(() => {
      expect(mocks.backendState.prompts).toHaveLength(1);
    });

    let metadata: Record<string, unknown> = {
      path: '/repo',
      host: 'host',
      homeDir: '/home/user',
      happyHomeDir: '/home/user/.happy',
      happyLibDir: '/repo/.happy/lib',
      happyToolsDir: '/repo/.happy/tools',
    };
    for (const call of mocks.mockSession.updateMetadata.mock.calls) {
      metadata = call[0](metadata);
    }
    expect(metadata.currentOperatingModeCode).toBe('bypassPermissions');
    expect(metadata.dangerouslySkipPermissions).toBe(true);

    await mocks.getKillHandler()!();
    await runPromise;

    mocks.mockSession.updateMetadata.mockClear();
    mocks.setSessionMetadata(metadata);
    mocks.setUserMessageHandler(null);

    const resumedPromise = runAcp({
      credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
      agentName: 'grok',
      command: 'grok',
      args: ['agent', 'stdio'],
    });

    await vi.waitFor(() => {
      expect(mocks.getUserMessageHandler()).toBeTypeOf('function');
    });
    expect(mocks.mockLoggerDebug).toHaveBeenCalledWith(
      '[grok] Restored permission mode from session metadata: bypassPermissions',
    );

    await mocks.getKillHandler()!();
    await resumedPromise;
  });

  it('restores Grok yolo permission mode from dangerouslySkipPermissions metadata fallback', async () => {
    mocks.setSessionMetadata({ dangerouslySkipPermissions: true });
    const runPromise = runAcp({
      credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
      agentName: 'grok',
      command: 'grok',
      args: ['agent', 'stdio'],
    });

    await vi.waitFor(() => {
      expect(mocks.getUserMessageHandler()).toBeTypeOf('function');
    });
    expect(mocks.mockLoggerDebug).toHaveBeenCalledWith(
      '[grok] Restored permission mode from session metadata: bypassPermissions',
    );

    await mocks.getKillHandler()!();
    await runPromise;
  });

  it('selects uncategorized mode config option without confusing it with model', async () => {
    mocks.backendState.startSessionMessages = [
      {
        type: 'event',
        name: 'config_options_update',
        payload: {
          configOptions: [
            {
              type: 'select',
              id: 'model',
              name: 'Model',
              currentValue: 'claude-sonnet',
              options: [
                { value: 'claude-sonnet', name: 'Claude Sonnet' },
                { value: 'claude-opus', name: 'Claude Opus' },
              ],
            },
            {
              type: 'select',
              id: 'mode',
              name: 'Mode',
              currentValue: 'default',
              options: [
                { value: 'default', name: 'Default' },
                { value: 'accept-edits', name: 'Accept edits' },
              ],
            },
          ],
        },
      },
    ];

    const runPromise = runAcp({
      credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
      agentName: 'agy',
      command: 'agy',
      args: ['acp'],
    });

    await vi.waitFor(() => {
      expect(mocks.getUserMessageHandler()).toBeTypeOf('function');
    });

    mocks.getUserMessageHandler()!({
      role: 'user',
      content: { type: 'text', text: 'Edit this' },
      meta: { permissionMode: 'acceptEdits' },
    });

    await vi.waitFor(() => {
      expect(mocks.backendState.prompts).toHaveLength(1);
    });

    await mocks.getKillHandler()!();
    await runPromise;

    expect(mocks.backendState.setConfigOptionCalls).toEqual([
      { configId: 'mode', value: 'accept-edits' },
    ]);
  });

  it('treats yolo and bypass permissions as Happy-level auto-approval', () => {
    expect(isAcpAutoApproveMode('force')).toBe(true);
    expect(isAcpAutoApproveMode('yolo')).toBe(true);
    expect(isAcpAutoApproveMode('bypassPermissions')).toBe(true);
    expect(isAcpAutoApproveMode(' YOLO ')).toBe(true);
    expect(isAcpAutoApproveMode('safe-yolo')).toBe(false);
    expect(isAcpAutoApproveMode('acceptEdits')).toBe(false);
    expect(isAcpAutoApproveMode('default')).toBe(false);
    expect(isAcpAutoApproveMode(undefined)).toBe(false);
  });

  it('splits an Antigravity effort-suffixed model into model + thought_level', async () => {
    mocks.backendState.startSessionMessages = [
      {
        type: 'event',
        name: 'config_options_update',
        payload: {
          configOptions: [
            {
              type: 'select',
              id: 'model',
              name: 'Model',
              category: 'model',
              currentValue: 'gemini-4-neon',
              options: [
                { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
                { value: 'gemini-3.1-pro', name: 'Gemini 3.1 Pro' },
              ],
            },
            {
              type: 'select',
              id: 'thought_level',
              name: 'Thought level',
              category: 'thought_level',
              currentValue: 'high',
              options: [
                { value: 'low', name: 'Low' },
                { value: 'high', name: 'High' },
              ],
            },
          ],
        },
      },
    ];

    const runPromise = runAcp({
      credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
      agentName: 'agy',
      command: 'agy',
      args: ['acp'],
    });

    await vi.waitFor(() => {
      expect(mocks.getUserMessageHandler()).toBeTypeOf('function');
    });

    mocks.getUserMessageHandler()!({
      role: 'user',
      content: { type: 'text', text: 'Run on Gemini 3.1 Pro low' },
      meta: { model: 'gemini-3.1-pro-low' },
    });

    await vi.waitFor(() => {
      expect(mocks.backendState.prompts).toHaveLength(1);
    });

    await mocks.getKillHandler()!();
    await runPromise;

    expect(mocks.backendState.setConfigOptionCalls).toEqual([
      { configId: 'model', value: 'gemini-3.1-pro' },
      { configId: 'thought_level', value: 'low' },
    ]);
  });

  it('switches ACP effort through the thought_level config option', async () => {
    mocks.backendState.startSessionMessages = [
      {
        type: 'event',
        name: 'config_options_update',
        payload: {
          configOptions: [
            {
              type: 'select',
              id: 'model',
              name: 'Model',
              category: 'model',
              currentValue: 'gemini-4-neon',
              options: [
                { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
                { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
              ],
            },
            {
              type: 'select',
              id: 'thought_level',
              name: 'Thought level',
              category: 'thought_level',
              currentValue: 'low',
              options: [
                { value: 'low', name: 'Low' },
                { value: 'high', name: 'High' },
              ],
            },
          ],
        },
      },
    ];

    const runPromise = runAcp({
      credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
      agentName: 'agy',
      command: 'agy',
      args: ['acp'],
    });

    await vi.waitFor(() => {
      expect(mocks.getUserMessageHandler()).toBeTypeOf('function');
    });

    mocks.getUserMessageHandler()!({
      role: 'user',
      content: { type: 'text', text: 'Run on Antigravity' },
      meta: {
        model: 'gemini-4-carbon',
        effort: 'high',
      },
    });

    await vi.waitFor(() => {
      expect(mocks.backendState.prompts).toHaveLength(1);
    });

    await mocks.getKillHandler()!();
    await runPromise;

    expect(mocks.backendState.setConfigOptionCalls).toEqual([
      { configId: 'model', value: 'gemini-4-carbon' },
      { configId: 'thought_level', value: 'high' },
    ]);
  });

  it('ignores ACP model and permission mode requests when values do not match advertised options', async () => {
    mocks.backendState.startSessionMessages = [
      {
        type: 'event',
        name: 'config_options_update',
        payload: {
          configOptions: [
            {
              type: 'select',
              id: 'permission-mode',
              name: 'Permission Mode',
              category: 'mode',
              currentValue: 'ask',
              options: [
                { value: 'ask', name: 'Ask' },
                { value: 'code', name: 'Code' },
              ],
            },
            {
              type: 'select',
              id: 'model',
              name: 'Model',
              category: 'model',
              currentValue: 'claude-sonnet',
              options: [
                { value: 'claude-sonnet', name: 'Claude Sonnet' },
                { value: 'claude-opus', name: 'Claude Opus' },
              ],
            },
          ],
        },
      },
    ];

    const runPromise = runAcp({
      credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
      agentName: 'opencode',
      command: 'opencode',
      args: ['acp'],
    });

    await vi.waitFor(() => {
      expect(mocks.getUserMessageHandler()).toBeTypeOf('function');
    });

    mocks.getUserMessageHandler()!({
      role: 'user',
      content: { type: 'text', text: 'Run without switching' },
      meta: {
        permissionMode: 'invalid-mode',
        model: 'invalid-model',
      },
    });

    await vi.waitFor(() => {
      expect(mocks.backendState.prompts).toHaveLength(1);
    });

    await mocks.getKillHandler()!();
    await runPromise;

    expect(mocks.backendState.setConfigOptionCalls).toEqual([]);
    expect(mocks.backendState.setModeCalls).toEqual([]);
    expect(mocks.backendState.setModelCalls).toEqual([]);
  });

  it('maps cursor app permission mode aliases to ACP mode options', async () => {
    mocks.backendState.startSessionMessages = [
      {
        type: 'event',
        name: 'config_options_update',
        payload: {
          configOptions: [
            {
              type: 'select',
              id: 'mode',
              name: 'Mode',
              category: 'mode',
              currentValue: 'ask',
              options: [
                { value: 'ask', name: 'Ask' },
                { value: 'plan', name: 'Plan' },
                { value: 'agent', name: 'Agent' },
              ],
            },
          ],
        },
      },
    ];

    const runPromise = runAcp({
      credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
      agentName: 'cursor',
      command: 'cursor-agent',
      args: ['acp'],
    });

    await vi.waitFor(() => {
      expect(mocks.getUserMessageHandler()).toBeTypeOf('function');
    });

    mocks.getUserMessageHandler()!({
      role: 'user',
      content: { type: 'text', text: 'Switch to default mode alias' },
      meta: {
        permissionMode: 'default',
      },
    });

    await vi.waitFor(() => {
      expect(mocks.backendState.prompts).toHaveLength(1);
    });

    await mocks.getKillHandler()!();
    await runPromise;

    expect(mocks.backendState.setConfigOptionCalls).toEqual([
      { configId: 'mode', value: 'agent' },
    ]);
  });

  it('starts Antigravity local-first without waiting for the server create when the daemon allows it', async () => {
    const previous = process.env.HAPPY_LOCAL_FIRST;
    process.env.HAPPY_LOCAL_FIRST = '1';
    const localSession = {
      id: 'uid-local-agy-1',
      sessionUid: 'uid-local-agy-1',
      localFirst: true,
      tag: 'tag-local-agy-1',
      site: 'machine-1',
      seq: 0,
      metadata: { path: '/tmp/repo', host: 'dev' },
      metadataVersion: 0,
      agentState: null,
      agentStateVersion: 0,
      encryptionKey: new Uint8Array(32),
      encryptionVariant: 'legacy' as const,
    };
    const loadLocalSession = vi.fn(() => localSession);
    mocks.mockApiCreate.mockResolvedValue({
      getOrCreateMachine: mocks.mockGetOrCreateMachine,
      getOrCreateSession: mocks.mockGetOrCreateSession,
      loadLocalSession,
    });

    try {
      const runPromise = runAcp({
        credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
        agentName: 'agy',
        command: 'agy',
        args: ['acp'],
        startedBy: 'daemon',
      });

      await vi.waitFor(() => {
        expect(loadLocalSession).toHaveBeenCalled();
      });
      expect(mocks.mockSetupOfflineReconnection).toHaveBeenCalledWith(expect.objectContaining({
        response: localSession,
        localFirst: true,
        serverAnswer: expect.any(Promise),
      }));

      await vi.waitFor(() => {
        expect(mocks.getKillHandler()).toBeTypeOf('function');
      });
      await mocks.getKillHandler()!();
      await runPromise;
    } finally {
      if (previous === undefined) delete process.env.HAPPY_LOCAL_FIRST;
      else process.env.HAPPY_LOCAL_FIRST = previous;
    }
  });

  it('starts local-first without waiting for the server create when the daemon allows it', async () => {
    const previous = process.env.HAPPY_LOCAL_FIRST;
    process.env.HAPPY_LOCAL_FIRST = '1';
    const localSession = {
      id: 'uid-local-1',
      sessionUid: 'uid-local-1',
      localFirst: true,
      tag: 'tag-local-1',
      site: 'machine-1',
      seq: 0,
      metadata: { path: '/tmp/repo', host: 'dev' },
      metadataVersion: 0,
      agentState: null,
      agentStateVersion: 0,
      encryptionKey: new Uint8Array(32),
      encryptionVariant: 'legacy' as const,
    };
    const loadLocalSession = vi.fn(() => localSession);
    mocks.mockApiCreate.mockResolvedValue({
      getOrCreateMachine: mocks.mockGetOrCreateMachine,
      getOrCreateSession: mocks.mockGetOrCreateSession,
      loadLocalSession,
    });

    try {
      const runPromise = runAcp({
        credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
        agentName: 'opencode',
        command: 'opencode',
        args: ['--acp'],
        startedBy: 'daemon',
      });

      await vi.waitFor(() => {
        expect(loadLocalSession).toHaveBeenCalled();
      });
      expect(mocks.mockSetupOfflineReconnection).toHaveBeenCalledWith(expect.objectContaining({
        response: localSession,
        localFirst: true,
        serverAnswer: expect.any(Promise),
      }));

      await vi.waitFor(() => {
        expect(mocks.getKillHandler()).toBeTypeOf('function');
      });
      await mocks.getKillHandler()!();
      await runPromise;
    } finally {
      if (previous === undefined) delete process.env.HAPPY_LOCAL_FIRST;
      else process.env.HAPPY_LOCAL_FIRST = previous;
    }
  });

  it('keeps an Antigravity session alive when the first ACP start lacks auth and applies the profile route when started', async () => {
    const savedEnv = {
      GEMINI_API_KEY: process.env.GEMINI_API_KEY,
      GOOGLE_GEMINI_BASE_URL: process.env.GOOGLE_GEMINI_BASE_URL,
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE,
      HAPPY_INITIAL_PROFILE_ID: process.env.HAPPY_INITIAL_PROFILE_ID,
      HAPPY_PROFILE_ENV_KEYS: process.env.HAPPY_PROFILE_ENV_KEYS,
      HAPPY_HOME_DIR: process.env.HAPPY_HOME_DIR,
      HAPPY_PROXY_ROUTE: process.env.HAPPY_PROXY_ROUTE,
      ALL_PROXY: process.env.ALL_PROXY,
      HTTPS_PROXY: process.env.HTTPS_PROXY,
      HTTP_PROXY: process.env.HTTP_PROXY,
      NO_PROXY: process.env.NO_PROXY,
    };
    delete process.env.GEMINI_API_KEY;
    delete process.env.GOOGLE_GEMINI_BASE_URL;
    delete process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE;
    delete process.env.HAPPY_INITIAL_PROFILE_ID;
    delete process.env.HAPPY_PROFILE_ENV_KEYS;
    delete process.env.HAPPY_PROXY_ROUTE;
    delete process.env.ALL_PROXY;
    delete process.env.HTTPS_PROXY;
    delete process.env.HTTP_PROXY;
    delete process.env.NO_PROXY;
    const home = mkdtempSync(join(tmpdir(), 'happy-acp-route-'));
    writeFileSync(join(home, 'proxy-routes.json'), JSON.stringify({ 'Relay Direct': 57999 }));
    process.env.HAPPY_HOME_DIR = home;
    mocks.backendState.failStartSessionAttempts = 1;

    try {
      const runPromise = runAcp({
        credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
        agentName: 'agy',
        command: 'agy',
        args: ['acp'],
      });

      await vi.waitFor(() => {
        expect(mocks.backendState.startSessionCalls).toBe(1);
        expect(mocks.getUserMessageHandler()).toBeTypeOf('function');
      });
      // The runner stayed alive after the startup auth failure instead of exiting before a
      // message could carry the profile.
      expect(mocks.getKillHandler()).toBeTypeOf('function');

      mocks.getUserMessageHandler()!({
        role: 'user',
        content: { type: 'text', text: 'First prompt' },
        meta: {
          profileId: 'profile-a',
          environmentVariables: {
            GEMINI_API_KEY: 'key-a',
            HAPPY_PROXY_ROUTE: 'Relay Direct',
          },
        },
      });
      await vi.waitFor(() => {
        expect(mocks.backendState.prompts).toHaveLength(1);
      });
      expect(mocks.backendState.startSessionCalls).toBe(2);
      expect(process.env.GEMINI_API_KEY).toBe('key-a');
      // The profile's named route must reach the managed ACP process's environment.
      expect(process.env.ALL_PROXY).toBe('http://127.0.0.1:57999');
      expect(process.env.HTTPS_PROXY).toBe('http://127.0.0.1:57999');
      expect(process.env.HTTP_PROXY).toBe('http://127.0.0.1:57999');
      expect(process.env.HAPPY_PROXY_ROUTE).toBeUndefined();

      await mocks.getKillHandler()!();
      await runPromise;
    } finally {
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('applies a profile carried by user messages and restarts the ACP backend only when it changes', async () => {
    const savedEnv = {
      GEMINI_API_KEY: process.env.GEMINI_API_KEY,
      GOOGLE_GEMINI_BASE_URL: process.env.GOOGLE_GEMINI_BASE_URL,
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE,
      HAPPY_INITIAL_PROFILE_ID: process.env.HAPPY_INITIAL_PROFILE_ID,
      HAPPY_PROFILE_ENV_KEYS: process.env.HAPPY_PROFILE_ENV_KEYS,
    };
    delete process.env.GEMINI_API_KEY;
    delete process.env.GOOGLE_GEMINI_BASE_URL;
    delete process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE;
    delete process.env.HAPPY_INITIAL_PROFILE_ID;
    delete process.env.HAPPY_PROFILE_ENV_KEYS;

    try {
      const runPromise = runAcp({
        credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
        agentName: 'agy',
        command: 'agy',
        args: ['acp'],
      });

      await vi.waitFor(() => {
        expect(mocks.getUserMessageHandler()).toBeTypeOf('function');
      });
      expect(mocks.backendState.startSessionCalls).toBe(1);

      mocks.getUserMessageHandler()!({
        role: 'user',
        content: { type: 'text', text: 'First prompt' },
        meta: { profileId: 'profile-a', environmentVariables: { GEMINI_API_KEY: 'key-a' } },
      });
      await vi.waitFor(() => {
        expect(mocks.backendState.prompts).toHaveLength(1);
        expect((mocks.mockNotifyDaemonSessionStarted.mock.calls.at(-1) as unknown[] | undefined)?.[1]).toMatchObject({ profileId: 'profile-a' });
      });
      expect(process.env.GEMINI_API_KEY).toBe('key-a');
      expect(process.env.HAPPY_INITIAL_PROFILE_ID).toBe('profile-a');
      expect(mocks.backendState.startSessionCalls).toBe(2);

      // The App repeats the active profile on every message; the unchanged profile must not
      // replace the backend again.
      mocks.getUserMessageHandler()!({
        role: 'user',
        content: { type: 'text', text: 'Second prompt' },
        meta: { profileId: 'profile-a', environmentVariables: { GEMINI_API_KEY: 'key-a' } },
      });
      await vi.waitFor(() => {
        expect(mocks.backendState.prompts).toHaveLength(2);
      });
      expect(mocks.backendState.startSessionCalls).toBe(2);

      mocks.getUserMessageHandler()!({
        role: 'user',
        content: { type: 'text', text: 'Third prompt' },
        meta: { profileId: 'profile-b', environmentVariables: { GEMINI_API_KEY: 'key-b' } },
      });
      await vi.waitFor(() => {
        expect(mocks.backendState.prompts).toHaveLength(3);
        expect((mocks.mockNotifyDaemonSessionStarted.mock.calls.at(-1) as unknown[] | undefined)?.[1]).toMatchObject({ profileId: 'profile-b' });
      });
      expect(process.env.GEMINI_API_KEY).toBe('key-b');
      expect(process.env.HAPPY_INITIAL_PROFILE_ID).toBe('profile-b');
      expect(mocks.backendState.startSessionCalls).toBe(3);

      await mocks.getKillHandler()!();
      await runPromise;
    } finally {
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('resumes the persisted Agy ACP session after a daemon process restart', async () => {
    const savedHome = process.env.HAPPY_HOME_DIR;
    const savedLocalFirst = process.env.HAPPY_LOCAL_FIRST;
    const home = mkdtempSync(join(tmpdir(), 'happy-acp-resume-'));
    process.env.HAPPY_HOME_DIR = home;
    delete process.env.HAPPY_LOCAL_FIRST;
    rmSync(join(configuration.happyHomeDir, 'acp', 'resume-tag-1.json'), { force: true });
    try {
      const first = runAcp({
        credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
        agentName: 'agy',
        command: 'agy',
        args: ['acp'],
        startedBy: 'daemon',
        resumeSessionTag: 'resume-tag-1',
      });
      await vi.waitFor(() => expect(mocks.getUserMessageHandler()).toBeTypeOf('function'));
      expect(mocks.backendState.startSessionOptions[0]).toBeUndefined();
      await mocks.getKillHandler()!();
      await first;

      mocks.setUserMessageHandler(null);
      mocks.setKillHandler(null);
      mocks.backendState.listeners = [];
      const second = runAcp({
        credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
        agentName: 'agy',
        command: 'agy',
        args: ['acp'],
        startedBy: 'daemon',
        resumeSessionTag: 'resume-tag-1',
      });
      await vi.waitFor(() => expect(mocks.getUserMessageHandler()).toBeTypeOf('function'));
      expect(mocks.backendState.startSessionOptions[0]).toBeUndefined();
      expect(mocks.backendState.startSessionOptions[1]).toEqual({ resumeSessionId: 'acp-session-1' });
      await mocks.getKillHandler()!();
      await second;
    } finally {
      if (savedHome === undefined) delete process.env.HAPPY_HOME_DIR;
      else process.env.HAPPY_HOME_DIR = savedHome;
      if (savedLocalFirst === undefined) delete process.env.HAPPY_LOCAL_FIRST;
      else process.env.HAPPY_LOCAL_FIRST = savedLocalFirst;
      rmSync(join(configuration.happyHomeDir, 'acp', 'resume-tag-1.json'), { force: true });
    }
  });

  it('resolves a Smart Profile member on message and resumes the ACP session on switch', async () => {
    const savedEnv = {
      GEMINI_API_KEY: process.env.GEMINI_API_KEY,
      HAPPY_INITIAL_PROFILE_ID: process.env.HAPPY_INITIAL_PROFILE_ID,
      HAPPY_INITIAL_SMART_PROFILE_ID: process.env.HAPPY_INITIAL_SMART_PROFILE_ID,
      HAPPY_PROFILE_ENV_KEYS: process.env.HAPPY_PROFILE_ENV_KEYS,
    };
    delete process.env.GEMINI_API_KEY;
    delete process.env.HAPPY_INITIAL_PROFILE_ID;
    delete process.env.HAPPY_INITIAL_SMART_PROFILE_ID;
    delete process.env.HAPPY_PROFILE_ENV_KEYS;
    mocks.mockSelectDaemonSmartProfileDetailed.mockResolvedValue({
      ok: true,
      selection: {
        groupId: 'group-1',
        harness: 'agy',
        tier: 'opus',
        profile: {
          id: 'profile-b',
          name: 'Personal',
          environmentVariables: { GEMINI_API_KEY: 'key-b' },
        },
        reason: 'priority',
        blocked: [],
      },
    });
    try {
      const runPromise = runAcp({
        credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
        agentName: 'agy',
        command: 'agy',
        args: ['acp'],
      });
      await vi.waitFor(() => expect(mocks.getUserMessageHandler()).toBeTypeOf('function'));
      expect(mocks.backendState.startSessionCalls).toBe(1);

      mocks.getUserMessageHandler()!({
        role: 'user',
        content: { type: 'text', text: 'Switch me' },
        meta: { smartProfileId: 'group-1', model: 'opus' },
      });
      await vi.waitFor(() => expect(mocks.backendState.prompts).toHaveLength(1));
      expect(mocks.mockSelectDaemonSmartProfileDetailed).toHaveBeenCalledWith({
        groupId: 'group-1',
        harness: 'agy',
        tier: 'opus',
        currentProfileId: null,
        mode: 'human',
      });
      expect(process.env.GEMINI_API_KEY).toBe('key-b');
      expect(process.env.HAPPY_INITIAL_PROFILE_ID).toBe('profile-b');
      expect(process.env.HAPPY_INITIAL_SMART_PROFILE_ID).toBe('group-1');
      expect(mocks.backendState.startSessionCalls).toBe(2);
      expect(mocks.backendState.startSessionOptions[1]).toEqual({ resumeSessionId: 'acp-session-1' });
      await vi.waitFor(() => {
        expect((mocks.mockNotifyDaemonSessionStarted.mock.calls.at(-1) as unknown[] | undefined)?.[1]).toMatchObject({
          profileId: 'profile-b',
          currentSmartProfileId: 'group-1',
        });
      });
      await mocks.getKillHandler()!();
      await runPromise;
    } finally {
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('rolls back the profile and keeps the old ACP backend when resume fails', async () => {
    const savedEnv = {
      GEMINI_API_KEY: process.env.GEMINI_API_KEY,
      HAPPY_INITIAL_PROFILE_ID: process.env.HAPPY_INITIAL_PROFILE_ID,
      HAPPY_INITIAL_SMART_PROFILE_ID: process.env.HAPPY_INITIAL_SMART_PROFILE_ID,
      HAPPY_PROFILE_ENV_KEYS: process.env.HAPPY_PROFILE_ENV_KEYS,
    };
    delete process.env.GEMINI_API_KEY;
    delete process.env.HAPPY_INITIAL_PROFILE_ID;
    delete process.env.HAPPY_INITIAL_SMART_PROFILE_ID;
    delete process.env.HAPPY_PROFILE_ENV_KEYS;
    mocks.mockSelectDaemonSmartProfileDetailed.mockResolvedValue({
      ok: true,
      selection: {
        groupId: 'group-1',
        harness: 'agy',
        tier: 'opus',
        profile: {
          id: 'profile-b',
          name: 'Personal',
          environmentVariables: { GEMINI_API_KEY: 'key-b' },
        },
        reason: 'priority',
        blocked: [],
      },
    });
    mocks.backendState.failStartSessionWhenResuming = true;
    try {
      const runPromise = runAcp({
        credentials: { token: 'token', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
        agentName: 'agy',
        command: 'agy',
        args: ['acp'],
      });
      await vi.waitFor(() => expect(mocks.getUserMessageHandler()).toBeTypeOf('function'));
      mocks.getUserMessageHandler()!({
        role: 'user',
        content: { type: 'text', text: 'Switch should fail' },
        meta: { smartProfileId: 'group-1', model: 'opus' },
      });
      await vi.waitFor(() => expect(mocks.backendState.startSessionCalls).toBe(2));
      await vi.waitFor(() => expect(mocks.mockSession.sendSessionEvent).toHaveBeenCalledWith({
        type: 'ready',
      }));
      expect(mocks.backendState.prompts).toHaveLength(0);
      expect(process.env.GEMINI_API_KEY).toBeUndefined();
      expect(process.env.HAPPY_INITIAL_PROFILE_ID).toBeUndefined();
      expect(process.env.HAPPY_INITIAL_SMART_PROFILE_ID).toBeUndefined();
      // The old backend stays attached; only the failed replacement was disposed.
      expect(mocks.backendState.listeners).toHaveLength(1);
      expect(mocks.backendState.disposeCalls).toBe(1);
      await mocks.getKillHandler()!();
      await runPromise;
    } finally {
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});
