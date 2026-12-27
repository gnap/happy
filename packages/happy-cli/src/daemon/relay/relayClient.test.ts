import { createServer, type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket as ServerWebSocket } from 'ws';
import { startRelayClient, type RelayClientHandle } from './relayClient';

type FakeFrame = Record<string, any>;

type FakeRelay = {
  relayUrl: string;
  frames: FakeFrame[];
  send: (frame: unknown) => void;
  waitFor: (predicate: (frame: FakeFrame) => boolean, timeoutMs?: number) => Promise<FakeFrame>;
  close: () => Promise<void>;
};

type LocalLan = {
  port: number;
  requests: string[];
  aborted: Promise<void>;
  close: () => Promise<void>;
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(fn: () => T | undefined | false, timeoutMs = 4_000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for condition');
    await sleep(10);
  }
}

async function startFakeRelay(features: string[] = ['ping', 'agentwire-sse']): Promise<FakeRelay> {
  const frames: FakeFrame[] = [];
  const sockets = new Set<ServerWebSocket>();
  const server = createServer();
  const wss = new WebSocketServer({ server, path: '/daemon' });
  wss.on('connection', (ws) => {
    sockets.add(ws);
    ws.on('close', () => sockets.delete(ws));
    ws.on('message', (raw) => {
      let frame: FakeFrame;
      try { frame = JSON.parse(raw.toString()); } catch { return; }
      frames.push(frame);
      if (frame.t === 'register') {
        ws.send(JSON.stringify({
          t: 'ok',
          tag: 'a'.repeat(32),
          lane: 'control',
          features,
        }));
      }
    });
    ws.send(JSON.stringify({ t: 'challenge', nonce: 'nonce-1' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  return {
    relayUrl: `ws://127.0.0.1:${address.port}`,
    frames,
    send: (frame) => {
      const socket = [...sockets][0];
      if (!socket) throw new Error('no relay socket');
      socket.send(JSON.stringify(frame));
    },
    waitFor: (predicate, timeoutMs) => waitFor(() => frames.find(predicate), timeoutMs),
    close: async () => {
      for (const socket of sockets) socket.close();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function startLocalLan(): Promise<LocalLan> {
  const requests: string[] = [];
  let resolveAborted: (() => void) | null = null;
  const aborted = new Promise<void>((resolve) => { resolveAborted = resolve; });
  const server: Server = createServer((req, res) => {
    const path = req.url ?? '/';
    requests.push(path);
    if (path.startsWith('/lan/sessions')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ sessions: [] }));
      return;
    }
    if (path.includes('/abort/')) {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        'x-accel-buffering': 'no',
      });
      res.write('event: one\ndata: {}\n\n');
      res.on('close', () => resolveAborted?.());
      req.on('close', () => resolveAborted?.());
      return;
    }
    if (path.includes('/events')) {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        'x-accel-buffering': 'no',
        'content-length': '16',
      });
      res.write('0123456789ABCDEF');
      res.end();
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  return {
    port: address.port,
    requests,
    aborted,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

let relay: FakeRelay | null = null;
let lan: LocalLan | null = null;
let client: RelayClientHandle | null = null;

afterEach(async () => {
  client?.stop();
  client = null;
  await relay?.close();
  relay = null;
  await lan?.close();
  lan = null;
});

describe('startRelayClient agentwire streaming', () => {
  it('advertises agentwire-sse and streams local SSE chunks with byte credit', async () => {
    relay = await startFakeRelay();
    lan = await startLocalLan();
    client = startRelayClient({
      relayUrl: relay.relayUrl,
      machineKey: new Uint8Array(32).fill(9),
      lanPort: lan.port,
      minBackoffMs: 20,
      maxBackoffMs: 50,
    });
    const register = await relay.waitFor((frame) => frame.t === 'register');
    expect(register.capabilities).toEqual(['agentwire-sse', 'agent-api-sse']);
    await waitFor(() => client!.isConnected());

    relay.send({
      t: 'shttp-open',
      id: 11,
      method: 'GET',
      path: '/agentwire/v1/sessions/s1/events?x=1',
      headers: { authorization: 'Bearer test', accept: 'text/event-stream' },
      ip: '203.0.113.5',
      body: null,
      credit: 10,
    });
    const head = await relay.waitFor((frame) => frame.t === 'shttp-head' && frame.id === 11);
    expect(head).toMatchObject({ status: 200 });
    expect(head.headers['content-type']).toContain('text/event-stream');
    expect(head.headers['cache-control']).toContain('no-cache');
    expect(head.headers['x-accel-buffering']).toBe('no');
    expect(head.headers['content-length']).toBeUndefined();

    const first = await relay.waitFor((frame) => frame.t === 'shttp-data' && frame.id === 11);
    expect(Buffer.from(first.d, 'base64').toString()).toBe('0123456789');
    await sleep(60);
    // Credit is exhausted until the relay acknowledges the bytes it consumed.
    expect(relay.frames.filter((frame) => frame.t === 'shttp-data' && frame.id === 11)).toHaveLength(1);

    relay.send({ t: 'shttp-credit', id: 11, n: 10 });
    await relay.waitFor((frame) => frame.t === 'shttp-end' && frame.id === 11);
    const chunks = relay.frames
      .filter((frame) => frame.t === 'shttp-data' && frame.id === 11)
      .map((frame) => Buffer.from(frame.d, 'base64').toString())
      .join('');
    expect(chunks).toBe('0123456789ABCDEF');
  });

  it('advertises agent-api-sse and streams /v0/events/stream local SSE chunks', async () => {
    relay = await startFakeRelay(['ping', 'agentwire-sse', 'agent-api-sse']);
    lan = await startLocalLan();
    client = startRelayClient({
      relayUrl: relay.relayUrl,
      machineKey: new Uint8Array(32).fill(9),
      lanPort: lan.port,
      minBackoffMs: 20,
      maxBackoffMs: 50,
    });
    await relay.waitFor((frame) => frame.t === 'register');
    await waitFor(() => client!.isConnected());
    relay.send({
      t: 'shttp-open', id: 12, method: 'GET', path: '/v0/events/stream?agentId=a1',
      headers: { accept: 'text/event-stream' }, ip: '203.0.113.5', body: null, credit: 1024,
    });
    const head = await relay.waitFor((frame) => frame.t === 'shttp-head' && frame.id === 12);
    expect(head.status).toBe(200);
    expect(head.headers['content-type']).toContain('text/event-stream');
    const first = await relay.waitFor((frame) => frame.t === 'shttp-data' && frame.id === 12);
    expect(Buffer.from(first.d, 'base64').toString()).toBe('0123456789ABCDEF');
  });

  it('answers /v0/events/stream on an old relay or un-negotiated stream with 501', async () => {
    relay = await startFakeRelay(['ping']);
    lan = await startLocalLan();
    client = startRelayClient({
      relayUrl: relay.relayUrl,
      machineKey: new Uint8Array(32).fill(9),
      lanPort: lan.port,
      minBackoffMs: 20,
      maxBackoffMs: 50,
    });
    await relay.waitFor((frame) => frame.t === 'register');
    await waitFor(() => client!.isConnected());
    relay.send({
      t: 'shttp-open', id: 30, method: 'GET', path: '/v0/events/stream',
      headers: {}, ip: '203.0.113.5', body: null, credit: 1024,
    });
    const refused = await relay.waitFor((frame) => frame.t === 'shttp-error' && frame.id === 30);
    expect(refused.status).toBe(501);
    expect(JSON.parse(Buffer.from(refused.body, 'base64').toString())).toMatchObject({ error: 'agent-api-sse-not-negotiated' });
    relay.send({
      t: 'http', id: 31, method: 'GET', path: '/v0/events/stream', headers: {}, ip: '203.0.113.5',
    });
    const unsupported = await relay.waitFor((frame) => frame.t === 'http-res' && frame.id === 31);
    expect(unsupported.status).toBe(501);
    expect(JSON.parse(Buffer.from(unsupported.body, 'base64').toString())).toMatchObject({ error: 'agent-api-sse-unsupported' });
    expect(lan.requests).toHaveLength(0);
  });

  it('keeps legacy http on the old frame and answers agentwire on an old relay with 501', async () => {
    relay = await startFakeRelay(['ping']);
    lan = await startLocalLan();
    client = startRelayClient({
      relayUrl: relay.relayUrl,
      machineKey: new Uint8Array(32).fill(9),
      lanPort: lan.port,
      minBackoffMs: 20,
      maxBackoffMs: 50,
    });
    await relay.waitFor((frame) => frame.t === 'register');
    await waitFor(() => client!.isConnected());

    // A relay that did not advertise the feature cannot start a streaming response, even if a
    // stray shttp-open arrives.
    relay.send({
      t: 'shttp-open', id: 19, method: 'GET', path: '/agentwire/v1/sessions/s1/events',
      headers: {}, ip: '203.0.113.5', body: null, credit: 1024,
    });
    const notNegotiated = await relay.waitFor((frame) => frame.t === 'shttp-error' && frame.id === 19);
    expect(notNegotiated.status).toBe(501);
    expect(lan.requests).toHaveLength(0);

    relay.send({
      t: 'http', id: 20, method: 'GET', path: '/agentwire/v1/sessions/s1/events', headers: {}, ip: '203.0.113.5',
    });
    const unsupported = await relay.waitFor((frame) => frame.t === 'http-res' && frame.id === 20);
    expect(unsupported.status).toBe(501);
    expect(JSON.parse(Buffer.from(unsupported.body, 'base64').toString())).toMatchObject({ error: 'agentwire-sse-unsupported' });
    expect(lan.requests).toHaveLength(0);

    relay.send({
      t: 'http', id: 21, method: 'GET', path: '/lan/sessions', headers: {}, ip: '203.0.113.5',
    });
    const legacy = await relay.waitFor((frame) => frame.t === 'http-res' && frame.id === 21);
    expect(legacy.status).toBe(200);
    expect(JSON.parse(Buffer.from(legacy.body, 'base64').toString())).toEqual({ sessions: [] });
    expect(lan.requests).toContain('/lan/sessions');
  });

  it('aborts the local SSE request when the relay cancels an active stream', async () => {
    relay = await startFakeRelay();
    lan = await startLocalLan();
    client = startRelayClient({
      relayUrl: relay.relayUrl,
      machineKey: new Uint8Array(32).fill(9),
      lanPort: lan.port,
      minBackoffMs: 20,
      maxBackoffMs: 50,
    });
    await relay.waitFor((frame) => frame.t === 'register');
    await waitFor(() => client!.isConnected());

    relay.send({
      t: 'shttp-open',
      id: 30,
      method: 'GET',
      path: '/agentwire/v1/sessions/abort/events',
      headers: {},
      ip: '203.0.113.5',
      body: null,
      credit: 1024,
    });
    await relay.waitFor((frame) => frame.t === 'shttp-head' && frame.id === 30);
    await relay.waitFor((frame) => frame.t === 'shttp-data' && frame.id === 30);
    relay.send({ t: 'shttp-abort', id: 30, reason: 'client_cancel' });
    await Promise.race([
      lan.aborted,
      sleep(2_000).then(() => { throw new Error('local SSE request was not aborted'); }),
    ]);
    await sleep(30);
    expect(relay.frames.some((frame) => frame.t === 'shttp-end' && frame.id === 30)).toBe(false);
  });
});
