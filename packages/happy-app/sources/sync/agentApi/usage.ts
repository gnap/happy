import type { AgentApiSessionState } from './store';

/**
 * The model the provider actually reported in the newest run that names one.
 *
 * A run's usage is the provider's own answer (the legacy `usage.model`/`model_key` fields); a
 * running turn has no usage yet, so the previous settled run remains the current display until
 * the new answer lands. The configured mode can be a profile alias (for example the GLM profile's
 * ANTHROPIC_MODEL=opus), which is why the reader must not present that configuration string as
 * the serving model.
 */
export function agentApiReportedModel(
    state: AgentApiSessionState | null | undefined,
): { model?: string; modelKey?: string } {
    const runs = state?.runs ?? [];
    for (let index = runs.length - 1; index >= 0; index -= 1) {
        const usage = runs[index]?.usage;
        if (!usage || typeof usage !== 'object' || Array.isArray(usage)) continue;
        const record = usage as Record<string, unknown>;
        const reportedModel = nonEmpty(record.model);
        const reportedKey = nonEmpty(record.model_key) ?? nonEmpty(record.modelKey);
        if (reportedModel || reportedKey) {
            return {
                ...(reportedModel ? { model: reportedModel } : {}),
                ...(reportedKey ? { modelKey: reportedKey } : {}),
            };
        }
    }
    // A first turn still in flight has no run usage yet. The CLI's context snapshot is the
    // provider-derived serving model (when the daemon reports it), so it beats falling back to
    // the configured/selected alias in the header.
    const contextModel = nonEmpty(state?.bootstrap?.context?.modelId);
    return contextModel ? { model: contextModel } : {};
}

function nonEmpty(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}
