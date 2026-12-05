import { describe, expect, it } from 'vitest';
import { queueMetaOf } from './queueMeta';

describe('queueMetaOf', () => {
    it('reads the message metadata through the App push wrapper', () => {
        expect(queueMetaOf({ meta: { appMessageId: 'app-1' }, files: [] })).toMatchObject({ appMessageId: 'app-1' });
    });

    it('leaves an unwrapped meta alone', () => {
        expect(queueMetaOf({ appMessageId: 'app-2' })).toMatchObject({ appMessageId: 'app-2' });
        expect(queueMetaOf(undefined)).toBeUndefined();
    });
});
