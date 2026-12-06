import type { Session } from './storageTypes';

/**
 * When the session's most recent turn finished, or undefined when no client has said.
 *
 * This is the only time a session row is labelled with. "Last active" means the agent stopped
 * working, which a turn-end names and a message, a heartbeat or a roster write does not — the last
 * message of a long turn is a tool call, and `updatedAt` moves for entirely unrelated state.
 *
 * The native client reads `metadata.lastMeaningfulMessageAt ?? lastMessageSentAt ?? createdAt`;
 * this field is the stricter statement the reader wants, and a row without it shows no time.
 */
export function sessionLastTurnEndAt(
    session: Pick<Session, 'metadata'>,
): number | undefined {
    const at = session.metadata?.lastTurnEndAt;
    return typeof at === 'number' && at > 0 ? at : undefined;
}

/**
 * The key sessions are ordered and date-grouped by, when a time must be shown somewhere.
 *
 * Prefers a real end-of-turn stamp; falls back to what older clients publish and finally to
 * creation. Ordering needs *some* answer for every row, unlike the label — which is why the
 * fallbacks live here and not in `sessionLastTurnEndAt`.
 */
export function sessionActivityAt(
    session: Pick<Session, 'lastMessageAt' | 'metadata' | 'createdAt'>,
): number {
    return sessionLastTurnEndAt(session)
        ?? session.metadata?.lastMeaningfulMessageAt
        ?? session.lastMessageAt
        ?? session.createdAt;
}
