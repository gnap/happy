import { describe, expect, it } from 'vitest';
import {
    agentHarnessConfigResponseSchema,
    agentHarnessConfigSupportsProviderSwitching,
    agentProviderActiveProfileName,
    agentProviderSwitchWillResetContext,
    listAgentProviderChoices,
    resolveAgentProviderChoice,
} from './config';

const config = agentHarnessConfigResponseSchema.parse({
    config: {
        capabilities: ['route-switch', 'context-handoff', 'read-history'],
        defaults: { providerId: 'happy', modelId: 'claude-sonnet-5', effort: 'medium', permissionMode: 'auto' },
        providers: {
            happy: {
                enabled: true,
                name: 'Happy Agent',
                type: 'claude',
                harness: 'happy',
                compatibility: 'claude',
                kind: 'profile',
                models: [{ enabled: true, id: 'claude-sonnet-5', name: 'Sonnet' }],
            },
            'happy-profile:claude-work': {
                enabled: true,
                name: 'Claude Work',
                type: 'claude',
                harness: 'happy',
                compatibility: 'claude',
                profileId: 'claude-work',
                kind: 'profile',
                legacyAliases: ['happy'],
                availability: { available: true },
                capabilities: ['route-switch'],
                models: [
                    { enabled: true, id: 'claude-sonnet-5', name: 'Sonnet' },
                    { enabled: false, id: 'claude-hidden' },
                ],
            },
            'happy-profile:claude-personal': {
                enabled: true,
                name: 'Claude Personal',
                type: 'claude',
                harness: 'happy',
                compatibility: 'claude',
                profileId: 'claude-personal',
                kind: 'profile',
                availability: { available: true },
                models: [{ enabled: true, id: 'claude-sonnet-5', name: 'Sonnet' }],
            },
            'happy-profile:codex-work': {
                enabled: true,
                name: 'Codex Work',
                type: 'codex',
                harness: 'happy',
                compatibility: 'codex',
                profileId: 'codex-work',
                kind: 'profile',
                availability: { available: true },
                models: [{ enabled: true, id: 'gpt-5.5', name: 'Sol' }],
            },
            'happy-profile:broken': {
                enabled: false,
                name: 'Broken',
                type: 'claude',
                profileId: 'broken',
                kind: 'profile',
                availability: { available: false, reason: 'Missing key.' },
                models: [],
            },
            'happy-smart:claude': {
                enabled: true,
                name: 'Smart Claude',
                type: 'smart_profile',
                harness: 'happy',
                compatibility: 'claude',
                kind: 'smart_profile',
                availability: { available: true },
                memberProfileIds: ['claude-work', 'claude-personal'],
                memberProviderIds: ['happy-profile:claude-work', 'happy-profile:claude-personal'],
                models: [{ enabled: true, id: 'claude-sonnet-5', name: 'Sonnet' }],
            },
        },
    },
}).config;

describe('Agent provider config projection', () => {
    it('projects secret-free choices with Smart Profile first and availability reasons', () => {
        expect(agentHarnessConfigSupportsProviderSwitching(config)).toBe(true);
        const choices = listAgentProviderChoices(config);
        expect(choices.map((choice) => choice.id)).toEqual([
            'happy-smart:claude',
            'happy-profile:claude-work',
            'happy-profile:claude-personal',
            'happy-profile:codex-work',
            'happy-profile:broken',
        ]);
        expect(choices[0]).toMatchObject({
            kind: 'smart_profile',
            memberProfileIds: ['claude-work', 'claude-personal'],
            available: true,
        });
        expect(choices[1]).toMatchObject({
            kind: 'profile',
            profileId: 'claude-work',
            legacyAliases: ['happy'],
            models: [{ key: 'claude-sonnet-5', name: 'Sonnet' }],
        });
        expect(choices[4]).toMatchObject({
            available: false,
            unavailableReason: 'Missing key.',
        });
    });

    it('maps the legacy happy selection to the active profile entry', () => {
        expect(resolveAgentProviderChoice(config, 'happy', 'claude-work')).toMatchObject({
            id: 'happy-profile:claude-work',
            name: 'Claude Work',
        });
        expect(resolveAgentProviderChoice(config, 'happy-profile:codex-work', 'claude-work'))
            .toMatchObject({ id: 'happy-profile:codex-work', providerType: 'codex' });
        expect(resolveAgentProviderChoice(config, 'happy-profile:deleted', null)).toMatchObject({
            id: 'happy-profile:deleted',
            available: false,
        });
    });

    it('keeps same-family switches compatible and marks cross-family/openai-compatible as reset', () => {
        const claudeWork = resolveAgentProviderChoice(config, 'happy-profile:claude-work', null)!;
        const claudePersonal = resolveAgentProviderChoice(config, 'happy-profile:claude-personal', null)!;
        const codex = resolveAgentProviderChoice(config, 'happy-profile:codex-work', null)!;
        expect(agentProviderSwitchWillResetContext(claudeWork, claudePersonal)).toBe(false);
        expect(agentProviderSwitchWillResetContext(claudeWork, codex)).toBe(true);
        expect(agentProviderSwitchWillResetContext(
            { id: 'a', compatibility: 'openai_compatible' },
            { id: 'b', compatibility: 'openai_compatible' },
        )).toBe(true);
        expect(agentProviderSwitchWillResetContext(claudeWork, claudeWork)).toBe(false);
    });

    it('resolves the active Smart Profile member name from the directory or local profiles', () => {
        expect(agentProviderActiveProfileName(config, [], 'claude-personal')).toBe('Claude Personal');
        expect(agentProviderActiveProfileName(null, [{ id: 'p1', name: 'Local' }], 'p1')).toBe('Local');
        expect(agentProviderActiveProfileName(config, [], null)).toBeNull();
    });

    it('does not enable the selector for a legacy config without capabilities or profile entries', () => {
        const legacy = agentHarnessConfigResponseSchema.parse({
            config: {
                providers: {
                    happy: { enabled: true, name: 'Happy Agent', type: 'claude', models: [] },
                },
            },
        }).config;
        expect(agentHarnessConfigSupportsProviderSwitching(legacy)).toBe(false);
        expect(listAgentProviderChoices(legacy)).toEqual([]);
    });
});
