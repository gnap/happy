import { describe, expect, it } from 'vitest';
import { Message, ToolCall } from '@/sync/typesMessage';
import { dropStandInsOutsideWindow, isPermissionStandIn, visibleWindow } from './standIns';

function toolMessage(id: string, createdAt: number, overrides: Partial<ToolCall> = {}): Message {
    return {
        id,
        localId: null,
        kind: 'tool-call',
        createdAt,
        tool: {
            name: 'AskUserQuestion',
            state: 'completed',
            input: null,
            createdAt,
            startedAt: null,
            completedAt: createdAt,
            description: null,
            ...overrides,
        },
        children: [],
        meta: undefined,
    } as Message;
}

function textMessage(id: string, createdAt: number): Message {
    return { id, localId: null, kind: 'agent-text', createdAt, text: 'hi', meta: undefined } as Message;
}

describe('isPermissionStandIn', () => {
    it('recognizes a finished message that no tool call ever adopted', () => {
        expect(isPermissionStandIn(toolMessage('a', 100))).toBe(true);
    });

    it('does not treat a real tool call as a stand-in', () => {
        expect(isPermissionStandIn(toolMessage('a', 100, { startedAt: 120 }))).toBe(false);
    });

    it('does not treat a pending question as a stand-in', () => {
        expect(isPermissionStandIn(toolMessage('a', 100, { state: 'running' }))).toBe(false);
    });

    it('ignores messages that are not tool calls', () => {
        expect(isPermissionStandIn(textMessage('a', 100))).toBe(false);
    });
});

describe('dropStandInsOutsideWindow', () => {
    it('drops a finished stand-in older than the oldest real message', () => {
        const messages = [textMessage('real', 1_000), toolMessage('old', 500)];
        expect(dropStandInsOutsideWindow(messages).map(m => m.id)).toEqual(['real']);
    });

    it('keeps a finished stand-in that falls inside the loaded window', () => {
        const messages = [textMessage('real', 1_000), toolMessage('inside', 1_500)];
        expect(dropStandInsOutsideWindow(messages).map(m => m.id)).toEqual(['real', 'inside']);
    });

    it('keeps pending stand-ins however old they are — they are the question itself', () => {
        const messages = [textMessage('real', 1_000), toolMessage('pending', 500, { state: 'running' })];
        expect(dropStandInsOutsideWindow(messages).map(m => m.id)).toEqual(['real', 'pending']);
    });

    it('drops finished stand-ins when no real message has loaded yet', () => {
        // This is the empty session whose only bubble was an already-answered question: the
        // stand-in describes history that is not loaded, it is not history itself.
        const messages = [toolMessage('stand-in', 500)];
        expect(dropStandInsOutsideWindow(messages)).toEqual([]);
    });

    it('keeps a pending question when no real message has loaded yet', () => {
        const messages = [toolMessage('pending', 500, { state: 'running' })];
        expect(dropStandInsOutsideWindow(messages)).toEqual(messages);
    });
});

describe('visibleWindow', () => {
    it('builds the map from the visible messages only', () => {
        const window = visibleWindow([textMessage('real', 1_000), toolMessage('old', 500)]);
        expect(window.messages.map(m => m.id)).toEqual(['real']);
        expect(Object.keys(window.messagesMap)).toEqual(['real']);
    });

    it('keeps one copy of a message re-reduced under a second display id', () => {
        const window = visibleWindow([textMessage('copy-a', 1_000), textMessage('copy-b', 1_000)]);
        expect(window.messages.map(m => m.id)).toEqual(['copy-a']);
        expect(Object.keys(window.messagesMap)).toEqual(['copy-a']);
    });

    it('keeps identical text when it was sent at a different time', () => {
        const window = visibleWindow([textMessage('first', 1_000), textMessage('second', 2_000)]);
        expect(window.messages.map(m => m.id)).toEqual(['first', 'second']);
    });

    it('collapses channel copies that differ only in id and seq', () => {
        const daemon = { ...textMessage('daemon-copy', 1_000) } as Message;
        const server = { ...textMessage('server-copy', 1_000), seq: 42 } as Message;
        expect(visibleWindow([daemon, server]).messages.map(m => m.id)).toEqual(['daemon-copy']);
    });

    it('keeps different messages that share a timestamp', () => {
        const a = textMessage('a', 1_000);
        const b = { ...textMessage('b', 1_000), text: 'other' } as Message;
        expect(visibleWindow([a, b]).messages.map(m => m.id)).toEqual(['a', 'b']);
    });

    it('does not merge user messages that only share text and time', () => {
        const a = { ...textMessage('a', 1_000), kind: 'user-text', localId: 'local-a' } as Message;
        const b = { ...textMessage('b', 1_000), kind: 'user-text', localId: 'local-b' } as Message;
        expect(visibleWindow([a, b]).messages.map(m => m.id)).toEqual(['a', 'b']);
    });

    it('collapses a re-reduced tool call', () => {
        // A real message gives the finished stand-ins a loaded window to sit in; without one
        // they are dropped as traces of history that has not arrived.
        const a = toolMessage('a', 1_000);
        const b = toolMessage('b', 1_000);
        expect(visibleWindow([textMessage('real', 500), a, b]).messages.map(m => m.id)).toEqual(['real', 'a']);
    });
});

describe('visibleWindow tool-call copies', () => {
    it('keeps one row for a call whose start and end were stored as two copies', () => {
        const running = toolMessage('running', 100, { callId: 'call-1', state: 'running' });
        const completed = toolMessage('completed', 100, { callId: 'call-1', state: 'completed', result: 'ok' });
        const window = visibleWindow([running, completed, textMessage('after', 200)]);
        const tools = window.messages.filter((message) => message.kind === 'tool-call');
        expect(tools).toHaveLength(1);
        expect(tools[0].kind === 'tool-call' && tools[0].tool.state).toBe('completed');
    });

    it('leaves a genuinely running call alone', () => {
        const running = toolMessage('running', 100, { callId: 'call-2', state: 'running' });
        expect(visibleWindow([running]).messages).toEqual([running]);
    });
});
