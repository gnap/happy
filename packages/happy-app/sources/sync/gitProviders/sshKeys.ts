/**
 * Provider-agnostic SSH public key management on top of the App-managed provider connections.
 *
 * Only public keys are handled here. For the future daemon device-key flow the same service can
 * register a device-generated public key; private keys never leave the device/daemon.
 */
import { decodeBase64, encodeBase64 } from '@/encryption/base64';
import { appVaultCrypto, type VaultCrypto } from '@/sync/profileVault';
import {
    addBitbucketSshKey,
    deleteBitbucketSshKey,
    listBitbucketSshKeys,
} from './bitbucket';
import {
    addGitHubSshKey,
    deleteGitHubSshKey,
    listGitHubSshKeys,
} from './github';
import type { GitProviderConnection, GitProviderId } from './types';

export type ManagedSshKey = {
    readonly provider: GitProviderId;
    readonly remoteKeyId: string;
    readonly publicKey: string;
    readonly fingerprint: string;
    readonly label: string;
    readonly createdAt?: string;
    readonly readOnly?: boolean;
    readonly managedByHappy?: boolean;
};

export type ParsedSshPublicKey = {
    readonly type: string;
    /** Canonical `type base64` without the comment. */
    readonly key: string;
    readonly blob: Uint8Array;
};

const SSH_KEY_TYPE_RE = /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com)$/;

/** Parse and validate an OpenSSH public key line; comments are dropped from the upload form. */
export function parseSshPublicKey(input: string): ParsedSshPublicKey {
    const trimmed = input.trim();
    if (!trimmed) throw new Error('SSH public key is empty');
    if (trimmed.includes('PRIVATE KEY')) throw new Error('Paste a public key, not a private key');
    const parts = trimmed.split(/\s+/);
    if (parts.length < 2) throw new Error('SSH public key is malformed');
    const [type, encoded] = parts;
    if (!SSH_KEY_TYPE_RE.test(type)) throw new Error('Unsupported SSH key type');
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw new Error('SSH public key is not valid base64');
    const padded = encoded + '='.repeat((4 - (encoded.length % 4)) % 4);
    let blob: Uint8Array;
    try {
        blob = decodeBase64(padded);
    } catch {
        throw new Error('SSH public key is not valid base64');
    }
    if (blob.length < 8) throw new Error('SSH public key is malformed');
    return { type, key: `${type} ${encoded}`, blob };
}

/** OpenSSH SHA256 fingerprint: `SHA256:<base64(sha256(blob)) without padding>`. */
export async function sshPublicKeyFingerprint(
    publicKey: string,
    crypto: VaultCrypto = appVaultCrypto(),
): Promise<string> {
    const parsed = parseSshPublicKey(publicKey);
    const digest = await crypto.sha256(parsed.blob);
    return `SHA256:${encodeBase64(digest).replace(/=+$/, '')}`;
}

/** Find a provider key that is the same OpenSSH key as `publicKey` (comments ignored). */
export function findProviderKeyForPublicKey(
    keys: readonly ManagedSshKey[],
    publicKey: string,
): ManagedSshKey | undefined {
    let canonical: string;
    try {
        canonical = parseSshPublicKey(publicKey).key;
    } catch {
        return undefined;
    }
    for (const key of keys) {
        try {
            if (parseSshPublicKey(key.publicKey).key === canonical) return key;
        } catch {
            // Ignore provider entries that are not valid OpenSSH public keys.
        }
    }
    return undefined;
}

export async function listProviderSshKeys(
    connection: GitProviderConnection,
    options: { fetch?: typeof fetch } = {},
): Promise<ManagedSshKey[]> {
    if (connection.provider === 'github') {
        const keys = await listGitHubSshKeys({ token: connection.token, fetch: options.fetch });
        return await Promise.all(keys.map(async (key) => ({
            provider: 'github' as const,
            remoteKeyId: String(key.id),
            publicKey: key.key,
            fingerprint: await sshPublicKeyFingerprint(key.key).catch(() => ''),
            label: key.title,
            createdAt: key.createdAt,
            readOnly: key.readOnly,
        })));
    }
    const keys = await listBitbucketSshKeys({
        email: connection.email,
        token: connection.token,
        accountId: connection.accountId,
        fetch: options.fetch,
    });
    return await Promise.all(keys.map(async (key) => ({
        provider: 'bitbucket' as const,
        remoteKeyId: key.id,
        publicKey: key.key,
        fingerprint: key.fingerprint ?? await sshPublicKeyFingerprint(key.key).catch(() => ''),
        label: key.label,
        createdAt: key.createdAt,
        readOnly: false,
    })));
}

export async function addProviderSshKey(
    connection: GitProviderConnection,
    options: { key: string; label: string; fetch?: typeof fetch },
): Promise<ManagedSshKey> {
    const parsed = parseSshPublicKey(options.key);
    const label = options.label.trim() || 'Happy';
    if (connection.provider === 'github') {
        const key = await addGitHubSshKey({
            token: connection.token,
            title: label,
            key: parsed.key,
            fetch: options.fetch,
        });
        return {
            provider: 'github',
            remoteKeyId: String(key.id),
            publicKey: key.key,
            fingerprint: await sshPublicKeyFingerprint(key.key).catch(() => ''),
            label: key.title,
            createdAt: key.createdAt,
            readOnly: key.readOnly,
            managedByHappy: true,
        };
    }
    const key = await addBitbucketSshKey({
        email: connection.email,
        token: connection.token,
        accountId: connection.accountId,
        key: parsed.key,
        label,
        fetch: options.fetch,
    });
    return {
        provider: 'bitbucket',
        remoteKeyId: key.id,
        publicKey: key.key,
        fingerprint: key.fingerprint ?? await sshPublicKeyFingerprint(key.key).catch(() => ''),
        label: key.label,
        createdAt: key.createdAt,
        readOnly: false,
        managedByHappy: true,
    };
}

export async function deleteProviderSshKey(
    connection: GitProviderConnection,
    remoteKeyId: string,
    options: { fetch?: typeof fetch } = {},
): Promise<void> {
    if (connection.provider === 'github') {
        const id = Number(remoteKeyId);
        if (!Number.isInteger(id) || id <= 0) throw new Error('Invalid GitHub SSH key id');
        await deleteGitHubSshKey({ token: connection.token, id, fetch: options.fetch });
        return;
    }
    await deleteBitbucketSshKey({
        email: connection.email,
        token: connection.token,
        accountId: connection.accountId,
        id: remoteKeyId,
        fetch: options.fetch,
    });
}
