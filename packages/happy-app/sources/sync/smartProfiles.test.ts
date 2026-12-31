import { describe, expect, it } from 'vitest';
import type { AIBackendProfile, SmartProfileGroup } from './settings';
import {
    getSmartProfileChoices,
    resolveMessageSmartProfileId,
    smartProfileHarnessForAgent,
    vaultSmartProfileGroups,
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

function group(overrides: Partial<SmartProfileGroup> = {}): SmartProfileGroup {
    return {
        id: 'group-1',
        name: 'Claude subscriptions',
        harness: 'claude',
        memberProfileIds: ['claude-a', 'claude-b'],
        strategy: 'priority',
        enabled: true,
        ...overrides,
    };
}

describe('Smart Profile helpers', () => {
    it('maps only legacy profile harnesses', () => {
        expect(smartProfileHarnessForAgent('claude')).toBe('claude');
        expect(smartProfileHarnessForAgent('codex')).toBe('codex');
        expect(smartProfileHarnessForAgent('agy')).toBe('agy');
        expect(smartProfileHarnessForAgent('cursor')).toBeUndefined();
        expect(smartProfileHarnessForAgent('happy-agent')).toBeUndefined();
    });

    it('lists only groups for the agent harness and marks unusable groups unavailable', () => {
        const groups = [
            group(),
            group({ id: 'disabled', enabled: false }),
            group({ id: 'empty', memberProfileIds: ['codex-c'] }),
            group({ id: 'codex', harness: 'codex', memberProfileIds: ['codex-c'] }),
        ];
        const choices = getSmartProfileChoices(groups, 'claude', [claudeA, claudeB, codexC]);
        expect(choices.map((choice) => [choice.group.id, choice.available, choice.reason])).toEqual([
            ['group-1', true, undefined],
            ['disabled', false, 'disabled'],
            ['empty', false, 'no-members'],
        ]);
    });

    it('resolves the group a legacy message should carry, with metadata fallback', () => {
        const groups = [group()];
        const profiles = [claudeA, claudeB, codexC];
        expect(resolveMessageSmartProfileId({
            smartProfileId: 'group-1',
            metadata: { flavor: 'claude' },
        }, groups, profiles)).toBe('group-1');
        expect(resolveMessageSmartProfileId({
            metadata: { flavor: 'claude', currentSmartProfileId: 'group-1' },
        }, groups, profiles)).toBe('group-1');
        expect(resolveMessageSmartProfileId({
            smartProfileId: null,
            metadata: { flavor: 'claude', currentSmartProfileId: 'group-1' },
        }, groups, profiles)).toBeNull();
        expect(resolveMessageSmartProfileId({
            smartProfileId: 'group-1',
            metadata: { flavor: 'codex' },
        }, groups, profiles)).toBeNull();
        expect(resolveMessageSmartProfileId({
            smartProfileId: 'gone',
            metadata: { flavor: 'claude' },
        }, groups, profiles)).toBeNull();
    });

    it('normalizes groups for vault publication without changing priority order', () => {
        const groups = [
            group({
                memberProfileIds: ['claude-b', 'claude-b', 'codex-c', 'missing', 'claude-a'],
                name: '  Claude  ',
            }),
            group({ id: 'empty', memberProfileIds: ['codex-c'] }),
        ];
        expect(vaultSmartProfileGroups(groups, [claudeA, claudeB, codexC])).toEqual([
            {
                id: 'group-1',
                name: 'Claude',
                harness: 'claude',
                memberProfileIds: ['claude-b', 'claude-a'],
                strategy: 'priority',
                enabled: true,
            },
        ]);
    });
});
