import type { AgentWireMessage, AgentWireRun } from '@slopus/happy-wire';

/**
 * One message belongs to one run.
 *
 * The legacy-log projection can see the same user message twice (the local `in` copy and a
 * server echo). When one copy lands in its turn and the other after the turn start, the old
 * projection put the second copy in `standalone:pending`. That run is always appended at the end,
 * so those old messages reappeared after every later turn. Prefer the copy a real turn owns and
 * drop later duplicate copies; a standalone run with nothing left is removed.
 *
 * A live service notice arrives with the local envelope id while the same notice later arrives
 * from the history projection under its server id. Without matching their content and timestamp,
 * the live copy stayed as a stale standalone run after every later turn (the reset notice
 * reappearing at the bottom of the transcript). Service notices are immutable one-shot rows, so
 * identical role/createdAt/text copies collapse to the first one.
 */
export function dedupeAgentWireRuns(runs: readonly AgentWireRun[]): AgentWireRun[] {
    const serviceFingerprint = (message: AgentWireMessage): string | null => {
        if (message.role !== 'service') return null;
        const content = Array.isArray(message.content) ? message.content : [];
        if (content.length === 0) return null;
        if (!content.every((block) => block && block.type === 'text' && typeof block.text === 'string')) {
            return null;
        }
        const text = content.map((block) => (block as { text: string }).text).join('\u0000');
        if (text.length === 0) return null;
        return `${typeof message.createdAt === 'number' ? message.createdAt : ''}\u0001${text}`;
    };
    const isStandalone = (run: AgentWireRun) => run.kind === 'standalone' || run.id.startsWith('standalone:');
    const turnUserIds = new Set<string>();
    for (const run of runs) {
        if (isStandalone(run)) continue;
        for (const message of run.messages ?? []) {
            if (message.role === 'user') turnUserIds.add(message.id);
        }
    }
    const seenUserIds = new Set<string>();
    const seenServiceFingerprints = new Set<string>();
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
            const serviceKey = serviceFingerprint(message);
            if (serviceKey !== null) {
                if (seenServiceFingerprints.has(serviceKey)) {
                    changed = true;
                    continue;
                }
                seenServiceFingerprints.add(serviceKey);
            }
            kept.push(message);
        }
        if (standalone && kept.length === 0) continue;
        let next: AgentWireRun = changed ? { ...run, messages: kept } : run;
        if (
            standalone
            && next.status === 'running'
            && kept.length > 0
            && kept.every((message) => message.role === 'service' || message.role === 'system')
        ) {
            const endedAt = kept.reduce(
                (latest, message) => typeof message.createdAt === 'number' ? Math.max(latest, message.createdAt) : latest,
                next.startedAt ?? 0,
            );
            next = {
                ...next,
                kind: next.kind ?? 'standalone',
                status: 'completed',
                ...(next.endedAt === undefined ? { endedAt } : {}),
            };
        }
        result.push(next);
    }
    return result;
}
