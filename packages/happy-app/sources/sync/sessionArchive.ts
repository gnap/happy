import type { Session } from './storageTypes';

/**
 * Whether the session was archived on its machine, not merely stopped or offline.
 *
 * The CLI writes `lifecycleState: 'archived'` into the session's encrypted metadata when the
 * person archives it (and in the archived-by-harness paths). Stopped and paused sessions keep
 * their place in the live and offline list; archived ones move to the labelled section at the end.
 */
export function isSessionArchived(
    session: Pick<Session, 'metadata'> | null | undefined,
    runtime?: { desiredLifecycle?: string } | null,
): boolean {
    return session?.metadata?.lifecycleState === 'archived'
        || runtime?.desiredLifecycle === 'archived';
}
