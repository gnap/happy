/**
 * Shapes shared by the daemon's federation service and the App's link records.
 *
 * A link is one direction of trust: this daemon has decided that the peer named by `tag` may read
 * this machine's bridge roster and deliver turns to it. The App installs both directions when the
 * user links two machines; each daemon only ever stores the peer it was told about.
 */

import type { BridgeAgent } from '@/bridge/types';

export type FederationLinkState = 'pending' | 'active' | 'error';

export type FederationLink = {
    /** One per link action; a retried install with the same id is the same link. */
    linkId: string;
    machineId: string;
    /** The peer's relay tag; also the key in the trust map. */
    tag: string;
    signPublicKey: string;
    boxPublicKey: string;
    /** Where the peer's daemon is reachable through the relay, without a trailing slash. */
    relayUrl: string;
    /** Display name from the App; never used for routing. */
    name?: string;
    scope: 'all';
    linkedAt: number;
    state: FederationLinkState;
    lastHelloAt?: number;
    lastError?: string;
};

export type FederationTrustFile = {
    v: 1;
    links: Record<string, FederationLink>;
};

/** One session on a peer daemon, as that daemon publishes it. */
export type FederationPeer = {
    peerId: string;
    agent: BridgeAgent;
    directory?: string;
    /** Display name of the daemon owning this peer; only set on a merged remote roster. */
    machine?: string;
    /** Relay tag of the owning daemon; only set on a merged remote roster. */
    daemonTag?: string;
};

/** The signed roster a daemon publishes to its links. */
export type FederationRosterPayload = {
    generatedAt: number;
    peers: FederationPeer[];
};

export type FederationRemoteRoster = FederationRosterPayload & {
    receivedAt: number;
};

export type FederationStatus = {
    identity: {
        machineId: string;
        tag: string;
        signPublicKey: string;
        boxPublicKey: string;
    };
    links: Array<FederationLink & {
        remotePeerCount: number;
        rosterAt?: number;
    }>;
};

export type FederationLinkRequest = {
    linkId: string;
    name?: string;
    relayUrl?: string;
    peer: {
        machineId: string;
        tag: string;
        signPublicKey: string;
        boxPublicKey: string;
    };
};
