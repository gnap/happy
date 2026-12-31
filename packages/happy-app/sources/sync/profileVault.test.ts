import { createHash, createHmac } from 'node:crypto';
import nacl from 'tweetnacl';
import { describe, expect, it } from 'vitest';
import { decodeBase64, encodeBase64 } from '@/encryption/base64';
import { encodeHex } from '@/encryption/hex';
import type { AIBackendProfile } from './settings';
import type { VaultSmartProfileGroup } from './profileVault';
import {
    buildVaultSnapshot,
    decideVaultConflict,
    decryptVaultSnapshotForAccount,
    fetchVaultSnapshot,
    getProfileVaultConflict,
    profileSnapshot,
    publishVaultSnapshot,
    setProfileVaultConflict,
    subscribeProfileVaultConflict,
    vaultIdForPublicKey,
    vaultReadHeaders,
    vaultReadMessage,
    verifyVaultSnapshotProof,
    vaultProfilesNeedAuthEnvCanonicalization,
    vaultSnapshotCoversLocal,
    vaultSnapshotMatchesLocal,
    vaultProfilesEqual,
    vaultSigningMessage,
    type VaultCrypto,
    type VaultMachineRecipient,
    type VaultSnapshot,
} from './profileVault';

function testCrypto(): VaultCrypto {
    return {
        randomBytes: (length) => nacl.randomBytes(length),
        sha256: async (data) => new Uint8Array(createHash('sha256').update(data).digest()),
        hmacSha256: async (key, data) => new Uint8Array(createHmac('sha256', key).update(data).digest()),
        signKeyPairFromSeed: (seed) => {
            const pair = nacl.sign.keyPair.fromSeed(seed);
            return { publicKey: pair.publicKey, secretKey: pair.secretKey };
        },
        signDetached: (message, secretKey) => nacl.sign.detached(message, secretKey),
        signVerify: (message, signature, publicKey) => nacl.sign.detached.verify(message, signature, publicKey),
        boxEncrypt: (data, recipientPublicKey) => {
            const ephemeral = nacl.box.keyPair();
            const nonce = nacl.randomBytes(nacl.box.nonceLength);
            const ciphertext = nacl.box(data, nonce, recipientPublicKey, ephemeral.secretKey);
            const bundle = new Uint8Array(32 + 24 + ciphertext.length);
            bundle.set(ephemeral.publicKey, 0);
            bundle.set(nonce, 32);
            bundle.set(ciphertext, 56);
            return bundle;
        },
        boxDecrypt: (bundle, recipientSecretKey) => {
            if (bundle.length <= 56) return null;
            const ephemeralPublicKey = bundle.slice(0, 32);
            const nonce = bundle.slice(32, 56);
            const ciphertext = bundle.slice(56);
            const opened = nacl.box.open(ciphertext, nonce, ephemeralPublicKey, recipientSecretKey);
            return opened ? new Uint8Array(opened) : null;
        },
        secretboxEncrypt: (data, secret, nonce) => nacl.secretbox(data, nonce, secret),
        secretboxDecrypt: (ciphertext, nonce, secret) => {
            const opened = nacl.secretbox.open(ciphertext, nonce, secret);
            return opened ? new Uint8Array(opened) : null;
        },
    };
}

const profile = {
    id: 'p1',
    name: 'Profile One',
    environmentVariables: [
        { name: 'ANTHROPIC_BASE_URL', value: 'https://example.test' },
        { name: 'ANTHROPIC_AUTH_TOKEN', value: 'secret-token' },
    ],
    proxyViaRelay: true,
    compatibility: { claude: true, codex: false, cursor: false, gemini: false },
} as unknown as AIBackendProfile;

function machineRecipient(tag: string, crypto: VaultCrypto): { recipient: VaultMachineRecipient; keyPair: nacl.BoxKeyPair } {
    const keyPair = nacl.box.keyPair();
    const machineKey = nacl.randomBytes(32);
    const vaultPublicKey = encodeBase64(keyPair.publicKey);
    const proof = encodeBase64(createHmac('sha256', machineKey).update(`happy-vault-key-v1\n${vaultPublicKey}`).digest());
    return { recipient: { tag, machineKey, vaultPublicKey, proof }, keyPair };
}

describe('App profile vault publishing', () => {
    it('wraps the data key only for verified daemons and the account, and decrypts for each', async () => {
        const crypto = testCrypto();
        const accountSignSeed = nacl.randomBytes(32);
        const accountSign = nacl.sign.keyPair.fromSeed(accountSignSeed);
        const accountBox = nacl.box.keyPair();
        const machineA = machineRecipient('tag-a', crypto);
        const machineB = machineRecipient('tag-b', crypto);
        const forged = { ...machineB.recipient, tag: 'tag-forged', proof: 'not-a-proof' };

        const built = await buildVaultSnapshot({
            profiles: [profile],
            settingsVersion: 7,
            accountSigningSecret: accountSignSeed,
            accountBoxPublicKey: accountBox.publicKey,
            machines: [machineA.recipient, forged],
            expectedVersion: 2,
            now: 1234,
        }, crypto);

        expect(built.vaultId).toBe(await vaultIdForPublicKey(accountSign.publicKey, crypto));
        expect(built.snapshot.version).toBe(3);
        expect(built.payload.profiles).toEqual([{
            id: 'p1',
            name: 'Profile One',
            compatibility: { claude: true, codex: false, cursor: false, gemini: false },
            environmentVariables: {
                ANTHROPIC_BASE_URL: 'https://example.test',
                ANTHROPIC_AUTH_TOKEN: 'secret-token',
            },
            proxyViaRelay: true,
        }]);
        expect(built.payload.machineKeys).toEqual({
            'tag-a': machineA.recipient.vaultPublicKey,
        });
        expect(built.snapshot.envelope.wraps.map((wrap) => `${wrap.kind}:${wrap.recipient}`).sort()).toEqual([
            'account:account',
            'daemon:tag-a',
        ]);

        const signed = new TextEncoder().encode(vaultSigningMessage(
            built.snapshot.envelope.vaultId,
            built.snapshot.version,
            built.snapshot.envelope,
        ));
        expect(nacl.sign.detached.verify(signed, decodeBase64(built.snapshot.proof), accountSign.publicKey)).toBe(true);

        const daemonWrap = built.snapshot.envelope.wraps.find((wrap) => wrap.kind === 'daemon' && wrap.recipient === 'tag-a');
        expect(daemonWrap).toBeDefined();
        const machineDek = crypto.boxDecrypt(decodeBase64(daemonWrap!.box), machineA.keyPair.secretKey);
        expect(machineDek).not.toBeNull();
        const machineOpened = crypto.secretboxDecrypt(
            decodeBase64(built.snapshot.envelope.ciphertext),
            decodeBase64(built.snapshot.envelope.nonce),
            machineDek!,
        );
        expect(JSON.parse(new TextDecoder().decode(machineOpened!))).toEqual(built.payload);
        expect(crypto.boxDecrypt(decodeBase64(daemonWrap!.box), machineB.keyPair.secretKey)).toBeNull();

        const forAccount = await decryptVaultSnapshotForAccount(
            built.snapshot,
            { accountBoxSecretKey: accountBox.secretKey },
            crypto,
        );
        expect(forAccount.payload.sourceSettingsVersion).toBe(7);
        expect(built.snapshot.envelope.version).toBe(3);
    });

    it('verifies the account signature before trusting a snapshot', async () => {
        const crypto = testCrypto();
        const accountSignSeed = nacl.randomBytes(32);
        const accountSign = nacl.sign.keyPair.fromSeed(accountSignSeed);
        const accountBox = nacl.box.keyPair();
        const built = await buildVaultSnapshot({
            profiles: [profile],
            settingsVersion: 2,
            accountSigningSecret: accountSignSeed,
            accountBoxPublicKey: accountBox.publicKey,
            machines: [],
            expectedVersion: 0,
        }, crypto);
        expect(await verifyVaultSnapshotProof(built.snapshot, accountSign.publicKey, crypto)).toBe(true);
        expect(await verifyVaultSnapshotProof(
            { ...built.snapshot, proof: encodeBase64(nacl.randomBytes(64)) },
            accountSign.publicKey,
            crypto,
        )).toBe(false);
        expect(await verifyVaultSnapshotProof(
            built.snapshot,
            nacl.sign.keyPair().publicKey,
            crypto,
        )).toBe(false);
        expect(await verifyVaultSnapshotProof(
            { ...built.snapshot, version: 99 },
            accountSign.publicKey,
            crypto,
        )).toBe(false);
    });

    it('refuses a tampered payload or a snapshot bound to another vault', async () => {
        const crypto = testCrypto();
        const accountSignSeed = nacl.randomBytes(32);
        const accountSign = nacl.sign.keyPair.fromSeed(accountSignSeed);
        const accountBox = nacl.box.keyPair();
        const built = await buildVaultSnapshot({
            profiles: [profile],
            settingsVersion: 1,
            accountSigningSecret: accountSignSeed,
            accountBoxPublicKey: accountBox.publicKey,
            machines: [],
            expectedVersion: 0,
        }, crypto);
        const tampered: VaultSnapshot = {
            ...built.snapshot,
            envelope: {
                ...built.snapshot.envelope,
                ciphertext: encodeBase64(Buffer.from(built.snapshot.envelope.ciphertext, 'base64').map((b, i) => i === 0 ? b ^ 1 : b)),
            },
        };
        await expect(decryptVaultSnapshotForAccount(tampered, { accountBoxSecretKey: accountBox.secretKey }, crypto))
            .rejects.toThrow(/could not decrypt/);
        const wrongVault: VaultSnapshot = {
            ...built.snapshot,
            envelope: { ...built.snapshot.envelope, vaultId: 'f'.repeat(64) },
        };
        await expect(decryptVaultSnapshotForAccount(wrongVault, { accountBoxSecretKey: accountBox.secretKey }, crypto))
            .rejects.toThrow(/malformed|bound/);
    });

    it('treats a legacy placeholder env and the account-id env as the same vault profile', () => {
        const canonical = {
            id: 'codex-profile',
            name: 'Codex',
            environmentVariables: { CODEX_AUTH_ACCOUNT_ID: 'acct-1', CODEX_MODEL_ASTRA: 'gpt-6.3-astra' },
        };
        const placeholder = Buffer.from(JSON.stringify({
            happyCodexAuthReference: { accountId: 'acct-1' },
        }), 'utf8').toString('base64');
        const legacy = {
            id: 'codex-profile',
            name: 'Codex',
            environmentVariables: {
                CODEX_MODEL_ASTRA: 'gpt-6.3-astra',
                CODEX_AUTH_JSON: placeholder,
                CODEX_AUTH_SAVED_AT: '1234',
            },
        };
        expect(vaultProfilesEqual([canonical], [legacy])).toBe(true);
        expect(vaultProfilesEqual([canonical], [{
            ...legacy,
            environmentVariables: { ...legacy.environmentVariables, CODEX_AUTH_JSON: Buffer.from('{"tokens":{}}').toString('base64') },
        }])).toBe(false);
    });

    it('republishes a remote Agy placeholder env once the local profile uses the account id', () => {
        const canonical = {
            id: 'agy-profile',
            name: 'Antigravity',
            environmentVariables: { AGY_AUTH_ACCOUNT_ID: 'user@example.test', HAPPY_PROXY_ROUTE: 'Relay Direct' },
        };
        const placeholder = Buffer.from(JSON.stringify({
            happyAgyAuthReference: { accountId: 'user@example.test' },
        }), 'utf8').toString('base64');
        const legacy = {
            id: 'agy-profile',
            name: 'Antigravity',
            environmentVariables: {
                AGY_AUTH_JSON: placeholder,
                AGY_AUTH_SAVED_AT: '1234',
                HAPPY_PROXY_ROUTE: 'Relay Direct',
            },
        };
        expect(vaultProfilesEqual([canonical], [legacy])).toBe(true);
        expect(vaultProfilesNeedAuthEnvCanonicalization([legacy], [canonical])).toBe(true);
        expect(vaultProfilesNeedAuthEnvCanonicalization([canonical], [canonical])).toBe(false);
        expect(vaultProfilesNeedAuthEnvCanonicalization([legacy], [legacy])).toBe(false);
        expect(vaultProfilesNeedAuthEnvCanonicalization(
            [{ ...legacy, name: 'Other' }],
            [canonical],
        )).toBe(false);
    });

    it('decides when an equal-version conflicting vault may be republished', () => {
        const a = { ...profileSnapshot([profile])[0] };
        const b = { ...a, environmentVariables: { ...a.environmentVariables, ANTHROPIC_MODEL: 'other' } };
        expect(decideVaultConflict({
            remoteSettingsVersion: 5, localSettingsVersion: 4,
            remoteProfiles: [a], localProfiles: [b], hasPendingProfileEdit: true,
        })).toBe('wait');
        expect(decideVaultConflict({
            remoteSettingsVersion: 4, localSettingsVersion: 5,
            remoteProfiles: [a], localProfiles: [b], hasPendingProfileEdit: false,
        })).toBe('publish');
        expect(decideVaultConflict({
            remoteSettingsVersion: 5, localSettingsVersion: 5,
            remoteProfiles: [a], localProfiles: [a], hasPendingProfileEdit: false,
        })).toBe('publish');
        expect(decideVaultConflict({
            remoteSettingsVersion: 5, localSettingsVersion: 5,
            remoteProfiles: [a], localProfiles: [b], hasPendingProfileEdit: false,
        })).toBe('wait');
        expect(decideVaultConflict({
            remoteSettingsVersion: 5, localSettingsVersion: 5,
            remoteProfiles: [a], localProfiles: [b], hasPendingProfileEdit: true,
        })).toBe('publish');
    });

    it('recognises a relay snapshot that already matches local profiles and daemon keys', async () => {
        const crypto = testCrypto();
        const accountSignSeed = nacl.randomBytes(32);
        const accountSign = nacl.sign.keyPair.fromSeed(accountSignSeed);
        const accountBox = nacl.box.keyPair();
        const machine = machineRecipient('tag-a', crypto);
        const built = await buildVaultSnapshot({
            profiles: [profile],
            memoryGitRemote: 'git@ssh.bitbucket.org:gnap/mymemory.git',
            settingsVersion: 3,
            accountSigningSecret: accountSignSeed,
            accountBoxPublicKey: accountBox.publicKey,
            machines: [machine.recipient],
            expectedVersion: 0,
        }, crypto);
        expect(built.payload.memoryGitRemote).toBe('git@ssh.bitbucket.org:gnap/mymemory.git');
        const local = {
            payload: built.payload,
            envelope: built.snapshot.envelope,
            profiles: built.payload.profiles,
            machineKeys: built.payload.machineKeys!,
            memoryGitRemote: 'git@ssh.bitbucket.org:gnap/mymemory.git',
        };
        expect(vaultSnapshotMatchesLocal(local)).toBe(true);
        expect(vaultSnapshotMatchesLocal({ ...local, memoryGitRemote: null })).toBe(false);
        expect(vaultSnapshotMatchesLocal({ ...local, memoryGitRemote: '  git@ssh.bitbucket.org:gnap/mymemory.git  ' })).toBe(true);
        expect(vaultSnapshotMatchesLocal({
            ...local,
            profiles: [{ ...built.payload.profiles[0], environmentVariables: { ANTHROPIC_MODEL: 'changed' } }],
        })).toBe(false);
        expect(vaultSnapshotMatchesLocal({
            ...local,
            machineKeys: { 'tag-a': encodeBase64(nacl.box.keyPair().publicKey) },
        })).toBe(false);
        expect(vaultSnapshotMatchesLocal({
            ...local,
            envelope: { wraps: built.snapshot.envelope.wraps.filter((wrap) => wrap.kind !== 'account') },
        })).toBe(false);
    });

    it('publishes and compares Smart Profile groups as part of the vault snapshot', async () => {
        const crypto = testCrypto();
        const accountSignSeed = nacl.randomBytes(32);
        const accountBox = nacl.box.keyPair();
        const machine = machineRecipient('tag-a', crypto);
        const smartProfiles: VaultSmartProfileGroup[] = [{
            id: 'group-1',
            name: 'Claude subscriptions',
            harness: 'claude',
            memberProfileIds: ['p1', 'p2'],
            strategy: 'priority',
            enabled: true,
        }];
        const built = await buildVaultSnapshot({
            profiles: [profile],
            smartProfiles,
            settingsVersion: 3,
            accountSigningSecret: accountSignSeed,
            accountBoxPublicKey: accountBox.publicKey,
            machines: [machine.recipient],
            expectedVersion: 0,
        }, crypto);
        expect(built.payload.smartProfiles).toEqual(smartProfiles);
        const local = {
            payload: built.payload,
            envelope: built.snapshot.envelope,
            profiles: built.payload.profiles,
            smartProfiles,
            machineKeys: built.payload.machineKeys!,
        };
        expect(vaultSnapshotMatchesLocal(local)).toBe(true);
        expect(vaultSnapshotCoversLocal(local)).toBe(true);

        const reordered: VaultSmartProfileGroup[] = [{ ...smartProfiles[0]!, memberProfileIds: ['p2', 'p1'] }];
        expect(vaultSnapshotMatchesLocal({ ...local, smartProfiles: reordered })).toBe(false);
        expect(vaultSnapshotCoversLocal({ ...local, smartProfiles: reordered })).toBe(false);
        expect(decideVaultConflict({
            remoteSettingsVersion: 3,
            localSettingsVersion: 3,
            remoteProfiles: built.payload.profiles,
            localProfiles: built.payload.profiles,
            remoteSmartProfiles: smartProfiles,
            localSmartProfiles: reordered,
            hasPendingProfileEdit: false,
        })).toBe('wait');
        expect(decideVaultConflict({
            remoteSettingsVersion: 3,
            localSettingsVersion: 3,
            remoteProfiles: built.payload.profiles,
            localProfiles: built.payload.profiles,
            remoteSmartProfiles: smartProfiles,
            localSmartProfiles: reordered,
            hasPendingProfileEdit: true,
        })).toBe('publish');
    });

    it('treats a relay snapshot with extra daemon wraps as covering local machines', async () => {
        const crypto = testCrypto();
        const accountSignSeed = nacl.randomBytes(32);
        const accountBox = nacl.box.keyPair();
        const machineA = machineRecipient('tag-a', crypto);
        const machineB = machineRecipient('tag-b', crypto);
        const built = await buildVaultSnapshot({
            profiles: [profile],
            settingsVersion: 3,
            accountSigningSecret: accountSignSeed,
            accountBoxPublicKey: accountBox.publicKey,
            machines: [machineA.recipient, machineB.recipient],
            expectedVersion: 0,
        }, crypto);
        const local = {
            payload: built.payload,
            envelope: built.snapshot.envelope,
            profiles: built.payload.profiles,
            machineKeys: { 'tag-a': machineA.recipient.vaultPublicKey },
        };
        expect(vaultSnapshotCoversLocal(local)).toBe(true);
        // A snapshot from an older App has no machineKeys in its signed payload; it cannot prove
        // this device's daemons still have wraps, so the newer App republishes to restore them.
        expect(vaultSnapshotCoversLocal({
            ...local,
            payload: { profiles: built.payload.profiles },
        })).toBe(false);
        expect(vaultSnapshotMatchesLocal({
            ...local,
            payload: { profiles: built.payload.profiles },
        })).toBe(false);
        expect(vaultSnapshotCoversLocal({
            ...local,
            machineKeys: {
                'tag-a': machineA.recipient.vaultPublicKey,
                'tag-b': encodeBase64(nacl.box.keyPair().publicKey),
            },
        })).toBe(false);
        expect(vaultSnapshotCoversLocal({
            ...local,
            machineKeys: {
                'tag-a': machineA.recipient.vaultPublicKey,
                'tag-c': encodeBase64(nacl.box.keyPair().publicKey),
            },
        })).toBe(false);
        expect(vaultSnapshotCoversLocal({
            ...local,
            profiles: [{ ...built.payload.profiles[0], name: 'Changed' }],
        })).toBe(false);
        expect(vaultSnapshotCoversLocal({
            ...local,
            envelope: { wraps: built.snapshot.envelope.wraps.filter((wrap) => wrap.kind !== 'account') },
        })).toBe(false);
    });

    it('publishes with CAS and surfaces a conflict snapshot', async () => {
        const crypto = testCrypto();
        const accountSignSeed = nacl.randomBytes(32);
        const accountSign = nacl.sign.keyPair.fromSeed(accountSignSeed);
        const accountBox = nacl.box.keyPair();
        const built = await buildVaultSnapshot({
            profiles: [profile],
            settingsVersion: 2,
            accountSigningSecret: accountSignSeed,
            accountBoxPublicKey: accountBox.publicKey,
            machines: [],
            expectedVersion: 1,
        }, crypto);
        const calls: Array<{ url: string; init?: RequestInit }> = [];
        const fetcher = (async (input: string, init?: RequestInit) => {
            calls.push({ url: input, init });
            return new Response(JSON.stringify({ version: 2 }), { status: 200, headers: { 'content-type': 'application/json' } });
        }) as unknown as typeof fetch;
        const published = await publishVaultSnapshot({
            relayUrl: 'https://relay.example/',
            accountPublicKey: accountSign.publicKey,
            expectedVersion: 1,
            snapshot: built.snapshot,
            fetch: fetcher,
        });
        expect(published).toEqual({ kind: 'published', version: 2 });
        expect(calls[0]?.url).toBe(`https://relay.example/vault/${built.vaultId}`);
        const body = JSON.parse(String(calls[0]?.init?.body));
        expect(body.expectedVersion).toBe(1);
        expect(body.accountPublicKey).toBe(encodeBase64(accountSign.publicKey));
        expect(body.envelope).toEqual(built.snapshot.envelope);

        const conflictFetcher = (async () => new Response(JSON.stringify({
            version: 4,
            envelope: built.snapshot.envelope,
            proof: built.snapshot.proof,
        }), { status: 409, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
        const conflict = await publishVaultSnapshot({
            relayUrl: 'https://relay.example',
            accountPublicKey: accountSign.publicKey,
            expectedVersion: 1,
            snapshot: built.snapshot,
            fetch: conflictFetcher,
        });
        expect(conflict).toEqual({ kind: 'conflict', version: 4, snapshot: { ...built.snapshot, version: 4 } });

        const missingFetcher = (async () => new Response('', { status: 404 })) as unknown as typeof fetch;
        expect(await fetchVaultSnapshot({ relayUrl: 'https://relay.example', vaultId: built.vaultId, fetch: missingFetcher })).toBeNull();

        // A signed read against an older relay can fail at CORS before a response exists; the
        // unsigned fallback keeps vault publishing working during an App-first rollout.
        let attempts = 0;
        const fallbackFetcher = (async (_url: string, init?: RequestInit) => {
            attempts += 1;
            if (attempts === 1) {
                expect(init?.headers).toBeDefined();
                throw new TypeError('Failed to fetch');
            }
            expect(init).toBeUndefined();
            return new Response(JSON.stringify(built.snapshot), { status: 200 });
        }) as unknown as typeof fetch;
        expect((await fetchVaultSnapshot({
            relayUrl: 'https://relay.example',
            vaultId: built.vaultId,
            accountSigningSecret: accountSignSeed,
            crypto,
            fetch: fallbackFetcher,
        }))?.version).toBe(2);
        expect(attempts).toBe(2);
    });

    it('signs authenticated vault reads with the account key', async () => {
        const crypto = testCrypto();
        const seed = nacl.randomBytes(32);
        const pair = nacl.sign.keyPair.fromSeed(seed);
        const headers = await vaultReadHeaders('a'.repeat(64), seed, crypto);
        const at = Number(headers['x-happy-account-at']);
        expect(headers['x-happy-account-pub']).toBe(encodeBase64(pair.publicKey));
        expect(nacl.sign.detached.verify(
            new TextEncoder().encode(vaultReadMessage('a'.repeat(64), at)),
            decodeBase64(headers['x-happy-account-sig']),
            pair.publicKey,
        )).toBe(true);
    });

    it('notifies only when the vault conflict state actually changes', () => {
        let notifications = 0;
        const unsubscribe = subscribeProfileVaultConflict(() => { notifications += 1; });
        try {
            const conflict = {
                reason: 'remote-newer' as const,
                remoteSettingsVersion: 7,
                localSettingsVersion: 5,
                at: 1,
            };
            setProfileVaultConflict(conflict);
            expect(getProfileVaultConflict()).toEqual(conflict);
            setProfileVaultConflict({ ...conflict, at: 2 });
            expect(notifications).toBe(1);
            setProfileVaultConflict({
                ...conflict,
                reason: 'profiles-differ',
                remoteSettingsVersion: 5,
            });
            expect(notifications).toBe(2);
            setProfileVaultConflict(null);
            expect(getProfileVaultConflict()).toBeNull();
            expect(notifications).toBe(3);
        } finally {
            setProfileVaultConflict(null);
            unsubscribe();
        }
    });

    it('hashes the account public key into the vault id deterministically', async () => {
        const crypto = testCrypto();
        const publicKey = new Uint8Array(32).fill(9);
        expect(await vaultIdForPublicKey(publicKey, crypto)).toBe(encodeHex(new Uint8Array(createHash('sha256').update(publicKey).digest())).toLowerCase());
    });
});
