/**
 * The bridge's only view of federation: a loopback HTTP client.
 *
 * The bridge never reads a machine key, a relay URL or a trust record. It asks the daemon for the
 * remote peer list so `list_peers` can merge it, and it hands a remote message or a turn event to
 * the daemon for signing and delivery. A daemon that is not running is a clean "federation
 * offline", not a reason to fail the local bus.
 */

import { existsSync, readFileSync } from 'node:fs';
import { logger } from '@/ui/logger';
import { bridgeRpcFile } from '@/federation/paths';
import { BRIDGE_AGENTS, type BridgePeerView } from './types';

type BridgeRpcAddress = { port: number; token: string };

type RemotePeer = {
    peerId: string;
    agent: BridgePeerView['agent'];
    directory?: string;
    machine?: string;
    daemonTag?: string;
};

const LIST_TIMEOUT_MS = 2_000;
const SEND_TIMEOUT_MS = 12_000;
const LIST_CACHE_MS = 3_000;

let cachedPeers: { at: number; peers: BridgePeerView[] } | null = null;

function readAddress(): BridgeRpcAddress | null {
    const file = bridgeRpcFile();
    if (!existsSync(file)) return null;
    try {
        const parsed = JSON.parse(readFileSync(file, 'utf8')) as { port?: unknown; token?: unknown };
        if (typeof parsed.port !== 'number' || typeof parsed.token !== 'string') return null;
        return { port: parsed.port, token: parsed.token };
    } catch {
        return null;
    }
}

async function request(
    address: BridgeRpcAddress,
    path: string,
    init: RequestInit,
    timeoutMs: number,
): Promise<Response> {
    return fetch(`http://127.0.0.1:${address.port}${path}`, {
        ...init,
        headers: {
            ...(init.headers ?? {}),
            'x-happy-federation-token': address.token,
        },
        signal: AbortSignal.timeout(timeoutMs),
    });
}

/** Remote peers as bridge views, cached briefly so a list_peers call is not a daemon round trip. */
export async function listFederatedPeers(): Promise<BridgePeerView[]> {
    if (cachedPeers && Date.now() - cachedPeers.at < LIST_CACHE_MS) {
        return cachedPeers.peers;
    }
    const address = readAddress();
    if (!address) return [];
    try {
        const response = await request(address, '/peers', { method: 'GET' }, LIST_TIMEOUT_MS);
        if (!response.ok) return [];
        const body = await response.json() as { peers?: unknown };
        if (!Array.isArray(body.peers)) return [];
        const peers: BridgePeerView[] = [];
        for (const raw of body.peers) {
            if (!raw || typeof raw !== 'object') continue;
            const value = raw as RemotePeer;
            if (typeof value.peerId !== 'string' || value.peerId.length === 0) continue;
            if (typeof value.agent !== 'string' || !(BRIDGE_AGENTS as readonly string[]).includes(value.agent)) continue;
            peers.push({
                peerId: value.peerId,
                agent: value.agent,
                pid: 0,
                ...(typeof value.directory === 'string' ? { directory: value.directory } : {}),
                registeredAt: 0,
                alive: true,
                ...(typeof value.machine === 'string' ? { machine: value.machine } : {}),
                remote: true,
            });
        }
        cachedPeers = { at: Date.now(), peers };
        return peers;
    } catch (error) {
        logger.debug('[bridge] remote peer list unavailable', { error: String(error) });
        return [];
    }
}

export type FederatedSendResult =
    | { ok: true; status: string }
    | { ok: false; error: string; code?: string };

export async function sendFederatedMessage(input: {
    toDaemonTag: string;
    fromPeerId: string;
    fromAgent: BridgePeerView['agent'];
    toPeerId: string;
    msgId: string;
    text: string;
    replyTo?: string;
    directory?: string;
}): Promise<FederatedSendResult> {
    const address = readAddress();
    if (!address) {
        return { ok: false, error: 'the daemon federation service is not running', code: 'federation_offline' };
    }
    try {
        const response = await request(address, '/outbound', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ kind: 'message', ...input }),
        }, SEND_TIMEOUT_MS);
        const body = await response.json().catch(() => null) as { ok?: unknown; status?: unknown; error?: unknown; code?: unknown } | null;
        if (!response.ok || body?.ok === false) {
            return {
                ok: false,
                error: typeof body?.error === 'string' ? body.error : `federation answered HTTP ${response.status}`,
                ...(typeof body?.code === 'string' ? { code: body.code } : {}),
            };
        }
        return { ok: true, status: typeof body?.status === 'string' ? body.status : 'injected' };
    } catch (error) {
        return {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
            code: 'federation_unreachable',
        };
    }
}

export async function sendFederatedEvent(input: {
    toDaemonTag: string;
    peerId: string;
    msgId: string;
    type: 'turn_started' | 'turn_completed' | 'failed';
    threadId?: string;
    turnId?: string;
    error?: string;
}): Promise<void> {
    const address = readAddress();
    if (!address) return;
    try {
        await request(address, '/outbound', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ kind: 'event', ...input }),
        }, SEND_TIMEOUT_MS);
    } catch (error) {
        // Events are observability for the origin; losing one must not affect the target's turn.
        logger.debug('[bridge] federated event delivery failed', { error: String(error) });
    }
}
