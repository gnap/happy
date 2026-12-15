import * as React from 'react';
import { sync } from '@/sync/sync';
import type { AgentState } from '@/sync/storageTypes';
import type { LanSubagentSummary } from '@/sync/lan/types';

/**
 * The owning machine's sub-agent stream listing, when it can answer.
 *
 * The canonical records live in `agentState` and arrive through the session channel; the daemon
 * listing is what adds per-stream metadata (entry counts, streams the provider never recorded).
 * It is refetched only when the canonical id/status set changes, not on every message update.
 * Null means "no listing" — a server-only session or an older daemon — and callers still draw
 * canonical records, which open through the session-channel fallback.
 */
export function useSubagentStreams(
    sessionId: string | undefined,
    subagents: AgentState['subagents'] | null | undefined,
): LanSubagentSummary[] | null {
    const [streams, setStreams] = React.useState<LanSubagentSummary[] | null>(null);
    const signature = (subagents ?? []).map((subagent) => `${subagent.id}:${subagent.status}`).join(',');

    React.useEffect(() => {
        if (!sessionId) {
            setStreams(null);
            return;
        }
        let cancelled = false;
        setStreams(null);
        void (async () => {
            const answer = await sync.listSessionSubagents(sessionId);
            if (!cancelled) {
                setStreams(answer);
            }
        })();
        return () => {
            cancelled = true;
        };
    }, [sessionId, signature]);

    return streams;
}
