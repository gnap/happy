import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    selectDaemonSmartProfileDetailed: vi.fn(),
}));

vi.mock('@/daemon/unixSocketClient', () => ({
    selectDaemonSmartProfileDetailed: mocks.selectDaemonSmartProfileDetailed,
}));

import {
    LegacySmartProfileError,
    applySmartProfileSelectionToMeta,
    isLegacySmartProfileAutoTurn,
    resolveSmartProfileMetaForTurn,
} from './legacy';

const selection = {
    groupId: 'group-1',
    harness: 'claude',
    tier: 'opus',
    profile: {
        id: 'profile-b',
        name: 'Personal',
        environmentVariables: { ANTHROPIC_AUTH_TOKEN: 'token-b' },
        proxyViaRelay: true,
    },
    reason: 'priority' as const,
    blocked: [{ profileId: 'profile-a', reason: 'usage_limit' }],
};

describe('legacy Smart Profile helpers', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('ignores messages without a smartProfileId field', async () => {
        await expect(resolveSmartProfileMetaForTurn({
            meta: { profileId: 'profile-a' },
            harness: 'claude',
        })).resolves.toEqual({ handled: false });
        expect(mocks.selectDaemonSmartProfileDetailed).not.toHaveBeenCalled();
    });

    it('treats explicit null/empty as leaving the group', async () => {
        await expect(resolveSmartProfileMetaForTurn({
            meta: { smartProfileId: null },
            harness: 'claude',
        })).resolves.toMatchObject({ handled: true, smartProfileId: null });
        await expect(resolveSmartProfileMetaForTurn({
            meta: { smartProfileId: '  ' },
            harness: 'claude',
        })).resolves.toMatchObject({ handled: true, smartProfileId: null });
    });

    it('asks the daemon for a member and patches concrete profile fields into the meta', async () => {
        mocks.selectDaemonSmartProfileDetailed.mockResolvedValue({ ok: true, selection });
        const resolution = await resolveSmartProfileMetaForTurn({
            meta: { smartProfileId: 'group-1', model: 'opus' },
            harness: 'claude',
            currentProfileId: 'profile-a',
        });
        expect(mocks.selectDaemonSmartProfileDetailed).toHaveBeenCalledWith({
            groupId: 'group-1',
            harness: 'claude',
            tier: 'opus',
            currentProfileId: 'profile-a',
            mode: 'human',
        });
        expect(resolution).toMatchObject({
            handled: true,
            smartProfileId: 'group-1',
            meta: {
                smartProfileId: 'group-1',
                profileId: 'profile-b',
                environmentVariables: { ANTHROPIC_AUTH_TOKEN: 'token-b' },
                profileEnvFallback: true,
                proxyViaRelay: true,
            },
        });
    });

    it('uses auto mode for background/A2A turns', async () => {
        mocks.selectDaemonSmartProfileDetailed.mockResolvedValue({ ok: true, selection });
        expect(isLegacySmartProfileAutoTurn({ origin: 'a2a' })).toBe(true);
        expect(isLegacySmartProfileAutoTurn({ bridgeTurn: {} })).toBe(true);
        expect(isLegacySmartProfileAutoTurn({})).toBe(false);
        await resolveSmartProfileMetaForTurn({
            meta: { smartProfileId: 'group-1', origin: 'a2a' },
            harness: 'claude',
        });
        expect(mocks.selectDaemonSmartProfileDetailed).toHaveBeenCalledWith(expect.objectContaining({ mode: 'auto' }));
    });

    it('surfaces daemon failures with blocker details', async () => {
        mocks.selectDaemonSmartProfileDetailed.mockResolvedValue({
            ok: false,
            error: 'no member',
            blocked: [{ profileId: 'profile-a', reason: 'usage_limit' }],
        });
        await expect(resolveSmartProfileMetaForTurn({
            meta: { smartProfileId: 'group-1' },
            harness: 'claude',
        })).rejects.toMatchObject({
            name: 'LegacySmartProfileError',
            groupId: 'group-1',
            blocked: [{ profileId: 'profile-a', reason: 'usage_limit' }],
        });
        await expect(resolveSmartProfileMetaForTurn({
            meta: { smartProfileId: 'group-1' },
            harness: 'claude',
        })).rejects.toBeInstanceOf(LegacySmartProfileError);
    });

    it('patches a meta object without mutating the original', () => {
        const original = { smartProfileId: 'group-1', profileId: 'profile-a' };
        const patched = applySmartProfileSelectionToMeta(original, selection);
        expect(patched).toMatchObject({
            profileId: 'profile-b',
            environmentVariables: { ANTHROPIC_AUTH_TOKEN: 'token-b' },
            profileEnvFallback: true,
            smartProfileId: 'group-1',
            proxyViaRelay: true,
        });
        expect(original.profileId).toBe('profile-a');
    });
});
