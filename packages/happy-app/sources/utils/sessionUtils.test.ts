import { describe, expect, it, vi } from 'vitest';
import type { Session } from '@/sync/storageTypes';
import { resolveSessionState } from './sessionDisplayState';
vi.mock('@/sync/storage', () => ({
    useResolvedPermissionIds: () => new Set<string>(),
    useSessionOnline: () => true,
    useSessionRuntimeEntry: () => undefined,
}));
vi.mock('@/text', () => ({
    t: (key: string) => key,
}));

import { getSessionName, getSessionSubtitle } from './sessionUtils';
import { t } from '@/text';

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
        })).toBe('working');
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
        })).toBe('idle');
    });

    it('counts background sub-agents, scheduled wakeups and scheduled triggers as background, not working', () => {
        const now = Date.now();
        const cases: Array<Partial<Session>['agentState']> = [
            {
                subagents: [{
                    id: 'sub-1',
                    description: 'Review the parser',
                    status: 'running',
                    startedAt: now,
                    updatedAt: now,
                }],
            },
            {
                subagents: [{
                    id: 'sub-2',
                    description: 'Paused child',
                    status: 'paused',
                    startedAt: now,
                    updatedAt: now,
                }],
            },
            {
                backgroundTasks: [{
                    id: 'scheduled-wakeup',
                    type: 'wakeup',
                    status: 'scheduled',
                    description: 'Check the build later',
                    startedAt: now,
                    deadlineAt: now + 60_000,
                }],
            },
            {
                crons: {
                    nightly: { schedule: '0 2 * * *', recurring: true, nextFireAt: now + 60_000 },
                },
            },
        ];
        for (const agentState of cases) {
            expect(resolveSessionState({
                session: session({ agentState: agentState as Session['agentState'] }),
                isOnline: true,
                hasPermissions: false,
                runtimeDisplay: undefined,
            })).toBe('background');
        }

        const finished = session({
            thinkingAt: now - 60_000,
            agentState: {
                backgroundTasks: [{ ...backgroundTask, status: 'completed' }],
                subagents: [{
                    id: 'sub-done',
                    description: 'Done',
                    status: 'completed',
                    startedAt: now - 60_000,
                    updatedAt: now - 30_000,
                }],
            } as Session['agentState'],
        });
        expect(resolveSessionState({
            session: finished,
            isOnline: true,
            hasPermissions: false,
            runtimeDisplay: undefined,
        })).toBe('idle');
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

describe('session metadata without a path', () => {
    it('names and subtitles a daemon roster row without crashing', () => {
        const sparse = session({
            metadata: { host: '', machineId: 'machine-1' } as Session['metadata'],
        });
        expect(getSessionName(sparse)).toBe(t('status.unknown'));
        expect(getSessionSubtitle(sparse)).toBe(t('status.unknown'));
    });

    it('still prefers a summary or branch when present', () => {
        const summary = session({
            metadata: { summary: { text: 'Named elsewhere' } } as Session['metadata'],
        });
        const branch = session({
            metadata: { branchName: 'feat/x' } as Session['metadata'],
        });
        expect(getSessionName(summary)).toBe('Named elsewhere');
        expect(getSessionSubtitle(branch)).toBe('⎇ feat/x');
    });
});
