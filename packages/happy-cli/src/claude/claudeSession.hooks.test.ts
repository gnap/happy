import { afterEach, describe, expect, it, vi } from 'vitest';

const captured = vi.hoisted(() => ({ options: null as any }));

vi.mock('@/claude/sdk', () => ({
    query: vi.fn((args: { options: unknown }) => {
        captured.options = args.options;
        return {
            [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }),
            interrupt: async () => {},
            close: () => {},
        };
    }),
    AbortError: class extends Error {},
}));

vi.mock('@/lib', () => ({
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

import { ClaudeSession, type ClaudeSessionOpts } from './claudeSession';

function opts(overrides: Partial<ClaudeSessionOpts> = {}): ClaudeSessionOpts {
    let sent = false;
    return {
        sessionId: null,
        path: '/tmp',
        allowedTools: [],
        claudeEnvVarsGeneration: 0,
        getClaudeEnvVarsGeneration: () => 0,
        canCallTool: async () => ({ behavior: 'allow', updatedInput: {} }),
        hookSettingsPath: '/tmp/hooks.json',
        hookServerPort: 1,
        nextMessage: async () => {
            if (sent) return null;
            sent = true;
            return {
                message: 'hello',
                mode: {
                    permissionMode: 'default',
                    model: null,
                    fallbackModel: null,
                    effort: 'medium',
                    customSystemPrompt: undefined,
                    appendSystemPrompt: 'memory preamble',
                    allowedTools: undefined,
                    disallowedTools: undefined,
                    sandboxIsolation: 'off',
                },
            };
        },
        onReady: () => {},
        isAborted: () => false,
        onSessionFound: () => {},
        onMessage: () => {},
        ...overrides,
    } as ClaudeSessionOpts;
}

describe('ClaudeSession SDK hooks', () => {
    afterEach(() => {
        captured.options = null;
    });

    it('omits undefined hook entries so SDK initialize still sends systemPrompt', async () => {
        const o = opts();
        const session = new ClaudeSession(o);
        void session.runTurn(o);
        await vi.waitFor(() => expect(captured.options).toBeTruthy());

        const hooks = captured.options.hooks;
        expect(Object.values(hooks).every((entry) => entry !== undefined)).toBe(true);
        expect(hooks).not.toHaveProperty('SessionStart');
        expect(hooks.Stop).toHaveLength(1);
        expect(hooks.SessionEnd).toHaveLength(1);
        expect(captured.options.systemPrompt).toContain('memory preamble');

        session.end();
    });

    it('keeps the inline SessionStart hook when the sandbox is enabled', async () => {
        const o = opts({ sandboxConfig: { enabled: true } as any });
        const session = new ClaudeSession(o);
        void session.runTurn(o);
        await vi.waitFor(() => expect(captured.options).toBeTruthy());

        expect(captured.options.hooks.SessionStart).toHaveLength(1);
        session.end();
    });
});
