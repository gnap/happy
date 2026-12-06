import { describe, expect, it } from 'vitest';
import { sessionActivityAt, sessionLastTurnEndAt } from './sessionActivity';
import type { Session } from './storageTypes';

const session = (over: Partial<Session>): Pick<Session, 'lastMessageAt' | 'metadata' | 'createdAt'> => ({
    createdAt: 100,
    metadata: null,
    ...over,
});

describe('sessionLastTurnEndAt', () => {
    it('is the only time a row may be labelled with', () => {
        expect(sessionLastTurnEndAt(session({
            metadata: { path: '/work', host: 'host', lastTurnEndAt: 500 } as Session['metadata'],
        }))).toBe(500);
    });

    it('is absent for a session that has only message or creation times', () => {
        // A message or a record write is not an ended turn; the row shows no time rather than a
        // fabricated one.
        expect(sessionLastTurnEndAt(session({
            lastMessageAt: 400,
            metadata: { path: '/work', host: 'host', lastMeaningfulMessageAt: 300 } as Session['metadata'],
        }))).toBeUndefined();
    });
});

describe('sessionActivityAt', () => {
    it('prefers the end of the latest turn', () => {
        expect(sessionActivityAt(session({
            lastMessageAt: 500,
            metadata: { path: '/work', host: 'host', lastTurnEndAt: 600 } as Session['metadata'],
        }))).toBe(600);
    });

    it('falls back through message times for ordering only', () => {
        expect(sessionActivityAt(session({ lastMessageAt: 500 }))).toBe(500);
        expect(sessionActivityAt(session({
            metadata: { path: '/work', host: 'host', lastMeaningfulMessageAt: 400 } as Session['metadata'],
        }))).toBe(400);
    });

    it('falls back to creation when nothing names any activity', () => {
        expect(sessionActivityAt(session({}))).toBe(100);
    });
});
