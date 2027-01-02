import { beforeEach, describe, expect, it, vi } from 'vitest';

const { state } = vi.hoisted(() => ({
    state: {
        entries: [] as Array<{ id: string; localId: string; dir: 'in' | 'out'; at: number; c: string }>,
    },
}));

const KEY = new Uint8Array(32).fill(9);

vi.mock('@/configuration', () => ({
    configuration: {
        serverUrl: 'https://server.test',
        happyHomeDir: '/tmp/happy-fetch-profile-test',
    },
}));

vi.mock('@/persistence', () => ({
    readCredentials: vi.fn(async () => ({
        token: 'token',
        encryption: {
            type: 'dataKey',
            publicKey: new Uint8Array(32),
            machineKey: new Uint8Array(32),
        },
    })),
}));

vi.mock('@/daemon/sendA2aMessage', () => ({
    readDaemonSessionKey: vi.fn(async () => KEY),
}));

vi.mock('@/api/sessionLog', () => ({
    readSessionLogPage: vi.fn(() => ({
        entries: state.entries,
        cursor: '0:0',
        older: '0:0',
        hasNewer: false,
        hasOlder: false,
        reset: false,
    })),
}));

vi.mock('@/ui/logger', () => ({
    logger: { debug: vi.fn(), warn: vi.fn(), info: vi.fn(), error: vi.fn() },
}));

import { encodeBase64, encrypt } from '@/api/encryption';
import { fetchSessionProfileMeta, recoverProfileWithVault } from './fetchSessionProfileMeta';

function entry(id: string, meta: Record<string, unknown>): typeof state.entries[number] {
    return {
        id,
        localId: id,
        dir: 'in',
        at: 1,
        c: encodeBase64(encrypt(KEY, 'dataKey', { role: 'user', meta })),
    };
}

describe('fetchSessionProfileMeta', () => {
    beforeEach(() => {
        state.entries = [];
    });

    it('recovers the newest profile from the local log, not the oldest page entry', async () => {
        state.entries = [
            entry('old', { profileId: 'profile-old', environmentVariables: { ANTHROPIC_AUTH_TOKEN: 'old' } }),
            entry('new', { profileId: 'profile-new', environmentVariables: { ANTHROPIC_AUTH_TOKEN: 'new' } }),
        ];
        expect(await fetchSessionProfileMeta('session', 'site', 'tag')).toMatchObject({
            profileId: 'profile-new',
            environmentVariables: { ANTHROPIC_AUTH_TOKEN: 'new' },
        });
    });

    it('skips a newer profile-less message and still recovers the older env-bearing profile', async () => {
        state.entries = [
            entry('env', { profileId: 'profile-last', environmentVariables: { ANTHROPIC_AUTH_TOKEN: 'last' } }),
            entry('bare', { profileId: null }),
        ];
        expect(await fetchSessionProfileMeta('session', 'site', 'tag')).toMatchObject({
            profileId: 'profile-last',
            environmentVariables: { ANTHROPIC_AUTH_TOKEN: 'last' },
        });
    });

    it('recovers the newest Smart Profile group and tier from message meta', async () => {
        state.entries = [
            entry('old', { profileId: 'profile-old', environmentVariables: { ANTHROPIC_AUTH_TOKEN: 'old' } }),
            entry('smart', { smartProfileId: 'group-1', model: 'opus' }),
        ];
        expect(await fetchSessionProfileMeta('session', 'site', 'tag')).toMatchObject({
            smartProfileId: 'group-1',
            smartProfileTier: 'opus',
        });
    });

    it('keeps the Smart Profile selection when refreshing the vault environment', () => {
        const recovered = recoverProfileWithVault(
            {
                profileId: 'profile-1',
                smartProfileId: 'group-1',
                smartProfileTier: 'opus',
                environmentVariables: { ANTHROPIC_AUTH_TOKEN: 'old' },
            },
            () => ({
                id: 'profile-1',
                name: 'Profile One',
                environmentVariables: { ANTHROPIC_AUTH_TOKEN: 'new' },
            }),
        );
        expect(recovered).toMatchObject({
            profileId: 'profile-1',
            smartProfileId: 'group-1',
            smartProfileTier: 'opus',
            environmentVariables: {
                ANTHROPIC_AUTH_TOKEN: 'new',
                HAPPY_INITIAL_PROFILE_ID: 'profile-1',
            },
        });
    });

    it('prefers the current vault profile environment when recovering a session for restart', () => {
        const lookedUp: string[] = [];
        const recovered = recoverProfileWithVault(
            {
                profileId: 'profile-1',
                environmentVariables: {
                    AGY_AUTH_JSON: 'stale-placeholder',
                    ANTHROPIC_AUTH_TOKEN: 'old-secret',
                    HAPPY_PROXY_ROUTE: 'Old Route',
                },
                proxyViaRelay: false,
            },
            (profileId) => {
                lookedUp.push(profileId);
                return {
                    id: 'profile-1',
                    name: 'Profile One',
                    environmentVariables: {
                        AGY_AUTH_ACCOUNT_ID: 'user@example.test',
                        HAPPY_PROXY_ROUTE: 'Relay Direct',
                    },
                    proxyViaRelay: true,
                };
            },
        );
        expect(lookedUp).toEqual(['profile-1']);
        expect(recovered).toEqual({
            profileId: 'profile-1',
            environmentVariables: {
                AGY_AUTH_ACCOUNT_ID: 'user@example.test',
                HAPPY_PROXY_ROUTE: 'Relay Direct',
                HAPPY_INITIAL_PROFILE_ID: 'profile-1',
            },
            proxyViaRelay: true,
        });
    });

    it('keeps caller-provided environment when no profile id is present', () => {
        let lookedUp = false;
        const recovered = recoverProfileWithVault(
            {
                environmentVariables: { AGY_AUTH_ACCOUNT_ID: 'direct@example.test' },
                proxyViaRelay: false,
            },
            () => {
                lookedUp = true;
                return null;
            },
        );
        expect(lookedUp).toBe(false);
        expect(recovered).toEqual({
            profileId: null,
            environmentVariables: { AGY_AUTH_ACCOUNT_ID: 'direct@example.test' },
            proxyViaRelay: false,
        });
    });

    it('recovers the profile id carried inside caller environment and prefers its vault', () => {
        const lookedUp: string[] = [];
        const recovered = recoverProfileWithVault(
            {
                environmentVariables: {
                    HAPPY_INITIAL_PROFILE_ID: 'profile-1',
                    ANTHROPIC_AUTH_TOKEN: 'old-secret',
                },
                proxyViaRelay: false,
            },
            (profileId) => {
                lookedUp.push(profileId);
                return {
                    id: profileId,
                    name: 'Profile One',
                    environmentVariables: { ANTHROPIC_AUTH_TOKEN: 'fresh-secret' },
                    proxyViaRelay: true,
                };
            },
        );
        expect(lookedUp).toEqual(['profile-1']);
        expect(recovered).toEqual({
            profileId: 'profile-1',
            environmentVariables: {
                ANTHROPIC_AUTH_TOKEN: 'fresh-secret',
                HAPPY_INITIAL_PROFILE_ID: 'profile-1',
            },
            proxyViaRelay: true,
        });
    });

    it('falls back to the recovered environment when the vault profile is missing', () => {
        const recovered = recoverProfileWithVault(
            {
                profileId: 'deleted-profile',
                environmentVariables: { ANTHROPIC_AUTH_TOKEN: 'old-secret' },
                proxyViaRelay: null,
            },
            () => null,
        );
        expect(recovered).toEqual({
            profileId: 'deleted-profile',
            environmentVariables: { ANTHROPIC_AUTH_TOKEN: 'old-secret' },
            proxyViaRelay: null,
        });
    });

    it('resolves a profileId-only ask from the vault without caller env', () => {
        const lookedUp: string[] = [];
        const recovered = recoverProfileWithVault(
            { profileId: 'profile-1', proxyViaRelay: true },
            (profileId) => {
                lookedUp.push(profileId);
                return {
                    id: profileId,
                    name: 'Profile One',
                    environmentVariables: { ANTHROPIC_AUTH_TOKEN: 'fresh-secret' },
                    proxyViaRelay: false,
                };
            },
        );
        expect(lookedUp).toEqual(['profile-1']);
        expect(recovered).toEqual({
            profileId: 'profile-1',
            environmentVariables: {
                ANTHROPIC_AUTH_TOKEN: 'fresh-secret',
                HAPPY_INITIAL_PROFILE_ID: 'profile-1',
            },
            proxyViaRelay: false,
        });
    });

    it('prefers caller fallback env when profileEnvFallback is set', () => {
        let lookedUp = false;
        const recovered = recoverProfileWithVault(
            {
                profileId: 'profile-1',
                profileEnvFallback: true,
                environmentVariables: {
                    ANTHROPIC_AUTH_TOKEN: 'caller-secret',
                    HAPPY_INITIAL_PROFILE_ID: 'profile-1',
                },
                proxyViaRelay: true,
            },
            () => {
                lookedUp = true;
                return {
                    id: 'profile-1',
                    name: 'Profile One',
                    environmentVariables: { ANTHROPIC_AUTH_TOKEN: 'vault-secret' },
                };
            },
        );
        expect(lookedUp).toBe(false);
        expect(recovered).toEqual({
            profileId: 'profile-1',
            environmentVariables: {
                ANTHROPIC_AUTH_TOKEN: 'caller-secret',
                HAPPY_INITIAL_PROFILE_ID: 'profile-1',
            },
            proxyViaRelay: true,
        });
    });

    it('keeps an explicit null profile as no profile instead of recovering one', () => {
        let lookedUp = false;
        const recovered = recoverProfileWithVault(
            { profileId: null },
            () => {
                lookedUp = true;
                return null;
            },
        );
        expect(lookedUp).toBe(false);
        expect(recovered).toEqual({
            profileId: null,
            environmentVariables: null,
            proxyViaRelay: null,
        });
    });

    it('keeps the newest profile id but finds its env in an older message', async () => {
        state.entries = [
            entry('env', { profileId: 'profile-last', environmentVariables: { ANTHROPIC_AUTH_TOKEN: 'last' } }),
            entry('newer', { profileId: 'profile-last' }),
        ];
        expect(await fetchSessionProfileMeta('session', 'site', 'tag')).toMatchObject({
            profileId: 'profile-last',
            environmentVariables: { ANTHROPIC_AUTH_TOKEN: 'last' },
        });
    });

    it('does not borrow env from an older different profile', async () => {
        state.entries = [
            entry('older', { profileId: 'profile-old', environmentVariables: { ANTHROPIC_AUTH_TOKEN: 'old' } }),
            entry('newer', { profileId: 'profile-new' }),
        ];
        expect(await fetchSessionProfileMeta('session', 'site', 'tag')).toMatchObject({
            profileId: 'profile-new',
            environmentVariables: null,
        });
    });
});
