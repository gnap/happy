/**
 * Codex's native goal, as the CLI sees it.
 *
 * The app-server exposes goals through `thread/goal/set|clear`; the TUI's `/goal` is a local
 * command over the same calls. The App's badge is driven by `agentState.activeGoal`, so the
 * runner bridges the two instead of forwarding `/goal` to the model as text.
 *
 * The objective and status stay plain strings because this is the wire shape the app-server
 * sends; validation happens at the boundary so a future status is ignored rather than stored as
 * a made-up one.
 */

import type { AgentState } from '@/api/types';

/**
 * What this integration actually handles locally.
 *
 * The TUI compiles a much larger list (model, permissions, theme, …), but those are terminal
 * actions or already have App surfaces. Publishing only the commands that end in an app-server
 * call here keeps `/` from offering a command that would be sent to the model as prose.
 */
export const CODEX_SLASH_COMMANDS = ['goal', 'compact', 'clear', 'review', 'status', 'skills'] as const;

export type CodexGoalStatus = 'active' | 'paused' | 'blocked' | 'usageLimited' | 'budgetLimited' | 'complete';

export type CodexGoalView = {
    objective: string;
    status: CodexGoalStatus;
    tokenBudget: number | null;
    tokensUsed: number;
};

export type CodexGoalCommand =
    | { action: 'set'; objective: string; text: string }
    | { action: 'clear' | 'pause' | 'resume' | 'show' | 'edit'; text: string };

type ActiveGoal = NonNullable<AgentState['activeGoal']>;

const GOAL_STATUSES: readonly CodexGoalStatus[] = [
    'active', 'paused', 'blocked', 'usageLimited', 'budgetLimited', 'complete',
];

export function isCodexGoalStatus(value: unknown): value is CodexGoalStatus {
    return typeof value === 'string' && (GOAL_STATUSES as readonly string[]).includes(value);
}

/**
 * Parse a `/goal` turn the same way the TUI does.
 *
 * `/goal <objective>` sets, and the other words the TUI documents are actions of their own.
 * Anything else is the objective, including multiple words. Null means the text is not a goal
 * command at all.
 */
export function parseCodexGoalCommand(text: string): CodexGoalCommand | null {
    const trimmed = text.trim();
    if (trimmed !== '/goal' && !trimmed.startsWith('/goal ')) return null;
    const rest = trimmed.slice('/goal'.length).trim();
    if (rest.length === 0) return { action: 'show', text: trimmed };
    if (rest === 'clear') return { action: 'clear', text: trimmed };
    if (rest === 'pause') return { action: 'pause', text: trimmed };
    if (rest === 'resume') return { action: 'resume', text: trimmed };
    if (rest === 'edit') return { action: 'edit', text: trimmed };
    return { action: 'set', objective: rest, text: trimmed };
}

/** The command carried as queue metadata, read back at the turn boundary. */
export function readCodexGoalTurnMeta(meta: unknown): CodexGoalCommand | null {
    if (!meta || typeof meta !== 'object') return null;
    const command = (meta as { codexGoal?: unknown }).codexGoal;
    if (!command || typeof command !== 'object') return null;
    const candidate = command as { action?: unknown; objective?: unknown; text?: unknown };
    const text = typeof candidate.text === 'string' ? candidate.text : '/goal';
    switch (candidate.action) {
        case 'set':
            return typeof candidate.objective === 'string' && candidate.objective.length > 0
                ? { action: 'set', objective: candidate.objective, text }
                : null;
        case 'clear':
        case 'pause':
        case 'resume':
        case 'show':
        case 'edit':
            return { action: candidate.action, text };
        default:
            return null;
    }
}

/** The status a `/goal` action should send with `thread/goal/set`. */
export function codexGoalSetStatus(command: CodexGoalCommand): 'active' | 'paused' | undefined {
    if (command.action === 'pause') return 'paused';
    if (command.action === 'resume' || command.action === 'set') return 'active';
    return undefined;
}

/** Whether a new objective must replace a finished goal rather than edit it in place. */
export function shouldClearGoalBeforeSet(command: CodexGoalCommand, current: CodexGoalView | null): boolean {
    return command.action === 'set' && current?.status === 'complete';
}

/** Validate the goal shape the app-server sends, on either a response or a notification. */
export function readCodexGoal(value: unknown): CodexGoalView | null {
    if (!value || typeof value !== 'object') return null;
    const goal = value as {
        objective?: unknown;
        status?: unknown;
        tokenBudget?: unknown;
        tokensUsed?: unknown;
    };
    if (typeof goal.objective !== 'string' || !isCodexGoalStatus(goal.status)) return null;
    return {
        objective: goal.objective,
        status: goal.status,
        tokenBudget: typeof goal.tokenBudget === 'number' ? goal.tokenBudget : null,
        tokensUsed: typeof goal.tokensUsed === 'number' ? goal.tokensUsed : 0,
    };
}

/**
 * What the App draws, from what the app-server says.
 *
 * The App has three states (pending/met) because it is also fed by Claude's goal-status
 * attachments. Codex's finer statuses collapse into those: a paused goal is still armed, and a
 * blocked or budget-limited goal is one that did not get there.
 */
export function codexGoalToActiveGoal(goal: CodexGoalView): ActiveGoal {
    const status: ActiveGoal['status'] = goal.status === 'complete'
        ? 'met'
        : goal.status === 'blocked' || goal.status === 'usageLimited' || goal.status === 'budgetLimited'
            ? 'failed'
            : 'pending';
    return {
        condition: goal.objective,
        status,
        ...(status === 'failed' ? { reason: goal.status } : {}),
        updatedAt: Date.now(),
    };
}
