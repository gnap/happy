/**
 * App-side profile vault publishing.
 *
 * The App remains the source of truth for profiles. Daemons that advertise `profileIdResolution`
 * and have a published snapshot covering this machine resolve spawn/restart/message profiles by
 * `profileId`; the App only sends the selected profile's env as a fallback when that is not
 * guaranteed. This module builds the relay-published snapshot: it generates a fresh
 * data-encryption key, wraps it once for each daemon that has published a vault public key
 * (verified with the machine key) and once for the account, encrypts the snapshot, and signs the
 * envelope with the account signing key.
 */
import type { AIBackendProfile } from './settings';
import { agyAuthReferenceAccountIdFromPlaceholder, codexAuthReferenceAccountIdFromPlaceholder, grokAuthReferenceAccountIdFromPlaceholder, getProfileEnvironmentVariables } from './settings';
import { decodeBase64, encodeBase64 } from '@/encryption/base64';
import { encodeHex } from '@/encryption/hex';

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

export type VaultSmartProfileGroup = {
    id: string;
    name: string;
    harness?: string;
    memberProfileIds: string[];
    strategy?: 'priority';
    enabled?: boolean;
};

export type VaultPayload = {
    schema: 1;
    vaultId: string;
    version: number;
    sourceSettingsVersion: number;
    profiles: VaultProfile[];
    /** Smart Profile groups; additive for older daemons. */
    smartProfiles?: VaultSmartProfileGroup[];
    /** Daemon tag -> vault public key the wraps were built for; lets republish be idempotent. */
    machineKeys?: Record<string, string>;
    /** Account-level Git remote for memory sync; absent in older snapshots. */
    memoryGitRemote?: string | null;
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

export type VaultCrypto = {
    randomBytes(length: number): Uint8Array;
    sha256(data: Uint8Array): Promise<Uint8Array>;
    hmacSha256(key: Uint8Array, data: Uint8Array): Promise<Uint8Array>;
    signKeyPairFromSeed(seed: Uint8Array): { publicKey: Uint8Array; secretKey: Uint8Array };
    signDetached(message: Uint8Array, secretKey: Uint8Array): Uint8Array;
    signVerify(message: Uint8Array, signature: Uint8Array, publicKey: Uint8Array): boolean;
    boxEncrypt(data: Uint8Array, recipientPublicKey: Uint8Array): Uint8Array;
    boxDecrypt(bundle: Uint8Array, recipientSecretKey: Uint8Array): Uint8Array | null;
    secretboxEncrypt(data: Uint8Array, secret: Uint8Array, nonce: Uint8Array): Uint8Array;
    secretboxDecrypt(ciphertext: Uint8Array, nonce: Uint8Array, secret: Uint8Array): Uint8Array | null;
};

export type VaultMachineRecipient = {
    /** Relay tag derived from machineKey; names the recipient and matches the daemon's wrap. */
    tag: string;
    machineKey: Uint8Array;
    /** Daemon's dedicated vault X25519 public key (base64, 32 bytes). */
    vaultPublicKey: string;
    /** HMAC proof binding vaultPublicKey to machineKey. */
    proof: string;
};

export async function vaultIdForPublicKey(
    accountPublicKey: Uint8Array,
    crypto: VaultCrypto = appVaultCrypto(),
): Promise<string> {
    // The relay and daemon use lowercase hex; @stablelib/hex encodes uppercase.
    return encodeHex(await crypto.sha256(accountPublicKey)).toLowerCase();
}

/** Verify that the snapshot's envelope was signed by this account. */
export async function verifyVaultSnapshotProof(
    snapshot: VaultSnapshot,
    accountPublicKey: Uint8Array,
    crypto: VaultCrypto = appVaultCrypto(),
): Promise<boolean> {
    if (!snapshot || !snapshot.envelope || typeof snapshot.proof !== 'string') return false;
    if (snapshot.envelope.version !== snapshot.version) return false;
    const signature = decodeBase64(snapshot.proof);
    if (signature.length !== 64) return false;
    return crypto.signVerify(
        new TextEncoder().encode(vaultSigningMessage(
            snapshot.envelope.vaultId,
            snapshot.version,
            snapshot.envelope,
        )),
        signature,
        accountPublicKey,
    );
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

export function vaultKeyProof(machineKey: Uint8Array, vaultPublicKey: string): Promise<string> {
    const message = new TextEncoder().encode(`${VAULT_KEY_PROOF_PREFIX}\n${vaultPublicKey}`);
    return appVaultCrypto().hmacSha256(machineKey, message).then((mac) => encodeBase64(mac));
}

export function vaultReadMessage(vaultId: string, at: number): string {
    return [VAULT_READ_PREFIX, vaultId, String(at)].join('\n');
}

export async function vaultReadHeaders(
    vaultId: string,
    accountSigningSecret: Uint8Array,
    crypto: VaultCrypto = appVaultCrypto(),
): Promise<Record<string, string>> {
    const sign = crypto.signKeyPairFromSeed(accountSigningSecret);
    const at = Date.now();
    const signature = crypto.signDetached(
        new TextEncoder().encode(vaultReadMessage(vaultId, at)),
        sign.secretKey,
    );
    return {
        'x-happy-account-pub': encodeBase64(sign.publicKey),
        'x-happy-account-at': String(at),
        'x-happy-account-sig': encodeBase64(signature),
    };
}

export function profileSnapshot(profiles: readonly AIBackendProfile[]): VaultProfile[] {
    return profiles.map((profile) => ({
        id: profile.id,
        name: profile.name,
        ...(profile.compatibility ? { compatibility: profile.compatibility } : {}),
        environmentVariables: getProfileEnvironmentVariables(profile),
        ...(profile.proxyRoute?.trim() ? { proxyRoute: profile.proxyRoute.trim() } : {}),
        ...(profile.proxyViaRelay !== undefined ? { proxyViaRelay: profile.proxyViaRelay } : {}),
    }));
}

export type BuildVaultSnapshotOptions = {
    profiles: readonly AIBackendProfile[];
    smartProfiles?: readonly VaultSmartProfileGroup[];
    memoryGitRemote?: string | null;
    settingsVersion: number;
    accountSigningSecret: Uint8Array;
    accountBoxPublicKey: Uint8Array;
    machines: readonly VaultMachineRecipient[];
    expectedVersion: number;
    now?: number;
};

export type BuiltVaultSnapshot = {
    vaultId: string;
    accountPublicKey: Uint8Array;
    snapshot: VaultSnapshot;
    payload: VaultPayload;
};

export async function buildVaultSnapshot(
    options: BuildVaultSnapshotOptions,
    crypto: VaultCrypto = appVaultCrypto(),
): Promise<BuiltVaultSnapshot> {
    const sign = crypto.signKeyPairFromSeed(options.accountSigningSecret);
    const accountPublicKey = sign.publicKey;
    const vaultId = await vaultIdForPublicKey(accountPublicKey, crypto);
    const version = options.expectedVersion + 1;
    const now = options.now ?? Date.now();

    const profiles = profileSnapshot(options.profiles);
    const verifiedMachines: VaultMachineRecipient[] = [];
    for (const machine of options.machines) {
        if (!machine.tag || !machine.vaultPublicKey || !machine.proof) continue;
        const expected = encodeBase64(await crypto.hmacSha256(
            machine.machineKey,
            new TextEncoder().encode(`${VAULT_KEY_PROOF_PREFIX}\n${machine.vaultPublicKey}`),
        ));
        if (expected !== machine.proof) continue; // never wrap to an unverified daemon key
        verifiedMachines.push(machine);
    }
    const machineKeys = Object.fromEntries(verifiedMachines.map((machine) => [machine.tag, machine.vaultPublicKey]));
    const payload: VaultPayload = {
        schema: 1,
        vaultId,
        version,
        sourceSettingsVersion: options.settingsVersion,
        profiles,
        ...(options.smartProfiles && options.smartProfiles.length > 0
            ? {
                smartProfiles: options.smartProfiles.map((group) => ({
                    ...group,
                    memberProfileIds: [...group.memberProfileIds],
                })),
            }
            : {}),
        machineKeys,
        memoryGitRemote: normalizeMemoryGitRemote(options.memoryGitRemote),
        publishedAt: now,
    };
    const dek = crypto.randomBytes(32);
    const nonce = crypto.randomBytes(24);
    const ciphertext = crypto.secretboxEncrypt(
        new TextEncoder().encode(JSON.stringify(payload)),
        dek,
        nonce,
    );

    const wraps: VaultWrap[] = [];
    for (const machine of verifiedMachines) {
        const box = crypto.boxEncrypt(dek, decodeBase64(machine.vaultPublicKey));
        wraps.push({ recipient: machine.tag, kind: 'daemon', box: encodeBase64(box) });
    }
    wraps.push({
        recipient: 'account',
        kind: 'account',
        box: encodeBase64(crypto.boxEncrypt(dek, options.accountBoxPublicKey)),
    });

    const envelope: VaultEnvelope = {
        vaultId,
        version,
        keyEpoch: encodeHex(crypto.randomBytes(16)),
        nonce: encodeBase64(nonce),
        ciphertext: encodeBase64(ciphertext),
        wraps,
        updatedAt: now,
    };
    const proof = encodeBase64(crypto.signDetached(
        new TextEncoder().encode(vaultSigningMessage(vaultId, version, envelope)),
        sign.secretKey,
    ));
    return {
        vaultId,
        accountPublicKey,
        snapshot: { version, envelope, proof },
        payload,
    };
}

export function normalizeMemoryGitRemote(value: unknown): string | null {
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

/**
 * Compare profiles independently of the Codex reference wire form.
 *
 * A pre-migration App build cannot read `CODEX_AUTH_ACCOUNT_ID` from a profile reference and sends
 * its non-secret placeholder through `CODEX_AUTH_JSON` instead. Both forms name the same account
 * and are accepted by the CLI, so the vault comparison must treat them as equal or two running App
 * builds would bounce between equal-version snapshots and spin in conflict handling.
 */
function normalizeVaultEnvironment(environmentVariables: Record<string, string>): Record<string, string> {
    const normalized: Record<string, string> = { ...environmentVariables };
    const encodedPlaceholder = normalized.CODEX_AUTH_JSON;
    if (encodedPlaceholder) {
        try {
            const placeholder = new TextDecoder().decode(decodeBase64(encodedPlaceholder, 'base64'));
            const accountId = codexAuthReferenceAccountIdFromPlaceholder(placeholder);
            if (accountId) {
                delete normalized.CODEX_AUTH_JSON;
                delete normalized.CODEX_AUTH_SAVED_AT;
                normalized.CODEX_AUTH_ACCOUNT_ID = accountId;
            }
        } catch {
            // Not a base64 placeholder; leave the legacy value untouched for comparison.
        }
    }
    const encodedAgyPlaceholder = normalized.AGY_AUTH_JSON;
    if (encodedAgyPlaceholder) {
        try {
            const placeholder = new TextDecoder().decode(decodeBase64(encodedAgyPlaceholder, 'base64'));
            const accountId = agyAuthReferenceAccountIdFromPlaceholder(placeholder);
            if (accountId) {
                delete normalized.AGY_AUTH_JSON;
                delete normalized.AGY_AUTH_SAVED_AT;
                normalized.AGY_AUTH_ACCOUNT_ID = accountId;
            }
        } catch {
            // Not a base64 placeholder; leave the legacy value untouched for comparison.
        }
    }
    const encodedGrokPlaceholder = normalized.GROK_AUTH_JSON;
    if (encodedGrokPlaceholder) {
        try {
            const placeholder = new TextDecoder().decode(decodeBase64(encodedGrokPlaceholder, 'base64'));
            const accountId = grokAuthReferenceAccountIdFromPlaceholder(placeholder);
            if (accountId) {
                delete normalized.GROK_AUTH_JSON;
                delete normalized.GROK_AUTH_SAVED_AT;
                normalized.GROK_AUTH_ACCOUNT_ID = accountId;
            }
        } catch {
            // Not a base64 placeholder; leave the legacy value untouched for comparison.
        }
    }
    return Object.fromEntries(Object.entries(normalized).sort(([a], [b]) => a.localeCompare(b)));
}

function canonicalVaultProfile(profile: VaultProfile, normalizeAuthEnv = true): Record<string, unknown> {
    return {
        id: profile.id,
        name: profile.name,
        ...(profile.compatibility
            ? { compatibility: Object.fromEntries(Object.entries(profile.compatibility).sort(([a], [b]) => a.localeCompare(b))) }
            : {}),
        environmentVariables: normalizeAuthEnv
            ? normalizeVaultEnvironment(profile.environmentVariables)
            : Object.fromEntries(Object.entries(profile.environmentVariables).sort(([a], [b]) => a.localeCompare(b))),
        ...(profile.proxyRoute !== undefined ? { proxyRoute: profile.proxyRoute } : {}),
        ...(profile.proxyViaRelay !== undefined ? { proxyViaRelay: profile.proxyViaRelay } : {}),
    };
}

function canonicalVaultProfiles(profiles: readonly VaultProfile[], normalizeAuthEnv = true): string {
    return JSON.stringify(
        [...profiles]
            .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
            .map((profile) => canonicalVaultProfile(profile, normalizeAuthEnv)),
    );
}

export function vaultProfilesEqual(a: readonly VaultProfile[], b: readonly VaultProfile[]): boolean {
    return canonicalVaultProfiles(a) === canonicalVaultProfiles(b);
}

function canonicalVaultSmartProfileGroup(group: VaultSmartProfileGroup): Record<string, unknown> {
    return {
        id: group.id,
        name: group.name,
        ...(group.harness !== undefined ? { harness: group.harness } : {}),
        memberProfileIds: [...group.memberProfileIds],
        ...(group.strategy !== undefined ? { strategy: group.strategy } : {}),
        ...(group.enabled !== undefined ? { enabled: group.enabled } : {}),
    };
}

function canonicalVaultSmartProfiles(groups: readonly VaultSmartProfileGroup[]): string {
    return JSON.stringify(
        [...groups]
            .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
            .map(canonicalVaultSmartProfileGroup),
    );
}

export function vaultSmartProfilesEqual(
    a: readonly VaultSmartProfileGroup[],
    b: readonly VaultSmartProfileGroup[],
): boolean {
    return canonicalVaultSmartProfiles(a) === canonicalVaultSmartProfiles(b);
}

/**
 * Whether the remote snapshot names the same profiles as local but still uses the legacy
 * `*_AUTH_JSON` placeholder wire form for a login reference instead of `*_AUTH_ACCOUNT_ID`.
 *
 * The two forms compare equal for conflict handling so mixed-version App builds do not bounce
 * versions forever, but the newer App should republish once to store the canonical env form.
 */
export function vaultProfilesNeedAuthEnvCanonicalization(
    remote: readonly VaultProfile[],
    local: readonly VaultProfile[],
): boolean {
    if (!vaultProfilesEqual(remote, local)) return false;
    return canonicalVaultProfiles(remote, false) !== canonicalVaultProfiles(local, false);
}

/**
 * What to do after reading the current relay snapshot before publishing.
 *
 * A newer remote settings version means this device is behind and should wait for settings sync.
 * At the same version, matching profiles need a republish only to add/remove daemon wraps. When
 * profiles differ, the newer local edit is the one with unsynced pending profile changes; without
 * that, this device is looking at an equal-version divergence it should not overwrite.
 */
export function decideVaultConflict(input: {
    remoteSettingsVersion: number;
    localSettingsVersion: number;
    remoteProfiles: readonly VaultProfile[];
    localProfiles: readonly VaultProfile[];
    remoteSmartProfiles?: readonly VaultSmartProfileGroup[];
    localSmartProfiles?: readonly VaultSmartProfileGroup[];
    hasPendingProfileEdit: boolean;
}): 'publish' | 'wait' {
    if (input.remoteSettingsVersion > input.localSettingsVersion) return 'wait';
    if (input.remoteSettingsVersion < input.localSettingsVersion) return 'publish';
    if (vaultProfilesEqual(input.remoteProfiles, input.localProfiles)
        && vaultSmartProfilesEqual(
            input.remoteSmartProfiles ?? [],
            input.localSmartProfiles ?? [],
        )) {
        return 'publish';
    }
    return input.hasPendingProfileEdit ? 'publish' : 'wait';
}

/**
 * Whether the relay already holds exactly what this device would publish.
 *
 * Profiles are compared canonically; daemon keys are compared by tag → vault public key so a
 * re-created daemon keypair still republishes even though its tag stayed the same. The account
 * wrap must be present, because conflict resolution on another App depends on being able to open
 * the snapshot without a daemon key.
 */
export function vaultSnapshotMatchesLocal(input: {
    payload: Pick<VaultPayload, 'profiles' | 'smartProfiles' | 'machineKeys' | 'memoryGitRemote'>;
    envelope: Pick<VaultEnvelope, 'wraps'>;
    profiles: readonly VaultProfile[];
    smartProfiles?: readonly VaultSmartProfileGroup[];
    machineKeys: Record<string, string>;
    memoryGitRemote?: string | null;
}): boolean {
    if (!vaultProfilesEqual(input.payload.profiles, input.profiles)) return false;
    if (!vaultSmartProfilesEqual(input.payload.smartProfiles ?? [], input.smartProfiles ?? [])) return false;
    if (normalizeMemoryGitRemote(input.payload.memoryGitRemote) !== normalizeMemoryGitRemote(input.memoryGitRemote)) return false;
    const remoteKeys = input.payload.machineKeys ?? {};
    if (Object.keys(remoteKeys).length !== Object.keys(input.machineKeys).length) return false;
    if (!Object.entries(input.machineKeys).every(([tag, key]) => remoteKeys[tag] === key)) return false;
    const remoteDaemonTags = input.envelope.wraps
        .filter((wrap) => wrap.kind === 'daemon')
        .map((wrap) => wrap.recipient)
        .sort()
        .join(',');
    const localDaemonTags = Object.keys(input.machineKeys).sort().join(',');
    return remoteDaemonTags === localDaemonTags
        && input.envelope.wraps.some((wrap) => wrap.kind === 'account');
}
/**
 * Whether the relay snapshot already covers everything this device knows about.
 *
 * A transiently incomplete relay directory must not make this App publish a snapshot that drops
 * wraps for daemons it already knew: doing so would bump the vault version without any profile
 * change, and those daemons would stop being able to open the new snapshot. The relay snapshot's
 * signed payload is authoritative here — every daemon key this App would publish must already be
 * present with the same key, and the snapshot must have an account wrap. Extra daemon wraps in
 * the relay snapshot are left in place until profiles actually change.
 */
export function vaultSnapshotCoversLocal(input: {
    payload: Pick<VaultPayload, 'profiles' | 'smartProfiles' | 'machineKeys' | 'memoryGitRemote'>;
    envelope: Pick<VaultEnvelope, 'wraps'>;
    profiles: readonly VaultProfile[];
    smartProfiles?: readonly VaultSmartProfileGroup[];
    machineKeys: Record<string, string>;
    memoryGitRemote?: string | null;
}): boolean {
    if (!vaultProfilesEqual(input.payload.profiles, input.profiles)) return false;
    if (!vaultSmartProfilesEqual(input.payload.smartProfiles ?? [], input.smartProfiles ?? [])) return false;
    if (normalizeMemoryGitRemote(input.payload.memoryGitRemote) !== normalizeMemoryGitRemote(input.memoryGitRemote)) return false;
    if (!input.envelope.wraps.some((wrap) => wrap.kind === 'account')) return false;
    const remoteKeys = input.payload.machineKeys ?? {};
    const localEntries = Object.entries(input.machineKeys);
    if (!localEntries.every(([tag, key]) => remoteKeys[tag] === key)) return false;
    // Every daemon key claimed by the signed payload must actually have a wrap in the envelope;
    // otherwise the snapshot is malformed and should be republished rather than trusted.
    const wrapped = new Set(
        input.envelope.wraps
            .filter((wrap) => wrap.kind === 'daemon')
            .map((wrap) => wrap.recipient),
    );
    return Object.keys(remoteKeys).every((tag) => wrapped.has(tag));
}

export type ProfileVaultConflict = {
    reason: 'remote-newer' | 'profiles-differ';
    remoteSettingsVersion: number;
    localSettingsVersion: number;
    at: number;
};

let profileVaultConflict: ProfileVaultConflict | null = null;
const conflictListeners = new Set<() => void>();

export function getProfileVaultConflict(): ProfileVaultConflict | null {
    return profileVaultConflict;
}

export function setProfileVaultConflict(next: ProfileVaultConflict | null): void {
    const current = profileVaultConflict;
    if (current === next) return;
    if (current && next
        && current.reason === next.reason
        && current.remoteSettingsVersion === next.remoteSettingsVersion
        && current.localSettingsVersion === next.localSettingsVersion) {
        return;
    }
    profileVaultConflict = next;
    for (const listener of conflictListeners) listener();
}

export function subscribeProfileVaultConflict(listener: () => void): () => void {
    conflictListeners.add(listener);
    return () => { conflictListeners.delete(listener); };
}

export type PublishVaultResult =
    | { kind: 'published'; version: number }
    | { kind: 'conflict'; version: number; snapshot: VaultSnapshot | null }
    | { kind: 'error'; status: number; error?: string };

export async function publishVaultSnapshot(options: {
    relayUrl: string;
    accountPublicKey: Uint8Array;
    expectedVersion: number;
    snapshot: VaultSnapshot;
    fetch?: typeof fetch;
}): Promise<PublishVaultResult> {
    const fetcher = options.fetch ?? fetch;
    const response = await fetcher(
        `${options.relayUrl.replace(/\/+$/, '')}/vault/${options.snapshot.envelope.vaultId}`,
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
        const body = await response.json().catch(() => ({})) as { version?: unknown };
        const version = typeof body.version === 'number' ? body.version : options.expectedVersion + 1;
        return { kind: 'published', version };
    }
    if (response.status === 409) {
        const body = await response.json().catch(() => ({})) as {
            version?: unknown;
            envelope?: unknown;
            proof?: unknown;
        };
        const version = typeof body.version === 'number' ? body.version : options.expectedVersion;
        const snapshot = body.envelope && body.proof && typeof body.proof === 'string'
            ? { version, envelope: body.envelope as VaultEnvelope, proof: body.proof }
            : null;
        return { kind: 'conflict', version, snapshot };
    }
    const body = await response.json().catch(() => ({})) as { error?: unknown };
    return {
        kind: 'error',
        status: response.status,
        ...(typeof body.error === 'string' ? { error: body.error } : {}),
    };
}

export async function fetchVaultSnapshot(options: {
    relayUrl: string;
    vaultId: string;
    accountSigningSecret?: Uint8Array;
    crypto?: VaultCrypto;
    fetch?: typeof fetch;
}): Promise<VaultSnapshot | null> {
    const fetcher = options.fetch ?? fetch;
    const url = `${options.relayUrl.replace(/\/+$/, '')}/vault/${options.vaultId}`;
    const headers = options.accountSigningSecret
        ? await vaultReadHeaders(options.vaultId, options.accountSigningSecret, options.crypto)
        : undefined;
    let response: Response;
    try {
        response = await fetcher(url, headers ? { headers } : undefined);
    } catch (error) {
        // Browsers reject a cross-origin request whose preflight does not name the new auth
        // headers. An older relay (public reads, old CORS allow-list) still serves the unsigned
        // read; retry without the proof so a new App can publish before the relay upgrade.
        if (!headers) throw error;
        response = await fetcher(url);
    }
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`vault fetch answered ${response.status}`);
    return await response.json() as VaultSnapshot;
}

/**
 * Unwrap the account-recipient copy of a snapshot's DEK and decrypt its payload.
 *
 * Used for conflict resolution: an App can inspect the current vault without depending on any
 * daemon's private key.
 */
export async function decryptVaultSnapshotWithOpenBox(
    snapshot: VaultSnapshot,
    openBox: (bundle: Uint8Array) => Uint8Array | null,
    crypto: VaultCrypto = appVaultCrypto(),
): Promise<{ version: number; payload: VaultPayload }> {
    const wrap = snapshot.envelope.wraps.find((candidate) => candidate.kind === 'account');
    if (!wrap) throw new Error('vault has no account wrap');
    const dek = openBox(decodeBase64(wrap.box));
    if (!dek || dek.length !== 32) throw new Error('could not unwrap account vault key');
    const opened = crypto.secretboxDecrypt(
        decodeBase64(snapshot.envelope.ciphertext),
        decodeBase64(snapshot.envelope.nonce),
        dek,
    );
    if (!opened) throw new Error('could not decrypt vault payload');
    const payload = JSON.parse(new TextDecoder().decode(opened)) as VaultPayload;
    if (payload.schema !== 1
        || payload.vaultId !== snapshot.envelope.vaultId
        || payload.version !== snapshot.envelope.version) {
        throw new Error('vault payload is malformed or bound to another version');
    }
    return { version: snapshot.version, payload };
}

export async function decryptVaultSnapshotForAccount(
    snapshot: VaultSnapshot,
    options: { accountBoxSecretKey: Uint8Array },
    crypto: VaultCrypto = appVaultCrypto(),
): Promise<{ version: number; payload: VaultPayload }> {
    return decryptVaultSnapshotWithOpenBox(
        snapshot,
        (bundle) => crypto.boxDecrypt(bundle, options.accountBoxSecretKey),
        crypto,
    );
}

let cachedAppCrypto: VaultCrypto | null = null;

/** Runtime adapter backed by the App's libsodium / expo-crypto implementations. */
export function appVaultCrypto(): VaultCrypto {
    if (cachedAppCrypto) return cachedAppCrypto;
    // Imports stay lazy so pure helpers (signing message formatting) remain usable in tests
    // without pulling the native libsodium module into the graph.
    const sodium = require('@/encryption/libsodium.lib').default as typeof import('@/encryption/libsodium.lib').default;
    const { encryptBox, decryptBox } = require('@/encryption/libsodium') as typeof import('@/encryption/libsodium');
    const { hmac_sha256 } = require('@/encryption/hmac_sha256') as typeof import('@/encryption/hmac_sha256');
    const Crypto = require('expo-crypto') as typeof import('expo-crypto');
    const crypto: VaultCrypto = {
        randomBytes: (length) => sodium.randombytes_buf(length),
        sha256: async (data) => new Uint8Array(await Crypto.digest(Crypto.CryptoDigestAlgorithm.SHA256, data as any)),
        hmacSha256: hmac_sha256,
        signKeyPairFromSeed: (seed) => {
            const pair = sodium.crypto_sign_seed_keypair(seed);
            return { publicKey: pair.publicKey, secretKey: pair.privateKey };
        },
        signDetached: (message, secretKey) => sodium.crypto_sign_detached(message, secretKey),
        signVerify: (message, signature, publicKey) => {
            try {
                return sodium.crypto_sign_verify_detached(signature, message, publicKey);
            } catch {
                return false;
            }
        },
        boxEncrypt: (data, publicKey) => encryptBox(data, publicKey),
        boxDecrypt: (bundle, secretKey) => decryptBox(bundle, secretKey),
        secretboxEncrypt: (data, secret, nonce) => sodium.crypto_secretbox_easy(data, nonce, secret),
        secretboxDecrypt: (ciphertext, nonce, secret) => {
            try {
                return sodium.crypto_secretbox_open_easy(ciphertext, nonce, secret);
            } catch {
                return null;
            }
        },
    };
    cachedAppCrypto = crypto;
    return crypto;
}
