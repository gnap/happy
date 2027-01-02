import { describe, expect, it, vi } from 'vitest';
import { Session } from './session';

function sessionWithMetadata(initial: Record<string, unknown>) {
    let metadata = { ...initial };
    const client = {
        getMetadata: () => metadata,
        updateMetadata: vi.fn(async (handler: (current: typeof metadata) => typeof metadata) => {
            metadata = handler(metadata);
        }),
    };
    const session = new Session({
        api: {} as never,
        client: client as never,
        path: '/tmp',
        logPath: '/tmp/log',
        sessionId: null,
        mcpServers: {},
        messageQueue: {} as never,
        onModeChange: () => {},
        hookSettingsPath: '/tmp/hooks.json',
        hookServerPort: 0,
    });
    return { session, client, metadata: () => metadata };
}

describe('Session.onTurnResultModel', () => {
    it('moves sessionModel to the model the result was accounted under', () => {
        const { session, metadata } = sessionWithMetadata({ sessionModel: 'deepseek-flash[1m]' });
        session.onTurnResultModel('claude-opus-5-5');
        expect(metadata().sessionModel).toBe('claude-opus-5-5');
    });

    it('does not write when the result already matches or is absent', () => {
        const { session, client } = sessionWithMetadata({ sessionModel: 'claude-opus-5-5' });
        session.onTurnResultModel('claude-opus-5-5');
        session.onTurnResultModel(undefined);
        session.onTurnResultModel('  ');
        expect(client.updateMetadata).not.toHaveBeenCalled();
    });

    it('leaves the safeguard fallback record alone', () => {
        const fallback = { originalModel: 'claude-opus-5-5', fallbackModel: 'claude-sonnet-5-5', at: 1 };
        const { session, metadata } = sessionWithMetadata({ sessionModel: 'claude-opus-5-5', modelFallback: fallback });
        session.onTurnResultModel('claude-sonnet-5-5');
        expect(metadata()).toMatchObject({ sessionModel: 'claude-sonnet-5-5', modelFallback: fallback });
    });
});
