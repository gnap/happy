/**
 * Happy Harness model tiers, and the environment that maps each tier to a concrete model.
 *
 * Profiles are the environment contract shared with the other harnesses. Claude profiles map
 * the abstract tiers with `ANTHROPIC_DEFAULT_<TIER>_MODEL` (and `ANTHROPIC_MODEL` for Default),
 * Codex profiles map them with `CODEX_MODEL_<TIER>` / `CODEX_MODEL` (and `OPENAI_MODEL`). The
 * App should offer those same stable tier keys instead of whatever concrete model the last
 * profile happened to name, so switching profiles keeps the chosen tier and respects the new
 * environment.
 */

import type { SessionReasoningEffort } from '@slopus/happy-providers';

import {
    CODEX_MODEL_TIERS,
    codexModelOptions,
    modelForTier,
    tierOfModel,
    type CodexModelTier,
} from '@/codex/modelTiers';

export const DEFAULT_CLAUDE_MODEL = 'anthropic/sonnet-5';
export const DEFAULT_GROK_MODEL = 'grok-4.5';
export const GROK_MODEL_IDS = [
    'grok-4.7',
    'grok-4.6',
    'grok-build',
    'grok-4.5',
    'grok-composer-2.5-fast',
] as const;

export type HappyModelOption = {
    readonly code: string;
    readonly name: string;
    readonly description?: string | null;
    /** Per-model reasoning efforts; omitted for families whose options share one catalog. */
    readonly effortLevels?: readonly SessionReasoningEffort[];
    readonly defaultEffort?: SessionReasoningEffort;
};

export type HappyGrokModelDefinition = {
    readonly id: string;
    readonly name: string;
    readonly effortLevels: readonly SessionReasoningEffort[];
    readonly defaultEffort: SessionReasoningEffort;
    readonly contextWindow: number;
};

/**
 * Curated Grok Build model metadata, matching upstream Happy Agent / Desktop.
 *
 * Grok Build does not send a reasoning effort, so it exposes the single high level; Composer is
 * off-only. Grok 4.7 and 4.6 accept low through extra-high and default to medium.
 */
export const GROK_MODEL_DEFINITIONS: Readonly<Record<string, HappyGrokModelDefinition>> = {
    'grok-4.7': {
        id: 'grok-4.7',
        name: 'Grok 4.7',
        effortLevels: ['low', 'medium', 'high', 'xhigh'],
        defaultEffort: 'medium',
        contextWindow: 500_000,
    },
    'grok-4.6': {
        id: 'grok-4.6',
        name: 'Grok 4.6',
        effortLevels: ['low', 'medium', 'high', 'xhigh'],
        defaultEffort: 'medium',
        contextWindow: 500_000,
    },
    'grok-build': {
        id: 'grok-build',
        name: 'Grok Build',
        effortLevels: ['high'],
        defaultEffort: 'high',
        contextWindow: 500_000,
    },
    'grok-4.5': {
        id: 'grok-4.5',
        name: 'Grok 4.5',
        effortLevels: ['low', 'medium', 'high'],
        defaultEffort: 'high',
        contextWindow: 500_000,
    },
    'grok-composer-2.5-fast': {
        id: 'grok-composer-2.5-fast',
        name: 'Composer 2.5',
        effortLevels: ['off'],
        defaultEffort: 'off',
        contextWindow: 200_000,
    },
};

export function grokModelDefinition(id: string): HappyGrokModelDefinition {
    const normalized = id.trim().toLowerCase().replace(/^xai\//u, '');
    return GROK_MODEL_DEFINITIONS[normalized] ?? {
        id,
        name: id,
        effortLevels: ['low', 'medium', 'high'],
        defaultEffort: 'medium',
        contextWindow: 200_000,
    };
}

export const CLAUDE_MODEL_OPTIONS: readonly HappyModelOption[] = [
    { code: 'default', name: 'Default', description: 'Use CLI settings' },
    { code: 'adaptiveUsage', name: 'Adaptive Usage', description: 'Balanced model routing' },
    { code: 'sonnet', name: 'Sonnet', description: 'Fast and capable' },
    { code: 'opus', name: 'Opus', description: 'Most capable' },
    { code: 'fable', name: 'Fable', description: 'Next-gen superfast model' },
];

export const DEFAULT_MODEL_OPTION: HappyModelOption = {
    code: 'default',
    name: 'Default',
    description: 'Use the profile model',
};

type HappyModelRuntime = {
    readonly kind: 'claude' | 'codex' | 'grok' | 'openai_compatible';
    readonly env: NodeJS.ProcessEnv;
    readonly model: string;
    readonly modelOptions: readonly HappyModelOption[];
    readonly defaultModelCode: string;
    /** Provider-specific tier resolution, when the runtime's kind alone cannot answer it. */
    readonly resolveModel?: (requested?: string | null) => string;
    /** The profile spelling before provider normalization, used for context resolution. */
    readonly contextModelFor?: (requested?: string | null) => string;
};

function nonEmpty(value: string | undefined | null): string | undefined {
    const trimmed = value?.trim();
    return trimmed ? trimmed : undefined;
}

function claudeTierCode(value: string | null | undefined): string | undefined {
    const normalized = nonEmpty(value);
    if (!normalized) return undefined;
    return CLAUDE_MODEL_OPTIONS.find((option) => option.code.toLowerCase() === normalized.toLowerCase())?.code;
}

function claudeTierModel(env: NodeJS.ProcessEnv, code: string): string | undefined {
    if (code === 'sonnet') return nonEmpty(env.ANTHROPIC_DEFAULT_SONNET_MODEL);
    if (code === 'opus') return nonEmpty(env.ANTHROPIC_DEFAULT_OPUS_MODEL);
    if (code === 'fable') return nonEmpty(env.ANTHROPIC_DEFAULT_FABLE_MODEL);
    return undefined;
}

/**
 * Whether the profile explicitly overrides Claude's model selection.
 *
 * Native Claude Code already understands the tier aliases (`sonnet`, `opus`, `fable`) and
 * resolves them against the signed-in account, so a profile that names no model at all should
 * pass the selected tier straight through. Profiles that configure a concrete model (for
 * example an LLM Center or gateway profile) keep their override: an unmapped tier falls back
 * to that primary model rather than sending an alias the endpoint may not understand.
 */
function claudeProfileOverridesModel(env: NodeJS.ProcessEnv): boolean {
    return Boolean(
        nonEmpty(env.ANTHROPIC_MODEL)
        ?? nonEmpty(env.ANTHROPIC_DEFAULT_MODEL)
        ?? nonEmpty(env.ANTHROPIC_DEFAULT_SONNET_MODEL)
        ?? nonEmpty(env.ANTHROPIC_DEFAULT_OPUS_MODEL)
        ?? nonEmpty(env.ANTHROPIC_DEFAULT_FABLE_MODEL)
        ?? nonEmpty(env.ANTHROPIC_DEFAULT_HAIKU_MODEL),
    );
}

function claudePrimaryModel(env: NodeJS.ProcessEnv): string {
    const raw = nonEmpty(env.ANTHROPIC_MODEL)
        ?? nonEmpty(env.ANTHROPIC_DEFAULT_MODEL)
        ?? nonEmpty(env.ANTHROPIC_DEFAULT_SONNET_MODEL);
    if (raw) {
        const tier = claudeTierCode(raw);
        if (tier === 'sonnet' || tier === 'opus' || tier === 'fable') {
            // Profiles may set ANTHROPIC_MODEL to a tier alias (`opus`) while naming the real
            // model in ANTHROPIC_DEFAULT_<TIER>_MODEL, as Claude Code does. Resolve the alias so
            // both the provider request and context-window lookup see the concrete model.
            return claudeTierModel(env, tier) ?? raw;
        }
        return raw;
    }
    return DEFAULT_CLAUDE_MODEL;
}

/** Resolve a Claude tier key to the concrete model named by this profile environment. */
export function claudeModelForEnv(env: NodeJS.ProcessEnv, requested?: string | null): string {
    const code = claudeTierCode(requested) ?? 'default';
    const primary = claudePrimaryModel(env);
    if (code === 'sonnet' || code === 'opus' || code === 'fable') {
        const mapped = claudeTierModel(env, code);
        if (mapped) return mapped;
        // No model override in the profile: let Claude Code resolve its own current tier,
        // instead of pinning every tier to the primary/default Sonnet model.
        if (!claudeProfileOverridesModel(env)) return code;
        return primary;
    }
    return primary;
}

export function codexModelOptionsForApp(): HappyModelOption[] {
    return codexModelOptions().map((option) => ({
        code: option.code,
        name: option.value,
        description: option.description ?? null,
    }));
}

function isCodexTier(value: string | undefined): value is CodexModelTier {
    return value !== undefined && (CODEX_MODEL_TIERS as readonly string[]).includes(value);
}

function configuredCodexModel(env: NodeJS.ProcessEnv): string | undefined {
    return nonEmpty(env.CODEX_MODEL) ?? nonEmpty(env.OPENAI_MODEL);
}

/** The tier key the profile chooses when the session has not picked one. */
export function codexDefaultModelCode(env: NodeJS.ProcessEnv): CodexModelTier {
    const configured = configuredCodexModel(env);
    if (configured) {
        const tier = tierOfModel(configured);
        if (isCodexTier(tier)) return tier;
    }
    return 'sol';
}

/** Resolve a Codex tier key to the concrete model named by this profile environment. */
export function codexModelForEnv(env: NodeJS.ProcessEnv, requested?: string | null): string {
    const configured = configuredCodexModel(env);
    const configuredTier = configured ? tierOfModel(configured) : undefined;
    const requestedTier = tierOfModel(requested);
    if (isCodexTier(requestedTier)) {
        // `CODEX_MODEL_<TIER>` wins inside modelForTier. A profile that only names one concrete
        // model (not a tier) still supplies the default tier's model; other tiers use their own
        // `CODEX_MODEL_<TIER>` or the default build, matching the Codex harness.
        if (configured && !isCodexTier(configuredTier) && requestedTier === codexDefaultModelCode(env)) {
            return configured;
        }
        return modelForTier(requestedTier, env);
    }
    if (configured) {
        return isCodexTier(configuredTier)
            ? modelForTier(configuredTier, env)
            : configured;
    }
    return modelForTier('sol', env);
}

export function grokModelOptions(defaultModel: string): HappyModelOption[] {
    const ids = [...new Set([defaultModel, ...GROK_MODEL_IDS].filter((id) => id.trim().length > 0))];
    return ids.map((id) => {
        const definition = grokModelDefinition(id);
        return {
            code: id,
            name: definition.name,
            description: null,
            effortLevels: definition.effortLevels,
            defaultEffort: definition.defaultEffort,
        };
    });
}

/** Pick the model option key for one message, preserving the session's tier when still valid. */
export function selectHappyModelCode(
    runtime: HappyModelRuntime,
    requested?: string | null,
    previousCode?: string | null,
): string {
    const matches = (code: string | null | undefined): boolean =>
        !!code && runtime.modelOptions.some((option) => option.code === code);
    const matchesConcrete = (code: string | null | undefined, wanted: string): boolean => {
        if (!matches(code)) return false;
        const resolved = resolveHappyHarnessModel(runtime, code);
        const contextModel = runtime.contextModelFor?.(code)?.trim() || resolved;
        return resolved.toLowerCase() === wanted || contextModel.toLowerCase() === wanted;
    };
    const req = nonEmpty(requested);
    if (req && matches(req)) return req;
    if (req) {
        const normalizedReq = runtime.kind === 'grok' ? req.replace(/^xai\//iu, '') : req;
        if (normalizedReq !== req && matches(normalizedReq)) return normalizedReq;
        const wanted = normalizedReq.toLowerCase();
        const caseInsensitive = runtime.modelOptions.find(
            (option) => option.code.toLowerCase() === wanted,
        );
        if (caseInsensitive) return caseInsensitive.code;
        // Official clients select the concrete model ID published by GET /v0/config.
        if (matchesConcrete(previousCode, wanted)) return previousCode!;
        const concrete = runtime.modelOptions.find((option) => matchesConcrete(option.code, wanted));
        if (concrete) return concrete.code;
    }
    if (previousCode && matches(previousCode)) return previousCode;
    if (matches(runtime.defaultModelCode)) return runtime.defaultModelCode;
    return runtime.modelOptions[0]?.code ?? runtime.defaultModelCode;
}

/** The concrete model a selected option code means for this provider/environment. */
export function resolveHappyHarnessModel(
    runtime: HappyModelRuntime,
    requested?: string | null,
): string {
    if (runtime.resolveModel) {
        return runtime.resolveModel(requested);
    }
    if (runtime.kind === 'claude') {
        return claudeModelForEnv(runtime.env, requested);
    }
    if (runtime.kind === 'codex') {
        return codexModelForEnv(runtime.env, requested);
    }
    if (runtime.kind === 'grok') {
        const code = nonEmpty(requested);
        if (code) {
            const bare = code.replace(/^xai\//iu, '');
            const match = runtime.modelOptions.find((option) =>
                option.code === code || option.code.toLowerCase() === bare.toLowerCase());
            if (match) return match.code;
        }
        return runtime.model;
    }
    return runtime.model;
}
