/**
 * Happy Harness provider directory and route metadata.
 *
 * Profiles in the daemon vault are the source of truth for accounts and credentials. This module
 * projects them into the secret-free provider entries the Agent API publishes, and provides the
 * pure route/compatibility helpers the session runtime uses when selecting a provider. It knows
 * nothing about live credentials or provider sessions.
 */

import { createHash } from 'node:crypto';

import {
    areProviderModelsCompatible,
    type ProviderModelCompatibilityType,
} from '@slopus/happy-providers';

import { isProfileManagedEnvKey } from '@/utils/profileEnv';

import {
    HAPPY_AGENT_EFFORT_LEVELS,
    HAPPY_AGENT_PROVIDER_ID,
    type HappyHarnessCatalogRuntime,
    type HappyHarnessKind,
    type HappyHarnessRuntimeConfig,
} from './harnessEnv';

export type { HappyHarnessCatalogRuntime } from './harnessEnv';
import { resolveHappyHarnessModel } from './modelTiers';
import { supportsLegacySmartProfileTier } from '@/smartProfile/tiers';

export const HAPPY_PROFILE_PROVIDER_PREFIX = 'happy-profile:';
export const HAPPY_SMART_PROVIDER_PREFIX = 'happy-smart:';

export const HAPPY_HARNESS_PROVIDER_CAPABILITIES = [
    'route-switch',
    'context-handoff',
    'read-history',
] as const;
export type HappyHarnessProviderCapability = (typeof HAPPY_HARNESS_PROVIDER_CAPABILITIES)[number];

/** Whether the additive multi-provider catalog and route selection are enabled. */
export const HAPPY_HARNESS_MULTI_PROVIDER_ENV = 'HAPPY_HARNESS_MULTI_PROVIDER';

export function isHappyHarnessMultiProviderEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
    const value = env[HAPPY_HARNESS_MULTI_PROVIDER_ENV]?.trim().toLowerCase();
    // Enabled by default so a fresh build exposes the provider directory and Smart Profile
    // virtual provider without requiring a daemon environment change. Explicit off remains
    // available as a rollback switch.
    return !(value === '0' || value === 'false' || value === 'off');
}

export type HappyHarnessProviderModel = {
    readonly id: string;
    readonly label: string;
    readonly defaultEffort: string;
    readonly supportedEfforts: readonly string[];
    readonly supportedServiceTiers?: readonly (string | null)[];
};

export type HappyHarnessProviderAvailability = {
    readonly available: boolean;
    readonly reason?: string;
};

export type HappyHarnessProviderEntry = {
    readonly id: string;
    readonly name: string;
    readonly providerType: string;
    readonly harness: string;
    readonly compatibility: ProviderModelCompatibilityType;
    readonly profileId?: string;
    readonly kind?: 'profile';
    readonly models: readonly HappyHarnessProviderModel[];
    readonly availability: HappyHarnessProviderAvailability;
    readonly capabilities: readonly HappyHarnessProviderCapability[];
    readonly legacyAliases?: readonly string[];
};

export type HappyHarnessSmartProfileProviderEntry = {
    readonly id: string;
    readonly name: string;
    readonly providerType: string;
    readonly harness: string;
    readonly compatibility: ProviderModelCompatibilityType;
    readonly kind: 'smart_profile';
    readonly memberProfileIds: readonly string[];
    readonly memberProviderIds: readonly string[];
    readonly strategy: 'priority';
    readonly models: readonly HappyHarnessProviderModel[];
    readonly availability: HappyHarnessProviderAvailability;
    readonly capabilities: readonly HappyHarnessProviderCapability[];
    readonly legacyAliases?: readonly string[];
};

export type HappyHarnessProviderCatalogEntry =
    | HappyHarnessProviderEntry
    | HappyHarnessSmartProfileProviderEntry;

export type HappyHarnessProviderCatalog = {
    readonly entries: readonly HappyHarnessProviderCatalogEntry[];
    readonly byId: Readonly<Record<string, HappyHarnessProviderCatalogEntry>>;
};

export type HappyHarnessProfileCatalogInput = {
    readonly id: string;
    readonly name: string;
    readonly runtime?: HappyHarnessRuntimeConfig | HappyHarnessCatalogRuntime;
    readonly unavailableReason?: string;
    /** Family inferred from the profile's compatibility map when no runtime is available. */
    readonly providerKind?: HappyHarnessKind;
};

export type HappyHarnessSmartProfileCatalogInput = {
    readonly id?: string;
    readonly name?: string;
    readonly harness: string;
    readonly memberProfileIds: readonly string[];
    readonly compatibility: ProviderModelCompatibilityType;
    readonly models: readonly HappyHarnessProviderModel[];
    readonly available?: boolean;
    readonly unavailableReason?: string;
    readonly strategy?: 'priority';
};

export type HappyHarnessProviderCatalogInput = {
    readonly activeRuntime: HappyHarnessRuntimeConfig | HappyHarnessCatalogRuntime;
    readonly activeProfileId?: string | null;
    readonly profiles?: readonly HappyHarnessProfileCatalogInput[];
    readonly smartProfiles?: readonly HappyHarnessSmartProfileCatalogInput[];
    readonly includeProfiles?: boolean;
    readonly capabilities?: readonly HappyHarnessProviderCapability[];
};

const COMPATIBILITY_BY_KIND: Record<HappyHarnessKind, ProviderModelCompatibilityType> = {
    claude: 'claude',
    codex: 'codex',
    grok: 'grok',
    openai_compatible: 'openai_compatible',
};

export function providerCompatibilityForKind(kind: HappyHarnessKind): ProviderModelCompatibilityType {
    return COMPATIBILITY_BY_KIND[kind];
}

/**
 * Infer the Happy runtime family from the profile's compatibility map.
 *
 * This is a last resort for unavailable entries, where no environment was resolved. An
 * unrecognised profile stays fail-closed as openai_compatible rather than guessing a family.
 */
export function providerKindFromCompatibility(
    compatibility: Record<string, boolean> | undefined,
): HappyHarnessKind | undefined {
    if (!compatibility) return undefined;
    if (compatibility.claude === true) return 'claude';
    if (compatibility.codex === true) return 'codex';
    if (compatibility.grok === true) return 'grok';
    if (compatibility['happy-agent'] === true) return 'openai_compatible';
    return undefined;
}

export function happyProfileProviderId(profileId: string): string {
    return `${HAPPY_PROFILE_PROVIDER_PREFIX}${profileId}`;
}

export function parseHappyProfileProviderId(providerId: string): string | null {
    if (!providerId.startsWith(HAPPY_PROFILE_PROVIDER_PREFIX)) return null;
    const profileId = providerId.slice(HAPPY_PROFILE_PROVIDER_PREFIX.length).trim();
    return profileId.length > 0 ? profileId : null;
}

export function happySmartProfileProviderId(harness: string): string {
    return `${HAPPY_SMART_PROVIDER_PREFIX}${harness.trim().toLowerCase()}`;
}

export function parseHappySmartProfileProviderId(providerId: string): string | null {
    if (!providerId.startsWith(HAPPY_SMART_PROVIDER_PREFIX)) return null;
    const harness = providerId.slice(HAPPY_SMART_PROVIDER_PREFIX.length).trim().toLowerCase();
    return harness.length > 0 ? harness : null;
}

export type HappyHarnessProviderIdKind =
    | { readonly kind: 'legacy'; readonly providerId: 'happy' }
    | { readonly kind: 'profile'; readonly providerId: string; readonly profileId: string }
    | { readonly kind: 'smart_profile'; readonly providerId: string; readonly harness: string }
    | { readonly kind: 'unknown'; readonly providerId: string };

export function classifyHappyHarnessProviderId(providerId: string): HappyHarnessProviderIdKind {
    if (providerId === HAPPY_AGENT_PROVIDER_ID) {
        return { kind: 'legacy', providerId: HAPPY_AGENT_PROVIDER_ID };
    }
    const profileId = parseHappyProfileProviderId(providerId);
    if (profileId !== null) return { kind: 'profile', providerId, profileId };
    const harness = parseHappySmartProfileProviderId(providerId);
    if (harness !== null) return { kind: 'smart_profile', providerId, harness };
    return { kind: 'unknown', providerId };
}

export type HappyHarnessRoute = {
    readonly providerId: string;
    readonly providerType: string;
    readonly compatibility: ProviderModelCompatibilityType;
    readonly harness: string;
    readonly kind: 'legacy' | 'profile' | 'smart_profile';
    readonly profileId?: string;
    readonly modelId: string;
    readonly effort?: string;
    readonly serviceTier?: string | null;
    readonly permissionMode?: string;
};

/**
 * Whether moving between two routes may keep the provider-private conversation context.
 *
 * Uses the provider compatibility matrix and is fail-closed for unknown or openai_compatible
 * targets. A different provider account in the same family (claude A -> claude B) is compatible;
 * crossing families is not.
 */
export function areHappyHarnessRoutesCompatible(
    left: Pick<HappyHarnessRoute, 'providerId' | 'compatibility' | 'modelId'>,
    right: Pick<HappyHarnessRoute, 'providerId' | 'compatibility' | 'modelId'>,
): boolean {
    return areProviderModelsCompatible(
        { providerId: left.providerId, providerType: left.compatibility, modelId: left.modelId },
        { providerId: right.providerId, providerType: right.compatibility, modelId: right.modelId },
    );
}

/** Non-secret environment keys that describe the provider endpoint/route identity. */
const ROUTE_IDENTITY_ENV_KEYS = new Set([
    'ANTHROPIC_BASE_URL',
    'CLAUDE_CONFIG_DIR',
    'DEEPSEEK_BASE_URL',
    'OPENAI_BASE_URL',
    'CODEX_BASE_URL',
    'OPENAI_API_BASE',
    'AZURE_OPENAI_ENDPOINT',
    'AZURE_OPENAI_API_VERSION',
    'XAI_BASE_URL',
    'GROK_BASE_URL',
    'TOGETHER_BASE_URL',
    'OPENAI_COMPATIBLE_BASE_URL',
    'OPENAI_COMPATIBLE_VENDOR',
]);

function hashEntries(prefix: string, entries: readonly (readonly [string, string])[]): string {
    return `${prefix}-${createHash('sha256').update(JSON.stringify(entries)).digest('hex').slice(0, 24)}`;
}

const NATIVE_CONTEXT_KINDS = new Set<HappyHarnessKind>(['claude', 'codex', 'grok']);

/**
 * Opaque route identity used for context compatibility.
 *
 * Native providers share their transcript format across accounts of the same family even when
 * one account uses a gateway endpoint and another the vendor directly, matching the provider
 * compatibility matrix. Credential rotation never changes it. OpenAI-compatible endpoints keep
 * endpoint identity in the route so a moved upstream fails closed and resets.
 */
export function happyRouteCompatibilityIdentity(
    runtimeKind: HappyHarnessKind,
    env: NodeJS.ProcessEnv,
): string {
    if (NATIVE_CONTEXT_KINDS.has(runtimeKind)) return runtimeKind;
    const entries = Object.entries(env)
        .filter(([key, value]) => ROUTE_IDENTITY_ENV_KEYS.has(key) && typeof value === 'string' && value.trim().length > 0)
        .map(([key, value]) => [key, (value as string).trim()] as const)
        .sort(([left], [right]) => left.localeCompare(right));
    return hashEntries(runtimeKind, entries);
}

const CREDENTIAL_KEY_PATTERN = /(API_KEY|AUTH_TOKEN|OAUTH_TOKEN|CODEX_AUTH|GROK_AUTH|ACCESS_KEY|SECRET|PASSWORD)/i;

/** Opaque credential revision: changes when a key/token changes, never on model/endpoint edits. */
export function happyCredentialRevision(env: NodeJS.ProcessEnv): string {
    const entries = Object.entries(env)
        .filter(([key, value]) => (
            typeof value === 'string'
            && isProfileManagedEnvKey(key)
            && CREDENTIAL_KEY_PATTERN.test(key)
        ))
        .map(([key, value]) => [key, value as string] as const)
        .sort(([left], [right]) => left.localeCompare(right));
    return hashEntries('cred', entries);
}

export function providerModelsForRuntime(
    runtime: HappyHarnessRuntimeConfig | HappyHarnessCatalogRuntime,
): HappyHarnessProviderModel[] {
    const models: HappyHarnessProviderModel[] = [];
    const seen = new Set<string>();
    const fallbackEfforts = HAPPY_AGENT_EFFORT_LEVELS.map(String);
    for (const option of runtime.modelOptions) {
        const resolved = resolveHappyHarnessModel(runtime, option.code);
        if (!resolved || seen.has(resolved)) continue;
        seen.add(resolved);
        models.push({
            id: resolved,
            label: option.name || resolved,
            defaultEffort: option.defaultEffort ?? runtime.defaultEffort,
            supportedEfforts: option.effortLevels ? option.effortLevels.map(String) : fallbackEfforts,
        });
    }
    if (models.length === 0 && runtime.model) {
        models.push({
            id: runtime.model,
            label: runtime.model,
            defaultEffort: runtime.defaultEffort,
            supportedEfforts: fallbackEfforts,
        });
    }
    return models;
}

export function buildHappyProviderCatalogEntry(input: {
    readonly runtime: HappyHarnessRuntimeConfig | HappyHarnessCatalogRuntime;
    readonly capabilities?: readonly HappyHarnessProviderCapability[];
}): HappyHarnessProviderEntry {
    return {
        id: HAPPY_AGENT_PROVIDER_ID,
        name: 'Happy Agent',
        providerType: input.runtime.kind,
        harness: 'happy',
        compatibility: providerCompatibilityForKind(input.runtime.kind),
        kind: 'profile',
        models: providerModelsForRuntime(input.runtime),
        availability: { available: true },
        capabilities: input.capabilities ? [...input.capabilities] : [],
    };
}

export function buildProfileProviderCatalogEntry(input: {
    readonly profileId: string;
    readonly name: string;
    readonly runtime?: HappyHarnessRuntimeConfig | HappyHarnessCatalogRuntime;
    readonly providerKind?: HappyHarnessKind;
    readonly unavailableReason?: string;
    readonly active?: boolean;
    readonly capabilities?: readonly HappyHarnessProviderCapability[];
}): HappyHarnessProviderEntry {
    const id = happyProfileProviderId(input.profileId);
    const kind = input.runtime?.kind ?? input.providerKind;
    const compatibility = kind ? providerCompatibilityForKind(kind) : 'openai_compatible';
    const available = input.runtime !== undefined;
    const runtimeName = kind ?? 'unknown';
    return {
        id,
        name: input.name.trim().length > 0 ? input.name : input.profileId,
        providerType: runtimeName,
        harness: 'happy',
        compatibility,
        profileId: input.profileId,
        kind: 'profile',
        models: input.runtime ? providerModelsForRuntime(input.runtime) : [],
        availability: available
            ? { available: true }
            : { available: false, reason: input.unavailableReason ?? 'Provider profile is unavailable.' },
        capabilities: input.capabilities ? [...input.capabilities] : [],
        ...(input.active ? { legacyAliases: [HAPPY_AGENT_PROVIDER_ID] } : {}),
    };
}

export function buildSmartProfileProviderCatalogEntry(input: {
    readonly harness: string;
    readonly id?: string;
    readonly name?: string;
    readonly memberProfileIds: readonly string[];
    readonly compatibility: ProviderModelCompatibilityType;
    readonly models: readonly HappyHarnessProviderModel[];
    readonly available?: boolean;
    readonly unavailableReason?: string;
    readonly strategy?: 'priority';
    readonly capabilities?: readonly HappyHarnessProviderCapability[];
}): HappyHarnessSmartProfileProviderEntry {
    const id = input.id ?? happySmartProfileProviderId(input.harness);
    const available = input.available !== false;
    return {
        id,
        name: input.name?.trim() || 'Smart Profile',
        providerType: 'smart_profile',
        harness: input.harness,
        compatibility: input.compatibility,
        kind: 'smart_profile',
        memberProfileIds: [...input.memberProfileIds],
        memberProviderIds: input.memberProfileIds.map(happyProfileProviderId),
        strategy: input.strategy ?? 'priority',
        models: [...input.models],
        availability: available
            ? { available: true }
            : { available: false, reason: input.unavailableReason ?? 'Smart Profile is unavailable.' },
        capabilities: input.capabilities ? [...input.capabilities] : [],
    };
}

/** Stable user-facing model tiers a Smart Profile group exposes for one native family. */
const SMART_PROFILE_TIERS: Record<'claude' | 'codex', readonly { readonly id: string; readonly label: string }[]> = {
    claude: [
        { id: 'default', label: 'Default' },
        { id: 'sonnet', label: 'Sonnet' },
        { id: 'opus', label: 'Opus' },
        { id: 'fable', label: 'Fable' },
    ],
    codex: [
        { id: 'sol', label: 'Sol' },
        { id: 'astra', label: 'Astra' },
        { id: 'terra', label: 'Terra' },
        { id: 'luna', label: 'Luna' },
    ],
};

/**
 * Project built-in Smart Profile virtual providers from the concrete profile catalog.
 *
 * A harness gets a virtual provider when at least two profiles of that family are present in the
 * vault. Its model list is the family's stable tier catalog (not a union of concrete member model
 * IDs): the daemon selects a member that genuinely supports the requested tier on every turn and
 * the member resolves the concrete model. Selection strategy still lives in daemon smart-select.
 */
export function buildSmartProfileCatalogInputs(
    profiles: readonly HappyHarnessProfileCatalogInput[],
    harnesses: readonly ('claude' | 'codex')[] = ['claude', 'codex'],
): HappyHarnessSmartProfileCatalogInput[] {
    const inputs: HappyHarnessSmartProfileCatalogInput[] = [];
    for (const harness of harnesses) {
        const members = profiles.filter((profile) => (profile.runtime?.kind ?? profile.providerKind) === harness);
        if (members.length < 2) continue;
        const available = members.filter((profile) => profile.runtime !== undefined);
        const defaultEffort = String(available[0]?.runtime?.defaultEffort ?? 'medium');
        const supportedEfforts = HAPPY_AGENT_EFFORT_LEVELS.map(String);
        const envOf = (runtime: HappyHarnessCatalogRuntime | undefined): Record<string, string> => {
            const env: Record<string, string> = {};
            for (const [key, value] of Object.entries(runtime?.env ?? {})) {
                if (typeof value === 'string') env[key] = value;
            }
            return env;
        };
        const models: HappyHarnessProviderModel[] = SMART_PROFILE_TIERS[harness]
            .filter((tier) => available.some((member) =>
                supportsLegacySmartProfileTier(harness, envOf(member.runtime), tier.id)))
            .map((tier) => ({
                id: tier.id,
                label: tier.label,
                defaultEffort,
                supportedEfforts,
            }));
        inputs.push({
            harness,
            name: harness === 'claude' ? 'Smart Claude' : 'Smart Codex',
            memberProfileIds: members.map((member) => member.id),
            compatibility: harness,
            models,
            available: available.length > 0,
            ...(available.length === 0 ? { unavailableReason: 'No available profile in this Smart Profile.' } : {}),
        });
    }
    return inputs;
}

/**
 * Build the provider directory published in `/v0/config`.
 *
 * The legacy `happy` entry is always present so existing clients keep their exact path. Profile
 * and Smart Profile entries are additive and only emitted when `includeProfiles` is enabled.
 */
export function buildHappyHarnessProviderCatalog(
    input: HappyHarnessProviderCatalogInput,
): HappyHarnessProviderCatalog {
    const capabilities = input.capabilities ?? [];
    const entries: HappyHarnessProviderCatalogEntry[] = [
        buildHappyProviderCatalogEntry({ runtime: input.activeRuntime, capabilities }),
    ];
    if (input.includeProfiles) {
        const seen = new Set<string>();
        for (const profile of input.profiles ?? []) {
            const id = happyProfileProviderId(profile.id);
            if (seen.has(id)) continue;
            seen.add(id);
            const active = profile.id === input.activeProfileId;
            entries.push(buildProfileProviderCatalogEntry({
                profileId: profile.id,
                name: profile.name,
                runtime: profile.runtime ?? (active ? input.activeRuntime : undefined),
                providerKind: profile.providerKind,
                unavailableReason: profile.unavailableReason,
                active,
                capabilities,
            }));
        }
        for (const smart of input.smartProfiles ?? []) {
            const id = smart.id ?? happySmartProfileProviderId(smart.harness);
            if (seen.has(id)) continue;
            seen.add(id);
            entries.push(buildSmartProfileProviderCatalogEntry({
                ...smart,
                capabilities,
            }));
        }
    }
    const byId: Record<string, HappyHarnessProviderCatalogEntry> = {};
    for (const entry of entries) byId[entry.id] = entry;
    return { entries, byId };
}
