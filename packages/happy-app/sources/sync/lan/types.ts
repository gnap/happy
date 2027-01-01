/**
 * Wire types for the CLI daemon's read-only LAN API.
 *
 * These mirror `packages/happy-cli/src/daemon/lanServer.ts` field for field. The names are
 * deliberately identical — in particular `dataEncryptionKey` is the same
 * `version(1) || box(contentKey -> account content public key)` blob the server hands out as
 * `Session.dataEncryptionKey`, so the existing unwrapping code is reused unchanged.
 */

/** Must match `LAN_PROTOCOL_VERSION` in the CLI; a mismatch means the shapes below may differ. */
export const LAN_PROTOCOL_VERSION = 1;

/** The Bonjour service type the daemon advertises. `_happy._tcp` matches lanDiscovery.ts. */
export const LAN_SERVICE_TYPE = '_happy._tcp';

/** The TCP port the daemon prefers; it falls back to an ephemeral one, which SRV reflects. */
export const LAN_DEFAULT_PORT = 55673;

/**
 * Where a machine can be reached. `t: 'lan'` is a private IPv4 address, `t: 'ipv6'` a
 * globally routable one. Published in `Machine.daemonState.p2p` by the daemon.
 */
export type LanEndpoint = {
    t: 'lan' | 'ipv6' | 'relay';
    addr: string;
    port: number;
    /** Relay only: the path segment (`/r/<tag>`) the relay routes to this machine. */
    tag?: string;
};

/**
 * How a session's traffic reaches its daemon. `lan` is a direct link found on this network,
 * `relay` is a public relay the daemon dials out to (usable when the server is down and the
 * daemon is elsewhere), and `server` is the Happy server.
 */
export type SessionChannel = 'lan' | 'relay' | 'server';

/** The two ways to reach a daemon directly; the third channel, `server`, is not a daemon route. */
export type DaemonRoute = Exclude<SessionChannel, 'server'>;

/** A relay route that answered a probe recently: the daemon is registered and reachable through it. */
export type RelaySighting = {
    machineId: string;
    baseUrl: string;
    at: number;
};

/** A public relay route to a machine, learned from its published endpoints. */
export type RelayEndpoint = {
    machineId: string;
    /** `https://host[:port]/r/<tag>` — usable anywhere a LAN base URL is. */
    baseUrl: string;
    /**
     * Where this route came from, which decides what it proves.
     *
     * `published` — the machine put it in its own `daemonState`, so its daemon is configured with
     * the relay and there is a route to try. `derived` — this device computed the tag from the
     * machine key because nothing was published: every machine has such a tag, and having one says
     * nothing about whether a relay client is running there. The address is worth trying either
     * way; only the first is evidence the machine is on the relay at all.
     */
    source: 'published' | 'derived';
    /** When the daemon published it; the cache is a hint, not a lease. */
    at: number;
};

/** The `daemonState.p2p` payload, as published by `lanEndpoints.ts`. */
export type PublishedLanEndpoints = {
    v: number;
    endpoints: LanEndpoint[];
    at: number;
};

/**
 * A want the machine has accepted and has not realized yet.
 *
 * `blocked` is the point at which the machine stopped retrying: the row is not still working, it
 * is stuck, and the user is the only party that can resolve it. `desired` and `reason` are plain
 * strings because a newer machine may name a state this build has not heard of.
 */
export type SessionDivergence = {
    desired: string;
    generation: number;
    reason: string;
    since: number;
    attempts?: number;
    blocked?: boolean;
};

/** A session capability requirement as published by the daemon (currently `gui`). */
export type SessionCapabilityRequirement = {
    capability: string;
    version?: number;
    options?: Record<string, unknown>;
};

/** What the process that last represented a session actually activated. */
export type SessionCapabilityActivation = {
    capability: string;
    providerId: string;
    generation?: number;
    state: 'active' | 'missing' | 'unknown';
    evidence: 'spawn' | 'registration' | 'environment';
    reason?: { code: string; message: string; retryable?: boolean };
};

/**
 * The daemon's comparison of what a session requires with what its machine offers and what its
 * current process activated. `status` is a plain string so a newer daemon can add one without
 * making this reader drop the whole view.
 */
export type SessionCapabilityView = {
    requirements: SessionCapabilityRequirement[];
    activations: SessionCapabilityActivation[];
    status: 'satisfied' | 'needs_restart' | 'unsatisfied' | 'unsupported' | 'unknown' | string;
    missing: Array<{
        capability: string;
        reason: { code: string; message: string; retryable?: boolean };
    }>;
};

/** One capability the machine currently offers, with its live providers. */
export type MachineCapabilityEntry = {
    id: string;
    version: number;
    kind: 'session-runtime' | 'machine-service' | string;
    state: 'available' | 'unavailable' | 'unknown' | string;
    providers: Array<{
        providerId: string;
        providerKind: string;
        state: string;
        attributes?: Record<string, unknown>;
        reason?: { code: string; message: string; retryable?: boolean };
    }>;
    reason?: { code: string; message: string; retryable?: boolean };
};

/** What a machine can do right now, independent of any session (`GET /lan/capabilities`). */
export type MachineCapabilitySnapshot = {
    revision: number;
    capabilities: MachineCapabilityEntry[];
};

/** Versions of metadata/agentState a reader already holds, keyed by any session address. */
export type LanSnapshotKnownVersions = Record<string, {
    metadataVersion?: number;
    agentStateVersion?: number;
}>;

export type LanSessionSummary = {
    /**
     * The server's id for the session, absent until the session has registered.
     *
     * The daemon mints the tag below before it launches the process, so a row it has scheduled
     * is listed — and addressable — before there is an id. Key such a row by `tag`.
     */
    happySessionId?: string;
    /** The CLI's own tag, set before the server issues an id, and kept after. */
    tag?: string;
    /**
     * The lineage's public name, minted by the CLI per tag.
     *
     * Stable across a server id change, so a reader can keep one conversation's state together
     * when the id moves. Absent for a machine that has no uid for the row (an older CLI, or a
     * spawn whose process has not started yet), in which case the row is keyed the older way.
     */
    sessionUid?: string;
    /**
     * The server's name when the stable wire address is the uid instead. Readers key the row by
     * uid and use this only for server-channel calls.
     */
    serverSessionId?: string;
    /** True when the row was created locally-first and its uid is the stable address. */
    localFirst?: boolean;
    /**
     * The session's metadata, ciphertext and revision. Mirrored by the daemon from the session's
     * own `update-session`, so it is the same record the server holds.
     */
    metadataVersion?: number;
    metadata?: string;
    /** The server's agent state, ciphertext and revision, when the daemon has it. */
    agentStateVersion?: number;
    agentState?: string | null;
    /** The session key, wrapped to the account box key — opens `metadata` without a history read. */
    dataEncryptionKey?: string;
    /** Where this row came from: the machine itself, or the daemon's import of the server record. */
    origin?: 'daemon' | 'server';
    createdAt?: number;
    updatedAt?: number;
    /**
     * When this machine's log last gained an entry for the session.
     *
     * The daemon reads it from the tail of the session's message log, so it moves when the
     * conversation does and not when the record is rewritten. The home list labels and orders by
     * it; absent means an older machine, which a reader falls back from.
     */
    lastMessageAt?: number;
    /**
     * The machine's capability comparison for this session: declared requirements, machine
     * availability, and which provider actually spawned the process. Additive; absent for
     * sessions that declare no requirements or on older daemons.
     */
    capabilities?: SessionCapabilityView;
    /** Whether this session needs the user's desktop session, and whether one is available now. */
    desktop?: { required: boolean; available: boolean };
    directory: string;
    agent: string;
    startedBy: string;
    isAlive: boolean;
    lastHeartbeat?: number;
    /**
     * When the daemon began restarting this session, if it is restarting it.
     *
     * A session being restarted has no live process for part of that, so it arrives here not alive
     * and saying why — which is the difference between a restart and an ending, and the daemon is
     * the only party that can draw it.
     */
    restartingSince?: number;
    /**
     * The machine's projection of what this row is doing, and the spec revision behind it.
     *
     * The daemon computes these; the App draws them rather than re-deriving a phase from
     * `isAlive` and timestamps. `phase` stays a plain string here because a newer machine may
     * name one this build has not heard of — an unknown value is drawn as `Unknown`, not dropped.
     */
    phase?: string;
    generation?: number;
    observedGeneration?: number;
    observedAt?: number;
    reason?: string;
    /** The lifecycle the machine's log wants, when it has a spec for the row. */
    desiredLifecycle?: string;
    /** A want the machine has accepted and not realized yet, with its retry state. */
    divergence?: SessionDivergence;
};

/**
 * One entry of the daemon's local message log. `c` is the ciphertext exactly as it crossed the
 * wire, so it decrypts with the session key and nothing else. `dir` is 'in' or 'out'.
 */
export type LanSessionLogEntry = {
    id: string;
    localId: string | null;
    dir: 'in' | 'out';
    at: number;
    c: string;
    /**
     * The sub-agent this entry belongs to, when it is not the main thread.
     *
     * Plaintext metadata beside the ciphertext, added by a CLI that splits a session's streams.
     * Absent on a main-thread entry and on every entry from an older machine — a reader treats
     * both as "this entry is not part of a sub-agent stream".
     */
    subagent?: string;
    /** The tool call that started that sub-agent. */
    taskCall?: string;
    /**
     * The writer's identity and counter, mirrored beside the ciphertext.
     *
     * `(site, n)` is also inside the ciphertext; this copy is what makes a gap detectable while
     * paging a stream without decrypting the page. A missing counter within one `site` is the
     * signal, and it is only actionable when the surrounding entries carry one.
     */
    site?: string;
    n?: number;
};

/** One sub-agent stream this machine's log holds for a session. */
export type LanSubagentSummary = {
    subagent: string;
    taskCall?: string;
    entries: number;
    firstAt: number;
    lastAt: number;
    /** Plaintext metadata the writer mirrored beside the stream; absent on older entries. */
    description?: string;
    agentType?: string;
    status?: string;
    startModel?: string;
    model?: string;
};

export type LanHistory = {
    tag: string;
    dataEncryptionKey: string;
    /** The page's entries, oldest first, whichever direction it was read in. */
    entries: LanSessionLogEntry[];
    /** Boundary after the last entry: send back as `since` to follow the log forward. */
    cursor: string;
    /** Boundary before the first entry: send back as `before` to read older. */
    older: string;
    /** The log continues past this page, so a reader's page was cut short rather than the log ending. */
    hasNewer: boolean;
    /** The log continues before this page — "there is older history", which is what the UI gates on. */
    hasOlder: boolean;
    /** True when `since` could not be honoured, so `entries` is the log from its start. */
    reset: boolean;
};

export type LanIdentity = {
    /**
     * What the machine is running, and whether the build on disk is a different one.
     *
     * Absent from a CLI that predates it, which is the same as unknown: an older machine is not a
     * stale one, and the page falls back to what it knew before.
     */
    versions?: { running: string; onDisk: string | null; restartRequired: boolean };
    v: number;
    machineId: string;
    accountFingerprint: string;
    hostname: string;
    platform: string;
};

/**
 * A machine seen on the local network, with the time it was seen.
 *
 * This is the app's record of a *local observation*, kept separate from the `Machine` records the
 * server hands out — see `sync/machinePresence.ts` for why the two are not merged.
 */
export type LanSighting = {
    machineId: string;
    host: string;
    port: number;
    baseUrl: string;
    /** When this sighting was recorded. Used to expire entries a later scan no longer reports. */
    at: number;
};

/** A daemon found by browsing `_happy._tcp`, with its TXT record already decoded. */
export type DiscoveredMachine = {
    /** The Bonjour instance name, e.g. `happy-<machineId>`. */
    serviceName: string;
    machineId: string;
    accountFingerprint: string;
    /** Protocol version from TXT, or null when the record is absent or unparsable. */
    protocolVersion: number | null;
    host: string;
    port: number;
    /** Base URL for the LAN API. */
    baseUrl: string;
};

/** One API key metadata; the proof-protected snapshot below adds the key the App copies. */
export type CliProxyApiKeyMetadata = {
    id: string;
    label: string;
    createdAt: number;
};

export type CliProxyApiKeySnapshot = CliProxyApiKeyMetadata & {
    key: string;
};

export type CliProxyEndpoint = {
    id: 'anthropic' | 'openai' | 'gemini' | string;
    baseUrl: string;
};

/** The daemon-managed CLIProxyAPI machine service's current snapshot. */
export type CliProxyServiceSnapshot = {
    id: 'cli-proxy';
    kind: 'machine-service';
    state: 'not-installed' | 'stopped' | 'starting' | 'ready' | 'error' | string;
    enabled: boolean;
    version?: string;
    baseUrl: string;
    listen: { host: string; port: number };
    endpoints: CliProxyEndpoint[];
    apiKeys: CliProxyApiKeySnapshot[];
    pid?: number;
    lastError?: string;
    updatedAt: number;
};
