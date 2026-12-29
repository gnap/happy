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
});
