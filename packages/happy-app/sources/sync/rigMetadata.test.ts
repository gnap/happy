import { describe, expect, it } from 'vitest';
import type { Metadata } from './storageTypes';
import {
    getRigAttachmentPolicy,
    getRigCurrentModel,
    getRigModels,
    getRigPermissionModes,
    getRigReasoningLevels,
    getRigReasoningSelection,
    getRigSelectedModelKey,
    getRigSelectedPermissionMode,
    getRigSelectedServiceTier,
    getRigServiceTiers,
    isRigAbortEnabled,
    isRigMetadata,
    isRigMetadataV1,
    isRigSteeringEnabled,
    normalizeRigPermissionMode,
    parseRigModelKey,
    rigAllowsAttachment,
    rigMediaTypeMatches,
    rigModelKey,
    sortRigModelsForPicker,
} from './rigMetadata';

const rigMetadata = (overrides: Partial<Metadata> = {}): Metadata => ({
    client: { id: 'rig', name: 'Happy Agent', version: '1.2.3' },
    rigMetadataVersion: 1,
    provider: { id: 'deepseek', kind: 'custom', name: 'DeepSeek' },
    providers: [
        { id: 'deepseek', kind: 'custom', name: 'DeepSeek' },
        { id: 'openai', kind: 'built-in', name: 'OpenAI' },
    ],
    models: [
        {
            code: 'claude-code/default',
            value: 'DeepSeek V4',
            id: 'claude-code/default',
            name: 'DeepSeek V4',
            providerId: 'deepseek',
            providerName: 'DeepSeek',
            providerKind: 'custom',
            provider: { id: 'deepseek', kind: 'custom', name: 'DeepSeek' },
            contextWindow: 1_000_000,
            serviceTiers: [],
            thinkingLevels: ['low', 'medium', 'high'],
            defaultThinkingLevel: 'medium',
        },
        {
            code: 'gpt-6-astra',
            value: 'GPT-6 Astra',
            id: 'gpt-6-astra',
            name: 'GPT-6 Astra',
            providerId: 'openai',
            providerName: 'OpenAI',
            providerKind: 'built-in',
            provider: { id: 'openai', kind: 'built-in', name: 'OpenAI' },
            serviceTiers: ['priority'],
            thinkingLevels: ['low', 'high'],
            defaultThinkingLevel: 'high',
        },
        {
            code: 'openai/gpt-6-astra',
            value: 'GPT-6 Astra (legacy)',
            id: 'openai/gpt-6-astra',
            name: 'GPT-6 Astra',
            providerId: 'openai',
            providerName: 'OpenAI',
            providerKind: 'built-in',
            thinkingLevels: [],
            defaultThinkingLevel: null,
        },
    ],
    operatingModes: [
        { code: 'auto', value: 'Auto', description: 'Reviews actions', kind: 'safe-yolo' },
        { code: 'workspace_write', value: 'Workspace write', description: null, kind: 'default' },
        { code: 'read_only', value: 'Read only', description: null, kind: 'read-only' },
        { code: 'full_access', value: 'Full access', description: null, kind: 'yolo' },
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
    session: { status: 'idle', modelLocked: false, permissionMode: 'auto' },
    capabilities: {
        modelSelection: true,
        reasoningSelection: true,
        permissionModeSelection: true,
    },
    path: '/tmp/project',
    host: 'host',
    ...overrides,
});

describe('rig metadata', () => {
    it('recognizes a rig by its client id and version', () => {
        expect(isRigMetadata(rigMetadata())).toBe(true);
        expect(isRigMetadataV1(rigMetadata())).toBe(true);
        expect(isRigMetadata({ client: { id: 'rig' }, rigMetadataVersion: 0 } as Metadata)).toBe(true);
        expect(isRigMetadataV1({ client: { id: 'rig' }, rigMetadataVersion: 0 } as Metadata)).toBe(false);
        expect(isRigMetadata({ client: { id: 'cli' } } as Metadata)).toBe(false);
        expect(isRigMetadata(null)).toBe(false);
    });

    it('keys models by provider and id, and parses only qualified keys', () => {
        expect(rigModelKey('deepseek', 'claude-code/default')).toBe('deepseek:claude-code/default');
        expect(parseRigModelKey('deepseek:claude-code/default')).toEqual({
            providerId: 'deepseek',
            modelId: 'claude-code/default',
        });
        expect(parseRigModelKey('claude-code/default')).toBeNull();
        expect(parseRigModelKey(':model')).toBeNull();
        expect(parseRigModelKey('provider:')).toBeNull();
    });

    it('reads the catalog with provider defaults when a model omits a descriptor', () => {
        const models = getRigModels(rigMetadata());
        expect(models.map((model) => model.key)).toEqual([
            'deepseek:claude-code/default',
            'openai:gpt-6-astra',
            'openai:openai/gpt-6-astra',
        ]);
        expect(models[0].providerName).toBe('DeepSeek');
        expect(models[0].contextWindow).toBe(1_000_000);
        expect(models[2].providerKind).toBe('built-in');
    });

    it('sorts Astra to the front of its provider without reordering providers', () => {
        const sorted = sortRigModelsForPicker(getRigModels(rigMetadata()));
        expect(sorted.map((model) => model.key)).toEqual([
            'deepseek:claude-code/default',
            'openai:gpt-6-astra',
            'openai:openai/gpt-6-astra',
        ]);
    });

    it('selects the draft pair, then the deprecated mirrors', () => {
        expect(getRigSelectedModelKey(rigMetadata())).toBe('deepseek:claude-code/default');

        const noDraft = rigMetadata({
            draft: null,
            lastMode: {
                modelId: 'gpt-6-astra',
                providerId: 'openai',
                effort: 'low',
                permissionMode: 'auto',
                serviceTier: null,
            },
        });
        expect(getRigSelectedModelKey(noDraft)).toBe('openai:gpt-6-astra');

        const mirrors = rigMetadata({
            draft: null,
            lastMode: null,
            currentModelCode: 'gpt-6-astra',
            currentModelProviderId: 'openai',
        });
        expect(getRigSelectedModelKey(mirrors)).toBe('openai:gpt-6-astra');
    });

    it('names an unavailable selected model rather than dropping the selection', () => {
        const metadata = rigMetadata({
            draft: null,
            lastMode: null,
            currentModelCode: 'removed-model',
            currentModelProviderId: 'deepseek',
        });
        expect(getRigSelectedModelKey(metadata)).toBe('deepseek:removed-model');
        expect(getRigCurrentModel(metadata)).toMatchObject({
            key: 'deepseek:removed-model',
            name: 'removed-model',
            providerName: 'DeepSeek',
            isUnavailable: true,
        });
    });

    it('reads reasoning levels from the model, then the session', () => {
        const metadata = rigMetadata();
        expect(getRigReasoningLevels(metadata, 'deepseek:claude-code/default')).toEqual(['low', 'medium', 'high']);
        expect(getRigReasoningLevels(metadata, 'missing:model')).toEqual([]);

        const withSessionLevels = rigMetadata({
            models: [],
            reasoning: { current: 'high', levels: ['low', 'medium', 'high'] },
        });
        expect(getRigReasoningLevels(withSessionLevels, undefined)).toEqual(['low', 'medium', 'high']);
    });

    it('selects an offered explicit effort, then the model default, never an invented one', () => {
        expect(getRigReasoningSelection(rigMetadata(), 'deepseek:claude-code/default')).toBe('high');

        const noDraft = rigMetadata({ draft: null, lastMode: null });
        expect(getRigReasoningSelection(noDraft, 'deepseek:claude-code/default')).toBe('medium');

        const unsupported = rigMetadata({
            draft: { ...rigMetadata().draft, effort: 'xhigh' },
            lastMode: null,
        });
        expect(getRigReasoningSelection(unsupported, 'deepseek:claude-code/default')).toBe('medium');

        const noLevels = rigMetadata({ models: [] });
        expect(getRigReasoningSelection(noLevels, undefined)).toBeUndefined();
    });

    it('normalizes retired permission modes to Auto and never offers them', () => {
        expect(normalizeRigPermissionMode('read_only')).toBe('auto');
        expect(normalizeRigPermissionMode('workspace_write')).toBe('auto');
        expect(normalizeRigPermissionMode('full_access')).toBe('full_access');
        expect(normalizeRigPermissionMode(null)).toBeUndefined();

        expect(getRigPermissionModes(rigMetadata()).map((mode) => mode.key)).toEqual([
            'auto',
            'full_access',
        ]);

        const reversed = rigMetadata({
            operatingModes: [
                { code: 'full_access', value: 'Full access', description: null, kind: 'yolo' },
                { code: 'auto', value: 'Auto', description: null, kind: 'safe-yolo' },
            ],
        });
        expect(getRigPermissionModes(reversed).map((mode) => mode.key)).toEqual([
            'auto',
            'full_access',
        ]);
    });

    it('reads the accepted permission from the mirrors, not an unsent draft', () => {
        // The draft says full_access, but the daemon has not accepted it: the session is Auto.
        expect(getRigSelectedPermissionMode(rigMetadata())).toBe('auto');

        const accepted = rigMetadata({ currentOperatingModeCode: 'full_access' });
        expect(getRigSelectedPermissionMode(accepted)).toBe('full_access');

        const mirrors = rigMetadata({
            currentOperatingModeCode: undefined,
            permissionMode: 'workspace_write',
        });
        expect(getRigSelectedPermissionMode(mirrors)).toBe('auto');
    });

    it('reads attachment capabilities and enforces media type and size', () => {
        const metadata = rigMetadata({
            capabilities: {
                modelSelection: true,
                reasoningSelection: true,
                permissionModeSelection: true,
                attachments: { enabled: true, maxBytes: 1_000, mediaTypes: ['image/*'] },
            },
        });
        expect(getRigAttachmentPolicy(metadata)).toEqual({
            enabled: true,
            maxBytes: 1_000,
            mediaTypes: ['image/*'],
        });
        expect(rigAllowsAttachment(metadata, 'image/png', 500)).toBe(true);
        expect(rigAllowsAttachment(metadata, 'image/jpeg; charset=binary', 1_000)).toBe(true);
        expect(rigAllowsAttachment(metadata, 'image/png', 1_001)).toBe(false);
        expect(rigAllowsAttachment(metadata, 'application/pdf', 100)).toBe(false);
        expect(rigAllowsAttachment(rigMetadata(), 'image/png', 10)).toBe(false);
        expect(getRigAttachmentPolicy({ ...rigMetadata({ capabilities: {} }) })).toEqual({
            enabled: false,
            mediaTypes: [],
        });
        expect(rigMediaTypeMatches(['image/*'], 'image/webp')).toBe(true);
        expect(rigMediaTypeMatches(['*/*'], 'text/plain')).toBe(true);
        expect(rigMediaTypeMatches(['image/png'], 'image/jpeg')).toBe(false);
        expect(rigAllowsAttachment(rigMetadata({ client: { id: 'cli' } }), 'image/png', 1)).toBe(false);
    });

    it('gates abort and steering from capabilities', () => {
        expect(isRigAbortEnabled(rigMetadata())).toBe(true);
        expect(isRigAbortEnabled(rigMetadata({ capabilities: { abort: false } }))).toBe(false);
        expect(isRigSteeringEnabled(rigMetadata())).toBe(true);
        expect(isRigSteeringEnabled(rigMetadata({ capabilities: { steering: false } }))).toBe(false);
        expect(isRigAbortEnabled(rigMetadata({ client: { id: 'cli' } }))).toBe(true);
    });

    it('reads per-model service tiers and the selected regular/tier value', () => {
        const metadata = rigMetadata({
            draft: {
                effort: 'high',
                modelId: 'gpt-6-astra',
                permissionMode: 'auto',
                providerId: 'openai',
                serviceTier: 'priority',
            },
        });
        expect(getRigServiceTiers(metadata, 'openai:gpt-6-astra')).toEqual(['priority']);
        expect(getRigServiceTiers(metadata, 'deepseek:claude-code/default')).toEqual([]);
        expect(getRigSelectedServiceTier(metadata, 'openai:gpt-6-astra')).toBe('priority');
        expect(getRigSelectedServiceTier(metadata, 'deepseek:claude-code/default')).toBeUndefined();

        const regular = rigMetadata({
            draft: null,
            lastMode: {
                modelId: 'gpt-6-astra',
                providerId: 'openai',
                effort: 'low',
                permissionMode: 'auto',
                serviceTier: null,
            },
        });
        expect(getRigSelectedServiceTier(regular, 'openai:gpt-6-astra')).toBeNull();

        const unsupported = rigMetadata({
            draft: { ...metadata.draft, serviceTier: 'ultra' },
        });
        expect(getRigSelectedServiceTier(unsupported, 'openai:gpt-6-astra')).toBeNull();

        const accepted = rigMetadata({
            draft: null,
            lastMode: null,
            session: { status: 'idle', modelLocked: false, permissionMode: 'auto', serviceTier: 'priority' },
        });
        expect(getRigSelectedServiceTier(accepted, 'openai:gpt-6-astra')).toBe('priority');
    });
});
