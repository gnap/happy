import { AuthCredentials } from '@/auth/tokenStorage';
import { getServerUrl, rewriteLoopbackHost } from './serverConfig';

/**
 * Download an encrypted attachment blob.
 *
 * Two-step protocol:
 *   1. POST /v1/sessions/:id/attachments/request-download with the ref → the
 *      server returns a downloadUrl (server-relative with Bearer auth in
 *      local storage mode; presigned S3 GET otherwise).
 *   2. GET that URL — local mode needs the Bearer header, presigned S3 URLs
 *      reject extra headers, so only send it when the URL points at our server.
 */
export async function downloadEncryptedAttachment(
    credentials: AuthCredentials,
    sessionId: string,
    ref: string,
): Promise<Uint8Array> {
    const apiEndpoint = getServerUrl();
    const requestUrl = `${apiEndpoint}/v1/sessions/${sessionId}/attachments/request-download`;

    const requestRes = await fetch(requestUrl, {
        method: 'POST',
        headers: {
            'Authorization': `Bearer ${credentials.token}`,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({ ref }),
    });
    if (!requestRes.ok) {
        throw new Error(`request-download failed: ${requestRes.status}`);
    }

    const { downloadUrl: rawDownloadUrl } = await requestRes.json() as { downloadUrl: string };
    // A server-relative URL is resolved against the configured API origin;
    // absolute S3 URLs pass through unchanged.
    const downloadUrl = rewriteLoopbackHost(new URL(rawDownloadUrl, apiEndpoint).toString());

    const headers: Record<string, string> = {};
    if (downloadUrl.startsWith(apiEndpoint)) {
        headers['Authorization'] = `Bearer ${credentials.token}`;
    }

    const blobRes = await fetch(downloadUrl, { headers });
    if (!blobRes.ok) {
        throw new Error(`Attachment download failed: ${blobRes.status}`);
    }
    return new Uint8Array(await blobRes.arrayBuffer());
}
