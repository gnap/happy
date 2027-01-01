import { describe, expect, it } from 'vitest';

import type { LegacySessionProjectionEntry } from '@slopus/happy-wire';
import {
    buildHandoffContext,
    createConversationHistory,
    HANDOFF_MESSAGE_CHAR_LIMIT,
    publicHistoryTextFromBlocks,
} from './conversationHistory';

function entry(id: string, at: number, body: unknown, localId?: string): LegacySessionProjectionEntry {
    return { id, at, body, ...(localId ? { localId } : {}) };
}

function userEntry(id: string, at: number, text: string): LegacySessionProjectionEntry {
    return entry(id, at, { role: 'user', content: { type: 'text', text } });
}

function sessionEntry(id: string, at: number, ev: Record<string, unknown>, turn = 't1', role: 'agent' | 'user' = 'agent'): LegacySessionProjectionEntry {
    const content: Record<string, unknown> = { id, time: at, role, turn, ev };
    return entry(id, at, { role: 'session', content: { type: 'session', data: content } });
}

describe('conversationHistory', () => {
    it('reads user/agent text and tool summaries while dropping service/configuration rows', async () => {
        const entries: LegacySessionProjectionEntry[] = [
            userEntry('u1', 100, 'first prompt'),
            sessionEntry('t1', 101, { t: 'turn-start' }),
            sessionEntry('a1', 102, { t: 'text', text: 'answer one' }),
            sessionEntry('c1', 103, { t: 'tool-call-start', call: 'call-1', name: 'Read', args: { path: 'a.ts' } }),
            sessionEntry('r1', 104, { t: 'tool-call-end', call: 'call-1', result: 'file contents' }),
            sessionEntry('s1', 105, { t: 'service', text: 'Error: provider failed' }),
            sessionEntry('cfg', 106, { t: 'configuration', changes: [{ field: 'model', before: 'a', after: 'b' }] }),
            sessionEntry('a2', 107, { t: 'text', text: 'answer two' }, 't2'),
        ];
        const history = createConversationHistory(async () => entries);
        const page = await history.readPage('main');
        expect(page.messages.map((message) => message.role)).toEqual(['user', 'agent', 'agent']);
        expect(page.messages[0]?.text).toBe('first prompt');
        expect(page.messages[1]?.text).toContain('answer one');
        expect(page.messages[1]?.text).toContain('[tool Read');
        expect(page.messages[1]?.text).not.toContain('provider failed');
        expect(page.messages[1]?.text).not.toContain('configuration');
        expect(page.messages[2]?.text).toBe('answer two');
    });

    it('pages and searches the durable history', async () => {
        const entries: LegacySessionProjectionEntry[] = [];
        for (let index = 1; index <= 30; index++) {
            entries.push(userEntry(`u${index}`, index * 10, `prompt ${index} keyword-${index % 2}`));
            entries.push(sessionEntry(`a${index}`, index * 10 + 1, { t: 'text', text: `reply ${index} keyword-${index % 2}` }, `t${index}`));
        }
        const history = createConversationHistory(async () => entries);
        const first = await history.readPage('main', undefined, 5);
        expect(first.messages).toHaveLength(5);
        expect(first.nextCursor).toBe('5');
        const second = await history.readPage('main', first.nextCursor ?? undefined, 5);
        expect(second.messages[0]?.text).toBe('reply 3 keyword-1');
        const search = await history.search('main', 'keyword-1', 100);
        expect(search.total).toBe(30);
        expect(search.matches[0]?.snippet).toContain('keyword-1');
    });

    it('builds a bounded head+recent excerpt and excludes retry messages', async () => {
        const entries: LegacySessionProjectionEntry[] = [];
        for (let index = 1; index <= 20; index++) {
            entries.push(userEntry(`u${index}`, index * 10, `message-${index} ${'x'.repeat(2000)}`));
        }
        const history = createConversationHistory(async () => entries);
        const excerpt = await history.readExcerpt('main', 10_000, { excludeMessageIds: ['u20'] });
        expect(excerpt.messageCount).toBe(19);
        expect(excerpt.text).toContain('[head 1 user] message-1');
        expect(excerpt.text).not.toContain('message-20');
        expect(excerpt.text.length).toBeLessThanOrEqual(10_000);
        expect(excerpt.head).toHaveLength(4);
        expect(excerpt.recent.length).toBe(8);
        // Rendered excerpt lines are bounded per message.
        expect(excerpt.text.split('\n')[0]!.length).toBeLessThanOrEqual(HANDOFF_MESSAGE_CHAR_LIMIT + 40);
    });

    it('generates tagged handoff context within budget and points to read_agent_history', async () => {
        const entries: LegacySessionProjectionEntry[] = [];
        for (let index = 1; index <= 20; index++) {
            entries.push(userEntry(`u${index}`, index * 10, `message-${index}`));
        }
        const history = createConversationHistory(async () => entries);
        const excerpt = await history.readExcerpt('main', 10_000);
        const text = buildHandoffContext({
            kind: 'model-switch',
            from: { providerId: 'happy-profile:a', providerType: 'claude', profileId: 'a', modelId: 'claude-opus-4-6' },
            to: { providerId: 'happy-profile:c', providerType: 'codex', profileId: 'c', modelId: 'gpt-6.2-sol' },
            excerpt,
            budgetChars: 4_000,
        });
        expect(text.startsWith('<model-switch-history-context>')).toBe(true);
        expect(text.endsWith('</model-switch-history-context>')).toBe(true);
        expect(text).toContain('Previous route: provider=happy-profile:a');
        expect(text).toContain('New route: provider=happy-profile:c');
        expect(text).toContain('read_agent_history');
        expect(text.length).toBeLessThanOrEqual(4_000);
        expect(buildHandoffContext({
            kind: 'context-reset',
            from: {},
            to: {},
            excerpt,
        })).toContain('<context-reset-history-context>');
        expect(buildHandoffContext({
            kind: 'profile-reset',
            from: {},
            to: {},
            excerpt,
        })).toContain('<profile-reset-history-context>');
        expect(publicHistoryTextFromBlocks([{ type: 'text', text: 'hi' }])).toBe('hi');
    });
});
