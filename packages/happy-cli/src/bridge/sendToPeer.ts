/**
 * The model-facing bridge calls: send to a peer, and see who the peers are.
 *
 * Kept out of the MCP registration so their failure modes — not registered, bridge not running,
 * no target, unknown target, peer offline, delivery refused — are testable over a real bridge
 * without an MCP handshake. Every failure is a sentence the model can act on; these functions
 * never throw.
 */

import { readBridgeState } from './control';
import { BRIDGE_AGENTS, type BridgeAgent, type BridgeState } from './types';

const REQUEST_TIMEOUT_MS = 15_000;

export type SendToPeerResult =
    | { ok: true; msgId: string; status: string }
    | { ok: false; error: string; code?: string };

export async function sendToPeer(input: {
    peerId: string;
    /** The bridge registration token; null until this session has registered. */
    token: string | null;
    text: string;
    /** The peer to start a new message with. Omitted when answering through replyTo. */
    toPeerId?: string;
    replyTo?: string;
    /** Test seam; production reads the on-disk state file. */
    readState?: () => BridgeState | null;
}): Promise<SendToPeerResult> {
    if (!input.token) {
        return {
            ok: false,
            error: 'this session is not registered with the Happy bridge yet',
            code: 'not_registered',
        };
    }

    const state = (input.readState ?? readBridgeState)();
    if (!state) {
        return { ok: false, error: 'the Happy bridge is not running', code: 'bridge_offline' };
    }

    try {
        const response = await fetch(`http://127.0.0.1:${state.port}/send`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                fromPeerId: input.peerId,
                token: input.token,
                text: input.text,
                ...(input.toPeerId ? { toPeerId: input.toPeerId } : {}),
                ...(input.replyTo ? { replyTo: input.replyTo } : {}),
            }),
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });

        const body = await response.json().catch(() => null) as {
            msgId?: unknown;
            status?: unknown;
            error?: unknown;
            code?: unknown;
        } | null;
        const error = typeof body?.error === 'string' ? body.error : undefined;
        const code = typeof body?.code === 'string' ? body.code : undefined;

        if (!response.ok) {
            return {
                ok: false,
                error: error ?? `the bridge answered HTTP ${response.status}`,
                ...(code ? { code } : {}),
            };
        }
        if (typeof body?.msgId !== 'string' || typeof body?.status !== 'string') {
            return { ok: false, error: 'the bridge answered with an unexpected body', code: 'bad_response' };
        }
        if (body.status === 'failed') {
            return {
                ok: false,
                error: error ?? 'the peer did not take the message',
                code: 'delivery_failed',
            };
        }
        return { ok: true, msgId: body.msgId, status: body.status };
    } catch (cause) {
        return {
            ok: false,
            error: `could not reach the Happy bridge: ${cause instanceof Error ? cause.message : String(cause)}`,
            code: 'bridge_unreachable',
        };
    }
}

export type BridgePeer = {
    peerId: string;
    agent: BridgeAgent;
    directory?: string;
    /** Present for a peer on another daemon; a label, not part of the address. */
    machine?: string;
};

export type ListPeersResult =
    | { ok: true; peers: BridgePeer[] }
    | { ok: false; error: string; code?: string };

/** The other live sessions on this machine, as the bus sees them. */
export async function listBridgePeers(input: {
    token: string | null;
    /** Test seam; production reads the on-disk state file. */
    readState?: () => BridgeState | null;
}): Promise<ListPeersResult> {
    if (!input.token) {
        return {
            ok: false,
            error: 'this session is not registered with the Happy bridge yet',
            code: 'not_registered',
        };
    }

    const state = (input.readState ?? readBridgeState)();
    if (!state) {
        return { ok: false, error: 'the Happy bridge is not running', code: 'bridge_offline' };
    }

    try {
        const response = await fetch(`http://127.0.0.1:${state.port}/peers`, {
            headers: { 'x-bridge-token': input.token },
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        const body = await response.json().catch(() => null) as {
            peers?: unknown;
            error?: unknown;
            code?: unknown;
        } | null;
        if (!response.ok) {
            return {
                ok: false,
                error: typeof body?.error === 'string' ? body.error : `the bridge answered HTTP ${response.status}`,
                ...(typeof body?.code === 'string' ? { code: body.code } : {}),
            };
        }
        if (!Array.isArray(body?.peers)) {
            return { ok: false, error: 'the bridge answered with an unexpected body', code: 'bad_response' };
        }
        const peers: BridgePeer[] = [];
        for (const raw of body.peers) {
            if (!raw || typeof raw !== 'object') continue;
            const value = raw as { peerId?: unknown; agent?: unknown; directory?: unknown; machine?: unknown };
            if (typeof value.peerId !== 'string' || value.peerId.length === 0) continue;
            if (typeof value.agent !== 'string' || !(BRIDGE_AGENTS as readonly string[]).includes(value.agent)) continue;
            const agent = value.agent as BridgeAgent;
            peers.push({
                peerId: value.peerId,
                agent,
                ...(typeof value.directory === 'string' ? { directory: value.directory } : {}),
                ...(typeof value.machine === 'string' ? { machine: value.machine } : {}),
            });
        }
        return { ok: true, peers };
    } catch (cause) {
        return {
            ok: false,
            error: `could not reach the Happy bridge: ${cause instanceof Error ? cause.message : String(cause)}`,
            code: 'bridge_unreachable',
        };
    }
}
