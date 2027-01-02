import { describe, expect, it } from 'vitest';
import { goalPromptFor, goalToActiveGoal, parseHappyGoalCommand } from './goals';

describe('Happy Harness goals', () => {
    it('parses set/show/clear/done/fail goal commands', () => {
        expect(parseHappyGoalCommand('/goal keep the build green')).toEqual({
            action: 'set',
            objective: 'keep the build green',
            text: '/goal keep the build green',
        });
        expect(parseHappyGoalCommand('/goal')).toEqual({ action: 'show', text: '/goal' });
        expect(parseHappyGoalCommand('/goal show')).toEqual({ action: 'show', text: '/goal show' });
        expect(parseHappyGoalCommand('/goal status')).toEqual({ action: 'show', text: '/goal status' });
        expect(parseHappyGoalCommand('/goal clear')).toEqual({ action: 'clear', text: '/goal clear' });
        expect(parseHappyGoalCommand('/goal done')).toEqual({ action: 'met', text: '/goal done' });
        expect(parseHappyGoalCommand('/goal complete')).toEqual({ action: 'met', text: '/goal complete' });
        expect(parseHappyGoalCommand('/goal fail tests still fail')).toEqual({
            action: 'fail',
            reason: 'tests still fail',
            text: '/goal fail tests still fail',
        });
        expect(parseHappyGoalCommand('/goal fail')).toEqual({ action: 'fail', text: '/goal fail' });
        expect(parseHappyGoalCommand('/goalkeeper')).toBeNull();
        expect(parseHappyGoalCommand('please /goal this')).toBeNull();
    });

    it('builds the active goal mirror and a prompt only while pending', () => {
        const goal = {
            condition: 'ship it',
            status: 'pending' as const,
            iterations: 2,
            createdAt: 10,
            updatedAt: 20,
        };
        expect(goalToActiveGoal(goal)).toEqual({
            condition: 'ship it',
            status: 'pending',
            iterations: 2,
            updatedAt: 20,
        });
        expect(goalPromptFor(goal)).toContain('Active goal (pending): ship it');
        expect(goalPromptFor({ ...goal, status: 'met', updatedAt: 30 })).toBeUndefined();
    });
});
