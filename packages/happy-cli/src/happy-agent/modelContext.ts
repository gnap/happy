import { knownModels, type Model } from '@slopus/happy-agent-base';

import { GROK_MODEL_DEFINITIONS } from './modelTiers';

/** Fallback context window when neither the model nor the profile declares one. */
export const DEFAULT_CONTEXT_WINDOW_TOKENS = 200_000;

/**
 * Share of the context window where automatic compaction begins when neither the profile nor
 * the model catalog publishes a threshold. Matches the official desktop context meter.
 */
export const DEFAULT_AUTO_COMPACT_FRACTION = 0.75;

/** GLM 5.3's real context window, including provider aliases such as `glm-5.3-mb`. */
const GLM_53_CONTEXT_WINDOW_TOKENS = 1_000_000;

export type ModelContextEnvironment = {
    readonly CLAUDE_CODE_MAX_CONTEXT_TOKENS?: string;
    readonly CLAUDE_CODE_AUTO_COMPACT_WINDOW?: string;
    readonly [name: string]: string | undefined;
};

export type ModelContextOptions = {
    readonly env?: ModelContextEnvironment;
    readonly models?: readonly Model[];
};

function positiveInteger(value: string | number | undefined): number | undefined {
    if (typeof value === 'number') {
        return Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
    }
    const trimmed = value?.trim();
    if (!trimmed || !/^\d+$/.test(trimmed)) return undefined;
    const parsed = Number.parseInt(trimmed, 10);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

/** A model name without its trailing `[...]` opt-in suffix. */
function modelBaseName(model: string): string {
    return model.replace(/\[[^\]]*\]$/u, '').trim();
}

/** The context window named by a Claude Code opt-in suffix such as `[1m]` or `[200k]`. */
export function contextWindowFromModelSuffix(model: string | undefined): number | undefined {
    const trimmed = model?.trim();
    if (!trimmed) return undefined;
    const match = /\[(\d+(?:\.\d+)?)\s*([kKmM]?)\]\s*$/u.exec(trimmed);
    if (!match?.[1]) return undefined;
    const value = Number(match[1]);
    if (!Number.isFinite(value) || value <= 0) return undefined;
    const unit = match[2]?.toLowerCase();
    const multiplier = unit === 'm' ? 1_000_000 : unit === 'k' ? 1_000 : 1;
    const tokens = Math.round(value * multiplier);
    return Number.isSafeInteger(tokens) && tokens > 0 ? tokens : undefined;
}

/**
 * Native Claude Code resolves these aliases against the signed-in account; the catalog uses
 * concrete ids. Map the alias only for context-window lookup so passing `opus` through to the
 * SDK still gets the right window and auto-compact threshold.
 */
const CLAUDE_TIER_CONTEXT_ALIASES: Readonly<Record<string, string>> = {
    opus: 'anthropic/opus-5',
    sonnet: 'anthropic/sonnet-5',
    fable: 'anthropic/fable-5',
};

/** Match a model identifier against the curated catalog, ignoring a `[1m]` opt-in suffix. */
export function knownModelFor(
    model: string | undefined,
    catalog: readonly Model[] = knownModels,
): Model | undefined {
    const normalized = model?.trim().toLowerCase();
    if (!normalized) return undefined;
    const base = modelBaseName(normalized);
    const tail = base.includes('/') ? base.slice(base.lastIndexOf('/') + 1) : base;
    if (!tail) return undefined;
    const matched = catalog.find((candidate) => {
        const id = candidate.id.toLowerCase();
        const candidateBase = modelBaseName(id);
        const candidateTail = candidateBase.includes('/')
            ? candidateBase.slice(candidateBase.lastIndexOf('/') + 1)
            : candidateBase;
        return id === normalized
            || candidateBase === base
            || candidateTail === tail;
    });
    if (matched) return matched;
    const alias = CLAUDE_TIER_CONTEXT_ALIASES[tail];
    if (!alias) return undefined;
    return catalog.find((candidate) => candidate.id.toLowerCase() === alias);
}

function isGlm53Model(model: string | undefined): boolean {
    const normalized = model?.trim().toLowerCase();
    if (!normalized) return false;
    const base = modelBaseName(normalized);
    const tail = base.includes('/') ? base.slice(base.lastIndexOf('/') + 1) : base;
    return tail === 'glm-5.3' || tail.startsWith('glm-5.3-');
}

/**
 * The model's maximum input context window.
 *
 * Precedence: an explicit profile cap, then a model opt-in suffix (`deepseek-flash[1m]`), then
 * the curated model catalog, then the 200k fallback shared by the legacy harnesses.
 */
export function contextWindowForModel(
    model: string | undefined,
    options: ModelContextOptions = {},
): number {
    const explicitCap = positiveInteger(options.env?.CLAUDE_CODE_MAX_CONTEXT_TOKENS);
    if (explicitCap !== undefined) return explicitCap;
    const suffixWindow = contextWindowFromModelSuffix(model);
    if (suffixWindow !== undefined) return suffixWindow;
    const knownWindow = knownModelFor(model, options.models)?.contextWindow;
    if (knownWindow !== undefined && knownWindow > 0) return knownWindow;
    // Grok 4.7/4.6 are absent from the base catalog but share the 500k Grok context; the
    // curated map also keeps the base model windows in one place when the package lags.
    const grokTail = modelBaseName(model ?? '').toLowerCase().split('/').pop();
    const grokWindow = grokTail ? GROK_MODEL_DEFINITIONS[grokTail]?.contextWindow : undefined;
    if (grokWindow !== undefined && grokWindow > 0) return grokWindow;
    // GLM 5.3 is published with a 1M window even when the profile names it without the
    // `[1m]` opt-in suffix (the provider reports 1M in modelUsage for both spellings).
    if (isGlm53Model(model)) return GLM_53_CONTEXT_WINDOW_TOKENS;
    return DEFAULT_CONTEXT_WINDOW_TOKENS;
}

/**
 * The measured context size at which automatic compaction begins.
 *
 * Precedence: the profile's `CLAUDE_CODE_AUTO_COMPACT_WINDOW`, then the model catalog's
 * published `autoCompactWindow`, then 75% of the resolved context window.
 */
export function autoCompactWindowForModel(
    model: string | undefined,
    options: ModelContextOptions & { readonly contextWindow?: number } = {},
): number {
    const explicitWindow = positiveInteger(options.env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW);
    if (explicitWindow !== undefined) return explicitWindow;
    const knownWindow = knownModelFor(model, options.models)?.autoCompactWindow;
    if (knownWindow !== undefined && knownWindow > 0) return knownWindow;
    const contextWindow = options.contextWindow ?? contextWindowForModel(model, options);
    return Math.max(1, Math.floor(contextWindow * DEFAULT_AUTO_COMPACT_FRACTION));
}
