import { describe, expect, it } from 'vitest';
import type { AgentWireRun } from '@slopus/happy-wire';
import { dedupeAgentWireRuns } from './runDedupe';

function user(id: string, runId: string) {
    return { id, role: 'user', createdAt: 1, metadata: {}, content: [{ type: 'text', text: id }], runId } as any;
}

describe('dedupeAgentWireRuns', () => {
    it('drops standalone copies of user messages a turn already owns', () => {
        const runs: AgentWireRun[] = [
            { id: 'turn:t1', status: 'completed', messages: [user('u1', 'turn:t1'), user('u2', 'turn:t1')] },
            { id: 'standalone:pending', status: 'completed', kind: 'standalone', messages: [user('u1', 'standalone:pending'), user('u2', 'standalone:pending')] },
        ];
        expect(dedupeAgentWireRuns(runs).map((run) => run.id)).toEqual(['turn:t1']);
    });

    it('keeps a genuinely unstarted message once', () => {
        const runs: AgentWireRun[] = [
            { id: 'turn:t1', status: 'completed', messages: [user('u1', 'turn:t1')] },
            { id: 'standalone:pending', status: 'completed', kind: 'standalone', messages: [user('u1', 'standalone:pending'), user('u2', 'standalone:pending')] },
        ];
        const deduped = dedupeAgentWireRuns(runs);
        expect(deduped).toHaveLength(2);
        expect(deduped[1]?.messages?.map((message) => message.id)).toEqual(['u2']);
    });

    it('dedupes within one run and keeps non-user messages intact', () => {
        const agent = { id: 'a1', role: 'agent', createdAt: 2, metadata: {}, content: [{ type: 'text', text: 'ok' }], runId: 'turn:t1' } as any;
        const runs: AgentWireRun[] = [
            { id: 'turn:t1', status: 'completed', messages: [user('u1', 'turn:t1'), user('u1', 'turn:t1'), agent] },
        ];
        expect(dedupeAgentWireRuns(runs)[0]?.messages?.map((message) => message.id)).toEqual(['u1', 'a1']);
    });

    it('drops the stale live copy of a service notice once the projected copy exists', () => {
        const text = 'Provider context was reset. Durable conversation history was handed off to the new provider.';
        const service = (id: string, runId: string, createdAt = 1798815162174) => ({
            id, role: 'service', createdAt, metadata: {}, content: [{ type: 'text', text }], runId,
        } as any);
        const runs: AgentWireRun[] = [
            { id: 'turn:t1', status: 'completed', messages: [user('u1', 'turn:t1')] },
            {
                id: 'standalone:cmyd43qb8jj4a012a4jpbiooo',
                kind: 'standalone',
                status: 'completed',
                startedAt: 1798815162174,
                endedAt: 1798815162174,
                messages: [service('cmyd43qb8jj4a012a4jpbiooo', 'standalone:cmyd43qb8jj4a012a4jpbiooo')],
            },
            { id: 'turn:t2', status: 'completed', messages: [user('u2', 'turn:t2')] },
            {
                id: 'standalone:a5emwlv57a7zzul6pi4s3vk9',
                status: 'running',
                startedAt: 1798815162174,
                messages: [service('a5emwlv57a7zzul6pi4s3vk9', 'standalone:a5emwlv57a7zzul6pi4s3vk9')],
            },
        ];
        const deduped = dedupeAgentWireRuns(runs);
        expect(deduped.map((run) => run.id)).toEqual([
            'turn:t1',
            'standalone:cmyd43qb8jj4a012a4jpbiooo',
            'turn:t2',
        ]);
    });

    it('keeps distinct service notices and completes a lone standalone notice run', () => {
        const notice = (id: string, text: string, createdAt: number) => ({
            id, role: 'service', createdAt, metadata: {}, content: [{ type: 'text', text }], runId: `standalone:${id}`,
        } as any);
        const runs: AgentWireRun[] = [
            {
                id: 'standalone:n1',
                status: 'running',
                startedAt: 10,
                messages: [notice('n1', 'Goal cleared.', 10)],
            },
            {
                id: 'standalone:n2',
                status: 'completed',
                kind: 'standalone',
                startedAt: 20,
                endedAt: 20,
                messages: [notice('n2', 'Goal cleared.', 20)],
            },
        ];
        const deduped = dedupeAgentWireRuns(runs);
        expect(deduped).toHaveLength(2);
        expect(deduped[0]).toMatchObject({ kind: 'standalone', status: 'completed', endedAt: 10 });
        expect(deduped[1]).toMatchObject({ id: 'standalone:n2', status: 'completed' });
    });
});
