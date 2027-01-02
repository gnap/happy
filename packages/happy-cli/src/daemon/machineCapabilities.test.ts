import { describe, expect, it } from 'vitest';
import {
    AGENT_API_CAPABILITY_ID,
    AGENT_API_CAPABILITY_VERSION,
    CapabilityRegistry,
    DAEMON_PROVIDER_ID,
    GUI_CAPABILITY_ID,
    GUI_CAPABILITY_VERSION,
    activationsForSpawn,
    capabilityErrorFor,
    daemonProviderRegistration,
    guiProviderId,
    requirementsFromLegacyRequiresDesktop,
    resolveSessionCapabilityView,
    type CapabilityProviderRegistration,
    type SessionRequirement,
} from './machineCapabilities';

const guiProvider = (over: Partial<CapabilityProviderRegistration> = {}): CapabilityProviderRegistration => ({
    providerId: guiProviderId(501),
    providerKind: 'sidecar',
    scope: { uid: 501, domain: 'aqua' },
    capabilities: [{
        id: GUI_CAPABILITY_ID,
        version: GUI_CAPABILITY_VERSION,
        state: 'available',
        attributes: { keychain: 'unlocked' },
    }],
    ...over,
});

const requirement = (over: Partial<SessionRequirement> = {}): SessionRequirement => ({
    capability: GUI_CAPABILITY_ID,
    version: GUI_CAPABILITY_VERSION,
    ...over,
});

describe('CapabilityRegistry', () => {
    it('reports a known capability as unavailable when no provider exists', () => {
        const registry = new CapabilityRegistry();
        const snapshot = registry.snapshot();
        expect(snapshot.revision).toBe(0);
        expect(snapshot.capabilities).toEqual([
            {
                id: GUI_CAPABILITY_ID,
                version: GUI_CAPABILITY_VERSION,
                kind: 'session-runtime',
                state: 'unavailable',
                providers: [],
                reason: expect.objectContaining({ code: 'no_provider' }),
            },
            {
                id: AGENT_API_CAPABILITY_ID,
                version: AGENT_API_CAPABILITY_VERSION,
                kind: 'machine-service',
                state: 'unavailable',
                providers: [],
                reason: expect.objectContaining({ code: 'no_provider' }),
            },
        ]);
        expect(registry.isAvailable(GUI_CAPABILITY_ID)).toBe(false);
        expect(registry.isAvailable(AGENT_API_CAPABILITY_ID)).toBe(false);
    });

    it('advertises the Happy Harness Agent API as an available machine service from the daemon provider', () => {
        const registry = new CapabilityRegistry();
        registry.setProvider(daemonProviderRegistration());
        expect(registry.isAvailable(AGENT_API_CAPABILITY_ID)).toBe(true);
        expect(registry.get(AGENT_API_CAPABILITY_ID)).toMatchObject({
            id: AGENT_API_CAPABILITY_ID,
            version: AGENT_API_CAPABILITY_VERSION,
            kind: 'machine-service',
            state: 'available',
            providers: [{
                providerId: DAEMON_PROVIDER_ID,
                providerKind: 'daemon',
                state: 'available',
            }],
        });
        // The daemon's own capability does not satisfy a session requirement for the GUI.
        expect(registry.isAvailable(GUI_CAPABILITY_ID)).toBe(false);
    });

    it('becomes available when a provider advertises the capability and moves its revision', () => {
        const registry = new CapabilityRegistry();
        registry.setProvider(guiProvider());
        const snapshot = registry.snapshot();
        expect(snapshot.revision).toBe(1);
        expect(snapshot.capabilities[0]).toMatchObject({
            id: GUI_CAPABILITY_ID,
            state: 'available',
            providers: [{
                providerId: guiProviderId(501),
                providerKind: 'sidecar',
                state: 'available',
                attributes: { keychain: 'unlocked' },
            }],
        });
        expect(snapshot.capabilities[0].reason).toBeUndefined();
        expect(registry.isAvailable(GUI_CAPABILITY_ID)).toBe(true);
    });

    it('does not bump the revision when the same provider state is registered again', () => {
        const registry = new CapabilityRegistry();
        registry.setProvider(guiProvider());
        registry.setProvider(guiProvider());
        expect(registry.snapshot().revision).toBe(1);
    });

    it('carries an unavailable provider reason and prefers any available provider', () => {
        const registry = new CapabilityRegistry();
        registry.setProvider(guiProvider({
            providerId: 'sidecar:gui:502',
            capabilities: [{
                id: GUI_CAPABILITY_ID,
                version: GUI_CAPABILITY_VERSION,
                state: 'unavailable',
                reason: { code: 'no_session', message: 'locking', retryable: true },
            }],
        }));
        expect(registry.snapshot().capabilities[0]).toMatchObject({
            state: 'unavailable',
            reason: { code: 'no_session' },
        });

        registry.setProvider(guiProvider());
        expect(registry.snapshot().capabilities[0]).toMatchObject({
            state: 'available',
            providers: expect.arrayContaining([
                expect.objectContaining({ providerId: 'sidecar:gui:502', state: 'unavailable' }),
                expect.objectContaining({ providerId: guiProviderId(501), state: 'available' }),
            ]),
        });
    });

    it('is unknown while a provider exists but has not settled its state', () => {
        const registry = new CapabilityRegistry();
        registry.setProvider(guiProvider({
            capabilities: [{ id: GUI_CAPABILITY_ID, version: GUI_CAPABILITY_VERSION, state: 'unknown' }],
        }));
        expect(registry.get(GUI_CAPABILITY_ID)?.state).toBe('unknown');
        expect(registry.isAvailable(GUI_CAPABILITY_ID)).toBe(false);
    });

    it('removes a disconnected provider and returns to no-provider unavailable', () => {
        const registry = new CapabilityRegistry();
        registry.setProvider(guiProvider());
        registry.removeProvider(guiProviderId(501));
        const snapshot = registry.snapshot();
        expect(snapshot.revision).toBe(2);
        expect(snapshot.capabilities[0]).toMatchObject({
            state: 'unavailable',
            providers: [],
            reason: { code: 'no_provider' },
        });
    });

    it('exposes machine-service capabilities without making them session requirements', () => {
        const registry = new CapabilityRegistry();
        registry.setProvider({
            providerId: 'service:cli-proxy',
            providerKind: 'managed-service',
            capabilities: [{
                id: 'cli-proxy',
                version: 1,
                kind: 'machine-service',
                state: 'available',
            }],
        });
        const snapshot = registry.snapshot();
        expect(snapshot.capabilities.find((entry) => entry.id === 'cli-proxy')).toMatchObject({
            kind: 'machine-service',
            state: 'available',
        });
        const view = resolveSessionCapabilityView([{ capability: 'cli-proxy', version: 1 }], snapshot, undefined);
        expect(view.status).toBe('unsupported');
        expect(view.missing[0].reason.code).toBe('not_session_capability');
    });
});

describe('capabilityErrorFor', () => {
    const available = (() => {
        const registry = new CapabilityRegistry();
        registry.setProvider(guiProvider());
        return registry.snapshot();
    })();
    const unavailable = new CapabilityRegistry().snapshot();

    it('returns nothing when the machine can satisfy every requirement', () => {
        expect(capabilityErrorFor([requirement()], available)).toBeUndefined();
        expect(capabilityErrorFor([], available)).toBeUndefined();
    });

    it('returns a structured refusal with a login action when no GUI provider exists', () => {
        expect(capabilityErrorFor([requirement()], unavailable)).toMatchObject({
            code: 'capability_unavailable',
            capability: GUI_CAPABILITY_ID,
            reason: 'no_provider',
            retryable: true,
            action: 'login',
        });
    });

    it('returns unsupported errors for unknown, service, and newer-version requirements', () => {
        expect(capabilityErrorFor([{ capability: 'teleport' }], available)).toMatchObject({
            code: 'capability_unsupported',
            reason: 'capability_unknown',
            retryable: false,
        });
        expect(capabilityErrorFor([requirement({ version: 9 })], available)).toMatchObject({
            code: 'capability_unsupported',
            reason: 'version_unsupported',
            retryable: false,
        });
        const registry = new CapabilityRegistry();
        registry.setProvider({
            providerId: 'service:cli-proxy',
            providerKind: 'managed-service',
            capabilities: [{ id: 'cli-proxy', version: 1, kind: 'machine-service', state: 'available' }],
        });
        expect(capabilityErrorFor([{ capability: 'cli-proxy', version: 1 }], registry.snapshot())).toMatchObject({
            code: 'capability_unsupported',
            reason: 'not_session_capability',
        });
    });
});

describe('legacy desktop requirement', () => {
    it('adapts requiresDesktop into the gui session requirement', () => {
        expect(requirementsFromLegacyRequiresDesktop(true)).toEqual([
            { capability: GUI_CAPABILITY_ID, version: GUI_CAPABILITY_VERSION },
        ]);
        expect(requirementsFromLegacyRequiresDesktop(false)).toEqual([]);
        expect(requirementsFromLegacyRequiresDesktop(undefined)).toEqual([]);
    });
});

describe('activationsForSpawn', () => {
    it('records an active gui activation when the sidecar provider spawned the session', () => {
        const provider = guiProvider();
        expect(activationsForSpawn([requirement()], provider, 4)).toEqual([{
            capability: GUI_CAPABILITY_ID,
            providerId: provider.providerId,
            generation: 4,
            state: 'active',
            evidence: 'spawn',
        }]);
    });

    it('records a missing activation when the daemon spawned a session that requires gui', () => {
        const activations = activationsForSpawn([requirement()], { providerId: DAEMON_PROVIDER_ID, capabilities: [] }, 2);
        expect(activations[0]).toMatchObject({
            capability: GUI_CAPABILITY_ID,
            providerId: DAEMON_PROVIDER_ID,
            state: 'missing',
            evidence: 'spawn',
        });
    });

    it('leaves activation evidence unknown when the spawn provider is unknown', () => {
        expect(activationsForSpawn([requirement()], null, 1)).toEqual([]);
        expect(activationsForSpawn([], guiProvider(), 1)).toEqual([]);
    });
});

describe('resolveSessionCapabilityView', () => {
    const available = (() => {
        const registry = new CapabilityRegistry();
        registry.setProvider(guiProvider());
        return registry.snapshot();
    })();
    const unavailable = new CapabilityRegistry().snapshot();

    it('is satisfied when the requirement is available and activated through a provider', () => {
        const activations = activationsForSpawn([requirement()], guiProvider(), 3);
        const view = resolveSessionCapabilityView([requirement()], available, activations);
        expect(view.status).toBe('satisfied');
        expect(view.missing).toEqual([]);
    });

    it('needs a restart when the machine can satisfy it but this process was not activated there', () => {
        const activations = activationsForSpawn([requirement()], { providerId: DAEMON_PROVIDER_ID, capabilities: [] }, 3);
        const view = resolveSessionCapabilityView([requirement()], available, activations);
        expect(view.status).toBe('needs_restart');
        expect(view.missing[0]).toMatchObject({ capability: GUI_CAPABILITY_ID, reason: { code: 'provider_missing_capability' } });
    });

    it('is unsatisfied when the machine has no available provider, regardless of activation', () => {
        const activations = activationsForSpawn([requirement()], guiProvider(), 3);
        const view = resolveSessionCapabilityView([requirement()], unavailable, activations);
        expect(view.status).toBe('unsatisfied');
        expect(view.missing[0].reason.code).toBe('no_provider');
    });

    it('is unknown when there is no activation evidence yet', () => {
        const view = resolveSessionCapabilityView([requirement()], available, undefined);
        expect(view.status).toBe('unknown');
        expect(view.missing[0].reason.code).toBe('activation_unknown');
    });

    it('is unknown while the machine state is not settled', () => {
        const registry = new CapabilityRegistry();
        registry.setProvider(guiProvider({
            capabilities: [{ id: GUI_CAPABILITY_ID, version: GUI_CAPABILITY_VERSION, state: 'unknown' }],
        }));
        const view = resolveSessionCapabilityView([requirement()], registry.snapshot(), []);
        expect(view.status).toBe('unknown');
    });

    it('is unsupported for an unknown capability or a version above what the machine offers', () => {
        expect(resolveSessionCapabilityView([{ capability: 'teleport' }], available, undefined).status).toBe('unsupported');
        const view = resolveSessionCapabilityView([requirement({ version: 9 })], available, []);
        expect(view.status).toBe('unsupported');
        expect(view.missing[0].reason.code).toBe('version_unsupported');
    });

    it('deduplicates repeated requirements and treats no requirements as satisfied', () => {
        const duplicate = resolveSessionCapabilityView([requirement(), requirement()], available, []);
        expect(duplicate.requirements).toHaveLength(1);
        const none = resolveSessionCapabilityView([], available, undefined);
        expect(none).toEqual({ requirements: [], activations: [], status: 'satisfied', missing: [] });
    });
});
