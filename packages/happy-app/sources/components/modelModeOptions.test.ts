import { describe, expect, it } from 'vitest';
import {
    getAgyModelModes,
    getAgyPermissionModes,
    getAvailableModels,
    getAvailablePermissionModes,
    getCodexModelModes,
    getClaudePermissionModes,
    getDefaultModelKey,
    getSessionModelName,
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

    it('offers a rig its provider-qualified catalog without a Claude fallback', () => {
        const metadata = {
            client: { id: 'rig' },
            rigMetadataVersion: 1,
            providers: [
                { id: 'deepseek', kind: 'custom', name: 'DeepSeek' },
                { id: 'openai', kind: 'built-in', name: 'OpenAI' },
            ],
            models: [
                {
                    code: 'claude-code/default', value: 'DeepSeek V4', id: 'claude-code/default',
                    name: 'DeepSeek V4', providerId: 'deepseek', providerName: 'DeepSeek',
                },
                {
                    code: 'shared-name', value: 'Shared Name', id: 'shared-name',
                    name: 'Shared Name', providerId: 'deepseek', providerName: 'DeepSeek',
                },
                {
                    code: 'shared-name', value: 'Shared Name', id: 'shared-name',
                    name: 'Shared Name', providerId: 'openai', providerName: 'OpenAI',
                },
            ],
        } as any;

        expect(getAvailableModels('claude', metadata, translate)).toEqual([
            { key: 'deepseek:claude-code/default', name: 'DeepSeek V4', description: 'DeepSeek' },
            { key: 'deepseek:shared-name', name: 'DeepSeek · Shared Name', description: 'DeepSeek' },
            { key: 'openai:shared-name', name: 'OpenAI · Shared Name', description: 'OpenAI' },
        ]);
        expect(getAvailableModels('claude', {
            client: { id: 'rig' },
            rigMetadataVersion: 1,
        } as any, translate)).toEqual([]);

        const unavailable = {
            client: { id: 'rig' },
            rigMetadataVersion: 1,
            currentModelCode: 'removed-model',
            currentModelProviderId: 'deepseek',
            providers: [{ id: 'deepseek', kind: 'custom', name: 'DeepSeek' }],
            models: [],
        } as any;
        expect(getAvailableModels('claude', unavailable, translate)).toEqual([{
            key: 'deepseek:removed-model',
            name: 'removed-model',
            description: 'DeepSeek · unavailable',
        }]);
    });

    it('offers only the rig\'s live permission modes', () => {
        const metadata = {
            client: { id: 'rig' },
            rigMetadataVersion: 1,
            operatingModes: [
                { code: 'auto', value: 'Auto', description: 'Reviews actions', kind: 'safe-yolo' },
                { code: 'workspace_write', value: 'Workspace write', description: null, kind: 'default' },
                { code: 'read_only', value: 'Read only', description: null, kind: 'read-only' },
                { code: 'full_access', value: 'Full access', description: null, kind: 'yolo' },
            ],
        } as any;

        expect(getAvailablePermissionModes('claude', metadata, translate)).toEqual([
            { key: 'auto', name: 'Auto', description: 'Reviews actions' },
            { key: 'full_access', name: 'Full access', description: null },
        ]);
    });

    it('names a rig session from its selected provider pair', () => {
        const metadata = {
            client: { id: 'rig' },
            rigMetadataVersion: 1,
            currentModelCode: 'claude-code/default',
            currentModelProviderId: 'deepseek',
            models: [{
                code: 'claude-code/default', value: 'DeepSeek V4', id: 'claude-code/default',
                name: 'DeepSeek V4', providerId: 'deepseek', providerName: 'DeepSeek',
            }],
        } as any;

        expect(getSessionModelName(metadata, 'deepseek:claude-code/default', translate)).toBe('DeepSeek V4');
        expect(getSessionModelName(metadata, null, translate)).toBe('DeepSeek V4');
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
