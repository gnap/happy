import * as React from 'react';
import { useSyncExternalStore } from 'react';
import { sync } from '@/sync/sync';
import type { AgentApiSessionState } from '@/sync/agentApi/store';
import type { AgentApiSessionController } from '@/sync/agentApi/controller';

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


/**
 * Subscribe to one child agent's Agent API store for the sub-agent transcript screen.
 * The controller reuses the parent session path with `?subagent=...` and filters child events.
 */
export function useHappyHarnessSubagentAgentApi(
    sessionId: string | undefined,
    subagentId: string | undefined,
    enabled: boolean,
): { controller: AgentApiSessionController | null; state: AgentApiSessionState | null } {
    const [controller, setController] = React.useState<AgentApiSessionController | null>(null);
    const [, setTick] = React.useState(0);
    React.useEffect(() => {
        if (!sessionId || !subagentId || !enabled) {
            setController(null);
            return;
        }
        const next = sync.createAgentApiSubagentController(sessionId, subagentId);
        setController(next);
        if (!next) return;
        const unsubscribe = next.store.subscribe(() => setTick((value) => value + 1));
        void next.start();
        return () => {
            unsubscribe();
            next.stop();
            setController((current) => current === next ? null : current);
        };
    }, [sessionId, subagentId, enabled]);
    return { controller, state: controller?.store.getState() ?? null };
}

export function useHappyHarnessSubagentAgentApiState(
    sessionId: string | undefined,
    subagentId: string | undefined,
    enabled: boolean,
): AgentApiSessionState | null {
    return useHappyHarnessSubagentAgentApi(sessionId, subagentId, enabled).state;
}
