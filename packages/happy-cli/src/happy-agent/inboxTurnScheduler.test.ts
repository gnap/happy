import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { A2AInboxState } from '@/api/types';
import { InboxTurnScheduler } from './inboxTurnScheduler';

const roots: string[] = [];

async function makeWorkspace(): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), 'happy-inbox-scheduler-'));
    roots.push(root);
    return root;
}

function unreadMessage(id: string): { id: string; text: string; createdAt: number; readAt: null; title: string } {
    return { id, text: `message ${id}`, createdAt: 1_000, readAt: null, title: `Thread ${id}` };
}

afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('InboxTurnScheduler', () => {
    it('queues one inbox turn, then settles it once the inbox is consumed', async () => {
        const workspace = await makeWorkspace();
        const inbox: A2AInboxState = { messages: [unreadMessage('m1')] };
        let pending = Promise.resolve();
        const sent: string[] = [];
        let ready = true;
        let shouldEnqueue = true;
        const scheduler = new InboxTurnScheduler({
            workspace,
            getSessionId: () => 'session-1',
            isAgentReady: () => ready,
            shouldEnqueue: () => shouldEnqueue,
            getInbox: () => inbox,
            markMessagesRead: (ids) => {
                for (const message of inbox.messages) {
                    if (ids.includes(message.id)) message.readAt = 2_000;
                }
            },
            sendInboxTurn: async (prompt) => {
                sent.push(prompt);
            },
            enqueueDelivery: (task, onError) => {
                pending = pending.then(task).catch(onError);
            },
        });
        const flush = async () => {
            await pending;
        };

        scheduler.peekInbox();
        // A second wake-up while the first is queued does not queue a second turn.
        scheduler.peekInbox();
        await flush();
        expect(sent).toHaveLength(1);
        expect(sent[0]).toContain('A2A inbox (1 unread)');
        expect(scheduler.isActive()).toBe(true);
        expect(shouldEnqueue).toBe(true);

        scheduler.markAccepted();
        inbox.messages[0].readAt = 2_000;
        scheduler.settleInboxTurn(true);
        expect(scheduler.isActive()).toBe(false);
        await flush();
        expect(sent).toHaveLength(1);
    });

    it('waits for acceptance and retries after an aborted queued delivery', async () => {
        const workspace = await makeWorkspace();
        const inbox: A2AInboxState = { messages: [unreadMessage('m1')] };
        let pending = Promise.resolve();
        const sent: string[] = [];
        const warnings: string[] = [];
        let failNext = true;
        const scheduler = new InboxTurnScheduler({
            workspace,
            getSessionId: () => 'session-1',
            isAgentReady: () => true,
            shouldEnqueue: () => true,
            getInbox: () => inbox,
            markMessagesRead: () => undefined,
            sendInboxTurn: async (prompt) => {
                if (failNext) {
                    failNext = false;
                    throw new Error('provider down');
                }
                sent.push(prompt);
            },
            enqueueDelivery: (task, onError) => {
                pending = pending.then(task).catch(onError);
            },
            logWarn: (message) => warnings.push(message),
        });
        const flush = async () => {
            await pending;
        };

        scheduler.peekInbox();
        await flush();
        expect(warnings.join('\n')).toContain('provider down');
        expect(scheduler.isActive()).toBe(false);

        scheduler.peekInbox();
        await flush();
        expect(sent).toHaveLength(1);
        expect(scheduler.isActive()).toBe(true);
        // Without acceptance the turn is still queued behind the previous turn; settling does
        // not clear the active flag.
        scheduler.settleInboxTurn(true);
        expect(scheduler.isActive()).toBe(true);
        scheduler.markAccepted();
        inbox.messages[0].readAt = 1;
        scheduler.settleInboxTurn(true);
        expect(scheduler.isActive()).toBe(false);
    });

    it('backs off an unfinished inbox turn and marks it read after four attempts', async () => {
        const workspace = await makeWorkspace();
        const inbox: A2AInboxState = { messages: [unreadMessage('m1')] };
        let pending = Promise.resolve();
        let now = 10_000;
        const sent: string[] = [];
        const marked: string[][] = [];
        const scheduler = new InboxTurnScheduler({
            workspace,
            getSessionId: () => 'session-1',
            isAgentReady: () => true,
            shouldEnqueue: () => inbox.messages.some((message) => message.readAt == null),
            getInbox: () => inbox,
            markMessagesRead: (ids) => {
                marked.push(ids);
                for (const message of inbox.messages) {
                    if (ids.includes(message.id)) message.readAt = now;
                }
            },
            sendInboxTurn: async (prompt) => {
                sent.push(prompt);
            },
            enqueueDelivery: (task, onError) => {
                pending = pending.then(task).catch(onError);
            },
        }, { now: () => now, backoff: { baseMs: 1_000, maxMs: 10_000 } });
        const flush = async () => {
            await pending;
        };

        for (let attempt = 1; attempt <= 4; attempt += 1) {
            scheduler.peekInbox();
            await flush();
            scheduler.markAccepted();
            scheduler.settleInboxTurn(false);
            // While backing off, a wake-up does not send another turn.
            scheduler.peekInbox();
            await flush();
            expect(sent).toHaveLength(attempt);
            now += 11_000;
        }

        expect(marked).toEqual([['m1']]);
        expect(inbox.messages[0].readAt).toBe(now - 11_000);
        scheduler.peekInbox();
        await flush();
        expect(sent).toHaveLength(4);
        scheduler.dispose();
    });
});
