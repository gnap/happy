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
