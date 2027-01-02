import { randomUUID } from 'node:crypto';

import type { Credentials } from '@/persistence';
import {
    encodeBase64,
    encryptWithDataKey,
    getRandomBytes,
    libsodiumEncryptForPublicKey,
} from '@/api/encryption';
import type { HappyHarnessArtifactBridge, HappyHarnessCreatedArtifact } from './runtimeTools';

type ArtifactCreateResponse = {
    id?: unknown;
    headerVersion?: unknown;
    bodyVersion?: unknown;
    seq?: unknown;
    createdAt?: unknown;
    updatedAt?: unknown;
};

export type CreateHappyHarnessArtifactBridgeOptions = {
    credentials: Credentials;
    serverUrl: string;
    sessionId?: string;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
    now?: () => number;
};

function normalizeServerUrl(serverUrl: string): string {
    return serverUrl.replace(/\/+$/, '');
}

function encryptArtifactPayload(payload: Record<string, unknown>, dataKey: Uint8Array): string {
    return encodeBase64(encryptWithDataKey(payload, dataKey));
}

function wrapArtifactDataKey(dataKey: Uint8Array, publicKey: Uint8Array): string {
    const boxed = libsodiumEncryptForPublicKey(dataKey, publicKey);
    const versioned = new Uint8Array(boxed.length + 1);
    versioned[0] = 0;
    versioned.set(boxed, 1);
    return encodeBase64(versioned);
}

function responseErrorText(status: number, bodyText: string): string {
    if (bodyText.trim().length > 0 && bodyText.length <= 300) return `HTTP ${status}: ${bodyText.trim()}`;
    return `HTTP ${status}`;
}

/**
 * Create markdown artifacts in the existing account artifact catalog (`/v1/artifacts`).
 *
 * The CLI only holds the account box public key, which is enough to wrap a new per-artifact
 * AES key to the account; existing artifacts cannot be re-keyed/updated from here.
 */
export function createHappyHarnessArtifactBridge(
    options: CreateHappyHarnessArtifactBridgeOptions,
): HappyHarnessArtifactBridge {
    const fetchImpl = options.fetchImpl ?? fetch;
    const serverUrl = normalizeServerUrl(options.serverUrl);
    const timeoutMs = options.timeoutMs ?? 20_000;
    const now = options.now ?? Date.now;

    return {
        async create(input): Promise<HappyHarnessCreatedArtifact> {
            if (options.credentials.encryption.type !== 'dataKey') {
                throw new Error('Creating artifacts requires a paired data-key account.');
            }
            const dataKey = getRandomBytes(32);
            const artifactId = randomUUID();
            const title = typeof input.title === 'string' && input.title.trim().length > 0
                ? input.title.trim()
                : null;
            const headerPayload = {
                title,
                ...(options.sessionId ? { sessions: [options.sessionId] } : {}),
                draft: false,
            };
            const bodyPayload = { body: input.body };
            const requestBody = {
                id: artifactId,
                header: encryptArtifactPayload(headerPayload, dataKey),
                body: encryptArtifactPayload(bodyPayload, dataKey),
                dataEncryptionKey: wrapArtifactDataKey(dataKey, options.credentials.encryption.publicKey),
            };
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), timeoutMs);
            timer.unref?.();
            let response: Response;
            try {
                response = await fetchImpl(`${serverUrl}/v1/artifacts`, {
                    method: 'POST',
                    headers: {
                        authorization: `Bearer ${options.credentials.token}`,
                        'content-type': 'application/json',
                    },
                    body: JSON.stringify(requestBody),
                    signal: controller.signal,
                });
            } catch (error) {
                throw new Error(`Failed to create artifact: ${error instanceof Error ? error.message : String(error)}`);
            } finally {
                clearTimeout(timer);
            }
            const text = await response.text().catch(() => '');
            if (!response.ok) {
                throw new Error(`Failed to create artifact (${responseErrorText(response.status, text)})`);
            }
            let parsed: ArtifactCreateResponse = {};
            try {
                parsed = text.length > 0 ? JSON.parse(text) as ArtifactCreateResponse : {};
            } catch {
                // A successful response without a JSON body still has the client-selected id.
            }
            const version = typeof parsed.bodyVersion === 'number' && Number.isFinite(parsed.bodyVersion)
                ? parsed.bodyVersion
                : typeof parsed.headerVersion === 'number' && Number.isFinite(parsed.headerVersion)
                    ? parsed.headerVersion
                    : 1;
            return {
                id: artifactId,
                title: title ?? 'Untitled',
                version,
                ...(typeof parsed.createdAt === 'number' ? { createdAt: parsed.createdAt } : { createdAt: now() }),
            };
        },
    };
}
