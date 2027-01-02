import { describe, expect, it } from 'vitest';
import type { AIBackendProfile } from './settings';
import { authenticatedProviderProfiles, mergeProviderUsageEntries, providerProfileSignature, type ProviderUsageEntry } from './providerUsage';

function profile(overrides: Partial<AIBackendProfile>): AIBackendProfile {
    return {
        id: 'p1',
        name: 'Profile',
        environmentVariables: [],
        compatibility: { claude: false, codex: true, cursor: false, gemini: false, agy: false },
        isBuiltIn: false,
        createdAt: 0,
        updatedAt: 0,
        version: '1.0.0',
        ...overrides,
    };
}

describe('authenticatedProviderProfiles', () => {
    it('selects only login-backed Codex and Antigravity profiles', () => {
        const profiles = [
            profile({
                id: 'codex-login',
                codexConfig: { auth: { accountId: 'acct-1', savedAt: 1 } },
            }),
            profile({
                id: 'codex-api',
                codexConfig: { apiKey: 'sk-not-selected', baseUrl: 'https://example.test' },
            }),
            profile({
                id: 'agy-login',
                compatibility: { claude: false, codex: false, cursor: false, gemini: false, agy: true },
                agyConfig: { auth: { tokenJson: '{"token":{"access_token":"x"}}', savedAt: 1 } },
            }),
            profile({
                id: 'agy-api',
                compatibility: { claude: false, codex: false, cursor: false, gemini: false, agy: true },
                agyConfig: { apiKey: 'gemini-key' },
            }),
            profile({
                id: 'agy-local',
                compatibility: { claude: false, codex: false, cursor: false, gemini: false, agy: true },
                environmentVariables: [{ name: 'HAPPY_PROXY_ROUTE', value: 'Relay Direct' }],
                proxyRoute: 'Relay Direct',
            }),
        ];
        const selected = authenticatedProviderProfiles(profiles);
        expect(selected.map((entry) => [entry.profileId, entry.harness])).toEqual([
            ['codex-login', 'codex'],
            ['agy-login', 'agy'],
            ['agy-local', 'agy'],
        ]);
        expect(selected[0]!.environmentVariables.CODEX_AUTH_ACCOUNT_ID).toBe('acct-1');
        expect(selected[1]!.environmentVariables.AGY_AUTH_JSON).toBeTruthy();
        expect(selected[2]!.environmentVariables.HAPPY_PROXY_ROUTE).toBe('Relay Direct');
    });

    it('merges repeated provider readings from two machines by freshness', () => {
        const base: ProviderUsageEntry = {
            providerId: 'codex:work',
            profileId: 'work',
            harness: 'codex',
            windows: [],
            refreshedAt: 100,
        };
        expect(mergeProviderUsageEntries([base], [{ ...base, refreshedAt: 200, planName: 'Pro Max' }])).toEqual([
            expect.objectContaining({ refreshedAt: 200, planName: 'Pro Max' }),
        ]);
        expect(mergeProviderUsageEntries([{ ...base, refreshedAt: 300, planName: 'Pro' }], [base])).toEqual([
            expect.objectContaining({ refreshedAt: 300, planName: 'Pro' }),
        ]);
    });
});


describe('Grok profile selection', () => {
    it('selects Grok session profiles and skips API-key profiles', () => {
        const selected = authenticatedProviderProfiles([
            profile({
                id: 'grok-local',
                compatibility: { claude: false, codex: false, cursor: false, gemini: false, agy: false, grok: true },
            }),
            profile({
                id: 'grok-api',
                compatibility: { claude: false, codex: false, cursor: false, gemini: false, agy: false, grok: true },
                environmentVariables: [{ name: 'XAI_API_KEY', value: 'xai-key' }],
            }),
        ]);
        expect(selected.map((entry) => [entry.profileId, entry.harness])).toEqual([['grok-local', 'grok']]);
    });
});

describe('providerProfileSignature', () => {
    it('is stable across equivalent env key order and changes when auth material changes', () => {
        const first = providerProfileSignature([{
            profileId: 'codex',
            harness: 'codex',
            environmentVariables: { CODEX_AUTH_ACCOUNT_ID: 'acct-1', PATH: '/bin' },
        }]);
        const reordered = providerProfileSignature([{
            profileId: 'codex',
            harness: 'codex',
            environmentVariables: { PATH: '/bin', CODEX_AUTH_ACCOUNT_ID: 'acct-1' },
        }]);
        const changed = providerProfileSignature([{
            profileId: 'codex',
            harness: 'codex',
            environmentVariables: { CODEX_AUTH_ACCOUNT_ID: 'acct-2', PATH: '/bin' },
        }]);
        expect(first).toBe(reordered);
        expect(changed).not.toBe(first);
    });
});


describe('Claude profile selection', () => {
    it('selects local-login and OAuth-token profiles but skips Anthropic API/endpoint profiles', () => {
        const selected = authenticatedProviderProfiles([
            profile({
                id: 'anthropic',
                isBuiltIn: true,
                compatibility: { claude: true, codex: false, cursor: true, gemini: false },
            }),
            profile({
                id: 'claude-oauth',
                compatibility: { claude: true, codex: false, cursor: false, gemini: false },
                environmentVariables: [{ name: 'CLAUDE_CODE_OAUTH_TOKEN', value: 'oauth-token' }],
            }),
            profile({
                id: 'claude-api',
                compatibility: { claude: true, codex: false, cursor: false, gemini: false },
                anthropicConfig: { baseUrl: 'https://api.anthropic.com', authToken: 'key' },
            }),
            profile({
                id: 'claude-oauth-custom',
                compatibility: { claude: true, codex: false, cursor: false, gemini: false },
                environmentVariables: [
                    { name: 'CLAUDE_CODE_OAUTH_TOKEN', value: 'oauth-token' },
                    { name: 'ANTHROPIC_BASE_URL', value: 'https://proxy.example' },
                ],
            }),
        ]);
        expect(selected.filter((entry) => entry.harness === 'claude').map((entry) => entry.profileId))
            .toEqual(['anthropic', 'claude-oauth']);
    });
});
