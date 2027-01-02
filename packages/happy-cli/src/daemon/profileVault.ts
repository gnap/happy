/**
 * Daemon-side profile vault: identity, verification, and in-memory decryption.
 *
 * The relay stores only the encrypted, versioned snapshot and its account signature. The daemon
 * keeps a dedicated X25519 vault keypair locally; each snapshot wraps the random data-encryption
 * key once per recipient, and only this daemon can open its entry. Plaintext profiles exist only
 * in daemon memory and are handed to session processes one profile at a time.
 */
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import tweetnacl from 'tweetnacl';

import { deriveRelayIdentity } from './relay/identity';
import type { SmartProfileGroup } from '@/smartProfile/types';

export const VAULT_SIGNING_PREFIX = 'happy-vault-v1.put';
export const VAULT_READ_PREFIX = 'happy-vault-v1.get';
export const VAULT_KEY_PROOF_PREFIX = 'happy-vault-key-v1';

export type VaultProfile = {
    id: string;
    name: string;
    compatibility?: Record<string, boolean>;
    environmentVariables: Record<string, string>;
    proxyRoute?: string;
    proxyViaRelay?: boolean;
};

/** Resolve a profile by exact id, or by a unique display name. */
export function findVaultProfile(profiles: readonly VaultProfile[], idOrName: string): VaultProfile | null {
    const byId = profiles.find((profile) => profile.id === idOrName);
    if (byId) return byId;
    const byName = profiles.filter((profile) => profile.name === idOrName);
    return byName.length === 1 ? byName[0] : null;
}

function sanitizeSmartProfileGroups(value: unknown[]): SmartProfileGroup[] {
    const groups: SmartProfileGroup[] = [];
    for (const item of value) {
        if (!item || typeof item !== 'object') continue;
        const record = item as Record<string, unknown>;
        if (typeof record.id !== 'string' || !record.id.trim()) continue;
        if (!Array.isArray(record.memberProfileIds)) continue;
        const memberProfileIds = Array.from(new Set(
            record.memberProfileIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0),
        ));
        if (memberProfileIds.length === 0) continue;
        const id = record.id.trim();
        groups.push({
            id,
            name: typeof record.name === 'string' && record.name.trim() ? record.name.trim() : id,
            ...(typeof record.harness === 'string' && record.harness.trim() ? { harness: record.harness.trim() } : {}),
            memberProfileIds,
            ...(record.strategy === 'priority' ? { strategy: 'priority' as const } : {}),
            ...(typeof record.enabled === 'boolean' ? { enabled: record.enabled } : {}),
        });
    }
    return groups;
}

export type VaultPayload = {
    schema: 1;
    vaultId: string;
    version: number;
    sourceSettingsVersion: number;
    profiles: VaultProfile[];
    /** Optional bindings used by the App to avoid republishing identical snapshots. */
    machineKeys?: Record<string, string>;
    /** Account-level memory sync remote URL (newer snapshots only). */
    memoryGitRemote?: string | null;
    /** Smart Profile groups (additive; older daemons ignore them). */
    smartProfiles?: SmartProfileGroup[];
    publishedAt: number;
};

export type VaultWrap = {
    recipient: string;
    kind: 'daemon' | 'account';
    box: string;
};

export type VaultEnvelope = {
    vaultId: string;
    version: number;
    keyEpoch: string;
    nonce: string;
    ciphertext: string;
    wraps: VaultWrap[];
    updatedAt: number;
};

export type VaultSnapshot = {
    version: number;
    envelope: VaultEnvelope;
    proof: string;
};

export type VaultKeyPair = {
    seed: Uint8Array;
    publicKey: Uint8Array;
    secretKey: Uint8Array;
};

export function vaultIdOf(accountPublicKey: Uint8Array): string {
    return createHash('sha256').update(accountPublicKey).digest('hex');
}

export function vaultSigningMessage(vaultId: string, version: number, envelope: VaultEnvelope): string {
    const wraps = [...envelope.wraps]
        .sort((a, b) => (a.recipient < b.recipient ? -1 : a.recipient > b.recipient ? 1 : 0) || (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0))
        .map((wrap) => `${wrap.recipient}:${wrap.kind}:${wrap.box}`)
        .join(',');
    return [
        VAULT_SIGNING_PREFIX,
        vaultId,
        String(version),
        envelope.keyEpoch,
        envelope.nonce,
        envelope.ciphertext,
        wraps,
    ].join('\n');
}

/** Derive the box keypair from a stored seed the same way App's `crypto_box_seed_keypair` does. */
export function vaultKeyPairFromSeed(seed: Uint8Array): VaultKeyPair {
    if (seed.length !== 32) throw new Error('vault key seed must be 32 bytes');
    const hashed = new Uint8Array(createHash('sha512').update(seed).digest());
    const pair = tweetnacl.box.keyPair.fromSecretKey(hashed.slice(0, 32));
    return { seed, publicKey: pair.publicKey, secretKey: pair.secretKey };
}

export function profileVaultKeyPath(happyHomeDir: string): string {
    return join(happyHomeDir, 'vault-key');
}

export function loadOrCreateVaultKeyPair(happyHomeDir: string): VaultKeyPair {
    const path = profileVaultKeyPath(happyHomeDir);
    if (existsSync(path)) {
        const seed = new Uint8Array(Buffer.from(readFileSync(path, 'utf8').trim(), 'base64'));
        if (seed.length !== 32) throw new Error('vault key file is invalid');
        return vaultKeyPairFromSeed(seed);
    }
    mkdirSync(happyHomeDir, { recursive: true });
    const seed = new Uint8Array(randomBytes(32));
    const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, Buffer.from(seed).toString('base64'), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, path);
    return vaultKeyPairFromSeed(seed);
}

/** HMAC binding the vault pubkey to this machine; App verifies it with the machine key. */
export function vaultReadMessage(vaultId: string, at: number): string {
    return [VAULT_READ_PREFIX, vaultId, String(at)].join('\n');
}

export function vaultKeyProof(machineKey: Uint8Array, vaultPublicKey: Uint8Array): string {
    return createHmac('sha256', machineKey)
        .update(`${VAULT_KEY_PROOF_PREFIX}\n${Buffer.from(vaultPublicKey).toString('base64')}`)
        .digest('base64');
}

function openBox(bundle: Uint8Array, recipientSecretKey: Uint8Array): Uint8Array | null {
    // Bundle format matches App `encryptBox` / CLI `libsodiumEncryptForPublicKey`:
    // ephemeral public key (32) + nonce (24) + box ciphertext.
    if (bundle.length <= 32 + 24) return null;
    const ephemeralPublicKey = bundle.slice(0, 32);
    const nonce = bundle.slice(32, 32 + 24);
    const ciphertext = bundle.slice(32 + 24);
    const opened = tweetnacl.box.open(ciphertext, nonce, ephemeralPublicKey, recipientSecretKey);
    return opened ? new Uint8Array(opened) : null;
}

function decodeJson<T>(bytes: Uint8Array): T | null {
    try {
        return JSON.parse(new TextDecoder().decode(bytes)) as T;
    } catch {
        return null;
    }
}

function isVaultEnvelope(value: unknown): value is VaultEnvelope {
    if (!value || typeof value !== 'object') return false;
    const e = value as Record<string, unknown>;
    return typeof e.vaultId === 'string'
        && typeof e.version === 'number' && Number.isInteger(e.version) && e.version >= 1
        && typeof e.keyEpoch === 'string'
        && typeof e.nonce === 'string'
        && typeof e.ciphertext === 'string'
        && Array.isArray(e.wraps)
        && e.wraps.every((wrap) => {
            if (!wrap || typeof wrap !== 'object') return false;
            const w = wrap as Record<string, unknown>;
            return typeof w.recipient === 'string'
                && (w.kind === 'daemon' || w.kind === 'account')
                && typeof w.box === 'string';
        })
        && typeof e.updatedAt === 'number';
}

export type ProfileVaultDecryptOptions = {
    vaultId: string;
    accountPublicKey: Uint8Array;
    machineTag: string;
    keyPair: VaultKeyPair;
    /** Reject snapshots at or below this version. */
    lastVersion?: number;
};

export type DecryptedVault = {
    version: number;
    keyEpoch: string;
    payload: VaultPayload;
    profiles: VaultProfile[];
};

export class ProfileVaultError extends Error {
    constructor(public readonly code: string, message: string) {
        super(message);
        this.name = 'ProfileVaultError';
    }
}

/** Verify an envelope's account signature, version ordering, and decrypt it in memory. */
export function decryptVaultSnapshot(snapshot: VaultSnapshot, options: ProfileVaultDecryptOptions): DecryptedVault {
    if (!snapshot || typeof snapshot.version !== 'number' || typeof snapshot.proof !== 'string' || !isVaultEnvelope(snapshot.envelope)) {
        throw new ProfileVaultError('bad-snapshot', 'vault snapshot is malformed');
    }
    const { envelope } = snapshot;
    if (envelope.vaultId !== options.vaultId) {
        throw new ProfileVaultError('wrong-vault', 'vault id does not match this account');
    }
    if (envelope.version !== snapshot.version) {
        throw new ProfileVaultError('bad-version', 'envelope version disagrees with snapshot version');
    }
    if (options.lastVersion !== undefined && snapshot.version <= options.lastVersion) {
        throw new ProfileVaultError('rollback', `vault version ${snapshot.version} is not newer than ${options.lastVersion}`);
    }
    const signature = new Uint8Array(Buffer.from(snapshot.proof, 'base64'));
    let verified = false;
    try {
        verified = signature.length === tweetnacl.sign.signatureLength
            && tweetnacl.sign.detached.verify(
                new TextEncoder().encode(vaultSigningMessage(envelope.vaultId, envelope.version, envelope)),
                signature,
                options.accountPublicKey,
            );
    } catch {
        verified = false;
    }
    if (!verified) {
        throw new ProfileVaultError('bad-proof', 'vault snapshot is not signed by this account');
    }
    const wrap = envelope.wraps.find((candidate) => candidate.kind === 'daemon' && candidate.recipient === options.machineTag);
    if (!wrap) {
        throw new ProfileVaultError('no-wrap', 'this machine has no key for the current vault');
    }
    const dek = openBox(new Uint8Array(Buffer.from(wrap.box, 'base64')), options.keyPair.secretKey);
    if (!dek || dek.length !== 32) {
        throw new ProfileVaultError('unwrap-failed', 'could not unwrap the vault key for this machine');
    }
    const nonce = new Uint8Array(Buffer.from(envelope.nonce, 'base64'));
    const ciphertext = new Uint8Array(Buffer.from(envelope.ciphertext, 'base64'));
    if (nonce.length !== tweetnacl.secretbox.nonceLength) {
        throw new ProfileVaultError('bad-nonce', 'vault payload nonce has the wrong length');
    }
    const opened = tweetnacl.secretbox.open(ciphertext, nonce, dek);
    if (!opened) {
        throw new ProfileVaultError('decrypt-failed', 'could not decrypt the vault payload');
    }
    const payload = decodeJson<VaultPayload>(opened);
    if (!payload
        || payload.schema !== 1
        || payload.vaultId !== options.vaultId
        || payload.version !== envelope.version
        || !Array.isArray(payload.profiles)
        || (payload.memoryGitRemote !== undefined
            && payload.memoryGitRemote !== null
            && typeof payload.memoryGitRemote !== 'string')
        || (payload.smartProfiles !== undefined && !Array.isArray(payload.smartProfiles))) {
        throw new ProfileVaultError('bad-payload', 'vault payload is malformed or bound to another version');
    }
    const sanitizedPayload = payload.smartProfiles !== undefined
        ? { ...payload, smartProfiles: sanitizeSmartProfileGroups(payload.smartProfiles) }
        : payload;
    return {
        version: envelope.version,
        keyEpoch: envelope.keyEpoch,
        payload: sanitizedPayload,
        profiles: payload.profiles,
    };
}

export type ProfileVaultClientOptions = {
    relayUrl: string;
    vaultId: string;
    accountPublicKey: Uint8Array;
    machineKey: Uint8Array;
    happyHomeDir: string;
    fetch?: typeof fetch;
};

export class ProfileVaultClient {
    public readonly keyPair: VaultKeyPair;
    public readonly machineTag: string;
    private readonly fetcher: typeof fetch;
    private readonly relayIdentity: ReturnType<typeof deriveRelayIdentity>;
    private current: DecryptedVault | null = null;
    private cachedSnapshot: VaultSnapshot | null = null;

    constructor(private readonly options: ProfileVaultClientOptions) {
        this.keyPair = loadOrCreateVaultKeyPair(options.happyHomeDir);
        this.relayIdentity = deriveRelayIdentity(options.machineKey);
        this.machineTag = this.relayIdentity.tag;
        this.fetcher = options.fetch ?? globalThis.fetch.bind(globalThis);
        this.loadDiskCache();
    }

    /** What the daemon publishes so Apps can box snapshot keys to it. */
    registration(): { vaultId: string; publicKey: string; proof: string; machineTag: string } {
        return {
            vaultId: this.options.vaultId,
            publicKey: Buffer.from(this.keyPair.publicKey).toString('base64'),
            proof: vaultKeyProof(this.options.machineKey, this.keyPair.publicKey),
            machineTag: this.machineTag,
        };
    }

    /** Currently decrypted profiles, or null before a snapshot has been loaded. */
    snapshot(): DecryptedVault | null {
        return this.current;
    }

    profiles(): VaultProfile[] {
        return this.current?.profiles ?? [];
    }

    smartProfiles(): SmartProfileGroup[] {
        const groups = this.current?.payload.smartProfiles;
        return Array.isArray(groups) ? groups : [];
    }

    profile(idOrName: string): VaultProfile | null {
        return findVaultProfile(this.profiles(), idOrName);
    }

    private cachePath(): string {
        return join(this.options.happyHomeDir, 'profile-vault-cache.json');
    }

    private loadDiskCache(): void {
        const path = this.cachePath();
        if (!existsSync(path)) return;
        try {
            const parsed = JSON.parse(readFileSync(path, 'utf8')) as VaultSnapshot;
            if (!isVaultEnvelope(parsed.envelope) || parsed.envelope.vaultId !== this.options.vaultId
                || parsed.envelope.version !== parsed.version || typeof parsed.proof !== 'string') {
                return;
            }
            const decrypted = decryptVaultSnapshot(parsed, {
                vaultId: this.options.vaultId,
                accountPublicKey: this.options.accountPublicKey,
                machineTag: this.machineTag,
                keyPair: this.keyPair,
            });
            this.current = decrypted;
            this.cachedSnapshot = parsed;
        } catch {
            // A stale/invalid cache is ignored; the relay remains authoritative.
        }
    }

    private saveDiskCache(snapshot: VaultSnapshot): void {
        const path = this.cachePath();
        const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
        writeFileSync(tmp, JSON.stringify(snapshot), { encoding: 'utf8', mode: 0o600 });
        renameSync(tmp, path);
    }

    /**
     * Fetch and apply the relay's current snapshot.
     *
     * The cached version is a floor: a same-version snapshot is a no-op, and a lower version is
     * refused as a rollback. The cache stores only the encrypted snapshot, never profiles.
     */
    async refresh(): Promise<DecryptedVault | null> {
        const url = `${this.options.relayUrl.replace(/\/+$/, '')}/vault/${this.options.vaultId}`;
        const headers: Record<string, string> = { accept: 'application/json' };
        if (this.cachedSnapshot) {
            headers['if-none-match'] = `"v${this.cachedSnapshot.version}"`;
        }
        const at = Date.now();
        const signature = tweetnacl.sign.detached(
            new TextEncoder().encode(vaultReadMessage(this.options.vaultId, at)),
            this.relayIdentity.secretKey,
        );
        headers['x-happy-daemon-pub'] = Buffer.from(this.relayIdentity.publicKey).toString('base64');
        headers['x-happy-daemon-at'] = String(at);
        headers['x-happy-daemon-sig'] = Buffer.from(signature).toString('base64');
        const response = await this.fetcher(url, { headers });
        if (response.status === 304) return this.current;
        if (response.status === 404) return this.current;
        if (!response.ok) {
            throw new ProfileVaultError('fetch-failed', `relay vault answered ${response.status}`);
        }
        const snapshot = await response.json() as VaultSnapshot;
        const currentVersion = this.current?.version ?? 0;
        if (snapshot.version < currentVersion) {
            throw new ProfileVaultError('rollback', `relay returned vault version ${snapshot.version}, below cached ${currentVersion}`);
        }
        if (snapshot.version === currentVersion && this.current) {
            if (this.cachedSnapshot
                && (this.cachedSnapshot.proof !== snapshot.proof
                    || JSON.stringify(this.cachedSnapshot.envelope) !== JSON.stringify(snapshot.envelope))) {
                throw new ProfileVaultError('version-equivocation', `relay returned different contents for vault version ${currentVersion}`);
            }
            return this.current;
        }
        const decrypted = decryptVaultSnapshot(snapshot, {
            vaultId: this.options.vaultId,
            accountPublicKey: this.options.accountPublicKey,
            machineTag: this.machineTag,
            keyPair: this.keyPair,
            lastVersion: currentVersion,
        });
        this.current = decrypted;
        this.cachedSnapshot = snapshot;
        try {
            this.saveDiskCache(snapshot);
        } catch {
            // A cache write failure must not drop an otherwise valid in-memory snapshot.
        }
        return decrypted;
    }

    /** Last snapshot received from the relay (ciphertext only), if any. */
    lastSnapshot(): VaultSnapshot | null {
        return this.cachedSnapshot;
    }
}

export function createProfileVaultClient(options: ProfileVaultClientOptions): ProfileVaultClient {
    return new ProfileVaultClient(options);
}
