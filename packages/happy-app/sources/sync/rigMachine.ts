import type { MachineMetadata } from './storageTypes';
import {
    getRigModels,
    getRigPermissionModes,
    normalizeRigPermissionMode,
    rigModelKey,
    sortRigModelsForPicker,
    type RigModelDescriptor,
    type RigPermissionMode,
} from './rigMetadata';

/**
 * What a Happy Agent machine publishes for starting a session on it.
 *
 * The machine document is the only place the App can learn a new rig session's catalog before
 * that session exists. It mirrors the official client's `RigSessionCreation`: models keyed
 * `providerId:modelId`, permission modes in the machine's vocabulary, and the defaults the
 * daemon will fall back to.
 */
export type RigMachineCatalog = {
    models: RigModelDescriptor[];
    permissionModes: RigPermissionMode[];
    defaultModelKey?: string;
    defaultPermissionMode?: string;
    defaultEffort?: string;
    supportsBots: boolean;
    supportsTasks: boolean;
    supportsWorktrees: boolean;
    pendingRetryAfterMs?: number;
};

export function isRigMachineMetadata(metadata: MachineMetadata | null | undefined): boolean {
    return metadata?.machineKind === 'rig'
        || metadata?.rigOnly === true
        || metadata?.client?.id === 'rig'
        || metadata?.cliAvailability?.rig === true;
}

export function getRigMachineCatalog(metadata: MachineMetadata | null | undefined): RigMachineCatalog | null {
    if (!metadata || !isRigMachineMetadata(metadata) || metadata.capabilities?.newSession !== true) {
        return null;
    }
    const models = sortRigModelsForPicker(getRigModels(metadata));
    const permissionModes = getRigPermissionModes(metadata);

    const defaults = metadata.defaults;
    const declaredModelKey = defaults
        ? rigModelKey(defaults.providerId, defaults.modelId)
        : undefined;
    const defaultModelKey = declaredModelKey && models.some((model) => model.key === declaredModelKey)
        ? declaredModelKey
        : models[0]?.key;
    const defaultModel = models.find((model) => model.key === defaultModelKey);

    const declaredPermission = normalizeRigPermissionMode(defaults?.permissionMode);
    const defaultPermissionMode = declaredPermission && permissionModes.some((mode) => mode.key === declaredPermission)
        ? declaredPermission
        : permissionModes[0]?.key;

    const declaredEffort = defaults?.effort;
    const modelEfforts = defaultModel?.thinkingLevels ?? [];
    const defaultEffort = declaredEffort && modelEfforts.includes(declaredEffort)
        ? declaredEffort
        : defaultModel?.defaultThinkingLevel ?? modelEfforts[0];

    return {
        models,
        permissionModes,
        ...(defaultModelKey ? { defaultModelKey } : {}),
        ...(defaultPermissionMode ? { defaultPermissionMode } : {}),
        ...(defaultEffort ? { defaultEffort } : {}),
        supportsBots: metadata.capabilities?.bots === true,
        supportsTasks: metadata.capabilities?.tasks === true,
        supportsWorktrees: metadata.capabilities?.worktrees === true,
        ...(typeof metadata.sessionCreation?.pendingRetryAfterMs === 'number'
            ? { pendingRetryAfterMs: metadata.sessionCreation.pendingRetryAfterMs }
            : {}),
    };
}

/** The model a picker key names, or the machine's default when the key is absent/unknown. */
export function findRigMachineModel(
    catalog: RigMachineCatalog | null | undefined,
    key: string | null | undefined,
): RigModelDescriptor | undefined {
    if (!catalog) {
        return undefined;
    }
    return catalog.models.find((model) => model.key === key)
        ?? catalog.models.find((model) => model.key === catalog.defaultModelKey)
        ?? catalog.models[0];
}

/** The permission mode a picker key names, or the machine's default when it is unknown. */
export function findRigMachinePermissionMode(
    catalog: RigMachineCatalog | null | undefined,
    key: string | null | undefined,
): RigPermissionMode | undefined {
    if (!catalog) {
        return undefined;
    }
    return catalog.permissionModes.find((mode) => mode.key === key)
        ?? catalog.permissionModes.find((mode) => mode.key === catalog.defaultPermissionMode)
        ?? catalog.permissionModes[0];
}

/** The complete spawn selection for a rig machine's quick-start path, using catalog defaults. */
export type RigMachineSpawnSelection = {
    providerId: string;
    modelId: string;
    effort: string;
    permissionMode: string;
};

export function getRigMachineSpawnSelection(
    catalog: RigMachineCatalog | null | undefined,
    override?: { modelKey?: string | null; permissionMode?: string | null },
): RigMachineSpawnSelection | null {
    if (!catalog) {
        return null;
    }
    const model = findRigMachineModel(catalog, override?.modelKey);
    const permission = findRigMachinePermissionMode(catalog, override?.permissionMode);
    const effort = model?.defaultThinkingLevel
        ?? catalog.defaultEffort
        ?? model?.thinkingLevels[0];
    if (!model || !permission || !effort) {
        return null;
    }
    return {
        providerId: model.providerId,
        modelId: model.id,
        effort,
        permissionMode: permission.key,
    };
}
