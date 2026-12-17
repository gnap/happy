import { describe, expect, it } from 'vitest';
import type { Message } from './typesMessage';
import { deriveTurnState } from './turnState';

const user = (id: string, createdAt: number, meta?: Record<string, unknown>): Extract<Message, { kind: 'user-text' }> => ({
    kind: 'user-text',
    id,
    localId: id,
    createdAt,
    text: id,
    ...(meta ? { meta } : {}),
} as Extract<Message, { kind: 'user-text' }>);

const event = (id: string, createdAt: number, event: any): Message => ({
    kind: 'agent-event',
    id,
    createdAt,
    event,
} as Message);

describe('deriveTurnState', () => {
    it('uses prompt-state over the optimistic send mark', () => {
        const state = deriveTurnState([
            event('q', 4, { type: 'queue', size: 2 }),
            event('s', 3, { type: 'prompt-state', prompt: 'p1', state: 'steered' }),
            user('p1', 2, { delivery: 'pending' }),
            event('start', 1, { type: 'turn-start', turn: 't1', prompt: 'p0' }),
            user('p0', 0),
        ]);

        expect(state.reportedQueueSize).toBe(2);
        expect(state.dispositionFor(user('p1', 2), true)).toBe('steer');
    });

    it('keeps a queued prompt out of the turn until its turn-start names it', () => {
        const messages = [
            event('s', 3, { type: 'prompt-state', prompt: 'p1', state: 'queued' }),
            user('p1', 2, { delivery: 'pending' }),
            user('p0', 0),
        ];
        const queued = deriveTurnState(messages);
        expect(queued.dispositionFor(user('p1', 2), true)).toBe('pending');

        const promoted = deriveTurnState([
            event('start', 4, { type: 'turn-start', turn: 't2', prompt: 'p1' }),
            ...messages,
        ]);
        expect(promoted.dispositionFor(user('p1', 2), true)).toBe('turn');
    });

    it('treats a late steered echo after a durable turn-end as a new turn', () => {
        // The harness echoed a prompt as steered after the previous turn had already closed.
        // That prompt opened its own turn; keeping it out of the anchors put the earlier
        // turn's Completed line between the new user bubble and the new turn's identity row.
        const messages = [
            event('ready', 4, { type: 'ready' }),
            event('steered', 3, { type: 'prompt-state', prompt: 'p1', state: 'steered' }),
            user('p1', 2, { delivery: 'steer' }),
        ];
        const state = deriveTurnState(messages);
        expect(state.dispositionFor(user('p1', 2, { delivery: 'steer' }), false)).toBe('turn');
        expect(state.dispositionFor(user('p1', 2, { delivery: 'steer' }), true)).toBe('steer');
    });

    it('only trusts the legacy steering mark while a turn is open', () => {
        const prompt = user('p1', 1, { steering: true });
        const state = deriveTurnState([prompt]);
        expect(state.dispositionFor(prompt, true)).toBe('steer');
        expect(state.dispositionFor(prompt, false)).toBe('turn');
    });

    it('drops a queued mark when a ready boundary proves the queue was empty', () => {
        // The ready event is the producer's durable statement that it is idle. It is newer than
        // the queued mark, so the missing `queue: 0` frame no longer leaves a permanent badge.
        const messages = [
            event('ready', 4, { type: 'ready' }),
            event('queued', 3, { type: 'prompt-state', prompt: 'p1', state: 'queued' }),
            user('p1', 2, { delivery: 'pending' }),
        ];
        const state = deriveTurnState(messages);
        expect(state.dispositionFor(user('p1', 2), false)).toBe('turn');

        // A queued mark newer than the ready boundary is still live.
        const afterReady = deriveTurnState([
            event('queued', 5, { type: 'prompt-state', prompt: 'p2', state: 'queued' }),
            event('ready', 4, { type: 'ready' }),
            user('p2', 3, { delivery: 'pending' }),
        ]);
        expect(afterReady.dispositionFor(user('p2', 3), true)).toBe('pending');
    });

    it('carries a turn-end reason by turn id', () => {
        const state = deriveTurnState([
            { ...event('end', 3, { type: 'ready' }), meta: { turn: 't1', turnReason: 'steering' } } as Message,
            event('start', 2, { type: 'turn-start', turn: 't1', prompt: 'p1' }),
            user('p1', 1),
        ]);
        expect(state.turnEndReasons.get('t1')).toBe('steering');
        expect(state.turnByPrompt.get('p1')).toBe('t1');
    });
});
