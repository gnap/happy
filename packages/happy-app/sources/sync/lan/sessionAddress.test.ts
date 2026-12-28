import { describe, expect, it } from 'vitest';
import { daemonSessionIdForRow } from './sessionAddress';

describe('daemonSessionIdForRow', () => {
    it('uses the current server id for a row whose old server id survived a recreate', () => {
        expect(daemonSessionIdForRow('cmy6qmu6q5nth012at6gsrnzl', {
            id: 'cmy6qmu6q5nth012at6gsrnzl',
            daemonTag: '61cc6233-7932-4f34-bb45-59598a2c70ab',
            sessionUid: 'c4ae7d7d-3185-4711-b2e9-388b9f13ccd1',
            serverSessionId: 'cmy70fjutkqs0012ajtxyec2y',
            metadata: { sessionUid: 'c4ae7d7d-3185-4711-b2e9-388b9f13ccd1' },
        })).toBe('cmy70fjutkqs0012ajtxyec2y');
    });

    it('keeps a normal row key and a local-first uid address', () => {
        expect(daemonSessionIdForRow('row-id', { id: 'row-id' })).toBe('row-id');
        expect(daemonSessionIdForRow('uid', {
            id: 'uid',
            sessionUid: 'uid',
            serverSessionId: 'server-id',
        })).toBe('uid');
    });
});
