import { describe, expect, it } from 'vitest';
import { resolveMessageModeMeta, resolveMessageProfileEnv, resolveMessageProxyViaRelay } from './messageMeta';
import type { AIBackendProfile } from './settings';

describe('resolveMessageModeMeta', () => {
    it('sends explicit permission and model keys', () => {
        const meta = resolveMessageModeMeta({
            permissionMode: 'read-only',
            modelMode: 'gpt-5-high',
            metadata: null,
        } as any);

        expect(meta).toEqual({
            permissionMode: 'read-only',
            model: 'gpt-5-high',
        });
    });

    it('forces bypass permissions in sandbox when mode is default', () => {
        const meta = resolveMessageModeMeta({
            permissionMode: 'default',
            modelMode: null,
            metadata: {
                sandbox: { enabled: true },
            },
        } as any);

        expect(meta).toEqual({
            permissionMode: 'bypassPermissions',
            model: null,
        });
    });

    it('keeps default permissions when sandbox is disabled', () => {
        const meta = resolveMessageModeMeta({
            permissionMode: null,
            modelMode: 'default',
            metadata: {
                sandbox: null,
            },
        } as any);

        expect(meta).toEqual({
            permissionMode: 'default',
            model: null,
        });
    });

    describe('Happy Agent (rig) sessions', () => {
        const metadata = {
            client: { id: 'rig', name: 'Happy Agent', version: '1.0.0' },
            rigMetadataVersion: 1,
            provider: { id: 'deepseek', name: 'DeepSeek', kind: 'custom' },
            providers: [
                { id: 'deepseek', name: 'DeepSeek', kind: 'custom' },
                { id: 'openai', name: 'OpenAI', kind: 'built-in' },
            ],
            models: [
                {
                    code: 'claude-code/default', value: 'DeepSeek V4', id: 'claude-code/default',
                    name: 'DeepSeek V4', providerId: 'deepseek', providerName: 'DeepSeek',
                    thinkingLevels: ['low', 'medium', 'high'], defaultThinkingLevel: 'medium',
                },
                {
                    code: 'gpt-6-astra', value: 'GPT-6 Astra', id: 'gpt-6-astra',
                    name: 'GPT-6 Astra', providerId: 'openai', providerName: 'OpenAI',
                    thinkingLevels: ['low', 'high'], defaultThinkingLevel: 'high',
                },
            ],
            operatingModes: [
                { code: 'auto', value: 'Auto' },
                { code: 'workspace_write', value: 'Workspace write' },
                { code: 'read_only', value: 'Read only' },
                { code: 'full_access', value: 'Full access' },
            ],
            currentModelCode: 'claude-code/default',
            currentModelProviderId: 'deepseek',
            permissionMode: 'auto',
            currentOperatingModeCode: 'auto',
            draft: {
                effort: 'high',
                modelId: 'claude-code/default',
                permissionMode: 'full_access',
                providerId: 'deepseek',
                serviceTier: null,
            },
        } as any;

        it('sends the model pair, effort and permission the rig accepts', () => {
            expect(resolveMessageModeMeta({
                permissionMode: 'full_access',
                modelMode: 'deepseek:claude-code/default',
                thinkingLevel: 'low',
                metadata,
            } as any)).toEqual({
                permissionMode: 'full_access',
                model: 'claude-code/default',
                modelProviderId: 'deepseek',
                effort: 'low',
            });
        });

        it('falls back to the rig\'s own selection when the local pick is unqualified', () => {
            expect(resolveMessageModeMeta({
                permissionMode: 'auto',
                modelMode: 'claude-code/default',
                thinkingLevel: 'xhigh',
                metadata,
            } as any)).toEqual({
                permissionMode: 'auto',
                model: 'claude-code/default',
                modelProviderId: 'deepseek',
                effort: 'high',
            });
        });

        it('sends a local model from another provider with that provider id', () => {
            expect(resolveMessageModeMeta({
                permissionMode: 'auto',
                modelMode: 'openai:gpt-6-astra',
                thinkingLevel: 'high',
                metadata,
            } as any)).toEqual({
                permissionMode: 'auto',
                model: 'gpt-6-astra',
                modelProviderId: 'openai',
                effort: 'high',
            });
        });

        it('normalizes retired permission modes and rejects keys the rig does not offer', () => {
            expect(resolveMessageModeMeta({
                permissionMode: 'read_only',
                modelMode: null,
                metadata,
            } as any)).toMatchObject({ permissionMode: 'auto' });

            expect(resolveMessageModeMeta({
                permissionMode: 'default',
                modelMode: null,
                metadata,
            } as any)).toMatchObject({ permissionMode: 'auto' });
        });

        it('sends the model service tier, including an explicit regular selection, only when the model offers tiers', () => {
            const tiered = {
                ...metadata,
                models: metadata.models.map((model: any) => model.id === 'gpt-6-astra'
                    ? { ...model, serviceTiers: ['priority'] }
                    : model),
            };
            expect(resolveMessageModeMeta({
                permissionMode: 'auto',
                modelMode: 'openai:gpt-6-astra',
                thinkingLevel: 'high',
                serviceTier: 'priority',
                metadata: tiered,
            } as any)).toEqual({
                permissionMode: 'auto',
                model: 'gpt-6-astra',
                modelProviderId: 'openai',
                effort: 'high',
                serviceTier: 'priority',
            });
            expect(resolveMessageModeMeta({
                permissionMode: 'auto',
                modelMode: 'openai:gpt-6-astra',
                thinkingLevel: 'high',
                serviceTier: null,
                metadata: tiered,
            } as any)).toMatchObject({ serviceTier: null });
            expect(resolveMessageModeMeta({
                permissionMode: 'auto',
                modelMode: 'openai:gpt-6-astra',
                thinkingLevel: 'high',
                metadata: {
                    ...tiered,
                    draft: { ...tiered.draft, serviceTier: 'priority' },
                },
            } as any)).toMatchObject({ serviceTier: 'priority' });
            expect(resolveMessageModeMeta({
                permissionMode: 'auto',
                modelMode: 'deepseek:claude-code/default',
                thinkingLevel: 'high',
                serviceTier: 'priority',
                metadata: tiered,
            } as any)).not.toHaveProperty('serviceTier');
        });

        it('never sends Cursor max mode or a sandbox isolation to a rig', () => {
            const meta = resolveMessageModeMeta({
                permissionMode: null,
                modelMode: null,
                maxMode: true,
                sandboxIsolation: 'strict',
                metadata,
            } as any);
            expect(meta).not.toHaveProperty('maxMode');
            expect(meta).not.toHaveProperty('sandboxIsolation');
        });
    });

    it('sends maxMode from local override or session metadata', () => {
        expect(resolveMessageModeMeta({
            permissionMode: 'default',
            modelMode: null,
            maxMode: true,
            metadata: { currentMaxMode: false },
        } as any)).toEqual({
            permissionMode: 'default',
            model: null,
            maxMode: true,
        });

        expect(resolveMessageModeMeta({
            permissionMode: 'default',
            modelMode: null,
            maxMode: undefined,
            metadata: { currentMaxMode: true },
        } as any)).toEqual({
            permissionMode: 'default',
            model: null,
            maxMode: true,
        });
    });
});

describe('resolveMessageProfileEnv', () => {
    const llmCenterProfile: AIBackendProfile = {
        id: 'llm-center-test',
        name: 'LLM Center',
        version: '1.0.0',
        environmentVariables: [
            { name: 'ANTHROPIC_BASE_URL', value: 'https://llm-center.example/llm' },
            { name: 'ANTHROPIC_AUTH_TOKEN', value: 'sk-test' },
            { name: 'ANTHROPIC_DEFAULT_OPUS_MODEL', value: 'CLAUDE_test' },
        ],
        compatibility: { claude: true, codex: true, cursor: true, gemini: true },
        isBuiltIn: false,
        createdAt: 0,
        updatedAt: 0,
    };

    it('returns profile env when session has profileId', () => {
        const env = resolveMessageProfileEnv(
            { profileId: 'llm-center-test' },
            [llmCenterProfile],
        );
        expect(env).toEqual({
            ANTHROPIC_BASE_URL: 'https://llm-center.example/llm',
            ANTHROPIC_AUTH_TOKEN: 'sk-test',
            ANTHROPIC_DEFAULT_OPUS_MODEL: 'CLAUDE_test',
        });
    });

    it('returns undefined when no profile is selected', () => {
        expect(resolveMessageProfileEnv({ profileId: null }, [llmCenterProfile])).toBeUndefined();
        expect(resolveMessageProfileEnv({ profileId: undefined }, [llmCenterProfile])).toBeUndefined();
    });

    it('never carries a Happy CLI environment profile into a Happy Agent session', () => {
        const rig = { profileId: 'llm-center-test', metadata: { client: { id: 'rig' }, flavor: 'deepseek' } } as any;
        expect(resolveMessageProfileEnv(rig, [llmCenterProfile])).toBeUndefined();
        expect(resolveMessageProxyViaRelay(rig, [llmCenterProfile])).toBeUndefined();
    });

    it('sends direct by default and follows an explicit relay opt-in', () => {
        expect(resolveMessageProxyViaRelay({ profileId: 'llm-center-test' }, [llmCenterProfile])).toBe(false);
        expect(resolveMessageProxyViaRelay(
            { profileId: 'relay-test' },
            [{ ...llmCenterProfile, id: 'relay-test', proxyViaRelay: true }],
        )).toBe(true);
    });

    it('states no relay choice when the session has no profile', () => {
        expect(resolveMessageProxyViaRelay({ profileId: null }, [llmCenterProfile])).toBeUndefined();
    });

    it('carries a named route as the one environment variable the agent honours', () => {
        const env = resolveMessageProfileEnv(
            { profileId: 'routed' },
            [{ ...llmCenterProfile, id: 'routed', proxyRoute: '  personal  ' }],
        );
        expect(env).toEqual({
            ANTHROPIC_BASE_URL: 'https://llm-center.example/llm',
            ANTHROPIC_AUTH_TOKEN: 'sk-test',
            ANTHROPIC_DEFAULT_OPUS_MODEL: 'CLAUDE_test',
            HAPPY_PROXY_ROUTE: 'personal',
        });
    });

    it('omits the route when the profile names none', () => {
        const env = resolveMessageProfileEnv({ profileId: 'llm-center-test' }, [llmCenterProfile]);
        expect(env).not.toHaveProperty('HAPPY_PROXY_ROUTE');
    });

    describe('agent compatibility', () => {
        const codexOnlyProfile: AIBackendProfile = {
            ...llmCenterProfile,
            id: 'codex-only',
            environmentVariables: [
                { name: 'CODEX_HOME', value: '/tmp/codex-home' },
                { name: 'MODELBEST_API_KEY', value: 'sk-test' },
            ],
            compatibility: { claude: false, codex: true, cursor: false, gemini: false },
            proxyViaRelay: true,
        };

        it('withholds a profile from an agent it does not support', () => {
            expect(resolveMessageProfileEnv(
                { profileId: 'codex-only', metadata: { flavor: 'claude' } },
                [codexOnlyProfile],
            )).toBeUndefined();
            expect(resolveMessageProxyViaRelay(
                { profileId: 'codex-only', metadata: { flavor: 'claude' } },
                [codexOnlyProfile],
            )).toBeUndefined();
        });

        it('sends it to the agent it names, including the gpt/openai spellings', () => {
            const expected = { CODEX_HOME: '/tmp/codex-home', MODELBEST_API_KEY: 'sk-test' };
            for (const flavor of ['codex', 'gpt', 'openai']) {
                expect(resolveMessageProfileEnv(
                    { profileId: 'codex-only', metadata: { flavor } },
                    [codexOnlyProfile],
                )).toEqual(expected);
            }
            expect(resolveMessageProxyViaRelay(
                { profileId: 'codex-only', metadata: { flavor: 'codex' } },
                [codexOnlyProfile],
            )).toBe(true);
        });

        it('keeps the choice when the session does not name an agent', () => {
            expect(resolveMessageProfileEnv(
                { profileId: 'codex-only', metadata: null },
                [codexOnlyProfile],
            )).toEqual({ CODEX_HOME: '/tmp/codex-home', MODELBEST_API_KEY: 'sk-test' });
        });
    });
});
