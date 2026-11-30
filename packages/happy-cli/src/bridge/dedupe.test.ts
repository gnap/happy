import { describe, expect, it } from 'vitest';
import { createBridgeTurnDeduper } from './dedupe';

describe('createBridgeTurnDeduper', () => {
    it('accepts an id once and refuses its repeat', () => {
        const deduper = createBridgeTurnDeduper();

        expect(deduper.isNew('msg-1')).toBe(true);
        expect(deduper.isNew('msg-1')).toBe(false);
        expect(deduper.isNew('msg-2')).toBe(true);
    });

    it('forgets the oldest id once the window is full', () => {
        const deduper = createBridgeTurnDeduper(2);

        expect(deduper.isNew('msg-1')).toBe(true);
        expect(deduper.isNew('msg-2')).toBe(true);
        expect(deduper.isNew('msg-3')).toBe(true);
        // msg-1 left the window; the two recent ids are still duplicates.
        expect(deduper.isNew('msg-2')).toBe(false);
        expect(deduper.isNew('msg-3')).toBe(false);
        expect(deduper.isNew('msg-1')).toBe(true);
    });
});
