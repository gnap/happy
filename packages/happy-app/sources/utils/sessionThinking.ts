/**
 * A durable turn-end normally closes thinking, and the session-alive grace only covers a late
 * heartbeat. If both are lost, a turn that has produced nothing for half an hour is treated as
 * idle rather than leaving the Stop control (and the live line) on forever.
 */
export const THINKING_STALE_MS = 30 * 60_000;

/**
 * Whether a `thinking` flag still describes a running turn.
 *
 * Only the turn's own start can answer that. `updatedAt` moves on background writes — heartbeats,
 * metadata, roster imports — so using it kept a finished turn lit for the whole stale window even
 * after the turn-end had cleared the flag.
 */
export function isThinkingFresh(
    thinking: boolean,
    thinkingAt: number | null | undefined,
    now: number = Date.now(),
): boolean {
    return thinking && (thinkingAt ?? 0) > 0 && now - (thinkingAt ?? 0) < THINKING_STALE_MS;
}
