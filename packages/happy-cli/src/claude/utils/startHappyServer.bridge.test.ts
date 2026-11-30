/**
 * The bridge's inbound route lives on the session's own HTTP server, so these tests exercise the
 * route exactly as the bridge calls it: token header, JSON body, and the runner's handler.
 */

import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { ApiSessionClient } from '@/api/apiSession';
import type { BridgeInboundTurn } from '@/bridge/types';
import { startHappyServer } from './startHappyServer';

type Harness = {
    token: string | null;
    turns: BridgeInboundTurn[];
    url: string;
    stop: () => void;
};

async function harness(): Promise<Harness> {
    const bridge: Harness = { token: null, turns: [], url: '', stop: () => {} };
    const session = { sessionId: 'session-test' } as unknown as ApiSessionClient;
    const server = await startHappyServer(() => session, {
        useDaemonA2ARoute: true,
        bridge: {
            peerId: 'peer-test',
            getToken: () => bridge.token,
            onTurn: async (turn) => {
                bridge.turns.push(turn);
                return { accepted: true, queued: true };
            },
        },
    });
    bridge.url = new URL('/bridge/turn', server.url).toString();
    bridge.stop = () => server.stop();
    return bridge;
}

function post(url: string, body: unknown, token?: string): Promise<Response> {
    return fetch(url, {
        method: 'POST',
        headers: {
            'content-type': 'application/json',
            ...(token ? { 'x-bridge-token': token } : {}),
        },
        body: JSON.stringify(body),
    });
}

const TURN = {
    msgId: 'm-1',
    from: { peerId: 'claude-1', agent: 'claude' },
    text: 'hello',
};

describe('startHappyServer bridge ingress', () => {
    it('hands a turn with the registration token to the runner', async () => {
        const ingress = await harness();
        try {
            ingress.token = 'the-token';

            const response = await post(ingress.url, TURN, 'the-token');
            expect(response.status).toBe(200);
            expect(await response.json()).toEqual({ accepted: true, queued: true });
            expect(ingress.turns).toEqual([TURN]);
        } finally {
            ingress.stop();
        }
    });

    it('refuses turns before registration and with the wrong token', async () => {
        const ingress = await harness();
        try {
            expect((await post(ingress.url, TURN)).status).toBe(401);

            ingress.token = 'the-token';
            expect((await post(ingress.url, TURN, 'another-token')).status).toBe(401);
            expect(ingress.turns).toHaveLength(0);
        } finally {
            ingress.stop();
        }
    });

    it('registers send_to_peer and fails closed before the session registers', async () => {
        const ingress = await harness();
        const baseUrl = ingress.url.replace(/bridge\/turn$/, '');
        const client = new Client({ name: 'bridge-test', version: '1.0.0' });
        try {
            await client.connect(new StreamableHTTPClientTransport(new URL(baseUrl)));

            const tools = await client.listTools();
            const names = tools.tools.map((tool) => tool.name);
            expect(names).toContain('send_to_peer');
            expect(names).toContain('list_peers');

            const result = await client.callTool({ name: 'send_to_peer', arguments: { text: 'hello' } });
            expect(result.isError).toBe(true);
            const text = (result.content as Array<{ type: string; text?: string }>)[0]?.text ?? '';
            expect(text).toContain('not registered');
        } finally {
            await client.close().catch(() => {});
            ingress.stop();
        }
    });

    it('rejects a malformed turn without calling the runner', async () => {
        const ingress = await harness();
        try {
            ingress.token = 'the-token';

            const response = await post(ingress.url, { msgId: 'm-1' }, 'the-token');
            expect(response.status).toBe(400);
            expect(ingress.turns).toHaveLength(0);
        } finally {
            ingress.stop();
        }
    });
});
