import { describe, expect, it, vi } from 'vitest';
import { readResponseTextCooperatively } from './readBody';

function responseWithReader(reader: {
    read: () => Promise<{ done: boolean; value?: Uint8Array }>;
    cancel: () => Promise<void>;
    releaseLock: () => void;
}): Response {
    return {
        body: { getReader: () => reader },
    } as unknown as Response;
}

describe('readResponseTextCooperatively', () => {
    it('cancels and releases the reader when an aborted body read rejects', async () => {
        const abortError = new DOMException('The operation was aborted.', 'AbortError');
        const cancel = vi.fn(async () => { throw abortError; });
        const releaseLock = vi.fn();
        const read = vi.fn(async () => { throw abortError; });
        await expect(
            readResponseTextCooperatively(responseWithReader({ read, cancel, releaseLock }))
        ).rejects.toMatchObject({ name: 'AbortError' });
        expect(cancel).toHaveBeenCalledTimes(1);
        expect(releaseLock).toHaveBeenCalledTimes(1);
    });

    it('releases the reader after a completed stream', async () => {
        const read = vi.fn()
            .mockResolvedValueOnce({ done: false, value: new TextEncoder().encode('hello ') })
            .mockResolvedValueOnce({ done: false, value: new TextEncoder().encode('world') })
            .mockResolvedValueOnce({ done: true });
        const cancel = vi.fn(async () => {});
        const releaseLock = vi.fn();
        await expect(
            readResponseTextCooperatively(responseWithReader({ read, cancel, releaseLock }))
        ).resolves.toEqual({ text: 'hello world', streamed: true });
        expect(cancel).not.toHaveBeenCalled();
        expect(releaseLock).toHaveBeenCalledTimes(1);
    });
});
