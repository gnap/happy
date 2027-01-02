/**
 * Types shared by the bridge, the session adapters and the control client.
 *
 * The bridge is a bus, not a set of pairs: every attached session is visible to the others and is
 * addressed by a peer id that outlives reconnects. A message names the peer it came from and the
 * peer it goes to; a reply names the message it answers, which is enough to route it back without
 * any pairing record.
 */

export const BRIDGE_AGENTS = ['claude', 'codex', 'cursor', 'gemini', 'agy', 'happy-agent'] as const;

export type BridgeAgent = (typeof BRIDGE_AGENTS)[number];

/** What a session sends to attach itself to the bus. */
export type BridgeRegistration = {
    /**
     * Stable identity of this session on the machine.
     *
     * The daemon-minted session tag: it exists before the server names the session and survives a
     * reconnect, a `/clear` and a process restart, which is what makes it a usable address.
     */
    peerId: string;
    agent: BridgeAgent;
    /** The session process, so a registration whose process is gone is treated as offline. */
    pid: number;
    /** Codex only: the thread the session is currently attached to. */
    threadId?: string;
    /** Shown by `list_peers` so a model can tell sessions apart. */
    directory?: string;
    /** Where the session's adapter accepts inbound turns. */
    inboundUrl: string;
};

/** A registration the bus has accepted. The token never leaves the bridge and that session. */
export type RegisteredSession = BridgeRegistration & {
    token: string;
    registeredAt: number;
};

export type BridgeMessageStatus = 'accepted' | 'injected' | 'running' | 'replied' | 'failed';

export type BridgeMessage = {
    msgId: string;
    fromPeerId: string;
    fromAgent: BridgeAgent;
    toPeerId: string;
    toAgent: BridgeAgent;
    /** The message this one answers, when the target is replying through the bridge. */
    replyTo?: string;
    text: string;
    status: BridgeMessageStatus;
    /** Codex thread of the target at send time; informational, and used by nothing to route. */
    threadId?: string;
    turnId?: string;
    /** Set when the target reported the turn finished; a reply may still arrive afterwards. */
    turnCompletedAt?: number;
    error?: string;
    /**
     * Set when the other side of this message is a session on another daemon. The value is that
     * daemon's relay tag, and it is what routes events and replies back through the daemon.
     */
    remoteDaemon?: string;
    createdAt: number;
    updatedAt: number;
};

export type BridgeEventType = 'turn_started' | 'turn_completed' | 'failed';

/** One message on its way into a target session's queue. */
export type BridgeInboundTurn = {
    msgId: string;
    from: {
        peerId: string;
        agent: BridgeAgent;
        directory?: string;
        /** Present when the peer is on another daemon; absent for the local bus. */
        daemonTag?: string;
        machine?: string;
    };
    replyTo?: string;
    text: string;
};

/** Wire/state contract version; daemon only replaces a bridge on incompatible protocol. */
export const BRIDGE_PROTOCOL_VERSION = 1;

export type BridgeState = {
    pid: number;
    /** Loopback port the sessions and the CLI's tool calls use. */
    port: number;
    /** Control socket, 0600, used by the CLI. */
    socketPath: string;
    startedAt: number;
    version: string;
    /** Protocol/capability version; absent in older state files, treated as 1. */
    protocol?: number;
};

/** A session as the control interface and `list_peers` show it. */
export type BridgePeerView = {
    peerId: string;
    agent: BridgeAgent;
    pid: number;
    directory?: string;
    threadId?: string;
    registeredAt: number;
    alive: boolean;
    /** A peer on another daemon, as merged from the daemon's federation roster. */
    remote?: boolean;
    /** Display name of that daemon; never used for routing. */
    machine?: string;
};

export type BridgeStatus = {
    ok: true;
    pid: number;
    port: number;
    startedAt: number;
    version: string;
    peers: BridgePeerView[];
    messages: number;
};
