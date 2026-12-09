import { describe, expect, it } from 'vitest';
import { deriveFederationIdentity, type FederationIdentity } from './identity';
import {
    FederationError,
    openPeerAck,
    openPeerEnvelope,
    sealPeerAck,
    sealPeerEnvelope,
} from './protocol';

const identityA = deriveFederationIdentity('machine-a', new Uint8Array(32).fill(1));
const identityB = deriveFederationIdentity('machine-b', new Uint8Array(32).fill(2));

function peer(identity: FederationIdentity) {
    return {
        tag: identity.tag,
        signPublicKey: identity.signPublicKey,
        boxPublicKey: identity.boxPublicKey,
    };
}

describe('peer envelopes', () => {
    it('round-trips a payload only the addressed peer can open', () => {
        const envelope = sealPeerEnvelope({
            identity: identityA,
            peer: peer(identityB),
            kind: 'deliver',
            payload: { msgId: 'm1', text: 'hello' },
        });
        const opened = openPeerEnvelope({
            identity: identityB,
            peer: peer(identityA),
            raw: envelope,
        });
        expect(opened.payload).toEqual({ msgId: 'm1', text: 'hello' });
        expect(opened.replayKey).toBe(`${identityA.tag}:${envelope.nonce}`);
    });

    it('rejects a signature that names a different sender', () => {
        const envelope = sealPeerEnvelope({
            identity: identityA,
            peer: peer(identityB),
            kind: 'roster',
            payload: { peers: [] },
        });
        expect(() => openPeerEnvelope({
            identity: identityB,
            peer: peer(identityB),
            raw: envelope,
        })).toThrow(FederationError);
    });

    it('rejects an envelope outside the time window', () => {
        const envelope = sealPeerEnvelope({
            identity: identityA,
            peer: peer(identityB),
            kind: 'hello',
            payload: { challenge: 'c' },
        });
        expect(() => openPeerEnvelope({
            identity: identityB,
            peer: peer(identityA),
            raw: envelope,
            now: envelope.sentAt + 61_000,
        })).toThrow(/time window/);
    });

    it('rejects a tampered payload', () => {
        const envelope = sealPeerEnvelope({
            identity: identityA,
            peer: peer(identityB),
            kind: 'event',
            payload: { msgId: 'm1', type: 'turn_completed' },
        });
        const bytes = Buffer.from(envelope.payload, 'base64');
        bytes[bytes.length - 1] ^= 1;
        expect(() => openPeerEnvelope({
            identity: identityB,
            peer: peer(identityA),
            raw: { ...envelope, payload: bytes.toString('base64') },
        })).toThrow(FederationError);
    });
});

describe('peer acknowledgements', () => {
    it('signs the request id and challenge echo', () => {
        const ack = sealPeerAck({
            identity: identityB,
            peer: peer(identityA),
            kind: 'hello-ack',
            requestId: 'req-1',
            echo: 'challenge-1',
            ok: true,
        });
        expect(openPeerAck({
            peer: peer(identityB),
            raw: ack,
            requestId: 'req-1',
        }).echo).toBe('challenge-1');
    });

    it('refuses an acknowledgement for another request', () => {
        const ack = sealPeerAck({
            identity: identityB,
            peer: peer(identityA),
            kind: 'deliver-ack',
            requestId: 'req-1',
            ok: true,
        });
        expect(() => openPeerAck({ peer: peer(identityB), raw: ack, requestId: 'req-2' }))
            .toThrow(FederationError);
    });
});
