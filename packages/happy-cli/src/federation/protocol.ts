/**
 * The wire format between two linked daemons.
 *
 * A peer request is one JSON body carried through the relay. The routing envelope is signed with
 * the sender's relay Ed25519 key; its payload is a JSON object encrypted to the receiver's box key.
 * The relay therefore sees only tags, a timestamp and a nonce, and can neither read nor alter a
 * message without the receiver noticing.
 *
 * Everything the receiver routes on besides `fromTag`/`toTag` lives inside the encrypted payload:
 * the message id, the target session tag, reply correlation and the text. A signature over the
 * envelope plus the box's own authentication is what makes the body trustworthy.
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import nacl from 'tweetnacl';
import { z } from 'zod';
import { decodeBase64, encodeBase64, libsodiumEncryptForPublicKey } from '@/api/encryption';
import type { FederationIdentity } from './identity';

const CONTEXT = 'happy-bridge-v1';
const ENVELOPE_WINDOW_MS = 60_000;
const NONCE_BYTES = 16;

export const peerEnvelopeSchema = z.object({
    v: z.literal(1),
    kind: z.enum(['hello', 'roster', 'deliver', 'event']),
    id: z.string().min(1),
    fromTag: z.string().min(1),
    toTag: z.string().min(1),
    sentAt: z.number().int().nonnegative(),
    nonce: z.string().min(1),
    payload: z.string().min(1),
    sig: z.string().min(1),
});

export type PeerEnvelope = z.infer<typeof peerEnvelopeSchema>;

export const peerAckSchema = z.object({
    v: z.literal(1),
    kind: z.enum(['hello-ack', 'deliver-ack', 'event-ack', 'roster-ack']),
    fromTag: z.string().min(1),
    requestId: z.string().min(1),
    echo: z.string().optional(),
    ok: z.boolean(),
    status: z.string().optional(),
    error: z.string().optional(),
    sentAt: z.number().int().nonnegative(),
    nonce: z.string().min(1),
    sig: z.string().min(1),
});

export type PeerAck = z.infer<typeof peerAckSchema>;

export type PeerPublicKeys = {
    tag: string;
    signPublicKey: Uint8Array;
    boxPublicKey: Uint8Array;
};

export class FederationError extends Error {
    constructor(
        message: string,
        readonly status: number,
        readonly code: string,
    ) {
        super(message);
        this.name = 'FederationError';
    }
}

function utf8(value: string): Uint8Array {
    return new TextEncoder().encode(value);
}

function envelopeMessage(envelope: Omit<PeerEnvelope, 'sig'>): string {
    return [
        CONTEXT,
        'envelope',
        envelope.kind,
        envelope.id,
        envelope.fromTag,
        envelope.toTag,
        String(envelope.sentAt),
        envelope.nonce,
        envelope.payload,
    ].join('\n');
}

function ackMessage(ack: Omit<PeerAck, 'sig'>): string {
    return [
        CONTEXT,
        'ack',
        ack.kind,
        ack.fromTag,
        ack.requestId,
        ack.echo ?? '',
        ack.ok ? '1' : '0',
        ack.status ?? '',
        ack.error ?? '',
        String(ack.sentAt),
        ack.nonce,
    ].join('\n');
}

/** Encrypts a payload to the peer and signs the routing envelope. */
export function sealPeerEnvelope(input: {
    identity: FederationIdentity;
    peer: PeerPublicKeys;
    kind: PeerEnvelope['kind'];
    payload: unknown;
    id?: string;
}): PeerEnvelope {
    const plaintext = utf8(JSON.stringify(input.payload));
    const boxed = libsodiumEncryptForPublicKey(plaintext, input.peer.boxPublicKey);
    const unsigned: Omit<PeerEnvelope, 'sig'> = {
        v: 1,
        kind: input.kind,
        id: input.id ?? randomUUID(),
        fromTag: input.identity.tag,
        toTag: input.peer.tag,
        sentAt: Date.now(),
        nonce: encodeBase64(randomBytes(NONCE_BYTES)),
        payload: encodeBase64(boxed),
    };
    const sig = nacl.sign.detached(utf8(envelopeMessage(unsigned)), input.identity.signSecretKey);
    return { ...unsigned, sig: encodeBase64(sig) };
}

/**
 * Verifies and opens one peer envelope. The caller is responsible for having selected the trust
 * record by `fromTag`; this function checks that `toTag` is ours and that the peer's key signed it.
 */
export function openPeerEnvelope(input: {
    identity: FederationIdentity;
    peer: PeerPublicKeys;
    raw: unknown;
    now?: number;
}): { envelope: PeerEnvelope; payload: unknown; replayKey: string } {
    const parsed = peerEnvelopeSchema.safeParse(input.raw);
    if (!parsed.success) {
        throw new FederationError('malformed federation envelope', 400, 'bad_envelope');
    }
    const envelope = parsed.data;
    if (envelope.toTag !== input.identity.tag) {
        throw new FederationError('envelope is addressed to another daemon', 403, 'wrong_target');
    }
    if (envelope.fromTag !== input.peer.tag) {
        throw new FederationError('envelope names a different sender', 403, 'wrong_sender');
    }
    const now = input.now ?? Date.now();
    if (Math.abs(now - envelope.sentAt) > ENVELOPE_WINDOW_MS) {
        throw new FederationError('federation envelope is outside the time window', 401, 'stale_envelope');
    }
    const ok = nacl.sign.detached.verify(
        utf8(envelopeMessage(envelope)),
        decodeBase64(envelope.sig),
        input.peer.signPublicKey,
    );
    if (!ok) {
        throw new FederationError('bad federation signature', 401, 'bad_signature');
    }

    const boxed = decodeBase64(envelope.payload);
    if (boxed.length < 32 + nacl.box.nonceLength + 16) {
        throw new FederationError('malformed federation payload', 400, 'bad_payload');
    }
    const ephemeral = boxed.slice(0, 32);
    const nonce = boxed.slice(32, 32 + nacl.box.nonceLength);
    const ciphertext = boxed.slice(32 + nacl.box.nonceLength);
    const plaintext = nacl.box.open(ciphertext, nonce, ephemeral, input.identity.boxSecretKey);
    if (!plaintext) {
        throw new FederationError('federation payload could not be opened', 401, 'bad_box');
    }
    let payload: unknown;
    try {
        payload = JSON.parse(new TextDecoder().decode(plaintext));
    } catch {
        throw new FederationError('federation payload is not JSON', 400, 'bad_payload');
    }
    return {
        envelope,
        payload,
        replayKey: `${envelope.fromTag}:${envelope.nonce}`,
    };
}

/** Signs an acknowledgement so the caller knows the receiver, not the relay, answered. */
export function sealPeerAck(input: {
    identity: FederationIdentity;
    peer: PeerPublicKeys;
    kind: PeerAck['kind'];
    requestId: string;
    ok: boolean;
    echo?: string;
    status?: string;
    error?: string;
}): PeerAck {
    const unsigned: Omit<PeerAck, 'sig'> = {
        v: 1,
        kind: input.kind,
        fromTag: input.identity.tag,
        requestId: input.requestId,
        ...(input.echo !== undefined ? { echo: input.echo } : {}),
        ok: input.ok,
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(input.error !== undefined ? { error: input.error.slice(0, 500) } : {}),
        sentAt: Date.now(),
        nonce: encodeBase64(randomBytes(NONCE_BYTES)),
    };
    const sig = nacl.sign.detached(utf8(ackMessage(unsigned)), input.identity.signSecretKey);
    return { ...unsigned, sig: encodeBase64(sig) };
}

export function openPeerAck(input: {
    peer: PeerPublicKeys;
    raw: unknown;
    requestId: string;
    now?: number;
}): PeerAck {
    const parsed = peerAckSchema.safeParse(input.raw);
    if (!parsed.success) {
        throw new FederationError('malformed federation acknowledgement', 502, 'bad_ack');
    }
    const ack = parsed.data;
    if (ack.fromTag !== input.peer.tag || ack.requestId !== input.requestId) {
        throw new FederationError('acknowledgement names a different request', 502, 'wrong_ack');
    }
    if (Math.abs((input.now ?? Date.now()) - ack.sentAt) > ENVELOPE_WINDOW_MS) {
        throw new FederationError('acknowledgement is stale', 502, 'stale_ack');
    }
    const ok = nacl.sign.detached.verify(utf8(ackMessage(ack)), decodeBase64(ack.sig), input.peer.signPublicKey);
    if (!ok) {
        throw new FederationError('bad acknowledgement signature', 401, 'bad_ack_signature');
    }
    return ack;
}

/** `wss://host` / `ws://host` are the daemon's registration URL; relay requests are HTTP(S). */
export function relayHttpBase(relayUrl: string): string {
    return relayUrl
        .replace(/^wss:\/\//, 'https://')
        .replace(/^ws:\/\//, 'http://')
        .replace(/\/+$/, '');
}

/** The relay route for this peer's LAN federation endpoint. */
export function peerRelayUrl(peer: { relayUrl: string; tag: string }): string {
    return `${relayHttpBase(peer.relayUrl)}/r/${encodeURIComponent(peer.tag)}/lan/federation/peer`;
}

/** A stable, short fingerprint for logs without printing a whole key. */
export function fingerprint(value: string): string {
    return createHash('sha256').update(value).digest('hex').slice(0, 12);
}
