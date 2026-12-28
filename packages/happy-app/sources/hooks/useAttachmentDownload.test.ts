import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const { mockState, downloadEncryptedAttachment, decryptBlob } = vi.hoisted(() => ({
    mockState: {
        credentials: { token: 'token-1', secret: 'secret-1' } as { token: string; secret: string } | null,
        blobKey: new Uint8Array(32).fill(4) as Uint8Array | null,
    },
    downloadEncryptedAttachment: vi.fn(),
    decryptBlob: vi.fn(),
}));

vi.mock('@/sync/sync', () => ({
    sync: {
        getCredentials: () => mockState.credentials,
        encryption: {
            getSessionBlobKey: () => mockState.blobKey,
        },
    },
}));

vi.mock('@/sync/apiAttachments', () => ({ downloadEncryptedAttachment }));
vi.mock('@/encryption/blob', () => ({ decryptBlob }));

import { useAttachmentDownload, type AttachmentDownloadState } from './useAttachmentDownload';

let latest: AttachmentDownloadState | null = null;

function Harness(props: { sessionId?: string; ref?: string }) {
    latest = useAttachmentDownload(props.sessionId, props.ref);
    return null;
}

describe('useAttachmentDownload', () => {
    beforeEach(() => {
        latest = null;
        mockState.credentials = { token: 'token-1', secret: 'secret-1' };
        mockState.blobKey = new Uint8Array(32).fill(4);
        downloadEncryptedAttachment.mockReset();
        decryptBlob.mockReset();
    });

    it('downloads on demand, keeps the bytes, and does not fetch twice', async () => {
        const plain = new Uint8Array([1, 2, 3, 4]);
        downloadEncryptedAttachment.mockResolvedValue(new Uint8Array([9, 9]));
        decryptBlob.mockReturnValue(plain);

        let renderer: TestRenderer.ReactTestRenderer;
        await act(async () => {
            renderer = TestRenderer.create(React.createElement(Harness, { sessionId: 's1', ref: 'r1' }));
        });
        expect(latest?.status).toBe('idle');
        expect(downloadEncryptedAttachment).not.toHaveBeenCalled();

        let result: Uint8Array | null = null;
        await act(async () => {
            result = await latest!.load();
        });
        expect(result).toBe(plain);
        expect(latest?.status).toBe('downloaded');
        expect(latest?.bytes).toBe(plain);
        expect(downloadEncryptedAttachment).toHaveBeenCalledTimes(1);

        await act(async () => {
            result = await latest!.load();
        });
        expect(result).toBe(plain);
        expect(downloadEncryptedAttachment).toHaveBeenCalledTimes(1);
        renderer!.unmount();
    });

    it('reports a failed download and retries on the next load', async () => {
        const plain = new Uint8Array([5, 6, 7]);
        downloadEncryptedAttachment
            .mockRejectedValueOnce(new Error('network down'))
            .mockResolvedValueOnce(new Uint8Array([8]));
        decryptBlob.mockReturnValue(plain);

        let renderer: TestRenderer.ReactTestRenderer;
        await act(async () => {
            renderer = TestRenderer.create(React.createElement(Harness, { sessionId: 's1', ref: 'r2' }));
        });

        let result: Uint8Array | null = null;
        await act(async () => {
            result = await latest!.load();
        });
        expect(result).toBeNull();
        expect(latest?.status).toBe('failed');
        expect(latest?.bytes).toBeNull();

        await act(async () => {
            result = await latest!.load();
        });
        expect(result).toBe(plain);
        expect(latest?.status).toBe('downloaded');
        expect(downloadEncryptedAttachment).toHaveBeenCalledTimes(2);
        renderer!.unmount();
    });

    it('resets when the attachment changes', async () => {
        const plain = new Uint8Array([11]);
        downloadEncryptedAttachment.mockResolvedValue(new Uint8Array([1]));
        decryptBlob.mockReturnValue(plain);

        let renderer: TestRenderer.ReactTestRenderer;
        await act(async () => {
            renderer = TestRenderer.create(React.createElement(Harness, { sessionId: 's1', ref: 'r1' }));
        });
        await act(async () => {
            await latest!.load();
        });
        expect(latest?.status).toBe('downloaded');

        await act(async () => {
            renderer!.update(React.createElement(Harness, { sessionId: 's1', ref: 'r2' }));
        });
        expect(latest?.status).toBe('idle');
        expect(latest?.bytes).toBeNull();
        renderer!.unmount();
    });
});
