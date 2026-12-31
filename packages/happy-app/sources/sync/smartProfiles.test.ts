import { describe, expect, it } from 'vitest';
import type { AIBackendProfile } from './settings';
import type { ProviderUsageEntry } from './providerUsage';
import {
    builtInSmartProfileId,
    findSmartProfileChoice,
    getSmartProfileChoices,
    mostConfidentSmartProfileMember,
    isSmartProfileIdValidForAgent,
    resolveMessageSmartProfileId,
    smartProfileHarnessForAgent,
    smartProfileHarnessFromId,
} from './smartProfiles';

function profile(id: string, agent: 'claude' | 'codex' | 'agy', name = id): AIBackendProfile {
    return {
        id,
        name,
        environmentVariables: [],
        compatibility: {
            claude: agent === 'claude',
            codex: agent === 'codex',
            cursor: false,
            gemini: agent === 'agy',
            agy: agent === 'agy',
        },
        isBuiltIn: false,
        createdAt: 0,
        updatedAt: 0,
        version: '1.0.0',
    } as AIBackendProfile;
}

const claudeA = profile('claude-a', 'claude', 'Claude Work');
const claudeB = profile('claude-b', 'claude', 'Claude Personal');
const codexC = profile('codex-c', 'codex', 'Codex Work');

describe('Smart Profile helpers', () => {
    it('maps only legacy profile harnesses', () => {
        expect(smartProfileHarnessForAgent('claude')).toBe('claude');
        expect(smartProfileHarnessForAgent('codex')).toBe('codex');
        expect(smartProfileHarnessForAgent('agy')).toBe('agy');
        expect(smartProfileHarnessForAgent('cursor')).toBeUndefined();
        expect(smartProfileHarnessForAgent('happy-agent')).toBeUndefined();
        expect(smartProfileHarnessFromId(builtInSmartProfileId('claude'))).toBe('claude');
        expect(smartProfileHarnessFromId('legacy-group')).toBeUndefined();
    });

    it('offers one built-in choice per harness over all compatible profiles', () => {
        const choices = getSmartProfileChoices('claude', [claudeA, claudeB, codexC]);
        expect(choices).toHaveLength(1);
        expect(choices[0]).toMatchObject({
            id: 'happy-smart:claude',
            harness: 'claude',
        });
        expect(choices[0]!.members.map((member) => member.id)).toEqual(['claude-a', 'claude-b']);
        expect(findSmartProfileChoice('happy-smart:claude', 'claude', [claudeA, claudeB])).not.toBeNull();
        expect(findSmartProfileChoice('happy-smart:codex', 'claude', [claudeA, claudeB])).toBeNull();
    });

    it('hides Smart Profile until a harness has more than one compatible profile', () => {
        expect(getSmartProfileChoices('claude', [claudeA, codexC])).toEqual([]);
        expect(getSmartProfileChoices('codex', [claudeA, claudeB])).toEqual([]);
        expect(getSmartProfileChoices('cursor', [claudeA, claudeB])).toEqual([]);
    });

    it('resolves the built-in id a message should carry, with metadata fallback', () => {
        const profiles = [claudeA, claudeB, codexC];
        expect(resolveMessageSmartProfileId({
            smartProfileId: 'happy-smart:claude',
            metadata: { flavor: 'claude' },
        }, profiles)).toBe('happy-smart:claude');
        expect(resolveMessageSmartProfileId({
            metadata: { flavor: 'claude', currentSmartProfileId: 'happy-smart:claude' },
        }, profiles)).toBe('happy-smart:claude');
        expect(resolveMessageSmartProfileId({
            smartProfileId: null,
            metadata: { flavor: 'claude', currentSmartProfileId: 'happy-smart:claude' },
        }, profiles)).toBeNull();
        expect(resolveMessageSmartProfileId({
            smartProfileId: 'happy-smart:claude',
            metadata: { flavor: 'codex' },
        }, profiles)).toBeNull();
        expect(resolveMessageSmartProfileId({
            smartProfileId: 'legacy-group',
            metadata: { flavor: 'claude' },
        }, profiles)).toBeNull();
        expect(resolveMessageSmartProfileId({
            smartProfileId: 'happy-smart:claude',
            metadata: { flavor: 'claude' },
        }, [codexC])).toBeNull();
    });

    it('validates a Smart Profile id against the agent and profiles', () => {
        expect(isSmartProfileIdValidForAgent('happy-smart:claude', 'claude', [claudeA])).toBe(true);
        expect(isSmartProfileIdValidForAgent('happy-smart:claude', 'codex', [claudeA])).toBe(false);
        expect(isSmartProfileIdValidForAgent('happy-smart:agy', 'agy', [claudeA])).toBe(false);
    });
});

describe('Smart Profile cached usage ranking', () => {
    it('ranks the member with the most remaining plan quota', () => {
        const usage: ProviderUsageEntry[] = [
            {
                providerId: 'claude:claude-a',
                profileId: 'claude-a',
                harness: 'claude',
                windows: [{ id: 'five-hour', kind: 'session', usedPercent: 70 }],
                credits: { hasCredits: false, unlimited: false },
                refreshedAt: 10,
            },
            {
                providerId: 'claude:claude-b',
                profileId: 'claude-b',
                harness: 'claude',
                windows: [{ id: 'five-hour', kind: 'session', usedPercent: 10 }],
                credits: { hasCredits: false, unlimited: false },
                refreshedAt: 10,
            },
        ];
        expect(mostConfidentSmartProfileMember([claudeA, claudeB], usage, 1_000)?.id).toBe('claude-b');
    });

    it('ignores unknown and blocked members', () => {
        const usage: ProviderUsageEntry[] = [
            {
                providerId: 'claude:claude-a',
                profileId: 'claude-a',
                harness: 'claude',
                windows: [{ id: 'five-hour', kind: 'session', usedPercent: 100, resetsAt: 2_000 }],
                refreshedAt: 10,
            },
        ];
        expect(mostConfidentSmartProfileMember([claudeA, claudeB], usage, 1_000)).toBeNull();
    });
});
