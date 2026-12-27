import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@/sync/serverConfig', () => ({
    getServerUrl: () => 'http://127.0.0.1:3305',
    rewriteLoopbackHost: (url: string) => url.replace('http://localhost:3305', 'http://127.0.0.1:3305'),
}));

import { downloadEncryptedAttachment } from './apiAttachments';

const credentials = { token: 'token-1', secret: 'secret-1' };
const originalFetch = globalThis.fetch;

describe('downloadEncryptedAttachment', () => {
    let fetchMock: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        fetchMock = vi.fn();
        globalThis.fetch = fetchMock as any;
    });

    afterEach(() => {
        globalThis.fetch = originalFetch;
    });

    function response(status: number, body: unknown): Response {
        return {
            ok: status >= 200 && status < 300,
            status,
            json: async () => body,
            arrayBuffer: async () => body instanceof Uint8Array ? body.buffer : new ArrayBuffer(0),
        } as unknown as Response;
    }

    it('requests a download URL then downloads a server-hosted blob with auth', async () => {
        const ciphertext = new Uint8Array([9, 8, 7]);
        fetchMock
            .mockResolvedValueOnce(response(200, { downloadUrl: '/v1/attachments/blob-1' }))
            .mockResolvedValueOnce(response(200, ciphertext));

        const bytes = await downloadEncryptedAttachment(credentials, 'session-1', 'ref-1');

        expect(Array.from(bytes)).toEqual([9, 8, 7]);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        const [requestUrl, request] = fetchMock.mock.calls[0];
        expect(requestUrl).toBe('http://127.0.0.1:3305/v1/sessions/session-1/attachments/request-download');
        expect(request).toMatchObject({
            method: 'POST',
            headers: {
                'Authorization': 'Bearer token-1',
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({ ref: 'ref-1' }),
        });
        // A server-relative URL resolves against the server and keeps the Bearer header.
        const [downloadUrl, download] = fetchMock.mock.calls[1];
        expect(downloadUrl).toBe('http://127.0.0.1:3305/v1/attachments/blob-1');
        expect(download).toMatchObject({ headers: { 'Authorization': 'Bearer token-1' } });
    });

    it('does not send Bearer auth to a presigned S3 URL', async () => {
        fetchMock
            .mockResolvedValueOnce(response(200, { downloadUrl: 'https://bucket.s3.example/blob?signature=x' }))
            .mockResolvedValueOnce(response(200, new Uint8Array([1])));

        await downloadEncryptedAttachment(credentials, 'session-1', 'ref-1');

        const [downloadUrl, download] = fetchMock.mock.calls[1];
        expect(downloadUrl).toBe('https://bucket.s3.example/blob?signature=x');
        expect(download).toEqual({ headers: {} });
    });

    it('rewrites a loopback download URL onto the configured server origin', async () => {
        fetchMock
            .mockResolvedValueOnce(response(200, { downloadUrl: 'http://localhost:3305/v1/blob' }))
            .mockResolvedValueOnce(response(200, new Uint8Array([])));

        await downloadEncryptedAttachment(credentials, 'session-1', 'ref-1');

        const [downloadUrl, download] = fetchMock.mock.calls[1];
        expect(downloadUrl).toBe('http://127.0.0.1:3305/v1/blob');
        expect(download).toMatchObject({ headers: { 'Authorization': 'Bearer token-1' } });
    });

    it('throws on request-download or blob download failure', async () => {
        fetchMock.mockResolvedValueOnce(response(404, {}));
        await expect(downloadEncryptedAttachment(credentials, 'session-1', 'ref-1')).rejects.toThrow('request-download failed: 404');

        fetchMock
            .mockResolvedValueOnce(response(200, { downloadUrl: 'https://bucket.s3.example/blob' }))
            .mockResolvedValueOnce(response(500, {}));
        await expect(downloadEncryptedAttachment(credentials, 'session-1', 'ref-1')).rejects.toThrow('Attachment download failed: 500');
    });
});
