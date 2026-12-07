import { describe, expect, it } from 'vitest';
import { isSessionArchived } from './sessionArchive';

describe('isSessionArchived', () => {
    it('reads the CLI lifecycle state from session metadata', () => {
        expect(isSessionArchived({ metadata: { lifecycleState: 'archived' } } as any)).toBe(true);
        expect(isSessionArchived({ metadata: { lifecycleState: 'paused' } } as any)).toBe(false);
        expect(isSessionArchived({ metadata: { lifecycleState: 'running' } } as any)).toBe(false);
    });

    it('treats a session without metadata as live', () => {
        expect(isSessionArchived(null)).toBe(false);
        expect(isSessionArchived({ metadata: null } as any)).toBe(false);
        expect(isSessionArchived({ metadata: {} } as any)).toBe(false);
    });
});
