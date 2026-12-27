import { useSyncExternalStore } from 'react';
import { sync } from '@/sync/sync';
import type { AgentApiSessionState } from '@/sync/agentApi/store';

/**
 * Subscribe to the Happy Harness Agent API store for one session.
 *
 * The manager version changes when a controller is created/removed or when its store updates, so
 * React re-renders on both initial load and live events. Returns null until the session has an
 * active controller (non-happy-agent sessions never do).
 */
export function useHappyHarnessAgentApiState(sessionId: string): AgentApiSessionState | null {
    useSyncExternalStore(
        sync.subscribeAgentApiSessions,
        sync.getAgentApiSessionVersion,
        sync.getAgentApiSessionVersion,
    );
    return sync.getAgentApiSession(sessionId)?.store.getState() ?? null;
}
