import { appendFileSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BridgeStore } from './store';

function scratch(options: { ttlMs?: number; maxMessages?: number; now?: () => number } = {}): { store: BridgeStore; messages: string } {
    const dir = mkdtempSync(join(tmpdir(), 'happy-bridge-store-'));
    const messages = join(dir, 'messages.jsonl');
    const store = new BridgeStore({ messages, ...options });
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

    it('prunes messages past their TTL and removes their plaintext from the file', () => {
        let now = 10_000;
        const { store, messages } = scratch({ ttlMs: 1_000, now: () => now });
        message(store, 'old', 'old secret');
        now = 11_000;
        message(store, 'kept', 'kept secret');
        expect(store.getMessage('old')).not.toBeNull();

        now = 12_000;
        expect(store.prune()).toBe(1);
        expect(store.getMessage('old')).toBeNull();
        expect(store.getMessage('kept')?.text).toBe('kept secret');

        const raw = readFileSync(messages, 'utf8');
        expect(raw).toContain('kept secret');
        expect(raw).not.toContain('old secret');
    });

    it('prunes expired records on load and compacts stale snapshots', () => {
        const { store, messages } = scratch();
        message(store, 'm1');
        store.updateMessage('m1', { status: 'running' });
        store.updateMessage('m1', { status: 'injected' });
        expect(readFileSync(messages, 'utf8').trim().split('\n')).toHaveLength(3);

        // Reloading compacts the three snapshots down to the live one.
        const compacted = new BridgeStore({ messages });
        compacted.load();
        expect(compacted.messageCount()).toBe(1);
        expect(readFileSync(messages, 'utf8').trim().split('\n')).toHaveLength(1);

        // An expired record loaded after the TTL never stays in memory or on disk.
        const later = new BridgeStore({ messages, ttlMs: 100, now: () => Date.now() + 10_000 });
        later.load();
        expect(later.messageCount()).toBe(0);
        expect(readFileSync(messages, 'utf8')).toBe('');
    });

    it('keeps only the newest messages when the count cap is exceeded', () => {
        let now = 1_000;
        const { store, messages } = scratch({ maxMessages: 2, now: () => now });
        message(store, 'm1');
        now += 1;
        message(store, 'm2');
        now += 1;
        message(store, 'm3');

        expect(store.listMessages(10).map((entry) => entry.msgId)).toEqual(['m3', 'm2']);
        expect(readFileSync(messages, 'utf8').trim().split('\n')).toHaveLength(2);

        const reloaded = new BridgeStore({ messages, maxMessages: 2, ttlMs: 0 });
        reloaded.load();
        expect(reloaded.listMessages(10).map((entry) => entry.msgId)).toEqual(['m3', 'm2']);
    });
});
