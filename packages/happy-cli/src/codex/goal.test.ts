import { describe, expect, it } from 'vitest';
import {
    codexGoalSetStatus,
    codexGoalToActiveGoal,
    parseCodexGoalCommand,
    readCodexGoal,
    readCodexGoalTurnMeta,
    shouldClearGoalBeforeSet,
} from './goal';

describe('parseCodexGoalCommand', () => {
    it('reads the objective and the TUI actions', () => {
        expect(parseCodexGoalCommand('/goal keep the build green')).toEqual({
            action: 'set',
            objective: 'keep the build green',
            text: '/goal keep the build green',
        });
        expect(parseCodexGoalCommand('/goal')?.action).toBe('show');
        expect(parseCodexGoalCommand('/goal clear')?.action).toBe('clear');
        expect(parseCodexGoalCommand('/goal pause')?.action).toBe('pause');
        expect(parseCodexGoalCommand('/goal resume')?.action).toBe('resume');
        expect(parseCodexGoalCommand('/goal edit')?.action).toBe('edit');
    });

    it('does not claim unrelated text', () => {
        expect(parseCodexGoalCommand('please /goal this')).toBeNull();
        expect(parseCodexGoalCommand('/goalkeeper')).toBeNull();
        expect(parseCodexGoalCommand('/compact')).toBeNull();
    });
});

describe('goal metadata', () => {
    it('round-trips through the queue meta', () => {
        const command = parseCodexGoalCommand('/goal ship it');
        expect(command && readCodexGoalTurnMeta({ codexGoal: command })).toEqual(command);
        expect(readCodexGoalTurnMeta({})).toBeNull();
        expect(readCodexGoalTurnMeta({ codexGoal: { action: 'set', text: '/goal' } })).toBeNull();
    });
});

describe('codexGoalToActiveGoal', () => {
    it('collapses the app-server statuses into the App badge', () => {
        const base = { objective: 'ship it', tokenBudget: null, tokensUsed: 3 };
        expect(codexGoalToActiveGoal({ ...base, status: 'active' }).status).toBe('pending');
        expect(codexGoalToActiveGoal({ ...base, status: 'paused' }).status).toBe('pending');
        expect(codexGoalToActiveGoal({ ...base, status: 'complete' }).status).toBe('met');
        expect(codexGoalToActiveGoal({ ...base, status: 'blocked' })).toMatchObject({
            status: 'failed',
            reason: 'blocked',
        });
        expect(codexGoalToActiveGoal({ ...base, status: 'budgetLimited' }).status).toBe('failed');
    });

    it('ignores a malformed notification', () => {
        expect(readCodexGoal(null)).toBeNull();
        expect(readCodexGoal({ objective: 'x', status: 'something-new' })).toBeNull();
        expect(readCodexGoal({ objective: 'x', status: 'active' })).toMatchObject({
            objective: 'x',
            status: 'active',
            tokensUsed: 0,
        });
    });
});


describe('goal set transition', () => {
    const complete = { objective: 'old', status: 'complete' as const, tokenBudget: null, tokensUsed: 1 };
    it('activates a newly set goal and replaces a finished one', () => {
        const command = parseCodexGoalCommand('/goal new objective')!;
        expect(codexGoalSetStatus(command)).toBe('active');
        expect(shouldClearGoalBeforeSet(command, complete)).toBe(true);
        expect(shouldClearGoalBeforeSet(command, { ...complete, status: 'active' })).toBe(false);
        expect(shouldClearGoalBeforeSet(parseCodexGoalCommand('/goal resume')!, complete)).toBe(false);
    });
    it('pauses and resumes explicitly', () => {
        expect(codexGoalSetStatus(parseCodexGoalCommand('/goal pause')!)).toBe('paused');
        expect(codexGoalSetStatus(parseCodexGoalCommand('/goal resume')!)).toBe('active');
    });
});
