const NON_API_CLAUDE_MODEL_CODES = new Set([
    'adaptiveUsage',
    'default',
    'auto',
]);

/**
 * App model selectors can include UI modes that are not valid Claude Code
 * --model values. Returning undefined lets Claude Code use its configured
 * default, including ANTHROPIC_MODEL from a custom provider profile.
 */
export function normalizeClaudeModelForSdk(model: string | null | undefined): string | undefined {
    const trimmed = typeof model === 'string' ? model.trim() : '';
    if (!trimmed) return undefined;
    if (NON_API_CLAUDE_MODEL_CODES.has(trimmed)) return undefined;
    return trimmed;
}

/** App-facing model key for session.metadata.currentModelCode (not SDK --model). */
export function claudeModelCodeForMetadata(model: string | null | undefined): string {
    if (model === null || model === undefined) return 'default';
    const trimmed = typeof model === 'string' ? model.trim() : '';
    return trimmed || 'default';
}

/**
 * The `--model` value to give the SDK for a turn.
 *
 * A UI default selector (`adaptiveUsage`, `default`, `auto`) has to become an explicit
 * `default` when no profile-level `ANTHROPIC_MODEL` is set: Claude Code's --resume otherwise
 * inherits the requested model recorded in the previous transcript, which after a profile
 * switch is another provider's model and fails as model_not_found. `--model default` still
 * resolves through `ANTHROPIC_DEFAULT_OPUS_MODEL` / `ANTHROPIC_DEFAULT_SONNET_MODEL`; only a
 * literal `ANTHROPIC_MODEL` needs the flag omitted so it can win.
 */
export function claudeModelForSdk(
    model: string | null | undefined,
    env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): string | undefined {
    const explicit = normalizeClaudeModelForSdk(model);
    if (explicit) return explicit;
    return env.ANTHROPIC_MODEL?.trim() ? undefined : 'default';
}
