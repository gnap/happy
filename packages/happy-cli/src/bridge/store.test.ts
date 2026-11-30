import { appendFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BridgeStore } from './store';

function scratch(): { store: BridgeStore; messages: string } {
    const dir = mkdtempSync(join(tmpdir(), 'happy-bridge-store-'));
    const messages = join(dir, 'messages.jsonl');
    const store = new BridgeStore({ messages });
    store.load();
    return { store, messages };
}

function message(store: BridgeStore, msgId: string, text = 'hello') {
    return store.createMessage({
        msgId,
        fromPeerId: 'claude-1',
        fromAgent: 'claude',
        toPeerId: 'codex-1',
        toAgent: 'codex',
        text,
        threadId: 'thread-1',
    });
}

describe('BridgeStore messages', () => {
    it('records a message as accepted and persists status changes', () => {
        const { store, messages } = scratch();
        const created = message(store, 'm1');
        expect(created.status).toBe('accepted');

        store.updateMessage('m1', { status: 'injected' });

        const reloaded = new BridgeStore({ messages });
        reloaded.load();
        expect(reloaded.getMessage('m1')?.status).toBe('injected');
    });

    it('survives a truncated trailing line and keeps the newest snapshot', () => {
        const { store, messages } = scratch();
        message(store, 'm1');
        store.updateMessage('m1', { status: 'running', turnId: 'turn-1' });
        appendFileSync(messages, '{"msgId":"m2"');

        const reloaded = new BridgeStore({ messages });
        reloaded.load();

        expect(reloaded.getMessage('m1')).toMatchObject({
            status: 'running',
            turnId: 'turn-1',
            fromPeerId: 'claude-1',
            toPeerId: 'codex-1',
        });
        expect(reloaded.messageCount()).toBe(1);
    });

    it('skips records from an older message shape', () => {
        const { messages } = scratch();
        // The bus replaced the pair-keyed records; an old line is not a message this bridge knows.
        appendFileSync(messages, `${JSON.stringify({
            msgId: 'old',
            fromSessionId: 's1',
            toSessionId: 's2',
            fromAgent: 'claude',
            toAgent: 'codex',
            text: 'old',
            status: 'replied',
        })}\n`);

        const store = new BridgeStore({ messages });
        store.load();
        expect(store.messageCount()).toBe(0);
    });

    it('lists newest first and respects the limit', () => {
        const { store } = scratch();
        message(store, 'm1', 'first');
        message(store, 'm2', 'second');

        expect(store.listMessages(10).map((entry) => entry.msgId)).toEqual(['m2', 'm1']);
        expect(store.listMessages(1)).toHaveLength(1);
    });
});
