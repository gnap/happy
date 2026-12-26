import { beforeEach, describe, expect, it, vi } from 'vitest';

const { store } = vi.hoisted(() => ({ store: new Map<string, string>() }));

vi.mock('react-native-mmkv', () => ({
    MMKV: class {
        getString(key: string) {
            return store.get(key);
        }
        set(key: string, value: string) {
            store.set(key, value);
        }
        delete(key: string) {
            store.delete(key);
        }
        clearAll() {
            store.clear();
        }
    },
}));

import {
    failureActionForMessage,
    getFailureResolution,
    isFailureMessageText,
    newChatParams,
    resetFailureResolutionCacheForTests,
    setFailureResolution,
} from './failureActions';

beforeEach(() => {
    store.clear();
    resetFailureResolutionCacheForTests();
});

describe('legacy failure actions', () => {
    it('classifies service Error messages and picks New chat only for context overflow', () => {
        expect(isFailureMessageText('Error: test runner crashed')).toBe(true);
        expect(isFailureMessageText('Service: restarting')).toBe(false);
        expect(failureActionForMessage('Error: test runner crashed')).toBe('retry');
        expect(failureActionForMessage('Error: This conversation is too long for model-x, even after a reset.')).toBe('newChat');
        expect(failureActionForMessage('Error: maximum context length exceeded')).toBe('newChat');
        expect(failureActionForMessage('Error: provider failed', { kind: 'context_too_long', retryable: false })).toBe('newChat');
        expect(failureActionForMessage('Error: provider failed', { kind: 'context_overflow', retryable: false })).toBe('newChat');
        expect(failureActionForMessage('Error: provider failed', { kind: 'network', retryable: true })).toBe('retry');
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

    it('restores a resolution after a cold start on the same device', () => {
        setFailureResolution('session-a', 'failure-1', 'retried');
        resetFailureResolutionCacheForTests();
        expect(getFailureResolution('session-a', 'failure-1')).toBe('retried');
    });

    it('ignores malformed persisted resolutions instead of guessing', () => {
        store.set('failure-resolutions-v1', JSON.stringify({
            'session-a:failure-1': 'switched',
            'session-a:failure-2': 'handled',
        }));
        resetFailureResolutionCacheForTests();
        expect(getFailureResolution('session-a', 'failure-1')).toBeUndefined();
        expect(getFailureResolution('session-a', 'failure-2')).toBe('handled');
    });
});
