import { describe, expect, it } from 'vitest';
import { getBuiltInProfile } from '@/sync/profileUtils';
import { getProfileEnvironmentVariables } from '@/sync/settings';
import {
    getAgyModelModes,
    getAgyPermissionModes,
    getAvailableModels,
    getAvailablePermissionModes,
    getCodexModelModes,
    getClaudePermissionModes,
    getDefaultModelKey,
    getGrokModelModes,
    getHappyAgentModelModes,
    getSessionModelName,
    happyAgentModelFamilyFromEnv,
    mapMetadataOptions,
    resolveCurrentOption,
} from './modelModeOptions';

const translate = (key: string) => `tr:${key}`;

describe('modelModeOptions', () => {
    it('maps metadata option shape into mode options', () => {
        expect(mapMetadataOptions([
            { code: 'm1', value: 'Model One', description: 'Primary model' },
            { code: 'm2', value: 'Model Two' },
        ])).toEqual([
            { key: 'm1', name: 'Model One', description: 'Primary model' },
            { key: 'm2', name: 'Model Two', description: null },
        ]);
    });

    it('builds claude permission fallbacks with translated names', () => {
        const modes = getClaudePermissionModes(translate);
        expect(modes.map((mode) => mode.key)).toEqual(['default', 'acceptEdits', 'plan', 'bypassPermissions']);
        expect(modes[0].name).toBe('tr:agentInput.permissionMode.default');
    });

    it('builds codex model fallbacks with translated labels', () => {
        const models = getCodexModelModes(translate);
        expect(models.map((model) => model.key)).toEqual(['sol', 'astra', 'terra', 'luna']);
        expect(models[0].name).toBe('tr:agentInput.codexModel.sol');
    });

    it('prefers metadata models over hardcoded fallbacks', () => {
        const models = getAvailableModels('gemini', {
            models: [
                { code: 'custom-gemini', value: 'Gemini Custom', description: 'From metadata' },
            ],
        } as any, translate);

        expect(models).toEqual([
            { key: 'custom-gemini', name: 'Gemini Custom', description: 'From metadata' },
        ]);
    });

    it('keeps codex permission modes hardcoded even when metadata modes exist', () => {
        const modes = getAvailablePermissionModes('codex', {
            operatingModes: [{ code: 'metadata-only', value: 'Metadata Mode', description: null }],
        } as any, translate);

        expect(modes.map((mode) => mode.key)).toEqual(['default', 'read-only', 'safe-yolo', 'yolo']);
    });

    it('applies hacks to metadata-provided operating modes', () => {
        const modes = getAvailablePermissionModes('gemini', {
            operatingModes: [
                { code: 'build', value: 'build, build', description: 'Do build steps' },
                { code: 'plan', value: 'plan/plan', description: 'Plan first' },
            ],
        } as any, translate);

        expect(modes).toEqual([
            { key: 'build', name: 'Build', description: 'Do build steps' },
            { key: 'plan', name: 'Plan', description: 'Plan first' },
        ]);
    });

    it('offers Grok its model catalog and default model', () => {
        expect(getGrokModelModes().map((model) => model.key)).toEqual([
            'grok-4.7',
            'grok-4.6',
            'grok-build',
            'grok-4.5',
            'grok-composer-2.5-fast',
        ]);
        expect(getAvailableModels('grok', null, translate).map((model) => model.key))
            .toEqual(['grok-4.7', 'grok-4.6', 'grok-build', 'grok-4.5', 'grok-composer-2.5-fast']);
        expect(getDefaultModelKey('grok')).toBe('grok-4.5');
        expect(getAvailablePermissionModes('grok', null, translate).map((mode) => mode.key))
            .toEqual(['default', 'acceptEdits', 'plan', 'bypassPermissions']);
    });

    it('offers Antigravity its own model and permission catalogs', () => {
        expect(getAgyModelModes().map((model) => model.key)).toEqual([
            'gemini-4-neon',
            'gemini-4-carbon',
            'gemini-4-hydrogen',
            'gemini-4-argon',
            'gemini-3.8-flash',
            'gemini-3.7-flash',
            'gemini-3.6-flash',
            'gemini-3.1-pro',
        ]);
        expect(getDefaultModelKey('agy')).toBe('gemini-4-neon');
        expect(getAgyPermissionModes(translate).map((mode) => mode.key)).toEqual([
            'default',
            'acceptEdits',
            'plan',
            'safe-yolo',
            'yolo',
        ]);
        expect(getAvailablePermissionModes('agy', null, translate).map((mode) => mode.key)).toEqual([
            'default',
            'acceptEdits',
            'plan',
            'safe-yolo',
            'yolo',
        ]);
        expect(getAvailableModels('agy', null, translate).map((model) => model.key)[0]).toBe('gemini-4-neon');
    });

    it('normalizes Antigravity\'s ACP accept-edits mode to the App key', () => {
        const modes = getAvailablePermissionModes('agy', {
            operatingModes: [
                { code: 'default', value: 'Default', description: null },
                { code: 'accept-edits', value: 'Accept edits', description: null },
                { code: 'plan', value: 'Plan', description: null },
            ],
        } as any, translate);
        expect(modes.map((mode) => mode.key)).toEqual(['default', 'acceptEdits', 'plan', 'safe-yolo', 'yolo']);
    });

    it('names an ACP session after its selected model, not "Default"', () => {
        const metadata = {
            flavor: 'agy',
            currentModelCode: 'gemini-4-carbon',
            models: [
                { code: 'gemini-4-neon', value: 'Gemini 4 Neon', description: null },
                { code: 'gemini-4-carbon', value: 'Gemini 4 Carbon', description: null },
            ],
        } as any;
        expect(getSessionModelName(metadata, null, translate)).toBe('Gemini 4 Carbon');
        expect(getSessionModelName(metadata, 'gemini-4-neon', translate)).toBe('Gemini 4 Neon');
    });

    it('prefers the provider-reported session model over the catalog name', () => {
        expect(getSessionModelName({ flavor: 'claude', sessionModel: 'deepseek-v4-pro[1m]' } as any, null, translate))
            .toBe('deepseek-v4-pro[1m]');
        expect(getSessionModelName({ flavor: 'agy' } as any, null, translate)).toBeUndefined();
    });

    it('offers a neutral default model and the CLI permission modes to a happy-agent session', () => {
        expect(getAvailableModels('happy-agent', null, translate)).toEqual([
            { key: 'default', name: 'Default', description: null },
        ]);
        expect(getAvailablePermissionModes('happy-agent', null, translate).map((mode) => mode.key))
            .toEqual(['default', 'acceptEdits', 'plan', 'bypassPermissions']);
    });

    it('offers the family tier catalog for a happy-agent profile environment', () => {
        const claudeEnv = {
            ANTHROPIC_AUTH_TOKEN: 'token',
            ANTHROPIC_MODEL: 'deepseek-reasoner',
            ANTHROPIC_DEFAULT_OPUS_MODEL: 'deepseek-opus',
        };
        expect(happyAgentModelFamilyFromEnv(claudeEnv)).toBe('claude');
        expect(getHappyAgentModelModes(claudeEnv, translate).map((model) => model.key)).toEqual([
            'default',
            'sonnet',
            'opus',
            'fable',
        ]);
        expect(getDefaultModelKey('happy-agent', claudeEnv)).toBe('default');
        expect(getAvailableModels('happy-agent', null, translate, claudeEnv).map((model) => model.key)).toEqual([
            'default',
            'sonnet',
            'opus',
            'fable',
        ]);

        const codexEnv = { OPENAI_API_KEY: 'key', CODEX_MODEL: 'astra' };
        expect(happyAgentModelFamilyFromEnv(codexEnv)).toBe('codex');
        expect(getHappyAgentModelModes(codexEnv, translate).map((model) => model.key)).toEqual([
            'sol',
            'astra',
            'terra',
            'luna',
        ]);
        expect(getDefaultModelKey('happy-agent', codexEnv)).toBe('astra');

        const deepseekProfile = getBuiltInProfile('deepseek')!;
        const deepseekEnv = getProfileEnvironmentVariables(deepseekProfile);
        expect(getHappyAgentModelModes(deepseekEnv, translate).map((model) => model.key)).toEqual([
            'default',
            'sonnet',
            'opus',
            'fable',
        ]);
        expect(getDefaultModelKey('happy-agent', deepseekEnv)).toBe('default');

        const legacyCodexEnv = { OPENAI_API_KEY: 'key', OPENAI_MODEL: 'gpt-5-codex-medium' };
        expect(happyAgentModelFamilyFromEnv(legacyCodexEnv)).toBe('codex');
        expect(getDefaultModelKey('happy-agent', legacyCodexEnv)).toBe('terra');

        const compatibleEnv = {
            OPENAI_COMPATIBLE_BASE_URL: 'https://gateway.example/v1',
            OPENAI_COMPATIBLE_API_KEY: 'key',
            OPENAI_COMPATIBLE_MODEL: 'vendor/model',
        };
        expect(getHappyAgentModelModes(compatibleEnv, translate).map((model) => model.key)).toEqual(['default']);
        expect(getDefaultModelKey('happy-agent', compatibleEnv)).toBe('default');
        expect(getHappyAgentModelModes({}, translate).map((model) => model.key)).toEqual([
            'default',
            'sonnet',
            'opus',
            'fable',
        ]);
    });

    it('resolves the first matching preferred key', () => {
        const options = [
            { key: 'a', name: 'A' },
            { key: 'b', name: 'B' },
        ];

        expect(resolveCurrentOption(options, ['missing', 'b', 'a'])).toEqual({ key: 'b', name: 'B' });
        expect(resolveCurrentOption(options, ['missing'])).toBeNull();
    });
});
