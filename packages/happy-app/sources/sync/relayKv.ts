/**
 * App side of the relay's account-scoped encrypted KV document store.
 *
 * Each document is one key under the account's vaultId (sha256 of the account signing public key).
 * The App encrypts the payload locally, signs the envelope with the account key, and sends it to
 * the relay with expectedVersion CAS. The relay stores only the encrypted envelope; other Apps in
 * the same account hold local replicas and sync through the same key.
 */
import { decodeBase64, encodeBase64 } from '@/encryption/base64';
import { encodeHex } from '@/encryption/hex';
import { appVaultCrypto, type VaultCrypto } from './profileVault';

export const RELAY_KV_PUT_PREFIX = 'happy-kv-v1.put';
export const RELAY_KV_READ_PREFIX = 'happy-kv-v1.get';
export const RELAY_KV_READ_WINDOW_MS = 60_000;
export const RELAY_KV_KEY_PREFIX = 'happy-kv-v1.key\n';
export const RELAY_KV_ENCRYPTION_KEY_CONTEXT = 'happy-kv-v1.enc';

export type RelayKvEnvelope = {
    vaultId: string;
    key: string;
    version: number;
    nonce: string;
    ciphertext: string;
    updatedAt: number;
    deleted?: boolean;
};

export type RelayKvSnapshot = {
    version: number;
    envelope: RelayKvEnvelope;
    proof: string;
};

export type PublishRelayKvResult =
    | { kind: 'published'; version: number }
    | { kind: 'conflict'; version: number; snapshot: RelayKvSnapshot | null }
    | { kind: 'failed'; status: number; error?: string };

/** Must match `kvSigningMessage` in packages/happy-relay/src/kv.ts. */
export function relayKvSigningMessage(envelope: RelayKvEnvelope): string {
    return JSON.stringify([
        RELAY_KV_PUT_PREFIX,
        envelope.vaultId,
        envelope.key,
        envelope.version,
        envelope.nonce,
        envelope.ciphertext,
        envelope.deleted === true ? 1 : 0,
        envelope.updatedAt,
    ]);
}

/** Must match `kvReadMessage` in packages/happy-relay/src/kv.ts. */
export function relayKvReadMessage(vaultId: string, key: string, at: number): string {
    return [RELAY_KV_READ_PREFIX, vaultId, key, String(at)].join('\n');
}

/** Must match `opaqueKvKey` in packages/happy-relay/src/kv.ts. */
export async function opaqueRelayKvKey(
    accountSigningSecret: Uint8Array,
    logicalKey: string,
    crypto: VaultCrypto = appVaultCrypto(),
): Promise<string> {
    const mac = await crypto.hmacSha256(
        accountSigningSecret,
        new TextEncoder().encode(`${RELAY_KV_KEY_PREFIX}${logicalKey}`),
    );
    return encodeHex(mac).toLowerCase();
}

export function accountSecretBytes(secretBase64Url: string): Uint8Array {
    return decodeBase64(secretBase64Url, 'base64url');
}

export function accountSigningKey(accountSigningSecret: Uint8Array, crypto: VaultCrypto = appVaultCrypto()) {
    return crypto.signKeyPairFromSeed(accountSigningSecret);
}

export async function relayKvReadHeaders(options: {
    vaultId: string;
    key: string;
    accountSigningSecret: Uint8Array;
    at?: number;
    crypto?: VaultCrypto;
}): Promise<Record<string, string>> {
    const crypto = options.crypto ?? appVaultCrypto();
    const pair = accountSigningKey(options.accountSigningSecret, crypto);
    const at = options.at ?? Date.now();
    const signature = crypto.signDetached(
        new TextEncoder().encode(relayKvReadMessage(options.vaultId, options.key, at)),
        pair.secretKey,
    );
    return {
        'x-happy-account-pub': encodeBase64(pair.publicKey),
        'x-happy-account-at': String(at),
        'x-happy-account-sig': encodeBase64(signature),
    };
}

export function verifyRelayKvSnapshot(options: {
    snapshot: RelayKvSnapshot;
    vaultId: string;
    key: string;
    accountPublicKey: Uint8Array;
    crypto?: VaultCrypto;
}): boolean {
    const { snapshot } = options;
    if (
        snapshot.envelope.vaultId !== options.vaultId ||
        snapshot.envelope.key !== options.key ||
        snapshot.envelope.version !== snapshot.version
    ) {
        return false;
    }
    const crypto = options.crypto ?? appVaultCrypto();
    try {
        return crypto.signVerify(
            new TextEncoder().encode(relayKvSigningMessage(snapshot.envelope)),
            decodeBase64(snapshot.proof),
            options.accountPublicKey,
        );
    } catch {
        return false;
    }
}

async function documentEncryptionKey(
    accountSigningSecret: Uint8Array,
    crypto: VaultCrypto,
): Promise<Uint8Array> {
    return crypto.hmacSha256(
        accountSigningSecret,
        new TextEncoder().encode(RELAY_KV_ENCRYPTION_KEY_CONTEXT),
    );
}

export async function sealRelayKvDocument(options: {
    vaultId: string;
    key: string;
    version: number;
    payload: unknown;
    accountSigningSecret: Uint8Array;
    now?: number;
    deleted?: boolean;
    crypto?: VaultCrypto;
}): Promise<RelayKvSnapshot> {
    const crypto = options.crypto ?? appVaultCrypto();
    const nonce = crypto.randomBytes(24);
    let ciphertext = '';
    if (options.deleted !== true) {
        const encryptionKey = await documentEncryptionKey(options.accountSigningSecret, crypto);
        const plaintext = new TextEncoder().encode(JSON.stringify(options.payload));
        ciphertext = encodeBase64(crypto.secretboxEncrypt(plaintext, encryptionKey, nonce));
    }
    const envelope: RelayKvEnvelope = {
        vaultId: options.vaultId,
        key: options.key,
        version: options.version,
        nonce: encodeBase64(nonce),
        ciphertext,
        updatedAt: options.now ?? Date.now(),
        ...(options.deleted === true ? { deleted: true } : {}),
    };
    const pair = accountSigningKey(options.accountSigningSecret, crypto);
    const proof = encodeBase64(crypto.signDetached(
        new TextEncoder().encode(relayKvSigningMessage(envelope)),
        pair.secretKey,
    ));
    return { version: options.version, envelope, proof };
}

export async function openRelayKvDocument(options: {
    snapshot: RelayKvSnapshot;
    accountSigningSecret: Uint8Array;
    crypto?: VaultCrypto;
}): Promise<unknown | null> {
    if (options.snapshot.envelope.deleted === true) return null;
    const crypto = options.crypto ?? appVaultCrypto();
    const encryptionKey = await documentEncryptionKey(options.accountSigningSecret, crypto);
    const nonce = decodeBase64(options.snapshot.envelope.nonce);
    const ciphertext = decodeBase64(options.snapshot.envelope.ciphertext);
    const plaintext = crypto.secretboxDecrypt(ciphertext, nonce, encryptionKey);
    if (!plaintext) throw new Error('Account KV document could not be decrypted');
    try {
        return JSON.parse(new TextDecoder().decode(plaintext));
    } catch {
        throw new Error('Account KV document is not valid JSON');
    }
}

export async function fetchRelayKvSnapshot(options: {
    relayUrl: string;
    vaultId: string;
    key: string;
    accountSigningSecret: Uint8Array;
    at?: number;
    crypto?: VaultCrypto;
    fetch?: typeof fetch;
}): Promise<RelayKvSnapshot | null> {
    const fetcher = options.fetch ?? fetch;
    const headers = await relayKvReadHeaders({
        vaultId: options.vaultId,
        key: options.key,
        accountSigningSecret: options.accountSigningSecret,
        at: options.at,
        crypto: options.crypto,
    });
    const response = await fetcher(
        `${options.relayUrl.replace(/\/+$/, '')}/kv/${options.vaultId}/${options.key}`,
        { headers },
    );
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`relay KV fetch answered ${response.status}`);
    return await response.json() as RelayKvSnapshot;
}

export async function publishRelayKvSnapshot(options: {
    relayUrl: string;
    vaultId: string;
    key: string;
    accountPublicKey: Uint8Array;
    expectedVersion: number;
    snapshot: RelayKvSnapshot;
    fetch?: typeof fetch;
}): Promise<PublishRelayKvResult> {
    const fetcher = options.fetch ?? fetch;
    const response = await fetcher(
        `${options.relayUrl.replace(/\/+$/, '')}/kv/${options.vaultId}/${options.key}`,
        {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                expectedVersion: options.expectedVersion,
                accountPublicKey: encodeBase64(options.accountPublicKey),
                envelope: options.snapshot.envelope,
                proof: options.snapshot.proof,
            }),
        },
    );
    if (response.ok) {
        const data = await response.json() as { version?: unknown };
        return {
            kind: 'published',
            version: typeof data.version === 'number' ? data.version : options.snapshot.version,
        };
    }
    if (response.status === 409) {
        const data = await response.json().catch(() => null) as {
            version?: unknown;
            envelope?: unknown;
            proof?: unknown;
        } | null;
        const version = typeof data?.version === 'number' ? data.version : 0;
        const snapshot = data && typeof data.proof === 'string' && data.envelope
            && typeof data.envelope === 'object'
            ? { version, envelope: data.envelope as RelayKvEnvelope, proof: data.proof }
            : null;
        return { kind: 'conflict', version, snapshot };
    }
    const body = await response.text().catch(() => '');
    let error = body.slice(0, 200);
    try {
        const parsed = JSON.parse(body) as { error?: unknown };
        if (typeof parsed.error === 'string') error = parsed.error;
    } catch { /* keep raw */ }
    return { kind: 'failed', status: response.status, error };
}
