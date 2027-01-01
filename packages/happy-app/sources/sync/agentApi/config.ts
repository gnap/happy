import { z } from 'zod';

/**
 * Provider directory published by the Happy Harness daemon in `GET /v0/config`.
 *
 * The daemon owns credentials and profile resolution; the App only projects the secret-free
 * entries for the composer selector. Older daemons answer with a single `happy` provider and no
 * capabilities, so every new field is optional and additive.
 */
const agentProviderModelSchema = z.object({
    id: z.string(),
    name: z.string().optional(),
    enabled: z.boolean().optional(),
    efforts: z.array(z.string()).optional(),
    defaultEffort: z.string().optional(),
}).passthrough();

const agentProviderAvailabilitySchema = z.object({
    available: z.boolean(),
    reason: z.string().optional(),
}).passthrough();

const agentProviderEntrySchema = z.object({
    enabled: z.boolean().optional(),
    hidden: z.boolean().optional(),
    models: z.array(agentProviderModelSchema).optional(),
    name: z.string().optional(),
    type: z.string().optional(),
    harness: z.string().optional(),
    compatibility: z.string().optional(),
    profileId: z.string().optional(),
    kind: z.enum(['profile', 'smart_profile']).optional(),
    availability: agentProviderAvailabilitySchema.optional(),
    capabilities: z.array(z.string()).optional(),
    legacyAliases: z.array(z.string()).optional(),
    memberProfileIds: z.array(z.string()).optional(),
    memberProviderIds: z.array(z.string()).optional(),
    strategy: z.string().optional(),
}).passthrough();

export const agentHarnessConfigSchema = z.object({
    capabilities: z.array(z.string()).optional(),
    defaults: z.object({
        providerId: z.string().optional(),
        modelId: z.string().optional(),
        effort: z.string().optional(),
        permissionMode: z.string().optional(),
    }).passthrough().optional(),
    providers: z.record(z.string(), agentProviderEntrySchema).optional(),
    models: z.record(z.string(), z.unknown()).optional(),
}).passthrough();

export const agentHarnessConfigResponseSchema = z.object({
    config: agentHarnessConfigSchema,
}).passthrough();

export type AgentHarnessConfig = z.infer<typeof agentHarnessConfigSchema>;
export type AgentProviderEntry = z.infer<typeof agentProviderEntrySchema>;
export type AgentProviderModel = z.infer<typeof agentProviderModelSchema>;
export type AgentHarnessConfigResponse = z.infer<typeof agentHarnessConfigResponseSchema>;

export type AgentProviderKind = 'legacy' | 'profile' | 'smart_profile';

export type AgentProviderChoice = {
    id: string;
    name: string;
    providerType: string;
    harness: string;
    compatibility: string | null;
    kind: AgentProviderKind;
    profileId?: string;
    available: boolean;
    unavailableReason?: string;
    models: { key: string; name: string; description: string | null }[];
    memberProfileIds: string[];
    memberProviderIds: string[];
    legacyAliases: string[];
};

const CONTEXT_PRESERVING_COMPATIBILITIES = new Set([
    'claude',
    'codex',
    'grok',
    'foreign',
    'bedrock',
]);

function choiceFromEntry(id: string, entry: AgentProviderEntry, kind: AgentProviderKind): AgentProviderChoice {
    const enabled = entry.enabled !== false;
    const availability = entry.availability;
    const available = enabled && (availability ? availability.available : true);
    const unavailableReason = !available
        ? availability?.reason
        : undefined;
    const models = (entry.models ?? [])
        .filter((model) => model.enabled !== false)
        .map((model) => ({
            key: model.id,
            name: model.name && model.name.trim().length > 0 ? model.name : model.id,
            description: null,
        }));
    return {
        id,
        name: entry.name && entry.name.trim().length > 0 ? entry.name : id,
        providerType: entry.type ?? entry.compatibility ?? kind,
        harness: entry.harness ?? 'happy',
        compatibility: entry.compatibility ?? null,
        kind,
        ...(entry.profileId ? { profileId: entry.profileId } : {}),
        available,
        ...(unavailableReason ? { unavailableReason } : {}),
        models,
        memberProfileIds: [...(entry.memberProfileIds ?? [])],
        memberProviderIds: [...(entry.memberProviderIds ?? [])],
        legacyAliases: [...(entry.legacyAliases ?? [])],
    };
}

export function agentHarnessConfigSupportsProviderSwitching(
    config: AgentHarnessConfig | null | undefined,
): boolean {
    if (!config) return false;
    if (config.capabilities?.includes('route-switch')) return true;
    return Object.values(config.providers ?? {}).some((provider) =>
        provider.capabilities?.includes('route-switch'));
}

/**
 * Concrete provider entries offered by the composer: Smart Profiles first, then individual
 * profiles. The legacy `happy` alias stays available on the wire when the user has not picked a
 * canonical entry, but is not a separate menu choice once profiles are published.
 */
export function listAgentProviderChoices(
    config: AgentHarnessConfig | null | undefined,
): AgentProviderChoice[] {
    if (!config?.providers) return [];
    const smart: AgentProviderChoice[] = [];
    const profiles: AgentProviderChoice[] = [];
    for (const [id, entry] of Object.entries(config.providers)) {
        if (id === 'happy') continue;
        if (entry.hidden === true) continue;
        const isSmart = entry.kind === 'smart_profile' || id.startsWith('happy-smart:');
        const choice = choiceFromEntry(id, entry, isSmart ? 'smart_profile' : 'profile');
        if (isSmart) smart.push(choice);
        else profiles.push(choice);
    }
    return [...smart, ...profiles];
}

/**
 * Resolve the selected provider for display. A legacy `happy` selection maps to the profile entry
 * now backing the session so the composer shows the real account instead of the opaque alias.
 */
export function resolveAgentProviderChoice(
    config: AgentHarnessConfig | null | undefined,
    providerId: string | null | undefined,
    activeProfileId: string | null | undefined,
): AgentProviderChoice | null {
    if (!config) return null;
    const id = providerId?.trim() ?? '';
    const choices = listAgentProviderChoices(config);
    const direct = choices.find((choice) => choice.id === id);
    if (direct) return direct;
    if (id.length === 0 || id === 'happy') {
        if (activeProfileId) {
            const active = choices.find((choice) =>
                choice.kind === 'profile' && choice.profileId === activeProfileId);
            if (active) return active;
        }
        const legacy = config.providers?.happy;
        if (legacy) return choiceFromEntry('happy', legacy, 'legacy');
        return null;
    }
    const entry = config.providers?.[id];
    if (entry) {
        return choiceFromEntry(
            id,
            entry,
            entry.kind === 'smart_profile' || id.startsWith('happy-smart:') ? 'smart_profile' : 'profile',
        );
    }
    if (id.startsWith('happy-profile:') || id.startsWith('happy-smart:')) {
        const smart = id.startsWith('happy-smart:');
        return {
            id,
            name: smart ? 'Smart Profile' : id.slice('happy-profile:'.length),
            providerType: smart ? 'smart_profile' : 'profile',
            harness: 'happy',
            compatibility: null,
            kind: smart ? 'smart_profile' : 'profile',
            ...(smart ? {} : { profileId: id.slice('happy-profile:'.length) }),
            available: false,
            unavailableReason: 'Provider is not available in this profile directory.',
            models: [],
            memberProfileIds: [],
            memberProviderIds: [],
            legacyAliases: [],
        };
    }
    return null;
}

/** Whether moving between two provider entries crosses the compatibility matrix (context reset). */
export function agentProviderSwitchWillResetContext(
    from: Pick<AgentProviderChoice, 'id' | 'compatibility'> | null | undefined,
    to: Pick<AgentProviderChoice, 'id' | 'compatibility'> | null | undefined,
): boolean {
    if (!from || !to || from.id === to.id) return false;
    if (!from.compatibility || from.compatibility !== to.compatibility) return true;
    return !CONTEXT_PRESERVING_COMPATIBILITIES.has(from.compatibility);
}

/** Name of the profile backing an active session (Smart Profile member, or the selected profile). */
export function agentProviderActiveProfileName(
    config: AgentHarnessConfig | null | undefined,
    profiles: readonly { id: string; name: string }[],
    profileId: string | null | undefined,
): string | null {
    if (!profileId) return null;
    for (const entry of Object.values(config?.providers ?? {})) {
        if (entry.profileId === profileId && entry.name && entry.name.trim().length > 0) {
            return entry.name;
        }
    }
    return profiles.find((profile) => profile.id === profileId)?.name ?? null;
}
