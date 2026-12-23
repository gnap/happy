import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const readDaemonState = vi.fn();

vi.mock('@/persistence', () => ({
  readDaemonState,
  clearDaemonState: vi.fn(),
}));

vi.mock('@/projectPath', () => ({
  projectPath: () => '/tmp/happy',
}));

describe('getDaemonA2aMessageUri', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('builds stable daemon A2A URI from daemon state', async () => {
    readDaemonState.mockResolvedValue({ pid: process.pid, httpPort: 43123 });
    const { getDaemonA2aMessageUri } = await import('./controlClient');

    await expect(getDaemonA2aMessageUri('session-123')).resolves.toBe(
      'http://127.0.0.1:43123/a2a/session-123/message',
    );
  });

  it('returns null when daemon state is unavailable', async () => {
    readDaemonState.mockResolvedValue(null);
    const { getDaemonA2aMessageUri } = await import('./controlClient');

    await expect(getDaemonA2aMessageUri('session-123')).resolves.toBeNull();
  });
});

describe('restartDaemonSession', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('asks for an accepted acknowledgement without waiting for the replacement process', async () => {
    readDaemonState.mockResolvedValue({ pid: process.pid, httpPort: 43123 });
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      success: true,
      accepted: true,
      stage: 'scheduled',
      generation: 4,
      phase: 'Restarting',
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    const { restartDaemonSession } = await import('./controlClient');

    const result = await restartDaemonSession('session-123', { accepted: true });

    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:43123/restart-session',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ sessionId: 'session-123', expect: 'accepted' }),
      }),
    );
    expect(result).toMatchObject({
      success: true,
      accepted: true,
      stage: 'scheduled',
      generation: 4,
      phase: 'Restarting',
    });
  });

  it('keeps the wait form available for callers that need the finished result', async () => {
    readDaemonState.mockResolvedValue({ pid: process.pid, httpPort: 43123 });
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      success: true,
      newSessionId: 'session-123',
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    const { restartDaemonSession } = await import('./controlClient');

    const result = await restartDaemonSession('session-123');

    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:43123/restart-session',
      expect.objectContaining({ body: JSON.stringify({ sessionId: 'session-123' }) }),
    );
    expect(result).toEqual({ success: true, newSessionId: 'session-123' });
  });
});
