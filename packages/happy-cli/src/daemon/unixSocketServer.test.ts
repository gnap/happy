import { mkdtempSync, rmSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/ui/logger', () => ({ logger: { debug: vi.fn(), warn: vi.fn(), info: vi.fn() } }));

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('unix socket server: two processes claiming one session id', () => {
  let home: string;
  let stop: (() => Promise<void>) | undefined;
  const clients: Socket[] = [];

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'happy-usock-'));
    process.env.HAPPY_HOME_DIR = home;
    vi.resetModules();
  });

  afterEach(async () => {
    clients.splice(0).forEach((client) => client.destroy());
    await stop?.();
    rmSync(home, { recursive: true, force: true });
    delete process.env.HAPPY_HOME_DIR;
  });

  async function start(
    onProfileRequest?: (address: { sessionId: string | null; sessionTag: string | null }, request: any) => any,
    onSessionHello?: (socket: Socket, msg: any) => void,
    onMemoryRequest?: (address: { sessionId: string | null; sessionTag: string | null }, request: any) => any,
    onProviderUsage?: (sessionId: string | null, observation: unknown) => void,
  ) {
    const { startUnixSocketServer } = await import('./unixSocketServer');
    const server = startUnixSocketServer({
      onSessionHello: onSessionHello ?? (() => {}),
      onSessionDisconnect: () => {},
      onSessionEvent: () => {},
      onLanDelivery: () => {},
      ...(onProfileRequest ? { onProfileRequest } : {}),
      ...(onMemoryRequest ? { onMemoryRequest } : {}),
      ...(onProviderUsage ? { onProviderUsage } : {}),
    });
    stop = server.stop;
    await wait(50);
    return server;
  }

  async function connectSession(socketPath: string, sessionId: string, pid: number): Promise<Socket> {
    const client = createConnection(socketPath);
    clients.push(client);
    await new Promise<void>((resolve) => client.once('connect', () => resolve()));
    client.write(`${JSON.stringify({ type: 'hello', sessionId, sessionTag: 't', pid })}\n`);
    await wait(30);
    return client;
  }

  it('keeps reaching the older live process after the newer claimant disconnects', async () => {
    const server = await start();
    const live = await connectSession(server.socketPath, 'sess-1', 100);
    const received: string[] = [];
    live.on('data', (chunk) => received.push(chunk.toString()));

    const latecomer = await connectSession(server.socketPath, 'sess-1', 200);
    latecomer.destroy();
    await wait(50);

    expect(server.isSessionConnected('sess-1')).toBe(true);
    expect(server.sendToSession('sess-1', { type: 'deliver' })).toBe(true);
    await wait(30);
    expect(received.join('')).toContain('"deliver"');
  });

  it('forwards provider-usage observations from a registered session', async () => {
    const seen: unknown[] = [];
    const server = await start(undefined, undefined, undefined, (sessionId, observation) => {
      seen.push({ sessionId, observation });
    });
    const client = await connectSession(server.socketPath, 'sess-usage', 100);
    const observation = {
      profileId: 'p1',
      harness: 'claude',
      usage: { providerId: 'claude', vendor: 'claude', capturedAt: 1, planName: null, exhausted: false, windows: {}, credits: null },
    };
    client.write(`${JSON.stringify({ type: 'provider-usage', providerUsage: observation })}\n`);
    await wait(50);
    expect(seen).toEqual([{ sessionId: 'sess-usage', observation }]);
  });

  it('forwards a provider usage reading from the session client, replaying one reported before connect', async () => {
    const seen: Array<{ sessionId: string | null; observation: unknown }> = [];
    await start(undefined, undefined, undefined, (sessionId, observation) => {
      seen.push({ sessionId, observation });
    });
    const {
      startUnixSocketClient,
      forwardProviderUsageToDaemon,
      __resetUnixSocketClientMirrorsForTest,
    } = await import('./unixSocketClient');
    __resetUnixSocketClientMirrorsForTest();
    const stopClient = startUnixSocketClient({ sessionId: 'sess-live-usage', sessionTag: 't', pid: 100 });
    const observation = {
      profileId: 'p1',
      harness: 'claude' as const,
      usage: {
        providerId: 'claude',
        vendor: 'claude' as const,
        capturedAt: 1,
        planName: null,
        exhausted: false,
        windows: { fiveHour: null, weekly: null, monthly: null, fableWeekly: null },
        credits: null,
      },
    };
    try {
      expect(forwardProviderUsageToDaemon(observation)).toBe(false);
      await wait(100);
      expect(seen).toEqual([{ sessionId: 'sess-live-usage', observation }]);

      expect(forwardProviderUsageToDaemon({ ...observation, profileId: 'p2' })).toBe(true);
      await wait(50);
      expect(seen).toHaveLength(2);
      expect(seen[1]).toEqual({ sessionId: 'sess-live-usage', observation: { ...observation, profileId: 'p2' } });
    } finally {
      stopClient();
      __resetUnixSocketClientMirrorsForTest();
    }
  });

  it('answers a registered session profile request on the same socket', async () => {
    const seen: unknown[] = [];
    const server = await start(async (address, request) => {
      seen.push({ address, method: request.method, profileId: request.profileId });
      return { ok: true, profile: { id: request.profileId, name: 'P', environmentVariables: { A: 'b' } } };
    });
    const client = await connectSession(server.socketPath, 'sess-profile', 100);
    const received: string[] = [];
    client.on('data', (chunk) => received.push(chunk.toString()));
    client.write(`${JSON.stringify({ type: 'profile-request', requestId: 'req-1', method: 'resolve', profileId: 'p1' })}\n`);
    await wait(50);
    const reply = JSON.parse(received.join('').trim().split('\n').pop() ?? '{}');
    expect(seen).toEqual([{ address: { sessionId: 'sess-profile', sessionTag: 't' }, method: 'resolve', profileId: 'p1' }]);
    expect(reply).toMatchObject({ type: 'profile-response', requestId: 'req-1', ok: true, profile: { id: 'p1' } });
  });

  it('ignores profile requests before hello and reports resolver errors', async () => {
    const seen: unknown[] = [];
    const server = await start(async (_address, request) => {
      seen.push(request.profileId);
      throw new Error('vault unavailable');
    });
    const anonymous = createConnection(server.socketPath);
    clients.push(anonymous);
    await new Promise<void>((resolve) => anonymous.once('connect', () => resolve()));
    const anonymousReplies: string[] = [];
    anonymous.on('data', (chunk) => anonymousReplies.push(chunk.toString()));
    anonymous.write(`${JSON.stringify({ type: 'profile-request', requestId: 'anon', method: 'list' })}\n`);
    await wait(50);
    expect(seen).toEqual([]);
    expect(anonymousReplies.join('')).toBe('');

    const client = await connectSession(server.socketPath, 'sess-profile-error', 100);
    const received: string[] = [];
    client.on('data', (chunk) => received.push(chunk.toString()));
    client.write(`${JSON.stringify({ type: 'profile-request', requestId: 'req-error', method: 'resolve', profileId: 'p1' })}\n`);
    await wait(50);
    const reply = JSON.parse(received.join('').trim().split('\n').pop() ?? '{}');
    expect(seen).toEqual(['p1']);
    expect(reply).toMatchObject({ type: 'profile-response', requestId: 'req-error', ok: false, error: 'vault unavailable' });
  });

  it('forwards a request/response session rpc over the socket and resolves its result', async () => {
    const server = await start();
    const live = await connectSession(server.socketPath, 'sess-rpc', 100);
    const answers: string[] = [];
    live.on('data', (chunk) => {
      for (const line of chunk.toString().split('\n')) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.type !== 'rpc' || !msg.rpcId) continue;
        answers.push(msg.rpc.method);
        live.write(`${JSON.stringify({ type: 'rpc-result', rpcId: msg.rpcId, ok: true, result: 'ENCRYPTED-ANSWER' })}\n`);
      }
    });

    const result = await server.requestSessionRpc('sess-rpc', 'bash', 'CIPHERTEXT');
    expect(answers).toEqual(['bash']);
    expect(result).toEqual({ ok: true, result: 'ENCRYPTED-ANSWER' });
  });

  it('reports no live session for an rpc request addressed to a disconnected session', async () => {
    const server = await start();
    expect(await server.requestSessionRpc('sess-missing', 'bash', 'CIPHERTEXT')).toEqual({
      ok: false,
      error: 'no live session by that id on this machine',
      reason: 'absent',
    });
  });

  it('round-trips an rpc through the real unix socket client and session handler', async () => {
    const server = await start();
    const { startUnixSocketClient } = await import('./unixSocketClient');
    const calls: { method: string; params?: string }[] = [];
    const stopClient = startUnixSocketClient(
      { sessionId: 'sess-client', pid: 4321, metadata: { path: '/tmp' } },
      undefined,
      undefined,
      async (rpc) => {
        calls.push(rpc);
        return `ANSWER:${rpc.method}:${rpc.params}`;
      },
    );
    try {
      await wait(100);
      const result = await server.requestSessionRpc('sess-client', 'readFile', 'CIPHER');
      expect(calls).toEqual([{ method: 'readFile', params: 'CIPHER' }]);
      expect(result).toEqual({ ok: true, result: 'ANSWER:readFile:CIPHER' });
    } finally {
      stopClient();
    }
  });

  it('round-trips a memory request through the real unix socket client', async () => {
    const seen: unknown[] = [];
    const server = await start(undefined, undefined, async (address, request) => {
      seen.push({ address, request: request.request });
      return { ok: true, text: 'memory context' };
    });
    const { startUnixSocketClient, requestDaemonMemory } = await import('./unixSocketClient');
    const stopClient = startUnixSocketClient(
      { sessionId: 'sess-memory', sessionTag: 'tag-memory', pid: 4321, metadata: { path: '/tmp' } },
    );
    try {
      await wait(150);
      expect(await requestDaemonMemory({ op: 'context', focus: 'x' })).toEqual({
        ok: true,
        text: 'memory context',
      });
      expect(seen).toEqual([{
        address: { sessionId: 'sess-memory', sessionTag: 'tag-memory' },
        request: { op: 'context', focus: 'x' },
      }]);
    } finally {
      stopClient();
    }
  });

  it('reports the session gone once every claimant has disconnected', async () => {
    const server = await start();
    const first = await connectSession(server.socketPath, 'sess-2', 100);
    const second = await connectSession(server.socketPath, 'sess-2', 200);
    first.destroy();
    second.destroy();
    await wait(50);

    expect(server.isSessionConnected('sess-2')).toBe(false);
    expect(server.sendToSession('sess-2', { type: 'deliver' })).toBe(false);
  });
});

describe('unix socket server: adopted identity', () => {
  it('forwards adopted in hello so a restarted daemon does not restart the state sink', async () => {
    const home = mkdtempSync(join(tmpdir(), 'happy-usock-adopted-'));
    process.env.HAPPY_HOME_DIR = home;
    vi.resetModules();
    const seen: any[] = [];
    const { startUnixSocketServer } = await import('./unixSocketServer');
    const server = startUnixSocketServer({
      onSessionHello: (_socket, msg) => seen.push(msg),
      onSessionDisconnect: () => {},
      onSessionEvent: () => {},
      onLanDelivery: () => {},
    });
    await wait(50);
    const client = createConnection(server.socketPath);
    try {
      await new Promise<void>((resolve) => client.once('connect', () => resolve()));
      client.write(`${JSON.stringify({
        type: 'hello',
        sessionId: 'uid-1',
        sessionTag: 'tag-1',
        sessionUid: 'uid-1',
        localFirst: true,
        adopted: true,
        pid: 123,
      })}\n`);
      await wait(50);
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({ adopted: true, localFirst: true });
    } finally {
      client.destroy();
      await server.stop();
      rmSync(home, { recursive: true, force: true });
      delete process.env.HAPPY_HOME_DIR;
    }
  });
});


describe('unix socket server: Happy Harness Agent API request', () => {
  let home: string;
  let stop: (() => Promise<void>) | undefined;
  const clients: Socket[] = [];

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'happy-usock-agentapi-'));
    process.env.HAPPY_HOME_DIR = home;
    vi.resetModules();
  });

  afterEach(async () => {
    clients.splice(0).forEach((client) => client.destroy());
    await stop?.();
    rmSync(home, { recursive: true, force: true });
    delete process.env.HAPPY_HOME_DIR;
  });

  it('round-trips an agent-api request/response over the session socket', async () => {
    const { startUnixSocketServer } = await import('./unixSocketServer');
    const server = startUnixSocketServer({
      onSessionHello: () => {},
      onSessionDisconnect: () => {},
      onSessionEvent: () => {},
      onLanDelivery: () => {},
    });
    stop = server.stop;
    await wait(50);
    const client = createConnection(server.socketPath);
    clients.push(client);
    await new Promise<void>((resolve) => client.once('connect', () => resolve()));
    client.write(`${JSON.stringify({ type: 'hello', sessionId: 'happy-1', sessionTag: 'happy-tag', pid: 100 })}\n`);
    client.on('data', (chunk) => {
      for (const line of chunk.toString().split('\n')) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.type === 'agent-api') {
          client.write(`${JSON.stringify({ type: 'agent-api-result', requestId: msg.requestId, ok: true, result: { agent: { id: 'happy-1' } } })}\n`);
        }
      }
    });
    await wait(50);
    const answer = await server.requestAgentApi('happy-1', { op: 'bootstrap' });
    expect(answer).toMatchObject({ ok: true, result: { agent: { id: 'happy-1' } } });
  });

  it('unwraps an AgentApiResponse from the session client into the transport answer', async () => {
    const { startUnixSocketServer } = await import('./unixSocketServer');
    const { startUnixSocketClient } = await import('./unixSocketClient');
    const server = startUnixSocketServer({
      onSessionHello: () => {},
      onSessionDisconnect: () => {},
      onSessionEvent: () => {},
      onLanDelivery: () => {},
    });
    stop = server.stop;
    await wait(50);
    const stopClient = startUnixSocketClient(
      { sessionId: 'happy-1', sessionTag: 'happy-tag', pid: 100 },
      () => {},
      () => {},
      () => {},
      () => null,
      () => {},
      async (request: any) => request.op === 'bootstrap' && !request.subagent
        ? { ok: true, result: { agent: { id: 'happy-1' } } }
        : request.op === 'patchConfig'
          ? { ok: false, error: 'This daemon cannot change voice at runtime.', reason: 'conflict' }
          : { ok: false, error: 'subagent not found', reason: 'absent' },
    );
    try {
      await wait(50);
      const answer = await server.requestAgentApi('happy-1', { op: 'bootstrap' });
      expect(answer).toEqual({ ok: true, result: { agent: { id: 'happy-1' } } });
      const missing = await server.requestAgentApi('happy-1', { op: 'bootstrap', subagent: 'missing' });
      expect(missing).toMatchObject({ ok: false, error: 'subagent not found', reason: 'absent' });
      const conflict = await server.requestAgentApi('happy-1', { op: 'patchConfig', body: { voice: {} } });
      expect(conflict).toMatchObject({
        ok: false,
        error: 'This daemon cannot change voice at runtime.',
        reason: 'conflict',
      });
    } finally {
      stopClient();
    }
  });

  it('forwards agent-api-event frames from a registered happy-agent process', async () => {
    const { startUnixSocketServer } = await import('./unixSocketServer');
    const events: Array<{ sessionId: string | null; event: Record<string, unknown> }> = [];
    const server = startUnixSocketServer({
      onSessionHello: () => {},
      onSessionDisconnect: () => {},
      onSessionEvent: () => {},
      onLanDelivery: () => {},
      onAgentApiEvent: (sessionId, event) => events.push({ sessionId, event }),
    });
    stop = server.stop;
    await wait(50);
    const client = createConnection(server.socketPath);
    clients.push(client);
    await new Promise<void>((resolve) => client.once('connect', () => resolve()));
    client.write(`${JSON.stringify({ type: 'hello', sessionId: 'happy-1', sessionTag: 'happy-tag', pid: 100 })}\n`);
    await wait(30);
    client.write(`${JSON.stringify({
      type: 'agent-api-event',
      event: { type: 'run.started', payload: { agentId: 'happy-1', run: { id: 'turn:t1', status: 'running' } } },
    })}\n`);
    await wait(50);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      sessionId: 'happy-1',
      event: { type: 'run.started', payload: { agentId: 'happy-1' } },
    });
  });
});
