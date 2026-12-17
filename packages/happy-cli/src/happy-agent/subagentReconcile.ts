import type { SubagentState } from '@/api/types';

/**
 * Reconcile sub-agent records loaded from a previous process. A sub-agent that was still marked
 * running cannot still be running in a fresh session process, so it becomes interrupted; settled
 * records are kept as history.
 */
export function reconcileSubagentRecords(
    records: readonly SubagentState[] | undefined,
    now: number = Date.now(),
): SubagentState[] {
    return (records ?? []).map((record) => (
        record.status === 'running'
            ? { ...record, status: 'interrupted', updatedAt: now }
            : record
    ));
}
