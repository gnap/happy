/**
 * The model names a session knows, and whether they agree.
 *
 * The session starts with the SDK's configured model (`system` init), and every
 * result later reports the model that actually answered. Those are two
 * different facts: a safeguard fallback, an operator's alias, or a per-turn
 * switch can make them disagree. Keep both rather than collapsing them into the
 * one label the header draws.
 */
import { isModelTierAlias, modelBaseName, sameModelName } from './modelIdentity';

export interface SessionModelIdentity {
    /** The model the session was configured with at `system` init. */
    initModel?: string;
    /** The provider-reported model from the latest result/usage (a display alias). */
    resultModel?: string;
    /** The canonical `modelUsage` key from the result, when the CLI reported one. */
    resultKey?: string;
    /** What the header should draw: the result, then the context snapshot, then init. */
    label?: string;
    /** The model a safeguard fallback refused, when the result still names the fallback. */
    fallbackFrom?: string;
    /** Both are known and name different models (the `[1m]` spelling is not a difference). */
    mismatch: boolean;
}

/**
 * The model name the session header shows.
 *
 * The provider-reported model is the truth: it is what actually answered, including after a
 * safeguard fallback. The `/context` snapshot's model is provider-derived too, but it can be a
 * display name, so it only fills the gap when no inference has reported one yet. The session's
 * configured model (SDK init) is the last resort — it is a configuration string, not an answer.
 *
 * Empty strings count as absent rather than as a model.
 */
export function resolveSessionModelIdentity(sources: {
    usageModel?: string | null;
    /** Canonical `modelUsage` key; preferred over the display alias for comparison. */
    modelKey?: string | null;
    contextModel?: string | null;
    configuredModel?: string | null;
    /** The model a safeguard refused; compared against when the result names the fallback. */
    fallbackOriginalModel?: string | null;
    /** The model the safeguard switched to. */
    fallbackModel?: string | null;
}): SessionModelIdentity {
    const initModel = nonEmpty(sources.configuredModel);
    const resultModel = nonEmpty(sources.usageModel);
    const resultKey = nonEmpty(sources.modelKey);
    const contextModel = nonEmpty(sources.contextModel);
    const fallbackOriginal = nonEmpty(sources.fallbackOriginalModel);
    const fallbackTo = nonEmpty(sources.fallbackModel);
    // A fallback emits its own system init, and the SDK init mirror follows it. When the result
    // still names the fallback model, the model to compare against is the one the safeguard
    // refused, not the fallback that replaced it.
    const fallbackFrom = fallbackOriginal !== undefined
        && fallbackTo !== undefined
        && resultKey !== undefined
        && modelBaseName(resultKey) === modelBaseName(fallbackTo)
        ? fallbackOriginal
        : undefined;
    const baseline = fallbackFrom ?? initModel;
    // A configured tier (for example a profile whose `ANTHROPIC_MODEL` is `opus` but whose
    // `ANTHROPIC_DEFAULT_OPUS_MODEL` points at a GLM endpoint) names a profile alias, not a
    // concrete provider model. Only a safeguard fallback can prove a downgrade from such a
    // tier; comparing its arbitrary served model would flash red on every alias.
    const configuredAlias = fallbackFrom === undefined && initModel !== undefined && isModelTierAlias(initModel);
    // The assistant stream can name the same model differently from the SDK init
    // (`GLM-5.3` vs `glm-5.3-mb[1m]`). Only the result's `modelUsage` key is the
    // configured/provider code init also speaks; without it (an older CLI) a
    // display alias cannot prove a mismatch, so we stay quiet rather than flash red.
    return {
        initModel,
        resultModel,
        resultKey,
        ...(fallbackFrom !== undefined ? { fallbackFrom } : {}),
        label: resultModel ?? contextModel ?? initModel ?? undefined,
        mismatch: !configuredAlias
            && baseline !== undefined
            && resultKey !== undefined
            && !sameModelName(baseline, resultKey),
    };
}

export function resolveSessionModelLabel(sources: {
    usageModel?: string | null;
    modelKey?: string | null;
    contextModel?: string | null;
    configuredModel?: string | null;
}): string | undefined {
    return resolveSessionModelIdentity(sources).label;
}

function nonEmpty(value: string | null | undefined): string | undefined {
    return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

/**
 * The same spelling rule the reducer uses for a turn's live and rollup models:
 * an optional one-million-token `[1m]` suffix is an account of the same model,
 * not a different one.
 */