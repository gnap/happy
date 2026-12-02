/**
 * The background work a Codex session publishes into `agentState.backgroundTasks`.
 *
 * The App already draws this list for Claude (shell commands, subagents, monitors and wakeups)
 * and asks the CLI only for the facts. Codex names its own equivalents differently:
 *
 * - a command the thread keeps running after the turn is a `ThreadBackgroundTerminal`;
 * - a spawned collaborator is a collab agent with a status per child thread.
 *
 * Keeping the translation here — rather than in `runCodex` — is what makes the list testable
 * without a live app-server, and keeps the publisher a map diff.
 */

/** One task as the App's `agentState.backgroundTasks` schema accepts it. */
export type CodexBackgroundTask = {
    id: string;
    /** `shell` and `subagent` are the buckets the App already draws for Claude. */
    type: 'shell' | 'subagent';
    status: string;
    description: string;
    command?: string;
    agentType?: string;
    startedAt?: number;
};

/** A running command from `thread/backgroundTerminals/list`. */
export type CodexTerminalActivity = {
    processId: string;
    command: string;
    /** When this poll first saw it; the app-server does not report a start time. */
    startedAt: number;
};

/** A collaborator that is still running. */
export type CodexAgentActivity = {
    id: string;
    description: string;
    agentType?: string;
    status: string;
    startedAt: number;
};

/**
 * Build the list in a stable order.
 *
 * A Map's iteration order is insertion order, which changes when a task is removed and re-added.
 * The App's activity bubble is keyed by this list, so the order must not depend on that history.
 */
export function activityTasksFor(
    terminals: Iterable<CodexTerminalActivity>,
    agents: Iterable<CodexAgentActivity>,
): CodexBackgroundTask[] {
    const tasks: CodexBackgroundTask[] = [];
    for (const terminal of terminals) {
        const command = terminal.command.trim();
        tasks.push({
            id: `terminal:${terminal.processId}`,
            type: 'shell',
            status: 'running',
            description: command.length > 0 ? command : 'Background command',
            ...(command.length > 0 ? { command } : {}),
            startedAt: terminal.startedAt,
        });
    }
    for (const agent of agents) {
        tasks.push({
            id: `agent:${agent.id}`,
            type: 'subagent',
            status: agent.status,
            description: agent.description,
            ...(agent.agentType ? { agentType: agent.agentType } : {}),
            startedAt: agent.startedAt,
        });
    }
    return tasks.sort((a, b) => a.id.localeCompare(b.id));
}

/** Statuses that mean the child is no longer working, in Codex's `CollabAgentStatus` vocabulary. */
export function isTerminalAgentStatus(status: string | undefined): boolean {
    return status === 'completed'
        || status === 'errored'
        || status === 'interrupted'
        || status === 'shutdown'
        || status === 'notFound';
}

/**
 * A readable name for a collaborator.
 *
 * `spawnAgent` carries the prompt the parent sent; that is the only human description Codex
 * gives a child. For the other collab calls the prompt is the follow-up text, so an existing
 * description is kept rather than relabelling the agent on every message.
 */
export function agentDescription(prompt: string | null | undefined, fallback: string): string {
    const first = (prompt ?? '')
        .split('\n')
        .map((line) => line.trim())
        .find((line) => line.length > 0);
    if (!first) return fallback;
    return first.length > 120 ? `${first.slice(0, 117)}...` : first;
}
