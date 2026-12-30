/** Happy Harness session goal state and `/goal` slash command parsing. */

export type HappyHarnessGoalStatus = 'pending' | 'met' | 'failed';

export type HappyHarnessGoal = {
    condition: string;
    status: HappyHarnessGoalStatus;
    reason?: string;
    iterations?: number;
    createdAt: number;
    updatedAt: number;
};

export type HappyHarnessGoalCommand =
    | { action: 'set'; objective: string; text: string }
    | { action: 'clear' | 'show' | 'met'; text: string }
    | { action: 'fail'; reason?: string; text: string };

export type HappyHarnessActiveGoal = {
    condition: string;
    status: HappyHarnessGoalStatus;
    reason?: string;
    iterations?: number;
    updatedAt: number;
};

/**
 * Parse one `/goal` user message. `/goal <objective>` arms a goal; `/goal` or `/goal show`
 * reports it; `/goal clear`, `/goal done` and `/goal fail [reason]` resolve it. Any other text
 * after `/goal ` is the objective, including multiple words. Null means it is not a goal command.
 */
export function parseHappyGoalCommand(text: string): HappyHarnessGoalCommand | null {
    const trimmed = text.trim();
    if (trimmed !== '/goal' && !trimmed.startsWith('/goal ')) return null;
    const rest = trimmed.slice('/goal'.length).trim();
    if (rest.length === 0 || rest === 'show' || rest === 'status') {
        return { action: 'show', text: trimmed };
    }
    if (rest === 'clear') return { action: 'clear', text: trimmed };
    if (rest === 'done' || rest === 'met' || rest === 'complete') return { action: 'met', text: trimmed };
    if (rest === 'fail' || rest.startsWith('fail ')) {
        const reason = rest.slice('fail'.length).trim();
        return { action: 'fail', ...(reason.length > 0 ? { reason } : {}), text: trimmed };
    }
    return { action: 'set', objective: rest, text: trimmed };
}

export function goalToActiveGoal(goal: HappyHarnessGoal): HappyHarnessActiveGoal {
    return {
        condition: goal.condition,
        status: goal.status,
        ...(goal.reason !== undefined ? { reason: goal.reason } : {}),
        ...(goal.iterations !== undefined ? { iterations: goal.iterations } : {}),
        updatedAt: goal.updatedAt,
    };
}

export function goalPromptFor(goal: HappyHarnessGoal | null): string | undefined {
    if (!goal || goal.status !== 'pending') return undefined;
    return [
        '# Goal',
        `Active goal (pending): ${goal.condition}`,
        'Keep working toward this goal. When it is satisfied, call complete_goal with status "met"; if it cannot be completed, call complete_goal with status "failed" and a reason.',
    ].join('\n');
}
