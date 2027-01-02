import type { ProviderModelCompatibilityType } from '@slopus/happy-providers';
import type { HappyHarnessRuntimeConfig } from './harnessEnv';
import { autoCompactWindowForModel, contextWindowForModel } from './modelContext';
import { resolveHappyHarnessModel } from './modelTiers';
import {
    buildHappyHarnessProviderCatalog,
    type HappyHarnessProfileCatalogInput,
    type HappyHarnessProviderCapability,
    type HappyHarnessProviderCatalogEntry,
    type HappyHarnessSmartProfileCatalogInput,
} from './providerCatalog';

/**
 * The official Happy Agent daemon configuration response (`GET /v0/config`).
 *
 * The CLI daemon is not the same daemon as Happy Cloud's multi-provider host: provider
 * credentials arrive per App profile, and one Happy Harness runtime is active for this process.
 * The Agent API therefore publishes that runtime as the single `happy` provider, with the
 * concrete model IDs and context windows the runtime can actually serve. Official clients use
 * `config.models[*].contextWindow` / `autoCompactWindow` for their model picker and context meter.
 */
export type HappyHarnessDaemonConfig = {
    readonly defaults: {
        readonly effort: string;
        readonly modelId: string;
        readonly permissionMode: 'read_only' | 'workspace_write' | 'auto' | 'full_access';
        readonly providerId: string;
    };
    /** Capabilities supported by this daemon's provider directory. */
    readonly capabilities: readonly HappyHarnessProviderCapability[];
    readonly features: {
        readonly crossWorkspace: boolean;
        readonly workflows: boolean;
        readonly workspaces: boolean;
    };
    readonly mcpServers: Record<string, unknown>;
    readonly node?: {
        readonly avatar: { readonly thumbhash: string } | null;
        readonly name: string;
    };
    readonly models: Record<string, {
        readonly autoCompactWindow: number;
        readonly contextWindow: number;
        readonly defaultEffort: string;
        readonly efforts: readonly string[];
        readonly name: string;
        readonly serviceTiers: readonly string[];
        readonly serviceTierOptions: readonly { id: string | null; label: string }[];
    }>;
    readonly network: {
        readonly allowedDomains: readonly string[];
        readonly allowedLoopbackPorts: readonly number[];
        readonly allowedPorts: readonly number[];
        readonly allowLocalBinding: boolean;
        readonly deniedDomains: readonly string[];
    };
    readonly p2p: {
        readonly enableDirect: boolean;
        readonly enableIroh: boolean;
        readonly enableSsh: boolean;
        readonly exposeApi: boolean;
        readonly name: string;
        readonly role: string;
    };
    readonly permissions: { readonly protectedPaths: readonly string[] };
    readonly presence: {
        readonly current: string;
        readonly fallback: string;
        readonly states: Record<string, {
            readonly answerWaitMs: number | null;
            readonly emoji: string;
            readonly prompt: string;
            readonly title: string;
        }>;
    };
    readonly providers: Record<string, {
        readonly enabled: boolean;
        readonly hidden?: boolean;
        readonly models: readonly {
            readonly enabled: boolean;
            readonly hidden?: boolean;
            readonly id: string;
            readonly name?: string;
            readonly efforts?: readonly string[];
            readonly defaultEffort?: string;
        }[];
        readonly name?: string;
        readonly type: string;
        readonly harness?: string;
        readonly compatibility?: ProviderModelCompatibilityType;
        readonly profileId?: string;
        readonly kind?: 'profile' | 'smart_profile';
        readonly availability?: { readonly available: boolean; readonly reason?: string };
        readonly capabilities?: readonly HappyHarnessProviderCapability[];
        readonly legacyAliases?: readonly string[];
        readonly memberProfileIds?: readonly string[];
        readonly memberProviderIds?: readonly string[];
        readonly strategy?: 'priority';
    }>;
    readonly settings: {
        readonly compactCompletedTurns: boolean;
        readonly completionChime: boolean;
        readonly inferenceMaxRetries: number;
        readonly showReasoning: boolean;
        readonly showUsage: boolean;
        readonly toolResultRetentionDays: number;
    };
    readonly theme: {
        readonly accent: string;
        readonly brand: string;
        readonly error: string;
        readonly primary: string;
        readonly secondary: string;
        readonly success: string;
        readonly warning: string;
    };
    readonly workspace: {
        readonly keepCopiesOnArchive: boolean;
        readonly keepWorktreesOnArchive: boolean;
        readonly protectedSync: readonly string[];
        readonly setupCommands: readonly string[];
        readonly sync: readonly string[];
    };
};

export type HappyHarnessDaemonConfigResponse = { readonly config: HappyHarnessDaemonConfig };

const EMPTY_MODEL_EFFORTS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

function emptyConfigBase() {
    return {
        features: { crossWorkspace: false, workflows: false, workspaces: true },
        mcpServers: {},
        network: {
            allowedDomains: [],
            allowedLoopbackPorts: [],
            allowedPorts: [],
            allowLocalBinding: false,
            deniedDomains: [],
        },
        p2p: {
            enableDirect: false,
            enableIroh: false,
            enableSsh: false,
            exposeApi: false,
            name: 'happy',
            role: 'host',
        },
        permissions: { protectedPaths: [] },
        presence: {
            current: 'online',
            fallback: 'online',
            states: {
                online: { answerWaitMs: null, emoji: '✔', prompt: 'available', title: 'Online' },
            },
        },
        settings: {
            compactCompletedTurns: false,
            completionChime: false,
            inferenceMaxRetries: 0,
            showReasoning: true,
            showUsage: true,
            toolResultRetentionDays: 30,
        },
        theme: {
            accent: '#007AFF',
            brand: '#007AFF',
            error: '#FF3B30',
            primary: '#007AFF',
            secondary: '#5856D6',
            success: '#34C759',
            warning: '#FF9500',
        },
        workspace: {
            keepCopiesOnArchive: false,
            keepWorktreesOnArchive: false,
            protectedSync: [],
            setupCommands: [],
            sync: [],
        },
    };
}

/** Valid, model-less configuration used before a Happy Harness runtime is available. */
export function emptyHappyHarnessDaemonConfig(): HappyHarnessDaemonConfigResponse {
    return {
        config: {
            ...emptyConfigBase(),
            defaults: {
                effort: 'medium',
                modelId: '',
                permissionMode: 'auto',
                providerId: 'happy',
            },
            capabilities: [],
            models: {},
            providers: {
                happy: {
                    enabled: false,
                    models: [],
                    name: 'Happy Agent',
                    type: 'happy',
                },
            },
        },
    };
}

function runtimeEfforts(runtime: HappyHarnessRuntimeConfig, modelId: string): readonly string[] {
    const model = runtime.models.find((candidate) => candidate.id === modelId)
        ?? runtime.models[0];
    const efforts = model?.effortLevels
        ?.map((effort) => String(effort))
        .filter((effort) => effort.length > 0);
    return efforts && efforts.length > 0 ? efforts : [...EMPTY_MODEL_EFFORTS];
}

function runtimeDefaultEffort(runtime: HappyHarnessRuntimeConfig, modelId: string): string {
    const model = runtime.models.find((candidate) => candidate.id === modelId);
    return String(model?.defaultEffort ?? runtime.defaultEffort);
}

/**
 * Project one resolved Happy Harness runtime into the official daemon config model catalog.
 */
export type HappyHarnessDaemonConfigProjection = {
    readonly includeProfiles?: boolean;
    readonly activeProfileId?: string | null;
    readonly profiles?: readonly HappyHarnessProfileCatalogInput[];
    readonly smartProfiles?: readonly HappyHarnessSmartProfileCatalogInput[];
    readonly capabilities?: readonly HappyHarnessProviderCapability[];
};

function daemonProviderFromCatalogEntry(
    entry: HappyHarnessProviderCatalogEntry,
): HappyHarnessDaemonConfig['providers'][string] {
    return {
        enabled: entry.availability.available,
        models: entry.models.map((model) => ({
            enabled: true,
            id: model.id,
            name: model.label,
            efforts: model.supportedEfforts,
            defaultEffort: model.defaultEffort,
        })),
        name: entry.name,
        type: entry.providerType,
        harness: entry.harness,
        compatibility: entry.compatibility,
        ...(entry.kind === 'smart_profile' ? { kind: 'smart_profile' as const } : { kind: 'profile' as const }),
        ...('profileId' in entry && entry.profileId ? { profileId: entry.profileId } : {}),
        availability: entry.availability,
        capabilities: entry.capabilities,
        ...(entry.legacyAliases && entry.legacyAliases.length > 0 ? { legacyAliases: entry.legacyAliases } : {}),
        ...(entry.kind === 'smart_profile' ? {
            memberProfileIds: entry.memberProfileIds,
            memberProviderIds: entry.memberProviderIds,
            strategy: entry.strategy,
        } : {}),
    };
}

export function buildHappyHarnessDaemonConfig(
    runtime: HappyHarnessRuntimeConfig,
    projection?: HappyHarnessDaemonConfigProjection,
): HappyHarnessDaemonConfigResponse {
    const models: HappyHarnessDaemonConfig['models'] extends Record<string, infer T>
        ? Record<string, T>
        : never = {};
    const providerModels: Array<{
        enabled: boolean;
        id: string;
        name?: string;
        efforts?: readonly string[];
        defaultEffort?: string;
    }> = [];

    for (const option of runtime.modelOptions) {
        const resolvedModel = resolveHappyHarnessModel(runtime, option.code);
        if (!resolvedModel) continue;
        if (models[resolvedModel]) continue;
        const contextModel = runtime.contextModelFor?.(option.code)?.trim() || resolvedModel;
        const contextWindow = contextWindowForModel(contextModel, { env: runtime.env });
        const autoCompactWindow = autoCompactWindowForModel(contextModel, {
            env: runtime.env,
            contextWindow,
        });
        const efforts = runtimeEfforts(runtime, resolvedModel);
        const defaultEffort = runtimeDefaultEffort(runtime, resolvedModel);
        const name = runtime.kind === 'grok' ? (option.name || contextModel || resolvedModel) : (contextModel || resolvedModel);
        models[resolvedModel] = {
            autoCompactWindow,
            contextWindow,
            defaultEffort,
            efforts,
            name,
            serviceTiers: [],
            serviceTierOptions: [{ id: null, label: 'Regular' }],
        };
        providerModels.push({
            enabled: true,
            id: resolvedModel,
            name,
            efforts,
            defaultEffort,
        });
    }

    const defaultModelId = resolveHappyHarnessModel(runtime, runtime.defaultModelCode);
    const providerType = runtime.kind;
    const catalog = buildHappyHarnessProviderCatalog({
        activeRuntime: runtime,
        activeProfileId: projection?.activeProfileId,
        profiles: projection?.profiles,
        smartProfiles: projection?.smartProfiles,
        includeProfiles: projection?.includeProfiles === true,
        capabilities: projection?.capabilities,
    });
    const providers: Record<string, HappyHarnessDaemonConfig['providers'][string]> = {
        happy: {
            enabled: true,
            models: providerModels,
            name: 'Happy Agent',
            type: providerType,
            harness: 'happy',
            compatibility: catalog.byId.happy?.compatibility ?? providerType,
            availability: { available: true },
            capabilities: catalog.byId.happy?.capabilities ?? [],
        },
    };
    for (const entry of catalog.entries) {
        if (entry.id === 'happy') continue;
        providers[entry.id] = daemonProviderFromCatalogEntry(entry);
    }
    return {
        config: {
            ...emptyConfigBase(),
            defaults: {
                effort: String(runtime.defaultEffort),
                modelId: defaultModelId,
                permissionMode: 'auto',
                providerId: 'happy',
            },
            capabilities: projection?.capabilities ? [...projection.capabilities] : [],
            models,
            providers,
        },
    };
}


type ConfigOverrideGroupMap = {
    defaults: Partial<HappyHarnessDaemonConfig['defaults']>;
    features: Partial<HappyHarnessDaemonConfig['features']>;
    network: Partial<HappyHarnessDaemonConfig['network']>;
    permissions: Partial<HappyHarnessDaemonConfig['permissions']>;
    providers: Record<string, { readonly enabled: boolean }>;
    settings: Partial<HappyHarnessDaemonConfig['settings']>;
    theme: Partial<HappyHarnessDaemonConfig['theme']>;
    workspace: Partial<HappyHarnessDaemonConfig['workspace']>;
    node: { readonly name?: string };
};

export type HappyHarnessConfigOverrides = Partial<ConfigOverrideGroupMap>;

export type HappyHarnessConfigPatchOutcome =
    | { readonly ok: true; readonly config: HappyHarnessDaemonConfig; readonly overrides: HappyHarnessConfigOverrides }
    | { readonly ok: false; readonly error: string; readonly reason: 'invalid' | 'conflict' };

const UNSUPPORTED_CONFIG_GROUPS = new Set([
    'api',
    'mobileConnector',
    'p2p',
    'voice',
]);

const MUTABLE_CONFIG_GROUPS = new Set([
    'defaults',
    'features',
    'network',
    'node',
    'permissions',
    'providers',
    'settings',
    'theme',
    'workspace',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
    return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isIntegerArray(value: unknown): value is number[] {
    return Array.isArray(value) && value.every((item) => Number.isInteger(item));
}

function invalid(error: string): HappyHarnessConfigPatchOutcome {
    return { ok: false, error, reason: 'invalid' };
}

function conflict(error: string): HappyHarnessConfigPatchOutcome {
    return { ok: false, error, reason: 'conflict' };
}

function pickBooleanFields(
    input: Record<string, unknown>,
    allowed: readonly string[],
    group: string,
): { value: Record<string, boolean> } | { error: string } {
    const value: Record<string, boolean> = {};
    for (const [key, raw] of Object.entries(input)) {
        if (!allowed.includes(key)) return { error: `Unknown ${group} setting "${key}".` };
        if (typeof raw !== 'boolean') return { error: `${group}.${key} must be a boolean.` };
        value[key] = raw;
    }
    return { value };
}

function pickStringFields(
    input: Record<string, unknown>,
    allowed: readonly string[],
    group: string,
): { value: Record<string, string> } | { error: string } {
    const value: Record<string, string> = {};
    for (const [key, raw] of Object.entries(input)) {
        if (!allowed.includes(key)) return { error: `Unknown ${group} setting "${key}".` };
        if (typeof raw !== 'string') return { error: `${group}.${key} must be a string.` };
        value[key] = raw;
    }
    return { value };
}

function validateConfigPatch(
    patch: unknown,
    current: HappyHarnessDaemonConfig,
): { ok: true; overrides: HappyHarnessConfigOverrides } | { ok: false; error: string; reason: 'invalid' | 'conflict' } {
    if (!isRecord(patch)) return { ok: false, error: 'config patch must be a JSON object', reason: 'invalid' };
    const overrides: HappyHarnessConfigOverrides = {};
    for (const [group, raw] of Object.entries(patch)) {
        if (group === 'mutationId') {
            if (raw !== undefined && typeof raw !== 'string') {
                return { ok: false, error: 'mutationId must be a string', reason: 'invalid' };
            }
            continue;
        }
        if (UNSUPPORTED_CONFIG_GROUPS.has(group)) {
            return {
                ok: false,
                error: `This daemon cannot change ${group} at runtime.`,
                reason: 'conflict',
            };
        }
        if (!MUTABLE_CONFIG_GROUPS.has(group)) {
            return { ok: false, error: `Unknown config field "${group}".`, reason: 'invalid' };
        }
        if (!isRecord(raw)) return { ok: false, error: `${group} must be an object.`, reason: 'invalid' };
        switch (group) {
            case 'defaults': {
                const value: Record<string, unknown> = {};
                for (const [key, entry] of Object.entries(raw)) {
                    if (!['effort', 'modelId', 'permissionMode', 'providerId'].includes(key)) {
                        return { ok: false, error: `Unknown defaults setting "${key}".`, reason: 'invalid' };
                    }
                    if (key === 'permissionMode') {
                        if (typeof entry !== 'string' || !['read_only', 'workspace_write', 'auto', 'full_access'].includes(entry)) {
                            return { ok: false, error: 'defaults.permissionMode is invalid.', reason: 'invalid' };
                        }
                        value.permissionMode = entry;
                        continue;
                    }
                    if (typeof entry !== 'string' || entry.trim().length === 0) {
                        return { ok: false, error: `defaults.${key} must be a non-empty string.`, reason: 'invalid' };
                    }
                    if (key === 'modelId' && !(entry in current.models)) {
                        return { ok: false, error: `Unknown model "${entry}".`, reason: 'invalid' };
                    }
                    if (key === 'providerId' && !(entry in current.providers)) {
                        return { ok: false, error: `Unknown provider "${entry}".`, reason: 'invalid' };
                    }
                    value[key] = entry;
                }
                overrides.defaults = value as Partial<HappyHarnessDaemonConfig['defaults']>;
                break;
            }
            case 'features': {
                const picked = pickBooleanFields(raw, ['crossWorkspace', 'workflows', 'workspaces'], 'features');
                if ('error' in picked) return { ok: false, error: picked.error, reason: 'invalid' };
                overrides.features = picked.value as Partial<HappyHarnessDaemonConfig['features']>;
                break;
            }
            case 'network': {
                const value: Record<string, unknown> = {};
                for (const [key, entry] of Object.entries(raw)) {
                    if (['allowedDomains', 'deniedDomains'].includes(key)) {
                        if (!isStringArray(entry)) {
                            return { ok: false, error: `network.${key} must be an array of strings.`, reason: 'invalid' };
                        }
                        value[key] = entry;
                    } else if (['allowedLoopbackPorts', 'allowedPorts'].includes(key)) {
                        if (!isIntegerArray(entry)) {
                            return { ok: false, error: `network.${key} must be an array of integers.`, reason: 'invalid' };
                        }
                        value[key] = entry;
                    } else if (key === 'allowLocalBinding') {
                        if (typeof entry !== 'boolean') {
                            return { ok: false, error: 'network.allowLocalBinding must be a boolean.', reason: 'invalid' };
                        }
                        value[key] = entry;
                    } else {
                        return { ok: false, error: `Unknown network setting "${key}".`, reason: 'invalid' };
                    }
                }
                overrides.network = value as Partial<HappyHarnessDaemonConfig['network']>;
                break;
            }
            case 'node': {
                const value: Record<string, unknown> = {};
                for (const [key, entry] of Object.entries(raw)) {
                    if (key !== 'name') return { ok: false, error: `Unknown node setting "${key}".`, reason: 'invalid' };
                    if (typeof entry !== 'string' || entry.trim().length === 0) {
                        return { ok: false, error: 'node.name must be a non-empty string.', reason: 'invalid' };
                    }
                    value.name = entry;
                }
                overrides.node = value as { readonly name?: string };
                break;
            }
            case 'permissions': {
                const value: Record<string, unknown> = {};
                for (const [key, entry] of Object.entries(raw)) {
                    if (key !== 'protectedPaths') {
                        return { ok: false, error: `Unknown permissions setting "${key}".`, reason: 'invalid' };
                    }
                    if (!isStringArray(entry)) {
                        return { ok: false, error: 'permissions.protectedPaths must be an array of strings.', reason: 'invalid' };
                    }
                    value.protectedPaths = entry;
                }
                overrides.permissions = value as Partial<HappyHarnessDaemonConfig['permissions']>;
                break;
            }
            case 'providers': {
                const value: Record<string, { readonly enabled: boolean }> = {};
                for (const [providerId, entry] of Object.entries(raw)) {
                    if (!(providerId in current.providers)) {
                        return { ok: false, error: `Unknown provider "${providerId}".`, reason: 'invalid' };
                    }
                    if (!isRecord(entry) || typeof entry.enabled !== 'boolean') {
                        return { ok: false, error: `providers.${providerId}.enabled must be a boolean.`, reason: 'invalid' };
                    }
                    value[providerId] = { enabled: entry.enabled };
                }
                overrides.providers = value;
                break;
            }
            case 'settings': {
                const value: Record<string, unknown> = {};
                const booleanKeys = ['compactCompletedTurns', 'completionChime', 'showReasoning', 'showUsage'];
                const integerKeys = ['inferenceMaxRetries', 'toolResultRetentionDays'];
                for (const [key, entry] of Object.entries(raw)) {
                    if (booleanKeys.includes(key)) {
                        if (typeof entry !== 'boolean') {
                            return { ok: false, error: `settings.${key} must be a boolean.`, reason: 'invalid' };
                        }
                        value[key] = entry;
                    } else if (integerKeys.includes(key)) {
                        if (typeof entry !== 'number' || !Number.isInteger(entry) || entry < 0) {
                            return { ok: false, error: `settings.${key} must be a non-negative integer.`, reason: 'invalid' };
                        }
                        value[key] = entry;
                    } else {
                        return { ok: false, error: `Unknown settings field "${key}".`, reason: 'invalid' };
                    }
                }
                overrides.settings = value as Partial<HappyHarnessDaemonConfig['settings']>;
                break;
            }
            case 'theme': {
                const picked = pickStringFields(
                    raw,
                    ['accent', 'brand', 'error', 'primary', 'secondary', 'success', 'warning'],
                    'theme',
                );
                if ('error' in picked) return { ok: false, error: picked.error, reason: 'invalid' };
                overrides.theme = picked.value as Partial<HappyHarnessDaemonConfig['theme']>;
                break;
            }
            case 'workspace': {
                const value: Record<string, unknown> = {};
                for (const [key, entry] of Object.entries(raw)) {
                    if (['keepCopiesOnArchive', 'keepWorktreesOnArchive'].includes(key)) {
                        if (typeof entry !== 'boolean') {
                            return { ok: false, error: `workspace.${key} must be a boolean.`, reason: 'invalid' };
                        }
                        value[key] = entry;
                    } else if (['protectedSync', 'setupCommands', 'sync'].includes(key)) {
                        if (!isStringArray(entry)) {
                            return { ok: false, error: `workspace.${key} must be an array of strings.`, reason: 'invalid' };
                        }
                        value[key] = entry;
                    } else {
                        return { ok: false, error: `Unknown workspace setting "${key}".`, reason: 'invalid' };
                    }
                }
                overrides.workspace = value as Partial<HappyHarnessDaemonConfig['workspace']>;
                break;
            }
        }
    }
    return { ok: true, overrides };
}

function applyConfigOverrides(
    response: HappyHarnessDaemonConfigResponse,
    overrides: HappyHarnessConfigOverrides,
): HappyHarnessDaemonConfigResponse {
    const config = response.config;
    const providers: Record<string, HappyHarnessDaemonConfig['providers'][string]> = {};
    for (const [providerId, provider] of Object.entries(config.providers)) {
        const enabled = overrides.providers?.[providerId]?.enabled;
        providers[providerId] = enabled === undefined ? provider : { ...provider, enabled };
    }
    const node = overrides.node === undefined && config.node === undefined
        ? undefined
        : {
            avatar: config.node?.avatar ?? null,
            name: overrides.node?.name ?? config.node?.name ?? 'Happy Harness',
        };
    return {
        config: {
            ...config,
            defaults: { ...config.defaults, ...overrides.defaults },
            features: { ...config.features, ...overrides.features },
            network: { ...config.network, ...overrides.network },
            ...(node === undefined ? {} : { node }),
            permissions: { ...config.permissions, ...overrides.permissions },
            providers,
            settings: { ...config.settings, ...overrides.settings },
            theme: { ...config.theme, ...overrides.theme },
            workspace: { ...config.workspace, ...overrides.workspace },
        },
    };
}

function mergeConfigOverrides(
    current: HappyHarnessConfigOverrides,
    patch: HappyHarnessConfigOverrides,
): HappyHarnessConfigOverrides {
    const next: HappyHarnessConfigOverrides = { ...current };
    for (const key of Object.keys(patch) as Array<keyof HappyHarnessConfigOverrides>) {
        const incoming = patch[key];
        if (incoming === undefined) continue;
        next[key] = { ...(current[key] ?? {}), ...incoming } as never;
    }
    return next;
}

/**
 * Runtime configuration edits for one focused Happy Harness runtime.
 *
 * The CLI daemon has one active profile, so most provider login, networking, voice and connector
 * configuration belongs to the host profile rather than this patch surface. This store accepts
 * the mutable config groups the runtime can faithfully serve back (settings, theme, defaults,
 * workspace/permissions/network/features presentation, the active provider's enabled flag and
 * the installation node name) and refuses the rest at runtime.
 */
export class HappyHarnessConfigPatchStore {
    private overrides: HappyHarnessConfigOverrides = {};

    constructor(private readonly buildBase: () => HappyHarnessDaemonConfigResponse) {}

    current(): HappyHarnessDaemonConfigResponse {
        return applyConfigOverrides(this.buildBase(), this.overrides);
    }

    patch(input: unknown): HappyHarnessConfigPatchOutcome {
        const current = this.current();
        const validated = validateConfigPatch(input, current.config);
        if (!validated.ok) return validated;
        this.overrides = mergeConfigOverrides(this.overrides, validated.overrides);
        return {
            ok: true,
            config: applyConfigOverrides(this.buildBase(), this.overrides).config,
            overrides: this.overrides,
        };
    }
}
