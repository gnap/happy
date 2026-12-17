import { describe, expect, it } from 'vitest';
import type { Session } from '@/sync/storageTypes';
import { resolveSessionState } from './sessionDisplayState';

function session(overrides: Partial<Session> = {}): Session {
    const now = Date.now();
    return {
        id: 'session-1',
        seq: 1,
        createdAt: now - 60_000,
        updatedAt: now,
        active: true,
        activeAt: now,
        metadata: null,
        metadataVersion: 0,
        agentState: null,
        agentStateVersion: 0,
        thinking: false,
        thinkingAt: 0,
        presence: 'online',
        ...overrides,
    };
}

const backgroundTask = {
    id: 'task-1',
    type: 'monitor',
    status: 'running',
    description: 'Watch the board',
    startedAt: Date.now() - 1_000,
};

describe('resolveSessionState', () => {
    it('keeps a foreground turn working while background tasks are also running', () => {
        const foreground = session({
            thinking: true,
            thinkingAt: Date.now(),
            agentState: { backgroundTasks: [backgroundTask] } as Session['agentState'],
        });
        expect(resolveSessionState({
            session: foreground,
            isOnline: true,
            hasPermissions: false,
            runtimeDisplay: undefined,
        })).toBe('thinking');
    });

    it('reports background only when no foreground turn is open', () => {
        const backgroundOnly = session({
            agentState: { backgroundTasks: [backgroundTask] } as Session['agentState'],
        });
        expect(resolveSessionState({
            session: backgroundOnly,
            isOnline: true,
            hasPermissions: false,
            runtimeDisplay: undefined,
        })).toBe('background');
        expect(resolveSessionState({
            session: session(),
            isOnline: true,
            hasPermissions: false,
            runtimeDisplay: undefined,
        })).toBe('waiting');
    });

    it('lets a permission request and a restart draw ahead of a running turn', () => {
        const running = session({ thinking: true, thinkingAt: Date.now() });
        expect(resolveSessionState({
            session: running,
            isOnline: true,
            hasPermissions: true,
            runtimeDisplay: undefined,
        })).toBe('permission_required');
        expect(resolveSessionState({
            session: { ...running, restartingAt: Date.now() },
            isOnline: false,
            hasPermissions: false,
            runtimeDisplay: undefined,
        })).toBe('restarting');
    });
});
