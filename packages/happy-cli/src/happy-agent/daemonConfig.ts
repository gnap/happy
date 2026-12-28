import type { HappyHarnessRuntimeConfig } from './harnessEnv';
import { autoCompactWindowForModel, contextWindowForModel } from './modelContext';
import { resolveHappyHarnessModel } from './modelTiers';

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
        readonly permissionMode: 'auto';
        readonly providerId: string;
    };
    readonly features: {
        readonly crossWorkspace: boolean;
        readonly workflows: boolean;
        readonly workspaces: boolean;
    };
    readonly mcpServers: Record<string, unknown>;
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
export function buildHappyHarnessDaemonConfig(
    runtime: HappyHarnessRuntimeConfig,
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
        const name = contextModel || resolvedModel;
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
    return {
        config: {
            ...emptyConfigBase(),
            defaults: {
                effort: String(runtime.defaultEffort),
                modelId: defaultModelId,
                permissionMode: 'auto',
                providerId: 'happy',
            },
            models,
            providers: {
                happy: {
                    enabled: true,
                    models: providerModels,
                    name: 'Happy Agent',
                    type: providerType,
                },
            },
        },
    };
}
