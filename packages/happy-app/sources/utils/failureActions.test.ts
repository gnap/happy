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
    failureResolutionFromMetadata,
    failureSwitchTargetForSession,
    switchAndContinue,
    getFailureResolution,
    isFailureMessageText,
    newChatParams,
    resetFailureResolutionCacheForTests,
    retryFailedTurn,
    setFailureResolution,
    shareFailureResolution,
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

    it('offers Switch only when the composer model differs from the failed model', () => {
        const failure = {
            kind: 'usage_limit',
            retryable: true,
            providerId: 'happy',
            modelId: 'anthropic/sonnet-5',
        };
        expect(failureActionForMessage('Error: usage limit', failure, { label: 'Opus', modelId: 'sonnet-5' }))
            .toBe('retry');
        expect(failureActionForMessage('Error: usage limit', failure, { label: 'Opus', modelId: 'opus-5' }))
            .toBe('switch');
        expect(failureActionForMessage('Error: usage limit', failure, { label: 'Opus', providerId: 'codex', modelId: 'sonnet-5' }))
            .toBe('switch');
        expect(failureActionForMessage('Error: usage limit', failure, { label: 'Opus', changed: true }))
            .toBe('switch');
        // Unknown identities cannot prove a switch, and a non-retryable failure never offers one.
        expect(failureActionForMessage('Error: usage limit', failure, { label: 'Opus' })).toBe('retry');
        expect(failureActionForMessage('Error: usage limit', undefined, { label: 'Opus', changed: true })).toBe('retry');
        expect(failureActionForMessage('Error: usage limit', { ...failure, retryable: false }, { label: 'Opus', changed: true }))
            .toBe('retry');
        // Context overflow keeps New chat as its single action.
        expect(failureActionForMessage(
            'Error: context too long',
            { kind: 'context_too_long', retryable: false, providerId: 'happy', modelId: 'sonnet-5' },
            { label: 'Opus', changed: true },
        )).toBe('newChat');
    });

    it('derives the switch target from the composer model and last reported model', () => {
        const metadata = {
            currentModelCode: 'sonnet',
            sessionModel: 'sonnet-5',
            currentModelProviderId: 'happy',
        } as any;
        expect(failureSwitchTargetForSession({ metadata }, null)).toBeNull();
        expect(failureSwitchTargetForSession({ metadata }, { key: 'sonnet', name: 'Sonnet' })).toEqual({
            label: 'Sonnet',
            code: 'sonnet',
            providerId: 'happy',
            modelId: 'sonnet-5',
        });
        expect(failureSwitchTargetForSession({ metadata }, { key: 'opus', name: 'Opus' })).toEqual({
            label: 'Opus',
            code: 'opus',
            providerId: 'happy',
            changed: true,
        });
    });

    it('maps shared metadata resolutions back to card resolutions', () => {
        expect(failureResolutionFromMetadata(undefined)).toBeUndefined();
        expect(failureResolutionFromMetadata({ action: 'retried', at: 1 })).toBe('retried');
        expect(failureResolutionFromMetadata({ action: 'handled', at: 1 })).toBe('handled');
        expect(failureResolutionFromMetadata({ action: 'switched', model: 'Astra', at: 1 }))
            .toEqual({ switchedTo: 'Astra' });
        expect(failureResolutionFromMetadata({ action: 'switched', at: 1 })).toBe('handled');
    });

    it('shares a failure resolution over session RPC and treats transport failure as best-effort', async () => {
        const calls: Array<[string, string, unknown]> = [];
        expect(await shareFailureResolution(
            async (sessionId, method, params) => {
                calls.push([sessionId, method, params]);
                return { success: true };
            },
            'session-a',
            { messageId: 'failure-1', action: 'handled' },
        )).toBe(true);
        expect(calls).toEqual([['session-a', 'failureResolution', {
            messageId: 'failure-1',
            action: 'handled',
        }]]);
        expect(await shareFailureResolution(
            async () => { throw new Error('offline'); },
            'session-a',
            { messageId: 'failure-2', action: 'switched', model: 'Astra' },
        )).toBe(false);
    });

    it('uses the session retry RPC and falls back when it is unavailable', async () => {
        const calls: Array<[string, string, unknown]> = [];
        expect(await retryFailedTurn(
            async (sessionId, method, params) => {
                calls.push([sessionId, method, params]);
                return { success: true };
            },
            'session-a',
            'failure-1',
        )).toBe(true);
        expect(calls).toEqual([['session-a', 'retryFailedTurn', {
            messageId: 'failure-1',
            action: 'retried',
        }]]);
        expect(await retryFailedTurn(
            async () => { throw new Error('Method not found'); },
            'session-a',
            'failure-2',
        )).toBe(false);
    });

    it('uses the session switch RPC with the target model and falls back when unavailable', async () => {
        const calls: Array<[string, string, unknown]> = [];
        expect(await switchAndContinue(
            async (sessionId, method, params) => {
                calls.push([sessionId, method, params]);
                return { success: true };
            },
            'session-a',
            'failure-1',
            { label: 'Opus', code: 'opus' },
        )).toBe(true);
        expect(calls).toEqual([['session-a', 'switchAndContinue', {
            messageId: 'failure-1',
            action: 'switched',
            model: 'Opus',
            modelCode: 'opus',
        }]]);
        expect(await switchAndContinue(
            async () => { throw new Error('Method not found'); },
            'session-a',
            'failure-2',
            { label: 'Astra' },
        )).toBe(false);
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
        setFailureResolution('session-a', 'failure-2', { switchedTo: 'Opus' });
        resetFailureResolutionCacheForTests();
        expect(getFailureResolution('session-a', 'failure-1')).toBe('retried');
        expect(getFailureResolution('session-a', 'failure-2')).toEqual({ switchedTo: 'Opus' });
    });

    it('ignores malformed persisted resolutions instead of guessing', () => {
        store.set('failure-resolutions-v1', JSON.stringify({
            'session-a:failure-1': 'switched',
            'session-a:failure-2': 'handled',
            'session-a:failure-3': { switchedTo: '' },
            'session-a:failure-4': { switchedTo: 'Opus' },
        }));
        resetFailureResolutionCacheForTests();
        expect(getFailureResolution('session-a', 'failure-1')).toBeUndefined();
        expect(getFailureResolution('session-a', 'failure-2')).toBe('handled');
        expect(getFailureResolution('session-a', 'failure-3')).toBeUndefined();
        expect(getFailureResolution('session-a', 'failure-4')).toEqual({ switchedTo: 'Opus' });
    });
});
