/**
 * Machine capabilities: what a machine can offer, and what a session requires.
 *
 * The daemon is the single place that answers both. A provider registers live capabilities
 * (for example the GUI sidecar offers `gui` while a user is logged in), sessions declare
 * requirements independently of any particular provider, and the daemon records which provider
 * actually spawned a process. Keeping those three facts apart is what lets a session query its
 * machine, tell "this machine can do it" from "this process is running there", and ask for a
 * restart without choosing a provider itself.
 *
 * Machine-service capabilities (for example a future CLIProxyAPI service) live in the same
 * snapshot but are never session requirements: they have their own lifecycle and are managed
 * directly instead of being satisfied by restarting a session.
 */

export type CapabilityKind = 'session-runtime' | 'machine-service';
export type CapabilityState = 'available' | 'unavailable' | 'unknown';

export type CapabilityDescriptor = {
    id: string;
    version: number;
    kind: CapabilityKind;
};

export type CapabilityReason = {
    code: string;
    message: string;
    retryable?: boolean;
};

/** One capability as a provider currently advertises it. */
export type ProviderCapability = {
    id: string;
    version: number;
    kind?: CapabilityKind;
    state: CapabilityState;
    attributes?: Record<string, unknown>;
    reason?: CapabilityReason;
};

/** A live provider process and the capabilities it can execute right now. */
export type CapabilityProviderRegistration = {
    providerId: string;
    providerKind: 'sidecar' | 'managed-service' | 'daemon';
    scope?: { uid?: number; domain?: string };
    capabilities: ProviderCapability[];
};

export type MachineCapabilityEntry = CapabilityDescriptor & {
    state: CapabilityState;
    providers: Array<{
        providerId: string;
        providerKind: CapabilityProviderRegistration['providerKind'];
        state: CapabilityState;
        attributes?: Record<string, unknown>;
        reason?: CapabilityReason;
    }>;
    reason?: CapabilityReason;
};

export type MachineCapabilitySnapshot = {
    revision: number;
    capabilities: MachineCapabilityEntry[];
};

export type SessionRequirement = {
    capability: string;
    version?: number;
    options?: Record<string, unknown>;
};

export type CapabilityActivation = {
    capability: string;
    providerId: string;
    generation?: number;
    state: 'active' | 'missing' | 'unknown';
    evidence: 'spawn' | 'registration' | 'environment';
    reason?: CapabilityReason;
};

export type SessionCapabilityStatus =
    | 'satisfied'
    | 'needs_restart'
    | 'unsatisfied'
    | 'unsupported'
    | 'unknown';

export type SessionCapabilityView = {
    requirements: SessionRequirement[];
    activations: CapabilityActivation[];
    status: SessionCapabilityStatus;
    missing: Array<{ capability: string; reason: CapabilityReason }>;
};

/** A machine's refusal to satisfy a session requirement, carried on spawn/restart results. */
export type CapabilityError = {
    code: 'capability_unavailable' | 'capability_unsupported';
    capability: string;
    reason:
        | 'no_provider'
        | 'provider_lost'
        | 'provider_not_ready'
        | 'capability_unknown'
        | 'not_session_capability'
        | 'version_unsupported'
        | 'activation_missing';
    message: string;
    retryable: boolean;
    action?: 'login' | 'install' | 'retry';
};

export const GUI_CAPABILITY_ID = 'gui';
export const GUI_CAPABILITY_VERSION = 1;
/**
 * The daemon's own Happy Harness Agent API (`/v0`, AgentWire and Agent API SSE).
 *
 * A durable answer to "does this machine run a daemon that serves the Agent API", which the App
 * needs to decide whether a Happy Harness message may use the legacy server path when the daemon
 * is not reachable. That decision must not be made from a transient snapshot or from whether a
 * sub-agent target is currently available: a server or relay outage would flip a capable session
 * onto the legacy copy, which is exactly the message path the session cannot read while the
 * server is degraded. An old daemon does not advertise this capability, so it keeps the legacy
 * path as its only one.
 */
export const AGENT_API_CAPABILITY_ID = 'agent-api';
export const AGENT_API_CAPABILITY_VERSION = 1;
/** The provider id used for a session the daemon spawned in its own domain. */
export const DAEMON_PROVIDER_ID = 'daemon';

const BUILT_IN_CAPABILITIES: readonly CapabilityDescriptor[] = [
    { id: GUI_CAPABILITY_ID, version: GUI_CAPABILITY_VERSION, kind: 'session-runtime' },
    { id: AGENT_API_CAPABILITY_ID, version: AGENT_API_CAPABILITY_VERSION, kind: 'machine-service' },
];

/** The daemon's own provider registration: the capabilities the daemon process itself offers. */
export function daemonProviderRegistration(): CapabilityProviderRegistration {
    return {
        providerId: DAEMON_PROVIDER_ID,
        providerKind: 'daemon',
        capabilities: [{
            id: AGENT_API_CAPABILITY_ID,
            version: AGENT_API_CAPABILITY_VERSION,
            kind: 'machine-service',
            state: 'available',
        }],
    };
}

/** Stable provider id for the GUI sidecar in a user's Aqua session. */
export function guiProviderId(uid: number | undefined): string {
    return uid !== undefined && uid >= 0 ? `sidecar:gui:${uid}` : 'sidecar:gui';
}

const NO_PROVIDER_REASONS: Record<string, CapabilityReason> = {
    [GUI_CAPABILITY_ID]: {
        code: 'no_provider',
        message: 'No desktop session is available on this machine (no user is logged in, or the sidecar is not running).',
        retryable: true,
    },
};

function noProviderReason(capabilityId: string): CapabilityReason {
    return NO_PROVIDER_REASONS[capabilityId] ?? {
        code: 'no_provider',
        message: `No provider on this machine offers capability "${capabilityId}".`,
        retryable: true,
    };
}

function sameRegistration(a: CapabilityProviderRegistration, b: CapabilityProviderRegistration): boolean {
    return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * The daemon's live registry of capability providers.
 *
 * Presence is not persisted: a provider that disconnects simply stops offering its capability,
 * which is an availability fact, not a change to what any session requires. The revision only
 * moves when the provider set or an advertised state actually changes, so readers can use it to
 * avoid pointless refreshes.
 */
export class CapabilityRegistry {
    private readonly providers = new Map<string, CapabilityProviderRegistration>();
    private readonly catalog = new Map<string, CapabilityDescriptor>();
    private currentRevision = 0;

    constructor(descriptors: readonly CapabilityDescriptor[] = BUILT_IN_CAPABILITIES) {
        for (const descriptor of descriptors) {
            this.catalog.set(descriptor.id, descriptor);
        }
    }

    get revision(): number {
        return this.currentRevision;
    }

    setProvider(registration: CapabilityProviderRegistration): void {
        const previous = this.providers.get(registration.providerId);
        if (previous && sameRegistration(previous, registration)) {
            return;
        }
        this.providers.set(registration.providerId, registration);
        this.currentRevision += 1;
    }

    removeProvider(providerId: string): void {
        if (this.providers.delete(providerId)) {
            this.currentRevision += 1;
        }
    }

    provider(providerId: string): CapabilityProviderRegistration | undefined {
        return this.providers.get(providerId);
    }

    /** Whether at least one provider currently offers this capability as available. */
    isAvailable(capabilityId: string, minVersion = 1): boolean {
        const entry = this.entries().find((candidate) => candidate.id === capabilityId);
        return entry !== undefined
            && entry.state === 'available'
            && entry.version >= minVersion;
    }

    /** One capability's entry, or undefined when this machine has never heard of it. */
    get(capabilityId: string): MachineCapabilityEntry | undefined {
        return this.entries().find((entry) => entry.id === capabilityId);
    }

    snapshot(): MachineCapabilitySnapshot {
        return {
            revision: this.currentRevision,
            capabilities: this.entries(),
        };
    }

    private entries(): MachineCapabilityEntry[] {
        const ids = new Set<string>(this.catalog.keys());
        for (const provider of this.providers.values()) {
            for (const capability of provider.capabilities) {
                ids.add(capability.id);
            }
        }

        const entries: MachineCapabilityEntry[] = [];
        for (const id of ids) {
            const catalogDescriptor = this.catalog.get(id);
            const advertised: Array<{ provider: CapabilityProviderRegistration; capability: ProviderCapability }> = [];
            for (const provider of this.providers.values()) {
                for (const capability of provider.capabilities) {
                    if (capability.id === id) {
                        advertised.push({ provider, capability });
                    }
                }
            }
            const version = Math.max(
                catalogDescriptor?.version ?? 0,
                ...advertised.map(({ capability }) => capability.version),
            );
            const kind: CapabilityKind = catalogDescriptor?.kind
                ?? advertised[0]?.capability.kind
                ?? 'session-runtime';
            const providers = advertised.map(({ provider, capability }) => ({
                providerId: provider.providerId,
                providerKind: provider.providerKind,
                state: capability.state,
                ...(capability.attributes !== undefined ? { attributes: capability.attributes } : {}),
                ...(capability.reason !== undefined ? { reason: capability.reason } : {}),
            }));
            const states = advertised.map(({ capability }) => capability.state);
            const allUnknown = states.length > 0 && states.every((candidate) => candidate === 'unknown');
            const state: CapabilityState = states.includes('available')
                ? 'available'
                : allUnknown
                    ? 'unknown'
                    : 'unavailable';
            const unavailable = advertised.find(({ capability }) => capability.state !== 'available');
            const reason = state === 'available'
                ? undefined
                : state === 'unknown'
                    ? { code: 'unknown', message: `The state of capability "${id}" is not known yet.`, retryable: true }
                    : unavailable?.capability.reason
                        ?? (advertised.length === 0
                            ? noProviderReason(id)
                            : {
                                code: 'provider_unavailable',
                                message: `The provider for capability "${id}" is not available right now.`,
                                retryable: true,
                            });
            entries.push({
                id,
                version: Math.max(version, catalogDescriptor?.version ?? 0),
                kind,
                state,
                providers,
                ...(reason !== undefined ? { reason } : {}),
            });
        }

        const order = new Map<string, number>();
        let index = 0;
        for (const descriptor of this.catalog.values()) {
            order.set(descriptor.id, index++);
        }
        entries.sort((a, b) => {
            const left = order.get(a.id);
            const right = order.get(b.id);
            if (left !== undefined || right !== undefined) {
                return (left ?? Number.MAX_SAFE_INTEGER) - (right ?? Number.MAX_SAFE_INTEGER);
            }
            return a.id.localeCompare(b.id);
        });
        return entries;
    }
}

/** Legacy `requiresDesktop` is the persisted spelling of the `gui` session requirement. */
export function requirementsFromLegacyRequiresDesktop(requiresDesktop: boolean | undefined): SessionRequirement[] {
    return requiresDesktop === true
        ? [{ capability: GUI_CAPABILITY_ID, version: GUI_CAPABILITY_VERSION }]
        : [];
}

/**
 * What launching through one provider activates for a set of requirements.
 *
 * The daemon records this at spawn time, so the fact belongs to that process generation. A
 * provider that was not known at spawn leaves no activation evidence (the view stays unknown)
 * rather than claiming either success or failure.
 */
export function activationsForSpawn(
    requirements: readonly SessionRequirement[],
    provider: Pick<CapabilityProviderRegistration, 'providerId' | 'capabilities'> | null,
    generation?: number,
): CapabilityActivation[] {
    if (requirements.length === 0 || provider === null) {
        return [];
    }
    return requirements.map((requirement): CapabilityActivation => {
        const advertised = provider.capabilities.find((capability) => capability.id === requirement.capability);
        const versionSatisfied = advertised !== undefined
            && advertised.version >= (requirement.version ?? 1);
        if (advertised === undefined) {
            return {
                capability: requirement.capability,
                providerId: provider.providerId,
                ...(generation !== undefined ? { generation } : {}),
                state: 'missing',
                evidence: 'spawn',
                reason: {
                    code: 'provider_missing_capability',
                    message: `The provider that spawned this session does not offer "${requirement.capability}".`,
                    retryable: false,
                },
            };
        }
        if (!versionSatisfied) {
            return {
                capability: requirement.capability,
                providerId: provider.providerId,
                ...(generation !== undefined ? { generation } : {}),
                state: 'missing',
                evidence: 'spawn',
                reason: {
                    code: 'version_unsupported',
                    message: `The provider offers "${requirement.capability}" ${advertised.version}, below the required version.`,
                    retryable: false,
                },
            };
        }
        return {
            capability: requirement.capability,
            providerId: provider.providerId,
            ...(generation !== undefined ? { generation } : {}),
            state: 'active',
            evidence: 'spawn',
        };
    });
}

/**
 * Why a session requirement cannot be satisfied right now, if it cannot.
 *
 * This is the pre-flight answer used before accepting a spawn/restart: the daemon refuses without
 * touching the running process, and the caller gets a structured reason it can show or act on.
 * A requirement that is merely inactive (activation missing) is not a refusal here; only the
 * machine's ability to provide it is checked.
 */
export function capabilityErrorFor(
    requirements: readonly SessionRequirement[],
    snapshot: MachineCapabilitySnapshot,
): CapabilityError | undefined {
    for (const requirement of requirements) {
        const entry = snapshot.capabilities.find((candidate) => candidate.id === requirement.capability);
        if (entry === undefined) {
            return {
                code: 'capability_unsupported',
                capability: requirement.capability,
                reason: 'capability_unknown',
                message: `This machine does not know capability "${requirement.capability}".`,
                retryable: false,
            };
        }
        if (entry.kind === 'machine-service') {
            return {
                code: 'capability_unsupported',
                capability: requirement.capability,
                reason: 'not_session_capability',
                message: `"${requirement.capability}" is a machine service and cannot be required by a session.`,
                retryable: false,
            };
        }
        if (requirement.version !== undefined && requirement.version > entry.version) {
            return {
                code: 'capability_unsupported',
                capability: requirement.capability,
                reason: 'version_unsupported',
                message: `This machine offers "${requirement.capability}" version ${entry.version}, below the required version ${requirement.version}.`,
                retryable: false,
            };
        }
        if (entry.state === 'unknown') {
            return {
                code: 'capability_unavailable',
                capability: requirement.capability,
                reason: 'provider_not_ready',
                message: entry.reason?.message
                    ?? `The provider for capability "${requirement.capability}" is not ready yet.`,
                retryable: true,
                action: 'retry',
            };
        }
        if (entry.state === 'unavailable') {
            const noProvider = entry.providers.length === 0;
            return {
                code: 'capability_unavailable',
                capability: requirement.capability,
                reason: noProvider ? 'no_provider' : 'provider_not_ready',
                message: entry.reason?.message ?? noProviderReason(requirement.capability).message,
                retryable: entry.reason?.retryable ?? true,
                ...(requirement.capability === GUI_CAPABILITY_ID && noProvider ? { action: 'login' as const } : {}),
            };
        }
    }
    return undefined;
}

/**
 * Compare a session's declared requirements with machine availability and the process's actual
 * activation, producing one status and the reasons behind it.
 *
 * `undefined` activation evidence is deliberately not treated as `needs_restart`: a session from
 * an older daemon (or one still starting) has no evidence yet, so the honest answer is `unknown`.
 * A recorded `missing` activation is the case that can be repaired by one restart.
 */
export function resolveSessionCapabilityView(
    requirements: readonly SessionRequirement[],
    snapshot: MachineCapabilitySnapshot,
    activations: readonly CapabilityActivation[] | undefined,
): SessionCapabilityView {
    const deduped: SessionRequirement[] = [];
    const byCapability = new Map<string, number>();
    for (const requirement of requirements) {
        const existingIndex = byCapability.get(requirement.capability);
        if (existingIndex === undefined) {
            byCapability.set(requirement.capability, deduped.length);
            deduped.push(requirement);
            continue;
        }
        const existing = deduped[existingIndex];
        if ((requirement.version ?? 1) > (existing.version ?? 1)) {
            deduped[existingIndex] = requirement;
        }
    }
    if (deduped.length === 0) {
        return {
            requirements: [],
            activations: activations ? [...activations] : [],
            status: 'satisfied',
            missing: [],
        };
    }

    const missing: Array<{ capability: string; reason: CapabilityReason }> = [];
    const rank: Record<SessionCapabilityStatus, number> = {
        satisfied: 0,
        needs_restart: 1,
        unknown: 2,
        unsatisfied: 3,
        unsupported: 4,
    };
    let status: SessionCapabilityStatus = 'satisfied';
    const worsen = (candidate: SessionCapabilityStatus) => {
        if (rank[candidate] > rank[status]) status = candidate;
    };

    for (const requirement of deduped) {
        const entry = snapshot.capabilities.find((candidate) => candidate.id === requirement.capability);
        if (entry === undefined) {
            worsen('unsupported');
            missing.push({
                capability: requirement.capability,
                reason: {
                    code: 'capability_unknown',
                    message: `This machine does not know capability "${requirement.capability}".`,
                    retryable: false,
                },
            });
            continue;
        }
        if (entry.kind === 'machine-service') {
            worsen('unsupported');
            missing.push({
                capability: requirement.capability,
                reason: {
                    code: 'not_session_capability',
                    message: `"${requirement.capability}" is a machine service and cannot be required by a session.`,
                    retryable: false,
                },
            });
            continue;
        }
        if (requirement.version !== undefined && requirement.version > entry.version) {
            worsen('unsupported');
            missing.push({
                capability: requirement.capability,
                reason: {
                    code: 'version_unsupported',
                    message: `This machine offers "${requirement.capability}" version ${entry.version}, below the required version ${requirement.version}.`,
                    retryable: false,
                },
            });
            continue;
        }
        if (entry.state === 'unknown') {
            worsen('unknown');
            missing.push({
                capability: requirement.capability,
                reason: entry.reason ?? {
                    code: 'unknown',
                    message: `The state of capability "${requirement.capability}" is not known yet.`,
                    retryable: true,
                },
            });
            continue;
        }
        if (entry.state === 'unavailable') {
            worsen('unsatisfied');
            missing.push({
                capability: requirement.capability,
                reason: entry.reason ?? noProviderReason(requirement.capability),
            });
            continue;
        }

        const activation = activations?.find((candidate) => candidate.capability === requirement.capability);
        if (activation === undefined) {
            worsen('unknown');
            missing.push({
                capability: requirement.capability,
                reason: {
                    code: 'activation_unknown',
                    message: `No activation evidence is recorded for capability "${requirement.capability}" in this session.`,
                    retryable: false,
                },
            });
            continue;
        }
        if (activation.state === 'missing') {
            worsen('needs_restart');
            missing.push({
                capability: requirement.capability,
                reason: activation.reason ?? {
                    code: 'activation_missing',
                    message: `This session is not running where "${requirement.capability}" is active; restart it to satisfy the requirement.`,
                    retryable: false,
                },
            });
            continue;
        }
        if (activation.state === 'unknown') {
            worsen('unknown');
            missing.push({
                capability: requirement.capability,
                reason: activation.reason ?? {
                    code: 'activation_unknown',
                    message: `The activation state of "${requirement.capability}" for this session is not known.`,
                    retryable: false,
                },
            });
        }
    }

    return {
        requirements: deduped,
        activations: activations ? [...activations] : [],
        status,
        missing,
    };
}
