import { describe, expect, it } from 'vitest';
import type { MachineMetadata } from './storageTypes';
import {
    findRigMachineModel,
    findRigMachinePermissionMode,
    getRigMachineCatalog,
    getRigMachineSpawnSelection,
    isRigMachineMetadata,
} from './rigMachine';

const machine = (overrides: Partial<MachineMetadata> = {}): MachineMetadata => ({
    host: 'studio',
    platform: 'darwin',
    happyCliVersion: '1.2.3',
    happyHomeDir: '/tmp/.happy-agent',
    homeDir: '/Users/me',
    machineKind: 'rig',
    rigOnly: true,
    client: { id: 'rig', name: 'Happy Agent', version: '1.2.3' },
    rigMetadataVersion: 1,
    providers: [
        { id: 'deepseek', kind: 'custom', name: 'DeepSeek' },
        { id: 'openai', kind: 'built-in', name: 'OpenAI' },
    ],
    models: [
        {
            code: 'claude-code/default', value: 'DeepSeek V4', id: 'claude-code/default',
            name: 'DeepSeek V4', providerId: 'deepseek', providerName: 'DeepSeek',
            providerKind: 'custom', thinkingLevels: ['low', 'medium', 'high'],
            defaultThinkingLevel: 'medium',
        },
        {
            code: 'gpt-6-astra', value: 'GPT-6 Astra', id: 'gpt-6-astra',
            name: 'GPT-6 Astra', providerId: 'openai', providerName: 'OpenAI',
            providerKind: 'built-in', thinkingLevels: ['low', 'high'],
            defaultThinkingLevel: 'high',
        },
    ],
    operatingModes: [
        { code: 'auto', value: 'Auto', description: 'Auto', kind: 'safe-yolo' },
        { code: 'workspace_write', value: 'Workspace write', description: 'Retired', kind: 'default' },
        { code: 'full_access', value: 'Full access', description: 'Full', kind: 'yolo' },
    ],
    defaults: {
        effort: 'medium',
        modelId: 'claude-code/default',
        providerId: 'deepseek',
        permissionMode: 'auto',
    },
    capabilities: { newSession: true, bots: true, tasks: true, worktrees: false },
    sessionCreation: { idempotencyKey: 'clientRequestId', pendingRetryAfterMs: 2000 },
    ...overrides,
});

describe('Happy Agent machine catalog', () => {
    it('recognizes a rig machine', () => {
        expect(isRigMachineMetadata(machine())).toBe(true);
        expect(isRigMachineMetadata(machine({ machineKind: undefined, rigOnly: undefined, client: undefined }))).toBe(false);
        expect(isRigMachineMetadata(null)).toBe(false);
    });

    it('reads the catalog, defaults and capabilities', () => {
        const catalog = getRigMachineCatalog(machine());
        expect(catalog).not.toBeNull();
        expect(catalog!.models.map((model) => model.key)).toEqual([
            'deepseek:claude-code/default',
            'openai:gpt-6-astra',
        ]);
        expect(catalog!.permissionModes.map((mode) => mode.key)).toEqual(['auto', 'full_access']);
        expect(catalog!.defaultModelKey).toBe('deepseek:claude-code/default');
        expect(catalog!.defaultPermissionMode).toBe('auto');
        expect(catalog!.defaultEffort).toBe('medium');
        expect(catalog!.supportsBots).toBe(true);
        expect(catalog!.supportsTasks).toBe(true);
        expect(catalog!.supportsWorktrees).toBe(false);
        expect(catalog!.pendingRetryAfterMs).toBe(2000);
    });

    it('is unavailable when the machine cannot start sessions', () => {
        expect(getRigMachineCatalog(machine({
            capabilities: { newSession: false, bots: true, tasks: true, worktrees: false },
        }))).toBeNull();
    });

    it('falls back to the first model and mode when the published defaults are not offered', () => {
        const catalog = getRigMachineCatalog(machine({
            defaults: {
                effort: 'xhigh',
                modelId: 'not-a-model',
                providerId: 'deepseek',
                permissionMode: 'read_only',
            },
        }));
        expect(catalog!.defaultModelKey).toBe('deepseek:claude-code/default');
        expect(catalog!.defaultPermissionMode).toBe('auto');
        expect(catalog!.defaultEffort).toBe('medium');
    });

    it('resolves picker keys and their fallbacks', () => {
        const catalog = getRigMachineCatalog(machine());
        expect(findRigMachineModel(catalog, 'openai:gpt-6-astra')?.id).toBe('gpt-6-astra');
        expect(findRigMachineModel(catalog, 'missing:model')?.key).toBe('deepseek:claude-code/default');
        expect(findRigMachinePermissionMode(catalog, 'full_access')?.key).toBe('full_access');
        expect(findRigMachinePermissionMode(catalog, 'missing')?.key).toBe('auto');
        expect(findRigMachineModel(null, 'anything')).toBeUndefined();
    });

    it('resolves the quick-start spawn selection from catalog defaults and overrides', () => {
        const catalog = getRigMachineCatalog(machine());
        expect(getRigMachineSpawnSelection(catalog)).toEqual({
            providerId: 'deepseek',
            modelId: 'claude-code/default',
            effort: 'medium',
            permissionMode: 'auto',
        });
        expect(getRigMachineSpawnSelection(catalog, {
            modelKey: 'openai:gpt-6-astra',
            permissionMode: 'full_access',
        })).toEqual({
            providerId: 'openai',
            modelId: 'gpt-6-astra',
            effort: 'high',
            permissionMode: 'full_access',
        });
        expect(getRigMachineSpawnSelection(null)).toBeNull();
        expect(getRigMachineSpawnSelection(getRigMachineCatalog(machine({ capabilities: { newSession: false } })))).toBeNull();
    });
});
