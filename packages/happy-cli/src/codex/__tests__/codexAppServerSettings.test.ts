import { describe, expect, it } from 'vitest';
import { CodexAppServerClient } from '../codexAppServerClient';
import type { EventMsg } from '../codexAppServerTypes';

/**
 * `thread/tokenUsage/updated` carries a context window but no model, so the header's model can
 * only come from the thread lifecycle. These pin the notification shape the client reads.
 */
function dispatch(client: CodexAppServerClient, method: string, params: unknown): EventMsg[] {
    const events: EventMsg[] = [];
    client.setEventHandler((event) => events.push(event));
    (client as unknown as { handleRawNotification(method: string, params: unknown): boolean })
        .handleRawNotification(method, params);
    return events;
}

describe('thread/settings/updated', () => {
    it('reports the configured model from the current schema shape', () => {
        const events = dispatch(new CodexAppServerClient(), 'thread/settings/updated', {
            threadId: 'thread-1',
            threadSettings: { model: 'gpt-6.2-sol', modelProvider: 'openai' },
        });

        expect(events).toEqual([{
            type: 'thread_settings_updated',
            threadId: 'thread-1',
            model: 'gpt-6.2-sol',
            modelProvider: 'openai',
        }]);
    });

    it('accepts the snake_case spelling used by older app-server builds', () => {
        const events = dispatch(new CodexAppServerClient(), 'thread/settings/updated', {
            thread_id: 'thread-2',
            settings: { model: 'gpt-6.1-terra' },
        });

        expect(events).toEqual([{
            type: 'thread_settings_updated',
            threadId: 'thread-2',
            model: 'gpt-6.1-terra',
        }]);
    });

    it('does not invent a model when the notification has none', () => {
        const events = dispatch(new CodexAppServerClient(), 'thread/settings/updated', {
            threadId: 'thread-3',
            threadSettings: { approvalPolicy: 'never' },
        });

        expect(events).toEqual([{ type: 'thread_settings_updated', threadId: 'thread-3' }]);
    });
});

describe('Codex thread developer instructions', () => {
    it('keeps memory instructions across resume and reconnect', async () => {
        const client = new CodexAppServerClient();
        const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
        const internals = client as unknown as {
            request: (method: string, params?: unknown) => Promise<unknown>;
            disconnectInternal: (options?: { preserveThreadState?: boolean }) => Promise<void>;
            connect: () => Promise<void>;
        };
        internals.request = async (method, params) => {
            calls.push({ method, params: (params ?? {}) as Record<string, unknown> });
            if (method === 'thread/start' || method === 'thread/resume' || method === 'thread/fork') {
                return { thread: { id: 'thread-1' }, model: 'gpt-test' };
            }
            return {};
        };
        internals.disconnectInternal = async () => {};
        internals.connect = async () => {};

        await client.startThread({
            model: 'gpt-test',
            cwd: '/workspace',
            developerInstructions: 'Happy memory preamble',
        });
        expect(calls.at(-1)).toMatchObject({
            method: 'thread/start',
            params: { developerInstructions: 'Happy memory preamble' },
        });

        await client.resumeThread({ threadId: 'thread-1' });
        expect(calls.at(-1)).toMatchObject({
            method: 'thread/resume',
            params: { developerInstructions: 'Happy memory preamble' },
        });

        await client.reconnectAndResumeThread();
        expect(calls.at(-1)).toMatchObject({
            method: 'thread/resume',
            params: { developerInstructions: 'Happy memory preamble' },
        });
    });
});
