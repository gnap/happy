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
export function resolveSessionModelLabel(sources: {
    usageModel?: string | null;
    contextModel?: string | null;
    configuredModel?: string | null;
}): string | undefined {
    return nonEmpty(sources.usageModel)
        ?? nonEmpty(sources.contextModel)
        ?? nonEmpty(sources.configuredModel)
        ?? undefined;
}

function nonEmpty(value: string | null | undefined): string | undefined {
    return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}
