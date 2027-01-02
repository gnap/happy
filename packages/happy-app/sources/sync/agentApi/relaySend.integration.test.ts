import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { AgentApiSessions } from './controller';
import type { AgentApiPendingMessage } from './store';
import { agentApiTargetsFromEndpoints, orderedAgentApiEndpoints } from './targets';
import { channelDrivers, type ChannelState } from '../channels/measure';
import { channelAvailability } from '../channels/resolve';
import { pickChannel } from '@/sync/lan/channelOrder';
import type { AgentApiFetch } from './client';
import { clearAllAgentApiCache } from './cache';
import { overrideHotWindowStore, type HotWindowStore } from '../cache/hotWindow';
import type { DaemonConnectionState } from '@/sync/lan/daemonConnections';
import type { AgentWireRun } from '@slopus/happy-wire';

/**
 * Local reproduction of the clawbox failure, at the HTTP boundary the App actually talks to.
 *
 * There is no server in this harness at all — the App's server channel is down, the relay is
 * reachable, and the channel resolver's answer for the session is the server/not reachable. The
 * real App stack runs against a local HTTP server playing the relay + daemon `/v0`:
 *   - `orderedAgentApiEndpoints` + `agentApiTargetsFromEndpoints` (the address resolution),
 *   - `AgentApiSessions` / `AgentApiSessionController` / `AgentApiSessionStore` (the real send
 *     path and its optimistic pending bubble / retry / reconcile),
 *   - `channelDrivers` (the real channel measurements).
 * The fake daemon dedupes sends by message id exactly as `deliverApiUserMessage` does.
 */

const TAG = 'a'.repeat(32);
const MACHINE = 'machine-1';
const MODE = {
    providerId: 'happy',
    modelId: 'deepseek-flash',
    effort: 'medium',
    serviceTier: null,
    permissionMode: 'auto' as const,
};

type FakeMessage = {
    id: string;
    role: 'user' | 'agent';
    createdAt: number;
    metadata: Record<string, unknown>;
    content: Array<{ type: 'text'; text: string }>;
    status: 'pending' | 'accepted';
    delivery?: 'queue' | 'steer';
    mode?: typeof MODE;
    runId: string;
};

type RelayRequest = { method: string; path: string };

function makeDaemon() {
    const requests: RelayRequest[] = [];
    const messagesByAgent = new Map<string, FakeMessage[]>();
    let dropNextSendResponse = false;

    const messagesFor = (agentId: string): FakeMessage[] => {
        let messages = messagesByAgent.get(agentId);
        if (!messages) {
            messages = [];
            messagesByAgent.set(agentId, messages);
        }
        return messages;
    };

    const receiveSend = (agentId: string, body: { id: string; text?: string }): FakeMessage => {
        const messages = messagesFor(agentId);
        const existing = messages.find((message) => message.id === body.id && message.role === 'user');
        if (existing) return existing; // the daemon dedupes by localId, as deliverApiUserMessage does
        const runId = `turn:${body.id}`;
        const createdAt = 1_000;
        const user: FakeMessage = {
            id: body.id,
            role: 'user',
            createdAt,
            metadata: {},
            content: [{ type: 'text', text: body.text ?? '' }],
            status: 'accepted',
            delivery: 'steer',
            mode: MODE,
            runId,
        };
        const reply: FakeMessage = {
            id: `${runId}:assistant`,
            role: 'agent',
            createdAt: createdAt + 1,
            metadata: {},
            content: [{ type: 'text', text: `echo: ${body.text ?? ''}` }],
            status: 'accepted',
            runId,
        };
        messages.push(user, reply);
        return user;
    };

    const runsFor = (agentId: string): AgentWireRun[] => {
        const byRun = new Map<string, FakeMessage[]>();
        for (const message of messagesFor(agentId)) {
            const list = byRun.get(message.runId) ?? [];
            list.push(message);
            byRun.set(message.runId, list);
        }
        return [...byRun.entries()].map(([runId, messages]) => ({
            id: runId,
            status: 'completed',
            startedAt: 1_000,
            endedAt: 1_001,
            messages,
        }));
    };

    return {
        requests,
        messagesFor,
        runsFor,
        receiveSend,
        dropNextSendResponse: () => {
            dropNextSendResponse = true;
        },
        takeDropNextSendResponse: () => {
            const drop = dropNextSendResponse;
            dropNextSendResponse = false;
            return drop;
        },
    };
}

describe('Happy Harness send over the daemon Agent API with the server channel unavailable', () => {
    let server: Server;
    let relayBaseUrl: string;
    let daemon: ReturnType<typeof makeDaemon>;
    const openStreams: Array<{ end: () => void }> = [];

    beforeAll(async () => {
        daemon = makeDaemon();
        server = createServer((request, response) => {
            const url = new URL(request.url ?? '/', 'http://127.0.0.1');
            const prefix = `/r/${TAG}`;
            const path = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : url.pathname;
            daemon.requests.push({ method: request.method ?? 'GET', path });

            const agentMatch = path.match(/^\/v0\/agents\/([^/]+)\/(.+)$/);
            if (request.method === 'GET' && path === '/v0/events/stream') {
                response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
                response.write('event: ready\ndata: {}\n\n');
                openStreams.push({ end: () => response.end() });
                return;
            }
            if (request.method === 'GET' && agentMatch && agentMatch[2] === 'bootstrap') {
                response.writeHead(200, { 'content-type': 'application/json' });
                response.end(JSON.stringify({
                    agent: { id: agentMatch[1], workspaceId: '/work/repo', status: 'idle' },
                    mode: MODE,
                    draft: null,
                    pending: [],
                    subagents: [],
                    context: null,
                    slashCommands: [],
                    cursor: '0',
                }));
                return;
            }
            if (request.method === 'GET' && agentMatch && agentMatch[2].startsWith('messages')) {
                response.writeHead(200, { 'content-type': 'application/json' });
                response.end(JSON.stringify({ runs: daemon.runsFor(agentMatch[1]!), hasMore: false, cursor: '0' }));
                return;
            }
            if (request.method === 'POST' && agentMatch && agentMatch[2] === 'send') {
                const chunks: Buffer[] = [];
                request.on('data', (chunk: Buffer) => chunks.push(chunk));
                request.on('end', () => {
                    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id: string; text?: string };
                    const message = daemon.receiveSend(agentMatch[1]!, body);
                    if (daemon.takeDropNextSendResponse()) {
                        // The daemon took the message; this response never made it back to the App.
                        response.destroy();
                        return;
                    }
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(JSON.stringify({ message, cursor: '0' }));
                });
                return;
            }
            response.writeHead(404, { 'content-type': 'application/json' });
            response.end(JSON.stringify({ error: 'not found' }));
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('relay address missing');
        relayBaseUrl = `http://127.0.0.1:${address.port}/r/${TAG}`;
    });

    afterAll(async () => {
        for (const stream of openStreams.splice(0)) stream.end();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    beforeEach(() => {
        class MemoryStore implements HotWindowStore {
            readonly data = new Map<string, string>();
            getString(key: string): string | undefined { return this.data.get(key); }
            set(key: string, value: string): void { this.data.set(key, value); }
            delete(key: string): void { this.data.delete(key); }
            getAllKeys(): string[] { return [...this.data.keys()]; }
        }
        overrideHotWindowStore(new MemoryStore());
        clearAllAgentApiCache();
    });

    const fetchImpl: AgentApiFetch = (input, init) => fetch(input, init);

    function channelState(over: Partial<ChannelState> = {}): ChannelState {
        return {
            socketStatus: 'disconnected',
            sessions: {},
            machines: {},
            daemonSockets: { [`${MACHINE}:relay`]: { route: 'relay', phase: 'retrying' } as DaemonConnectionState },
            daemonSessionList: {},
            lanSightings: {},
            lanNetworkAvailable: true,
            lanEndpoints: {},
            candidateHealth: {},
            relayEndpoints: { [MACHINE]: { baseUrl: relayBaseUrl, source: 'derived' } },
            relayDirectory: {},
            relayHubConnected: true,
            ...over,
        };
    }

    function buildTarget(sessionId: string, view: ChannelState, pinnedChannel?: 'lan' | 'relay' | 'server') {
        const health: Array<{ route: string; baseUrl: string; ok: boolean }> = [];
        const drivers = channelDrivers(view, ['lan', 'relay', 'server']);
        const endpoints = orderedAgentApiEndpoints({ drivers, machineId: MACHINE, now: 1_000, pinnedChannel });
        const built = agentApiTargetsFromEndpoints({
            sessionId,
            agentId: sessionId,
            machineId: MACHINE,
            machineKey: new Uint8Array(32),
            endpoints,
            onResult: (route, baseUrl, ok) => health.push({ route, baseUrl, ok }),
        });
        return { drivers, endpoints, built, health };
    }

    function makeSessions(): AgentApiSessions {
        return new AgentApiSessions({
            fetchImpl,
            getToken: vi.fn(async () => ({ token: 't1' })),
            invalidateToken: vi.fn(),
        });
    }

    async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
        const started = Date.now();
        while (!predicate()) {
            if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for condition');
            await new Promise((resolve) => setTimeout(resolve, 5));
        }
    }

    it('sends over the relay while the channel resolver says server/not reachable, and delivers once', async () => {
        // The clawbox shape: the App cannot reach the server, the machine is not on this network
        // (no LAN address), and the relay is known only from the machine key with its live stream
        // reconnecting. Nothing is reachable for the session-reach resolver, whose answer is the
        // server — which serves no `/v0`. The Agent API still resolves the relay address.
        const view = channelState();
        const { drivers, endpoints, built, health } = buildTarget('agent-1', view);
        const target = built!.target;
        const sendEndpoints = built!.sendEndpoints;

        const availability = channelAvailability({ drivers, machineId: MACHINE, now: 1_000 });
        expect(availability).toMatchObject({ lan: false, relay: false, server: false });
        expect(pickChannel(['lan', 'relay', 'server'], availability).reachable).toBe(false);
        expect(endpoints).toEqual([{ channel: 'relay', route: 'relay', baseUrl: relayBaseUrl }]);

        const sessions = makeSessions();
        try {
            sessions.wantOnly([target]);
            await waitFor(() => sessions.getState('agent-1')?.availability === 'available');

            await sessions.send('agent-1', { id: 'local-1', text: 'hello from the app', delivery: 'steer', mode: MODE }, target, undefined, sendEndpoints);

            // The write went through the relay and its verdict was recorded. The snapshot reads
            // before it also proved the same relay address.
            expect(daemon.requests).toContainEqual({ method: 'POST', path: '/v0/agents/agent-1/send' });
            expect(health.length).toBeGreaterThan(0);
            expect(health.every((entry) => entry.route === 'relay' && entry.baseUrl === relayBaseUrl && entry.ok)).toBe(true);

            // The session received the message and answered; one send created one exchange.
            const messages = daemon.messagesFor('agent-1');
            expect(messages.filter((message) => message.id === 'local-1')).toHaveLength(1);
            expect(messages.map((message) => message.role)).toEqual(['user', 'agent']);
            expect(messages[1]!.content[0]).toEqual({ type: 'text', text: 'echo: hello from the app' });

            // A snapshot refresh converges the pending bubble onto the accepted run.
            await sessions.get('agent-1')!.refresh();
            const state = sessions.getState('agent-1')!;
            expect(state.pending.some((message) => message.id === 'local-1')).toBe(false);
            const run = state.runs.find((candidate) => candidate.messages?.some((message) => message.id === 'local-1'));
            expect(run?.messages?.map((message) => message.role)).toEqual(['user', 'agent']);
        } finally {
            sessions.closeAll('done');
        }
    });

    it('retries the same localId after a lost response without duplicating the message, and converges', async () => {
        const view = channelState();
        const { built, health } = buildTarget('agent-2', view);
        const target = built!.target;
        const sendEndpoints = built!.sendEndpoints;
        const sessions = makeSessions();
        try {
            sessions.wantOnly([target]);
            await waitFor(() => sessions.getState('agent-2')?.availability === 'available');

            // The daemon accepts this send, but the answer never reaches the App.
            daemon.dropNextSendResponse();
            await expect(
                sessions.send('agent-2', { id: 'local-lost', text: 'retry me', delivery: 'steer', mode: MODE }, target, undefined, sendEndpoints),
            ).rejects.toMatchObject({ code: 'network' });

            expect(health[health.length - 1]).toEqual({ route: 'relay', baseUrl: relayBaseUrl, ok: false });
            const failedPending = sessions.getState('agent-2')!.pending
                .find((message) => message.id === 'local-lost') as AgentApiPendingMessage | undefined;
            expect(failedPending?.localSend?.status).toBe('failed');
            // The daemon already had the message; a naive retry would create a second one.
            expect(daemon.messagesFor('agent-2').filter((message) => message.id === 'local-lost')).toHaveLength(1);

            // Retry after the link recovers: same id, idempotent at the daemon.
            await sessions.retrySend('agent-2', 'local-lost', target, undefined, sendEndpoints);
            expect(health[health.length - 1]).toEqual({ route: 'relay', baseUrl: relayBaseUrl, ok: true });
            expect(daemon.messagesFor('agent-2').filter((message) => message.id === 'local-lost')).toHaveLength(1);

            await sessions.get('agent-2')!.refresh();
            const state = sessions.getState('agent-2')!;
            expect(state.pending.some((message) => message.id === 'local-lost')).toBe(false);
            const run = state.runs.find((candidate) => candidate.messages?.some((message) => message.id === 'local-lost'));
            expect(run?.messages?.map((message) => message.role)).toEqual(['user', 'agent']);
            expect(run?.messages?.filter((message) => message.id === 'local-lost')).toHaveLength(1);
        } finally {
            sessions.closeAll('done');
        }
    });
    it('honours a channel pin: server produces an explicit failed send with no relay attempt, and a pinned channel with no address does not fall back', async () => {
        const relayOnly = channelState();

        // Pinned to the server: the Agent API has no server route, so nothing is attempted and
        // the failure bubble says why — the relay is not used behind the person's back.
        const serverPin = buildTarget('agent-3', relayOnly, 'server');
        expect(serverPin.endpoints).toEqual([]);
        expect(serverPin.built).toBeNull();
        const pinnedToServerMessage = 'Pinned to server, which the Agent API cannot use (channel=server, reason=pinned, machine=machine-, key=yes, lanSocket=yes, endpoints=0, pinned=server)';
        const sessions = makeSessions();
        try {
            await expect(
                sessions.send('agent-3', { id: 'local-3', text: 'hello', delivery: 'steer', mode: MODE }, null, pinnedToServerMessage),
            ).rejects.toMatchObject({ code: 'network' });
            expect(daemon.requests.some((request) => request.method === 'POST' && request.path.includes('/agent-3/'))).toBe(false);
            const pending = sessions.getState('agent-3')!.pending
                .find((message) => message.id === 'local-3') as AgentApiPendingMessage | undefined;
            expect(pending?.localSend).toMatchObject({ status: 'failed', error: pinnedToServerMessage });

            // Pinned to the LAN while only the relay has an address: no fallback to the relay.
            const lanPin = buildTarget('agent-4', relayOnly, 'lan');
            expect(lanPin.endpoints).toEqual([]);
            expect(lanPin.built).toBeNull();
            await expect(
                sessions.send('agent-4', { id: 'local-4', text: 'hello', delivery: 'steer', mode: MODE }, null, 'No daemon address for the Happy Harness Agent API (channel=lan, reason=pinned, pinned=lan)'),
            ).rejects.toMatchObject({ code: 'network' });
            expect(daemon.requests.some((request) => request.method === 'POST' && request.path.includes('/agent-4/'))).toBe(false);
        } finally {
            sessions.closeAll('done');
        }
    });
});
