import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { describe, it, expect, vi, beforeEach } from 'vitest';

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

import { loadAttachmentDataUri, useAttachmentImage, type AttachmentImageState } from './useAttachmentImage';

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 1, 2, 3]);

describe('loadAttachmentDataUri', () => {
    beforeEach(() => {
        mockState.credentials = { token: 'token-1', secret: 'secret-1' };
        mockState.blobKey = new Uint8Array(32).fill(4);
        downloadEncryptedAttachment.mockReset();
        decryptBlob.mockReset();
    });

    it('downloads, decrypts and encodes an image blob as a data URI', async () => {
        const ciphertext = new Uint8Array([9, 9, 9]);
        downloadEncryptedAttachment.mockResolvedValue(ciphertext);
        decryptBlob.mockReturnValue(PNG_BYTES);

        const uri = await loadAttachmentDataUri('session-1', 'ref-1');

        expect(downloadEncryptedAttachment).toHaveBeenCalledWith(mockState.credentials, 'session-1', 'ref-1');
        expect(decryptBlob).toHaveBeenCalledWith(ciphertext, mockState.blobKey);
        expect(uri).toBe(`data:image/png;base64,${btoa(String.fromCharCode(...PNG_BYTES))}`);
    });

    it('returns null without credentials, without a 32-byte blob key, or when decryption fails', async () => {
        mockState.credentials = null;
        expect(await loadAttachmentDataUri('session-1', 'ref-1')).toBeNull();
        expect(downloadEncryptedAttachment).not.toHaveBeenCalled();

        mockState.credentials = { token: 'token-1', secret: 'secret-1' };
        mockState.blobKey = new Uint8Array(31);
        expect(await loadAttachmentDataUri('session-1', 'ref-1')).toBeNull();
        expect(downloadEncryptedAttachment).not.toHaveBeenCalled();

        mockState.blobKey = new Uint8Array(32).fill(4);
        downloadEncryptedAttachment.mockResolvedValue(new Uint8Array([1]));
        decryptBlob.mockReturnValue(null);
        expect(await loadAttachmentDataUri('session-1', 'ref-1')).toBeNull();
    });

    it('returns null when download throws', async () => {
        downloadEncryptedAttachment.mockRejectedValue(new Error('network down'));
        expect(await loadAttachmentDataUri('session-1', 'ref-1')).toBeNull();
    });
});

let latestImage: AttachmentImageState | null = null;

function ImageHarness(props: { sessionId: string; ref: string }) {
    latestImage = useAttachmentImage(props.sessionId, props.ref);
    return null;
}

describe('useAttachmentImage retry', () => {
    beforeEach(() => {
        latestImage = null;
        mockState.credentials = { token: 'token-1', secret: 'secret-1' };
        mockState.blobKey = new Uint8Array(32).fill(4);
        downloadEncryptedAttachment.mockReset();
        decryptBlob.mockReset();
    });

    it('retries a failed download when retry is called', async () => {
        downloadEncryptedAttachment
            .mockRejectedValueOnce(new Error('offline'))
            .mockResolvedValueOnce(new Uint8Array([7]));
        decryptBlob.mockReturnValue(PNG_BYTES);

        let renderer: TestRenderer.ReactTestRenderer;
        await act(async () => {
            renderer = TestRenderer.create(React.createElement(ImageHarness, { sessionId: 'retry-session', ref: 'retry-ref' }));
        });
        await vi.waitFor(() => expect(latestImage?.error).toBe('decrypt_failed'));
        expect(latestImage?.loading).toBe(false);
        expect(latestImage?.uri).toBeNull();
        expect(downloadEncryptedAttachment).toHaveBeenCalledTimes(1);

        await act(async () => {
            latestImage!.retry();
        });
        await vi.waitFor(() => expect(latestImage?.uri).not.toBeNull());
        expect(latestImage?.error).toBeNull();
        expect(latestImage?.loading).toBe(false);
        expect(downloadEncryptedAttachment).toHaveBeenCalledTimes(2);
        renderer!.unmount();
    });
});
