import { describe, expect, it } from 'vitest';
import {
    failureActionForMessage,
    getFailureResolution,
    isFailureMessageText,
    newChatParams,
    setFailureResolution,
} from './failureActions';

describe('legacy failure actions', () => {
    it('classifies service Error messages and picks New chat only for context overflow', () => {
        expect(isFailureMessageText('Error: test runner crashed')).toBe(true);
        expect(isFailureMessageText('Service: restarting')).toBe(false);
        expect(failureActionForMessage('Error: test runner crashed')).toBe('retry');
        expect(failureActionForMessage('Error: This conversation is too long for model-x, even after a reset.')).toBe('newChat');
        expect(failureActionForMessage('Error: maximum context length exceeded')).toBe('newChat');
    });

    it('builds new-chat params with the prompt and session target', () => {
        expect(newChatParams({ prompt: 'fix the test', machineId: 'm1', path: '/tmp/a b' }))
            .toEqual({ prompt: 'fix the test', machineId: 'm1', path: '/tmp/a b' });
        expect(newChatParams({})).toEqual({});
    });

    it('remembers a failure resolution for the session/message pair', () => {
        setFailureResolution('session-a', 'failure-1', 'retried');
        expect(getFailureResolution('session-a', 'failure-1')).toBe('retried');
        expect(getFailureResolution('session-b', 'failure-1')).toBeUndefined();
    });
});
