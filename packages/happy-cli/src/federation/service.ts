/**
 * The daemon's federation service.
 *
 * It owns the three things the bridge must not know about:
 *
 * 1. **Identity and trust** — which peer daemon may speak to this one, and with which keys.
 * 2. **Transport** — signed, sealed requests through the relay, plus the liveness rules that make
 *    a remote roster expire when the peer stops publishing.
 * 3. **The bridge seam** — a loopback RPC in each direction: the bridge asks this service to send
 *    and to list remote peers; this service asks the bridge to inject an already-verified message.
 *
 * The local bridge remains the only party that knows sessions, adapters, reply correlation and turn
 * status. This service never touches a session.
 */

import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { logger } from '@/ui/logger';
import {
    bridgeControlRaw,
    bridgePeers,
    readBridgeState,
} from '@/bridge/control';
import { BRIDGE_AGENTS } from '@/bridge/types';
import {
    deriveFederationIdentity,
    publicIdentityOf,
    type FederationIdentity,
} from './identity';
import {
    FederationError,
    fingerprint,
    openPeerAck,
    openPeerEnvelope,
    peerRelayUrl,
    sealPeerAck,
    sealPeerEnvelope,
    type PeerAck,
    type PeerEnvelope,
    type PeerPublicKeys,
} from './protocol';
import { FederationTrustStore, ensureFederationDir } from './trustStore';
import type {
    FederationLink,
    FederationLinkRequest,
    FederationPeer,
    FederationRemoteRoster,
    FederationStatus,
} from './types';
import { startBridgeFederationServer, type BridgeFederationServer } from './bridgeServer';
import { FederationRateLimiter, type FederationRateKind, type FederationRateRule } from './rateLimit';

const HELLO_RETRY_MS = 5_000;
const ROSTER_INTERVAL_MS = 30_000;
const ROSTER_TTL_MS = 90_000;
const NONCE_TTL_MS = 2 * 60_000;
const HTTP_TIMEOUT_MS = 12_000;

const agentSchema = z.enum(BRIDGE_AGENTS);
const rosterPayloadSchema = z.object({
    generatedAt: z.number().int().nonnegative(),
    peers: z.array(z.object({
        peerId: z.string().min(1),
        agent: agentSchema,
        directory: z.string().min(1).optional(),
    })).max(512),
});
const helloPayloadSchema = z.object({ challenge: z.string().min(1).max(256) });
const deliverPayloadSchema = z.object({
    msgId: z.string().min(1),
    from: z.object({
        peerId: z.string().min(1),
        agent: agentSchema,
        directory: z.string().min(1).optional(),
    }),
    to: z.object({ peerId: z.string().min(1) }),
    replyTo: z.string().min(1).optional(),
    text: z.string().min(1).max(32_000),
});
const eventPayloadSchema = z.object({
    msgId: z.string().min(1),
    type: z.enum(['turn_started', 'turn_completed', 'failed']),
    threadId: z.string().min(1).optional(),
    turnId: z.string().min(1).optional(),
    error: z.string().optional(),
});

const outboundMessageSchema = z.object({
    kind: z.literal('message'),
    toDaemonTag: z.string().min(1),
    fromPeerId: z.string().min(1),
    fromAgent: agentSchema,
    toPeerId: z.string().min(1),
    msgId: z.string().min(1),
    text: z.string().min(1).max(32_000),
    replyTo: z.string().min(1).optional(),
    directory: z.string().min(1).optional(),
});
const outboundEventSchema = z.object({
    kind: z.literal('event'),
    toDaemonTag: z.string().min(1),
    peerId: z.string().min(1),
    msgId: z.string().min(1),
    type: z.enum(['turn_started', 'turn_completed', 'failed']),
    threadId: z.string().min(1).optional(),
    turnId: z.string().min(1).optional(),
    error: z.string().optional(),
});

export type FederationService = {
    start: () => Promise<void>;
    stop: () => Promise<void>;
    identity: () => ReturnType<typeof publicIdentityOf>;
    status: () => Promise<FederationStatus>;
    link: (request: unknown) => Promise<{ status: number; body: unknown }>;
    unlink: (request: unknown) => Promise<{ status: number; body: unknown }>;
    peer: (request: unknown) => Promise<{ status: number; body: unknown }>;
    listRemotePeers: () => FederationPeer[];
    listLocalPeers: () => Promise<FederationPeer[]>;
    handleOutbound: (request: unknown) => Promise<{ status: number; body: unknown }>;
};

type LinkKeys = PeerPublicKeys;

type Deps = {
    identity: FederationIdentity;
    /** This daemon's relay URL, used when a link did not carry one. */
    relayUrl: string;
    trust?: FederationTrustStore;
    /** Test seam: how the daemon reaches the local bridge. */
    localPeers?: () => Promise<FederationPeer[]>;
    deliverToBridge?: (body: unknown) => Promise<{ status: number; body: unknown }>;
    eventToBridge?: (body: unknown) => Promise<{ status: number; body: unknown }>;
    /** Test seam: overrides per-peer rate limits by envelope kind. */
    rateLimits?: Partial<Record<FederationRateKind, FederationRateRule>>;
};

export function createFederationService(deps: Deps): FederationService {
    return new Service(deps);
}

class Service implements FederationService {
    private readonly self: FederationIdentity;
    private readonly relayUrl: string;
    private readonly trust: FederationTrustStore;
    private readonly localPeers: () => Promise<FederationPeer[]>;
    private readonly deliverToBridge: (body: unknown) => Promise<{ status: number; body: unknown }>;
    private readonly eventToBridge: (body: unknown) => Promise<{ status: number; body: unknown }>;
    private readonly rateLimiter: FederationRateLimiter;
    private readonly rosters = new Map<string, FederationRemoteRoster>();
    private readonly nonces = new Map<string, number>();
    private readonly inFlight = new Map<string, Promise<void>>();
    private readonly helloAttemptAt = new Map<string, number>();
    private readonly rosterSentAt = new Map<string, number>();
    private timer: NodeJS.Timeout | null = null;
    private bridgeRpc: BridgeFederationServer | null = null;
    private lastLocalSignature = '';
    private started = false;

    constructor(deps: Deps) {
        this.self = deps.identity;
        this.relayUrl = deps.relayUrl.replace(/\/+$/, '');
        this.trust = deps.trust ?? new FederationTrustStore();
        this.localPeers = deps.localPeers ?? defaultLocalPeers;
        this.deliverToBridge = deps.deliverToBridge ?? defaultBridgeDeliver;
        this.eventToBridge = deps.eventToBridge ?? defaultBridgeEvent;
        this.rateLimiter = new FederationRateLimiter(deps.rateLimits);
        // Loaded before the LAN routes can be reached: a link installed during startup must not be
        // erased by a second load.
        this.trust.load();
    }

    async start(): Promise<void> {
        if (this.started) return;
        this.started = true;
        ensureFederationDir();
        this.bridgeRpc = await startBridgeFederationServer({
            listRemotePeers: () => this.listRemotePeers(),
            outbound: (body) => this.handleOutbound(body),
        });
        this.timer = setInterval(() => void this.tick(), HELLO_RETRY_MS);
        this.timer.unref?.();
        void this.tick();
        logger.info(
            `[federation] started daemon=${this.self.machineId.slice(0, 8)} tag=${this.self.tag.slice(0, 12)}… links=${this.trust.list().length}`,
        );
    }

    async stop(): Promise<void> {
        this.started = false;
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
        await this.bridgeRpc?.stop();
        this.bridgeRpc = null;
    }

    identity(): ReturnType<typeof publicIdentityOf> {
        return publicIdentityOf(this.self);
    }

    async status(): Promise<FederationStatus> {
        return {
            identity: this.identity(),
            links: this.trust.list().map((link) => {
                const roster = this.rosters.get(link.tag);
                return {
                    ...link,
                    remotePeerCount: rosterPeerCount(roster, Date.now()),
                    ...(roster ? { rosterAt: roster.receivedAt } : {}),
                };
            }),
        };
    }

    async link(request: unknown): Promise<{ status: number; body: unknown }> {
        const parsed = parseLinkRequest(request, this.relayUrl);
        if (!parsed.ok) return { status: 400, body: { error: parsed.error } };
        const body = parsed.value;
        if (body.peer.tag === this.self.tag) {
            return { status: 400, body: { error: 'cannot link a daemon to itself' } };
        }
        const existing = this.trust.get(body.peer.tag);
        const link: FederationLink = {
            linkId: body.linkId,
            machineId: body.peer.machineId,
            tag: body.peer.tag,
            signPublicKey: body.peer.signPublicKey,
            boxPublicKey: body.peer.boxPublicKey,
            relayUrl: body.relayUrl.replace(/\/+$/, ''),
            ...(body.name ? { name: body.name } : {}),
            scope: 'all',
            linkedAt: existing?.linkedAt ?? Date.now(),
            state: existing
                && existing.linkId === body.linkId
                && existing.signPublicKey === body.peer.signPublicKey
                && existing.boxPublicKey === body.peer.boxPublicKey
                ? existing.state
                : 'pending',
        };
        this.trust.upsert(link);
        logger.info(`[federation] link installed peer=${body.peer.tag.slice(0, 12)}… link=${body.linkId}`);
        void this.withLinkLock(body.peer.tag, async () => {
            await this.sendHello(this.trust.get(body.peer.tag) ?? link);
            await this.sendRoster(this.trust.get(body.peer.tag) ?? link);
        });
        return { status: 200, body: { ok: true, link: this.linkView(link) } };
    }

    async unlink(request: unknown): Promise<{ status: number; body: unknown }> {
        const parsed = unlinkTag(request);
        if (!parsed.ok) return { status: 400, body: { error: parsed.error } };
        const existed = this.trust.remove(parsed.value);
        this.rosters.delete(parsed.value);
        this.rosterSentAt.delete(parsed.value);
        this.helloAttemptAt.delete(parsed.value);
        this.rateLimiter.clear(parsed.value);
        logger.info(`[federation] unlink peer=${parsed.value.slice(0, 12)}… existed=${existed}`);
        return { status: 200, body: { ok: true, existed } };
    }

    async peer(request: unknown): Promise<{ status: number; body: unknown }> {
        let envelope: PeerEnvelope;
        try {
            const found = findEnvelopeSender(request);
            if (!found) throw new FederationError('malformed federation envelope', 400, 'bad_envelope');
            const link = this.trust.get(found.fromTag);
            if (!link) throw new FederationError('unknown peer daemon', 403, 'unknown_peer');
            if (!this.rateLimiter.allow(found.fromTag, 'request')) {
                throw new FederationError('too many federation requests from this peer', 429, 'rate_limited');
            }
            const opened = openPeerEnvelope({
                identity: this.self,
                peer: keysOf(link),
                raw: request,
            });
            envelope = opened.envelope;
            if (this.nonces.has(opened.replayKey)) {
                throw new FederationError('federation request was already seen', 409, 'replayed');
            }
            if (!this.rateLimiter.allow(found.fromTag, envelope.kind)) {
                throw new FederationError(`federation ${envelope.kind} rate limit exceeded`, 429, 'rate_limited');
            }
            this.nonces.set(opened.replayKey, Date.now());
            this.pruneNonces();
            return await this.dispatchPeer(link, envelope, opened.payload);
        } catch (error) {
            if (error instanceof FederationError) {
                logger.warn(`[federation] refused peer request: ${error.code} ${error.message}`);
                return { status: error.status, body: { error: error.message, code: error.code } };
            }
            logger.warn('[federation] peer request failed', { error: String(error) });
            return { status: 500, body: { error: 'internal federation error' } };
        }
    }

    listRemotePeers(): FederationPeer[] {
        const now = Date.now();
        const peers: FederationPeer[] = [];
        for (const link of this.trust.list()) {
            const roster = this.rosters.get(link.tag);
            if (!roster || now - roster.receivedAt > ROSTER_TTL_MS) continue;
            for (const peer of roster.peers) {
                peers.push({
                    ...peer,
                    peerId: `${link.tag}:${peer.peerId}`,
                    machine: link.name ?? link.machineId,
                    daemonTag: link.tag,
                });
            }
        }
        return peers;
    }

    async listLocalPeers(): Promise<FederationPeer[]> {
        return this.localPeers();
    }

    async handleOutbound(request: unknown): Promise<{ status: number; body: unknown }> {
        const message = outboundMessageSchema.safeParse(request);
        if (message.success) return this.sendOutboundMessage(message.data);
        const event = outboundEventSchema.safeParse(request);
        if (event.success) return this.sendOutboundEvent(event.data);
        return { status: 400, body: { error: 'unknown federation outbound request' } };
    }

    private async dispatchPeer(
        link: FederationLink,
        envelope: PeerEnvelope,
        payload: unknown,
    ): Promise<{ status: number; body: unknown }> {
        const peer = keysOf(link);
        if (envelope.kind === 'hello') {
            const parsed = helloPayloadSchema.safeParse(payload);
            if (!parsed.success) throw new FederationError('bad hello payload', 400, 'bad_hello');
            this.trust.update(link.tag, {
                state: 'active',
                lastHelloAt: Date.now(),
                lastError: undefined,
            });
            void this.sendRoster(this.trust.get(link.tag) ?? link);
            return {
                status: 200,
                body: sealPeerAck({
                    identity: this.self,
                    peer,
                    kind: 'hello-ack',
                    requestId: envelope.id,
                    echo: parsed.data.challenge,
                    ok: true,
                }),
            };
        }
        if (envelope.kind === 'roster') {
            const parsed = rosterPayloadSchema.safeParse(payload);
            if (!parsed.success) throw new FederationError('bad roster payload', 400, 'bad_roster');
            this.rosters.set(link.tag, {
                generatedAt: parsed.data.generatedAt,
                peers: parsed.data.peers,
                receivedAt: Date.now(),
            });
            return {
                status: 200,
                body: sealPeerAck({
                    identity: this.self,
                    peer,
                    kind: 'roster-ack',
                    requestId: envelope.id,
                    ok: true,
                }),
            };
        }
        if (envelope.kind === 'deliver') {
            const parsed = deliverPayloadSchema.safeParse(payload);
            if (!parsed.success) throw new FederationError('bad deliver payload', 400, 'bad_deliver');
            const answer = await this.deliverToBridge({
                msgId: parsed.data.msgId,
                from: { ...parsed.data.from, daemonTag: link.tag, machine: link.name ?? link.machineId },
                toPeerId: parsed.data.to.peerId,
                ...(parsed.data.replyTo ? { replyTo: parsed.data.replyTo } : {}),
                text: parsed.data.text,
            });
            const body = answer.body as { ok?: unknown; status?: unknown; error?: unknown; code?: unknown } | null;
            const ok = answer.status >= 200 && answer.status < 300 && body?.ok !== false;
            return {
                status: 200,
                body: sealPeerAck({
                    identity: this.self,
                    peer,
                    kind: 'deliver-ack',
                    requestId: envelope.id,
                    ok,
                    ...(typeof body?.status === 'string' ? { status: body.status } : {}),
                    ...(!ok ? { error: typeof body?.error === 'string' ? body.error : `delivery answered HTTP ${answer.status}` } : {}),
                }),
            };
        }
        const parsed = eventPayloadSchema.safeParse(payload);
        if (!parsed.success) throw new FederationError('bad event payload', 400, 'bad_event');
        await this.eventToBridge({ ...parsed.data, daemonTag: link.tag });
        return {
            status: 200,
            body: sealPeerAck({
                identity: this.self,
                peer,
                kind: 'event-ack',
                requestId: envelope.id,
                ok: true,
            }),
        };
    }

    private async sendOutboundMessage(
        input: z.infer<typeof outboundMessageSchema>,
    ): Promise<{ status: number; body: unknown }> {
        const link = this.trust.get(input.toDaemonTag);
        if (!link) return { status: 404, body: { ok: false, error: 'peer daemon is not linked', code: 'unknown_peer' } };
        if (link.state !== 'active') {
            await this.withLinkLock(link.tag, () => this.sendHello(link));
        }
        const current = this.trust.get(input.toDaemonTag);
        if (!current || current.state !== 'active') {
            return { status: 409, body: { ok: false, error: 'peer link is not active', code: 'link_pending' } };
        }
        try {
            const envelope = sealPeerEnvelope({
                identity: this.self,
                peer: keysOf(current),
                kind: 'deliver',
                payload: {
                    msgId: input.msgId,
                    from: {
                        peerId: input.fromPeerId,
                        agent: input.fromAgent,
                        ...(input.directory ? { directory: input.directory } : {}),
                    },
                    to: { peerId: input.toPeerId },
                    ...(input.replyTo ? { replyTo: input.replyTo } : {}),
                    text: input.text,
                },
            });
            const ack = await this.postEnvelope(current, envelope);
            if (!ack.ok) {
                return {
                    status: 200,
                    body: { ok: false, error: ack.error ?? 'peer refused the message', code: 'delivery_failed' },
                };
            }
            logger.info(
                `[federation] ${this.self.tag.slice(0, 8)}… → ${current.tag.slice(0, 8)}… ${input.msgId} ${ack.status ?? 'injected'}`,
            );
            return { status: 200, body: { ok: true, status: ack.status ?? 'injected' } };
        } catch (error) {
            const failure = asFailure(error);
            logger.warn(`[federation] outbound message failed: ${failure.code} ${failure.error}`);
            return { status: 200, body: { ok: false, error: failure.error, code: failure.code } };
        }
    }

    private async sendOutboundEvent(
        input: z.infer<typeof outboundEventSchema>,
    ): Promise<{ status: number; body: unknown }> {
        const link = this.trust.get(input.toDaemonTag);
        if (!link || link.state !== 'active') {
            return { status: 409, body: { ok: false, error: 'peer link is not active', code: 'link_pending' } };
        }
        try {
            const envelope = sealPeerEnvelope({
                identity: this.self,
                peer: keysOf(link),
                kind: 'event',
                payload: {
                    msgId: input.msgId,
                    type: input.type,
                    ...(input.threadId ? { threadId: input.threadId } : {}),
                    ...(input.turnId ? { turnId: input.turnId } : {}),
                    ...(input.error ? { error: input.error } : {}),
                },
            });
            await this.postEnvelope(link, envelope);
            return { status: 200, body: { ok: true } };
        } catch (error) {
            const failure = asFailure(error);
            return { status: 200, body: { ok: false, error: failure.error, code: failure.code } };
        }
    }

    private async tick(): Promise<void> {
        if (!this.started) return;
        this.pruneNonces();
        this.pruneRosters();
        const local = await this.localPeers();
        const signature = JSON.stringify(local);
        const changed = signature !== this.lastLocalSignature;
        if (changed) this.lastLocalSignature = signature;

        const now = Date.now();
        for (const link of this.trust.list()) {
            if (link.state !== 'active') {
                if (now - (this.helloAttemptAt.get(link.tag) ?? 0) >= HELLO_RETRY_MS) {
                    await this.withLinkLock(link.tag, () => this.sendHello(link));
                }
                continue;
            }
            if (changed || now - (this.rosterSentAt.get(link.tag) ?? 0) >= ROSTER_INTERVAL_MS) {
                await this.withLinkLock(link.tag, () => this.sendRoster(link));
            }
        }
    }

    private async sendHello(link: FederationLink): Promise<void> {
        this.helloAttemptAt.set(link.tag, Date.now());
        const challenge = randomBytes(16).toString('base64');
        try {
            const envelope = sealPeerEnvelope({
                identity: this.self,
                peer: keysOf(link),
                kind: 'hello',
                payload: { challenge },
            });
            const ack = await this.postEnvelope(link, envelope);
            if (!ack.ok || ack.echo !== challenge) {
                throw new FederationError('peer did not prove the same challenge', 401, 'bad_hello_ack');
            }
            this.trust.update(link.tag, {
                state: 'active',
                lastHelloAt: Date.now(),
                lastError: undefined,
            });
            logger.info(`[federation] hello ok peer=${link.tag.slice(0, 8)}… fp=${fingerprint(link.signPublicKey)}`);
            void this.sendRoster(this.trust.get(link.tag) ?? link);
        } catch (error) {
            const failure = asFailure(error);
            this.trust.update(link.tag, {
                ...(link.state === 'active' ? {} : { state: 'error' as const }),
                lastError: failure.error,
            });
            logger.debug(`[federation] hello failed peer=${link.tag.slice(0, 8)}… ${failure.code}: ${failure.error}`);
        }
    }

    private async sendRoster(link: FederationLink): Promise<void> {
        if (link.state !== 'active') return;
        const local = await this.localPeers();
        try {
            const envelope = sealPeerEnvelope({
                identity: this.self,
                peer: keysOf(link),
                kind: 'roster',
                payload: {
                    generatedAt: Date.now(),
                    peers: local,
                },
            });
            const ack = await this.postEnvelope(link, envelope);
            if (!ack.ok) throw new FederationError('peer refused the roster', 502, 'roster_refused');
            this.rosterSentAt.set(link.tag, Date.now());
            const current = this.trust.get(link.tag);
            if (current?.lastError !== undefined) {
                this.trust.update(link.tag, { lastError: undefined });
            }
        } catch (error) {
            const failure = asFailure(error);
            this.trust.update(link.tag, { lastError: failure.error });
            logger.debug(`[federation] roster failed peer=${link.tag.slice(0, 8)}… ${failure.code}: ${failure.error}`);
        }
    }

    private async postEnvelope(link: FederationLink, envelope: PeerEnvelope): Promise<PeerAck> {
        const url = peerRelayUrl({ relayUrl: link.relayUrl, tag: link.tag });
        const response = await fetch(url, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
            },
            body: JSON.stringify(envelope),
            signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
        });
        const text = await response.text();
        let raw: unknown = null;
        try {
            raw = text ? JSON.parse(text) : null;
        } catch {
            // The status below is still an answer from the relay or the peer.
        }
        if (!response.ok) {
            const detail = raw && typeof raw === 'object' && typeof (raw as { error?: unknown }).error === 'string'
                ? (raw as { error: string }).error
                : `federation answered HTTP ${response.status}`;
            throw new FederationError(detail, response.status, response.status === 502 ? 'peer_offline' : 'peer_refused');
        }
        return openPeerAck({
            peer: keysOf(link),
            raw,
            requestId: envelope.id,
        });
    }

    private async withLinkLock(tag: string, run: () => Promise<void>): Promise<void> {
        const existing = this.inFlight.get(tag);
        if (existing) {
            await existing;
            return;
        }
        const task = run().finally(() => {
            this.inFlight.delete(tag);
        });
        this.inFlight.set(tag, task);
        await task;
    }

    private pruneNonces(): void {
        const cutoff = Date.now() - NONCE_TTL_MS;
        for (const [key, at] of this.nonces) {
            if (at < cutoff) this.nonces.delete(key);
        }
    }

    private pruneRosters(): void {
        const cutoff = Date.now() - ROSTER_TTL_MS;
        for (const [tag, roster] of this.rosters) {
            if (roster.receivedAt < cutoff) this.rosters.delete(tag);
        }
    }

    private linkView(link: FederationLink): FederationLink & { remotePeerCount: number } {
        return {
            ...link,
            remotePeerCount: rosterPeerCount(this.rosters.get(link.tag), Date.now()),
        };
    }
}

/** A remote roster contributes peers only while it is inside the freshness window. */
export function rosterPeerCount(
    roster: FederationRemoteRoster | undefined,
    now: number,
): number {
    return roster && now - roster.receivedAt <= ROSTER_TTL_MS ? roster.peers.length : 0;
}

function keysOf(link: FederationLink): LinkKeys {
    return {
        tag: link.tag,
        signPublicKey: decodeKey(link.signPublicKey),
        boxPublicKey: decodeKey(link.boxPublicKey),
    };
}

function decodeKey(value: string): Uint8Array {
    const bytes = new Uint8Array(Buffer.from(value, 'base64'));
    if (bytes.length !== 32) throw new FederationError('stored link has an invalid key', 500, 'bad_link');
    return bytes;
}

function findEnvelopeSender(raw: unknown): { fromTag: string } | null {
    if (!raw || typeof raw !== 'object') return null;
    const value = raw as { fromTag?: unknown };
    return typeof value.fromTag === 'string' && value.fromTag.length > 0
        ? { fromTag: value.fromTag }
        : null;
}

function parseLinkRequest(
    raw: unknown,
    ownRelayUrl: string,
): { ok: true; value: FederationLinkRequest & { relayUrl: string } } | { ok: false; error: string } {
    if (!raw || typeof raw !== 'object') return { ok: false, error: 'link body is required' };
    const value = raw as Partial<FederationLinkRequest> & { relayUrl?: unknown };
    const peer = value.peer as Partial<FederationLinkRequest['peer']> | undefined;
    if (typeof value.linkId !== 'string' || value.linkId.length === 0) return { ok: false, error: 'linkId is required' };
    if (!peer || typeof peer !== 'object') return { ok: false, error: 'peer is required' };
    if (typeof peer.machineId !== 'string' || peer.machineId.length === 0) return { ok: false, error: 'peer.machineId is required' };
    if (typeof peer.tag !== 'string' || peer.tag.length === 0) return { ok: false, error: 'peer.tag is required' };
    if (typeof peer.signPublicKey !== 'string' || typeof peer.boxPublicKey !== 'string') {
        return { ok: false, error: 'peer keys are required' };
    }
    try {
        decodeKey(peer.signPublicKey);
        decodeKey(peer.boxPublicKey);
    } catch {
        return { ok: false, error: 'peer keys must be 32-byte base64 values' };
    }
    const relayUrl = typeof value.relayUrl === 'string' && value.relayUrl.length > 0
        ? value.relayUrl
        : ownRelayUrl;
    if (!relayUrl) return { ok: false, error: 'a relay URL is required for this link' };
    return {
        ok: true,
        value: {
            linkId: value.linkId,
            ...(typeof value.name === 'string' && value.name.length > 0 ? { name: value.name } : {}),
            relayUrl,
            peer: {
                machineId: peer.machineId,
                tag: peer.tag,
                signPublicKey: peer.signPublicKey,
                boxPublicKey: peer.boxPublicKey,
            },
        },
    };
}

function unlinkTag(raw: unknown): { ok: true; value: string } | { ok: false; error: string } {
    if (!raw || typeof raw !== 'object') return { ok: false, error: 'unlink body is required' };
    const tag = (raw as { tag?: unknown }).tag;
    return typeof tag === 'string' && tag.length > 0
        ? { ok: true, value: tag }
        : { ok: false, error: 'tag is required' };
}

function asFailure(error: unknown): { error: string; code: string } {
    if (error instanceof FederationError) {
        return { error: error.message, code: error.code };
    }
    if (error instanceof Error) {
        if (error.name === 'TimeoutError' || error.name === 'AbortError') {
            return { error: 'the relay or peer timed out', code: 'timeout' };
        }
        return { error: error.message, code: 'unreachable' };
    }
    return { error: String(error), code: 'unreachable' };
}

async function defaultLocalPeers(): Promise<FederationPeer[]> {
    const state = readBridgeState();
    if (!state) return [];
    try {
        const { peers } = await bridgePeers(state);
        return peers
            .filter((peer) => peer.alive)
            .map((peer) => ({
                peerId: peer.peerId,
                agent: peer.agent,
                ...(peer.directory ? { directory: peer.directory } : {}),
            }));
    } catch (error) {
        logger.debug(`[federation] local bridge peers failed: ${error instanceof Error ? error.message : String(error)}`);
        return [];
    }
}

async function defaultBridgeDeliver(body: unknown): Promise<{ status: number; body: unknown }> {
    const state = readBridgeState();
    if (!state) return { status: 503, body: { ok: false, error: 'bridge is not running', code: 'bridge_offline' } };
    try {
        return await bridgeControlRaw(state, 'POST', '/federation/deliver', body);
    } catch (error) {
        return {
            status: 502,
            body: { ok: false, error: error instanceof Error ? error.message : String(error), code: 'bridge_unreachable' },
        };
    }
}

async function defaultBridgeEvent(body: unknown): Promise<{ status: number; body: unknown }> {
    const state = readBridgeState();
    if (!state) return { status: 503, body: { ok: false, error: 'bridge is not running', code: 'bridge_offline' } };
    try {
        return await bridgeControlRaw(state, 'POST', '/federation/event', body);
    } catch (error) {
        return {
            status: 502,
            body: { ok: false, error: error instanceof Error ? error.message : String(error), code: 'bridge_unreachable' },
        };
    }
}
