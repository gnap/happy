import { describe, expect, it } from 'vitest';
import type { ApiSessionClient } from '@/api/apiSession';
import type { AgentState } from '@/api/types';
import { CodexPermissionHandler } from './permissionHandler';

function makeSession() {
    let state: AgentState = { requests: {}, completedRequests: {} };
    const envelopes: Array<{ role?: string; ev?: Record<string, unknown> }> = [];
    const session = {
        rpcHandlerManager: { registerHandler: () => {} },
        updateAgentState: (update: (current: AgentState) => AgentState) => {
            state = update(state);
        },
        sendSessionProtocolMessage: (envelope: { role?: string; ev?: Record<string, unknown> }) => {
            envelopes.push(envelope);
        },
    } as unknown as ApiSessionClient;
    return { session, envelopes, state: () => state };
}

describe('CodexPermissionHandler.approvePending', () => {
    it('releases a blocked request and records the approval', async () => {
        const { session, envelopes, state } = makeSession();
        const handler = new CodexPermissionHandler(session);

        const decision = handler.handleToolCall('call-1', 'McpTool', { x: 1 });
        expect(state().requests?.['call-1']).toMatchObject({ tool: 'McpTool' });

        const settled = handler.approvePending();

        expect(settled).toEqual(['call-1']);
        await expect(decision).resolves.toEqual({ decision: 'approved' });

        expect(state().requests).toEqual({});
        expect(state().completedRequests?.['call-1']).toMatchObject({
            tool: 'McpTool',
            status: 'approved',
            decision: 'approved',
            reason: 'Auto-approved by permission mode change',
        });

        const result = envelopes.find((envelope) => envelope.ev?.t === 'permission-result');
        expect(result).toMatchObject({
            role: 'agent',
            ev: { t: 'permission-result', call: 'call-1', status: 'approved', decision: 'approved' },
        });
    });

    it('does nothing when no request is waiting', () => {
        const { session } = makeSession();
        const handler = new CodexPermissionHandler(session);
        expect(handler.approvePending()).toEqual([]);
    });
});
