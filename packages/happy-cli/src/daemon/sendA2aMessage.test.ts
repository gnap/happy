import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  mockReadDaemonState: vi.fn(),
  mockReadCredentials: vi.fn(),
  mockReadFileSync: vi.fn(),
  mockExistsSync: vi.fn(),
  mockMkdirSync: vi.fn(),
  mockWriteFileSync: vi.fn(),
  mockAxiosPost: vi.fn(),
  mockEncrypt: vi.fn((key: Uint8Array, _variant: unknown, payload: unknown) => payload),
  mockEncodeBase64: vi.fn(() => 'encoded'),
  mockSendA2aOverPeerSocket: vi.fn(),
}));

vi.mock('axios', () => ({
  default: {
    post: mocks.mockAxiosPost,
  },
}));

vi.mock('node:fs', () => ({
  existsSync: mocks.mockExistsSync,
  mkdirSync: mocks.mockMkdirSync,
  readFileSync: mocks.mockReadFileSync,
  writeFileSync: mocks.mockWriteFileSync,
}));

vi.mock('@/persistence', () => ({
  readCredentials: mocks.mockReadCredentials,
  readDaemonState: mocks.mockReadDaemonState,
}));

vi.mock('@/api/encryption', () => ({
  encrypt: mocks.mockEncrypt,
  encodeBase64: mocks.mockEncodeBase64,
}));

vi.mock('./peerSocket', () => ({
  sendA2aOverPeerSocket: mocks.mockSendA2aOverPeerSocket,
}));

vi.mock('@/configuration', () => ({
  configuration: {
    happyHomeDir: '/home/test/.happy',
    logsDir: '/home/test/.happy/logs',
    serverUrl: 'https://server.example.test',
  },
  serverHttpsAgent: undefined,
}));

import { agentConsumesA2AInbox, sendA2aMessage } from './sendA2aMessage';

describe('sendA2aMessage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.mockReadCredentials.mockResolvedValue({
      token: 'token-1',
      encryption: {
        type: 'legacy',
        secret: new Uint8Array([1, 2, 3]),
      },
    });
    mocks.mockAxiosPost.mockResolvedValue({
      data: {
        messages: [
          { id: 'msg-1', seq: 1 },
        ],
      },
    });
    mocks.mockReadFileSync.mockReturnValue('Y2xpLXNlY3JldA==');
    mocks.mockEncodeBase64.mockReturnValue('encoded');
    mocks.mockSendA2aOverPeerSocket.mockResolvedValue(false);
  });

  it('delivers through the session inbox socket when one is available', async () => {
    mocks.mockSendA2aOverPeerSocket.mockResolvedValue(true);
    mocks.mockReadDaemonState.mockResolvedValue({
      sessions: {
        'session-claude': {
          sessionId: 'session-claude',
          directory: '/work',
          sessionTag: 'tag-claude',
          agent: 'claude',
          pid: 123,
          status: 'running',
          lastSeq: 0,
        },
      },
    });

    const result = await sendA2aMessage('session-claude', 'hello from a2a');

    expect(result).toEqual({ success: true, transport: 'peer-socket' });
    expect(mocks.mockSendA2aOverPeerSocket).toHaveBeenCalledWith('session-claude', 'hello from a2a');
    // The native path carries the text itself; no inbox snapshot and no server POST.
    expect(mocks.mockWriteFileSync).not.toHaveBeenCalled();
    expect(mocks.mockAxiosPost).not.toHaveBeenCalled();
  });

  it('falls back to the server when the socket path cannot deliver', async () => {
    mocks.mockSendA2aOverPeerSocket.mockRejectedValue(new Error('socket unavailable'));
    mocks.mockReadDaemonState.mockResolvedValue({
      sessions: {
        'session-claude': {
          sessionId: 'session-claude',
          directory: '/work',
          sessionTag: 'tag-claude',
          agent: 'claude',
          pid: 123,
          status: 'running',
          lastSeq: 0,
        },
      },
    });
    mocks.mockExistsSync.mockImplementation((path: string) => path.endsWith('claude-session-key-tag-claude'));

    const result = await sendA2aMessage('session-claude', 'hello from a2a');

    expect(result).toEqual({
      success: true,
      messageId: 'msg-1',
      seq: 1,
      transport: 'server',
    });
    expect(mocks.mockAxiosPost).toHaveBeenCalled();
  });

  it('finds a local-first session by its server id and uses the tagged content key', async () => {
    const { sessionKeyPath } = await import('@/api/sessionKeyPersistence');
    const keyPath = sessionKeyPath('tag-claude');
    mocks.mockReadDaemonState.mockResolvedValue({
      sessions: {
        'local-uid': {
          sessionId: 'local-uid',
          serverSessionId: 'server-claude',
          directory: '/work',
          sessionTag: 'tag-claude',
          agent: 'claude',
          pid: 123,
          status: 'running',
          lastSeq: 0,
        },
      },
    });
    mocks.mockExistsSync.mockImplementation((path: string) => path === keyPath);

    const result = await sendA2aMessage('server-claude', 'hello from a2a');

    expect(result).toEqual({
      success: true,
      messageId: 'msg-1',
      seq: 1,
      transport: 'server',
    });
    expect(mocks.mockExistsSync).toHaveBeenCalledWith(keyPath);
  });

  it('refuses a session whose agent does not implement an A2A inbox turn', async () => {
    mocks.mockReadDaemonState.mockResolvedValue({
      sessions: {
        'local-uid': {
          sessionId: 'local-uid',
          serverSessionId: 'server-agy',
          directory: '/work',
          sessionTag: 'tag-agy',
          agent: 'agy',
          pid: 123,
          status: 'running',
          lastSeq: 0,
        },
      },
    });

    const result = await sendA2aMessage('server-agy', 'hello from a2a');

    expect(result.success).toBe(false);
    expect(result.error).toContain("agent 'agy' does not consume the A2A inbox");
    // No snapshot and no trigger row: the message has nowhere to be consumed.
    expect(mocks.mockWriteFileSync).not.toHaveBeenCalled();
    expect(mocks.mockAxiosPost).not.toHaveBeenCalled();
  });

  it('knows which agents run an inbox turn and leaves unknown targets alone', () => {
    expect(agentConsumesA2AInbox(undefined)).toBe(true);
    expect(agentConsumesA2AInbox('claude')).toBe(true);
    expect(agentConsumesA2AInbox('cursor')).toBe(true);
    for (const agent of ['agy', 'antigravity', 'gemini', 'codex', 'cursor-acp', 'acp-cursor', 'opencode', 'acp']) {
      expect(agentConsumesA2AInbox(agent)).toBe(false);
    }
  });

  it('uses the Claude session key for Claude sessions', async () => {
    mocks.mockReadDaemonState.mockResolvedValue({
      sessions: {
        'session-claude': {
          sessionId: 'session-claude',
          directory: '/work',
          sessionTag: 'tag-claude',
          agent: 'claude',
          pid: 123,
          status: 'running',
          lastSeq: 0,
        },
      },
    });
    mocks.mockExistsSync.mockImplementation((path: string) => path.endsWith('claude-session-key-tag-claude'));

    const result = await sendA2aMessage('session-claude', 'hello from a2a');

    expect(result).toEqual({
      success: true,
      messageId: 'msg-1',
      seq: 1,
      transport: 'server',
    });
    expect(mocks.mockReadFileSync).toHaveBeenCalledWith('/home/test/.happy/claude-session-key-tag-claude', 'utf8');
    expect(mocks.mockAxiosPost).toHaveBeenCalledWith(
      'https://server.example.test/v3/sessions/session-claude/messages',
      expect.objectContaining({
        messages: [
          expect.objectContaining({
            content: 'encoded',
          }),
        ],
      }),
      expect.any(Object),
    );
    expect(mocks.mockWriteFileSync).toHaveBeenCalledWith(
      expect.stringMatching(/\/home\/test\/\.happy\/a2a-inbox\/session-claude-\d+\.json$/),
      expect.stringContaining('"title": "A2A inbox (1 unread)"'),
      'utf8',
    );
    expect(mocks.mockEncrypt.mock.calls[0][2]).toEqual(expect.objectContaining({
      role: 'user',
      localKey: expect.stringMatching(/^session-claude-\d+$/),
      content: expect.objectContaining({
        type: 'text',
        text: expect.stringContaining('A2A inbox (1 unread).'),
      }),
      meta: expect.objectContaining({
        origin: 'a2a',
        a2aTrigger: true,
      }),
      a2aInboxMessage: expect.objectContaining({
        title: null,
        text: 'hello from a2a',
      }),
    }));
  });

  it('uses the Cursor session key for Cursor sessions', async () => {
    mocks.mockReadDaemonState.mockResolvedValue({
      sessions: {
        'session-cursor': {
          sessionId: 'session-cursor',
          directory: '/work',
          sessionTag: 'tag-cursor',
          agent: 'cursor',
          pid: 456,
          status: 'running',
          lastSeq: 0,
        },
      },
    });
    mocks.mockExistsSync.mockImplementation((path: string) => path.endsWith('cursor-session-key-tag-cursor'));

    const result = await sendA2aMessage('session-cursor', 'hello from a2a');

    expect(result).toEqual({
      success: true,
      messageId: 'msg-1',
      seq: 1,
      transport: 'server',
    });
    expect(mocks.mockReadFileSync).toHaveBeenCalledWith('/home/test/.happy/cursor-session-key-tag-cursor', 'utf8');
  });
});
