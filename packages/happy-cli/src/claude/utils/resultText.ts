/**
 * Whether a turn's final text still has to be forwarded from its result.
 *
 * Normally the model's answer arrives as assistant text blocks and the result repeats it; sending
 * both would double the bubble. A provider can instead stream only thinking/tool blocks and put
 * the whole answer in the result — the App then shows tool calls and a closing line but no text at
 * all. In that case the result is the only copy, so it must be forwarded.
 *
 * A local command's output also only exists in the result (its synthetic assistant message is
 * dropped as history on resume), so it is forwarded regardless of what else the turn produced.
 */
export function resultTextToForward(input: {
    /** An assistant text block with real content was already sent for this turn. */
    turnHadText: boolean;
    /** The result's `local_command`, when the turn ran a CLI command rather than the model. */
    localCommand: unknown;
    /** The result's `result` field. */
    result: unknown;
}): string | null {
    const text = typeof input.result === 'string' ? input.result.trim() : '';
    if (!text) {
        return null;
    }
    if (typeof input.localCommand === 'string' && input.localCommand.length > 0) {
        return text;
    }
    return input.turnHadText ? null : text;
}
