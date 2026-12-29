import type { AgentWireRun } from '@slopus/happy-wire';

/**
 * One message id belongs to one run.
 *
 * The legacy-log projection can see the same user message twice (the local `in` copy and a
 * server echo). When one copy lands in its turn and the other after the turn start, the old
 * projection put the second copy in `standalone:pending`. That run is always appended at the end,
 * so those old messages reappeared after every later turn. Prefer the copy a real turn owns and
 * drop later duplicate copies; a standalone run with nothing left is removed.
 */
export function dedupeAgentWireRuns(runs: readonly AgentWireRun[]): AgentWireRun[] {
    const isStandalone = (run: AgentWireRun) => run.kind === 'standalone' || run.id.startsWith('standalone:');
    const turnUserIds = new Set<string>();
    for (const run of runs) {
        if (isStandalone(run)) continue;
        for (const message of run.messages ?? []) {
            if (message.role === 'user') turnUserIds.add(message.id);
        }
    }
    const seenUserIds = new Set<string>();
    const result: AgentWireRun[] = [];
    for (const run of runs) {
        const standalone = isStandalone(run);
        const messages = run.messages;
        if (!messages) {
            result.push(run);
            continue;
        }
        let changed = false;
        const kept: typeof messages = [];
        for (const message of messages) {
            if (message.role === 'user') {
                if (seenUserIds.has(message.id) || (standalone && turnUserIds.has(message.id))) {
                    changed = true;
                    continue;
                }
                seenUserIds.add(message.id);
            }
            kept.push(message);
        }
        if (standalone && kept.length === 0) continue;
        result.push(changed ? { ...run, messages: kept } : run);
    }
    return result;
}
