import type { MachineMetadata, Metadata } from './storageTypes';

/**
 * Happy Agent's "rig" session metadata, as the phone reads it.
 *
 * Happy Agent is a separate runtime from the Happy CLI harnesses. It registers its sessions in
 * the same list, but describes them with its own catalog: models are keyed by the pair
 * `(providerId, modelId)`, reasoning levels belong to the model, permission modes are its own
 * vocabulary, and the composer selection travels as a draft/lastMode record.
 *
 * The helpers here are the one place that reads that shape. Everything that picks a model, a
 * permission mode or an effort level asks them, so a catalog entry cannot be keyed one way in
 * the picker and sent another way in a message.
 */

/** Modes Happy Agent no longer offers. Old daemons and stored picks may still say them. */
const RETIRED_PERMISSION_MODES = new Set(['read_only', 'workspace_write']);

export type RigComposerMode = {
    effort?: string;
    modelId?: string;
    permissionMode?: string;
    providerId?: string;
    serviceTier?: string | null;
};

export type RigModelDescriptor = {
    /** `providerId:modelId` — the key a message's selection is built from. */
    key: string;
    id: string;
    providerId: string;
    name: string;
    providerName: string;
    providerKind: string;
    contextWindow?: number;
    serviceTiers: string[];
    thinkingLevels: string[];
    defaultThinkingLevel?: string;
    /** The selected model is no longer in the catalog. */
    isUnavailable: boolean;
};

export type RigPermissionMode = {
    key: string;
    name: string;
    description?: string | null;
    kind?: string;
};

/**
 * The catalog fields shared by a rig session's metadata and a rig machine's metadata.
 *
 * They are different documents (one describes a conversation, the other a computer), but the
 * model and permission catalog read the same here so the pickers cannot key an entry one way on
 * a session and another on a machine.
 */
export type RigCatalogSource = {
    client?: { id?: string } | null;
    models?: NonNullable<Metadata['models']>;
    provider?: Metadata['provider'];
    providers?: Metadata['providers'];
    operatingModes?: NonNullable<Metadata['operatingModes']>;
};

export function isRigMetadata(metadata: { client?: { id?: string } | null } | null | undefined): boolean {
    return metadata?.client?.id === 'rig';
}

/** The v1 rig metadata carries the catalog and composer fields this App reads. */
export function isRigMetadataV1(metadata: Metadata | null | undefined): boolean {
    return isRigMetadata(metadata)
        && typeof metadata?.rigMetadataVersion === 'number'
        && metadata.rigMetadataVersion >= 1;
}

export function rigModelKey(providerId: string, modelId: string): string {
    return `${providerId}:${modelId}`;
}

/**
 * Splits a rig model key. A model id may itself contain `:`, so only the first separator is the
 * provider boundary; a key without one is not a qualified rig key.
 */
export function parseRigModelKey(key: string | null | undefined): { providerId: string; modelId: string } | null {
    if (!key) {
        return null;
    }
    const separator = key.indexOf(':');
    if (separator <= 0 || separator === key.length - 1) {
        return null;
    }
    return { providerId: key.slice(0, separator), modelId: key.slice(separator + 1) };
}

function nonEmpty(...values: Array<string | null | undefined>): string | undefined {
    for (const value of values) {
        if (typeof value === 'string' && value.trim() !== '') {
            return value;
        }
    }
    return undefined;
}

/** JS `??`: a cleared draft (`null`) means "not said", so the last accepted mode is next. */
function present<T>(value: T | null | undefined): T | undefined {
    return value === null ? undefined : value;
}

function providerDescriptor(metadata: RigCatalogSource, providerId: string) {
    if (metadata.provider?.id === providerId) {
        return metadata.provider;
    }
    return metadata.providers?.find((provider) => provider.id === providerId);
}

/** Every advertised model that names both a provider and a model id. */
export function getRigModels(metadata: RigCatalogSource | null | undefined): RigModelDescriptor[] {
    if (!isRigMetadata(metadata) || !metadata) {
        return [];
    }
    const models: RigModelDescriptor[] = [];
    for (const model of metadata.models ?? []) {
        const providerId = nonEmpty(model.providerId, model.provider?.id);
        const id = nonEmpty(model.id, model.code);
        if (!providerId || !id) {
            continue;
        }
        const provider = model.provider ?? providerDescriptor(metadata, providerId);
        models.push({
            key: rigModelKey(providerId, id),
            id,
            providerId,
            name: nonEmpty(model.name, model.value) ?? id,
            providerName: nonEmpty(model.providerName, provider?.name) ?? providerId,
            providerKind: nonEmpty(model.providerKind, provider?.kind) ?? 'custom',
            ...(typeof model.contextWindow === 'number' ? { contextWindow: model.contextWindow } : {}),
            serviceTiers: (model.serviceTiers ?? []).filter((tier) => typeof tier === 'string'),
            thinkingLevels: (model.thinkingLevels ?? []).filter((level) => typeof level === 'string' && level !== ''),
            ...(nonEmpty(model.defaultThinkingLevel) ? { defaultThinkingLevel: nonEmpty(model.defaultThinkingLevel) } : {}),
            isUnavailable: false,
        });
    }
    return models;
}

/**
 * `sortRigModelsForPicker`: Astra leads its provider (older daemons append it last). Providers
 * keep their order, and so does every other row.
 */
export function sortRigModelsForPicker(models: RigModelDescriptor[]): RigModelDescriptor[] {
    const order: string[] = [];
    const groups = new Map<string, RigModelDescriptor[]>();
    for (const model of models) {
        let group = groups.get(model.providerId);
        if (!group) {
            group = [];
            groups.set(model.providerId, group);
            order.push(model.providerId);
        }
        group.push(model);
    }
    const isAstra = (model: RigModelDescriptor) =>
        model.id === 'openai/gpt-6-astra' || model.id === 'gpt-6-astra';
    return order.flatMap((providerId) => {
        const group = groups.get(providerId) ?? [];
        return [...group.filter(isAstra), ...group.filter((model) => !isAstra(model))];
    });
}

/** The open draft's mode, else the one the daemon last accepted. */
export function getRigComposerMode(metadata: Metadata | null | undefined): RigComposerMode | undefined {
    if (!isRigMetadata(metadata) || !metadata) {
        return undefined;
    }
    return present(metadata.draft) ?? present(metadata.lastMode);
}

export function getRigSelectedModelPair(
    metadata: Metadata | null | undefined,
): { providerId: string; modelId: string } | undefined {
    if (!isRigMetadata(metadata) || !metadata) {
        return undefined;
    }
    const mode = getRigComposerMode(metadata);
    const providerId = nonEmpty(
        mode?.providerId,
        metadata.currentModelProviderId,
        metadata.model?.providerId,
    );
    const modelId = nonEmpty(
        mode?.modelId,
        metadata.currentModelCode,
        metadata.model?.id,
    );
    return providerId && modelId ? { providerId, modelId } : undefined;
}

export function getRigSelectedModelKey(metadata: Metadata | null | undefined): string | undefined {
    const pair = getRigSelectedModelPair(metadata);
    return pair ? rigModelKey(pair.providerId, pair.modelId) : undefined;
}

/** The selected model, or a stand-in when the catalog no longer lists it. */
export function getRigCurrentModel(metadata: Metadata | null | undefined): RigModelDescriptor | undefined {
    const pair = getRigSelectedModelPair(metadata);
    if (!pair) {
        return undefined;
    }
    const key = rigModelKey(pair.providerId, pair.modelId);
    const listed = getRigModels(metadata).find((model) => model.key === key);
    if (listed) {
        return listed;
    }
    const provider = metadata ? providerDescriptor(metadata, pair.providerId) : undefined;
    return {
        key,
        id: pair.modelId,
        providerId: pair.providerId,
        name: pair.modelId,
        providerName: provider?.name ?? pair.providerId,
        providerKind: provider?.kind ?? 'custom',
        serviceTiers: [],
        thinkingLevels: [],
        isUnavailable: true,
    };
}

/** The model's own reasoning levels, else the session's. */
export function getRigReasoningLevels(metadata: Metadata | null | undefined, modelKey: string | null | undefined): string[] {
    if (!isRigMetadata(metadata) || !metadata) {
        return [];
    }
    const model = modelKey ? getRigModels(metadata).find((candidate) => candidate.key === modelKey) : undefined;
    if (model && model.thinkingLevels.length > 0) {
        return model.thinkingLevels;
    }
    const levels = (metadata.reasoning?.levels ?? []).filter((level) => typeof level === 'string' && level !== '');
    if (levels.length > 0) {
        return levels;
    }
    return (metadata.thoughtLevels ?? [])
        .map((level) => level.code)
        .filter((code) => typeof code === 'string' && code !== '');
}

/**
 * The explicit level if this model offers it, else the model's default if it offers that.
 * Never invents a level: a model with no levels has no effort selection.
 */
export function getRigReasoningSelection(
    metadata: Metadata | null | undefined,
    modelKey: string | null | undefined,
): string | undefined {
    if (!isRigMetadata(metadata) || !metadata) {
        return undefined;
    }
    const levels = getRigReasoningLevels(metadata, modelKey);
    if (levels.length === 0) {
        return undefined;
    }
    const explicit = nonEmpty(
        getRigComposerMode(metadata)?.effort,
        metadata.reasoning?.current ?? undefined,
        metadata.currentThoughtLevelCode,
    );
    if (explicit && levels.includes(explicit)) {
        return explicit;
    }
    const model = modelKey ? getRigModels(metadata).find((candidate) => candidate.key === modelKey) : undefined;
    if (model?.defaultThinkingLevel && levels.includes(model.defaultThinkingLevel)) {
        return model.defaultThinkingLevel;
    }
    return undefined;
}

export function isRigModelSelectionEnabled(metadata: Metadata | null | undefined): boolean {
    if (!isRigMetadata(metadata)) {
        return true;
    }
    return metadata?.session?.modelLocked !== true && metadata?.capabilities?.modelSelection !== false;
}

export function isRigReasoningSelectionEnabled(metadata: Metadata | null | undefined): boolean {
    if (!isRigMetadata(metadata)) {
        return true;
    }
    return metadata?.capabilities?.reasoningSelection !== false;
}

export function isRigPermissionSelectionEnabled(metadata: Metadata | null | undefined): boolean {
    if (!isRigMetadata(metadata)) {
        return true;
    }
    return metadata?.capabilities?.permissionModeSelection !== false;
}

/** A retired mode is read as Auto; it is never offered or sent. */
export function normalizeRigPermissionMode(mode: string | null | undefined): string | undefined {
    if (!mode) {
        return undefined;
    }
    return RETIRED_PERMISSION_MODES.has(mode) ? 'auto' : mode;
}

export function isRetiredRigPermissionMode(mode: string | null | undefined): boolean {
    return !!mode && RETIRED_PERMISSION_MODES.has(mode);
}

/**
 * Pick order, lowest first: Auto and Edits lead, Default trails with Yolo/Full just above it.
 * Words we do not know sort above Default so they stay easy to reach.
 */
const PERMISSION_RANKS: Record<string, number> = {
    auto: 10,
    edits: 15,
    plan: 20,
    workspace: 30,
    read: 40,
    yolo: 50,
    full: 50,
    default: 100,
};
const UNRANKED_PERMISSION = 90;

function permissionRank(name: string): number {
    const firstWord = name.trim().toLowerCase().split(/\s+/)[0] ?? '';
    return PERMISSION_RANKS[firstWord] ?? UNRANKED_PERMISSION;
}

/** The modes a rig session offers: its published catalog without the retired ones, in rank order. */
export function getRigPermissionModes(metadata: RigCatalogSource | null | undefined): RigPermissionMode[] {
    if (!isRigMetadata(metadata) || !metadata) {
        return [];
    }
    const modes: RigPermissionMode[] = [];
    for (const mode of metadata.operatingModes ?? []) {
        if (!mode?.code || isRetiredRigPermissionMode(mode.code)) {
            continue;
        }
        modes.push({
            key: mode.code,
            name: mode.value || mode.code,
            description: mode.description ?? null,
            ...(mode.kind ? { kind: mode.kind } : {}),
        });
    }
    return modes
        .map((mode, index) => ({ mode, index }))
        .sort((left, right) => {
            const rank = permissionRank(left.mode.name) - permissionRank(right.mode.name);
            return rank !== 0 ? rank : left.index - right.index;
        })
        .map((entry) => entry.mode);
}

/**
 * The rig's current permission mode, read through the retired-mode normalizer.
 *
 * The composer draft is deliberately not consulted: a draft is an unsent pick, while a
 * permission mode is what the daemon last accepted. The official client reads the deprecated
 * mirrors here for the same reason.
 */
export function getRigSelectedPermissionMode(metadata: Metadata | null | undefined): string | undefined {
    if (!isRigMetadata(metadata) || !metadata) {
        return undefined;
    }
    return normalizeRigPermissionMode(
        metadata.currentOperatingModeCode
        ?? metadata.permissionMode
        ?? metadata.session?.permissionMode,
    );
}

export type RigAttachmentPolicy = {
    enabled: boolean;
    maxBytes?: number;
    mediaTypes: string[];
};

/**
 * What attachments Happy Agent accepts for this session. Old rig metadata without the capability
 * block is treated as attachments off rather than guessed on: an image sent to a daemon that does
 * not understand the shape would be dropped without a trace.
 */
export function getRigAttachmentPolicy(metadata: Metadata | null | undefined): RigAttachmentPolicy {
    if (!isRigMetadata(metadata) || !metadata) {
        return { enabled: false, mediaTypes: [] };
    }
    const attachments = metadata.capabilities?.attachments;
    const enabled = attachments?.enabled === true;
    return {
        enabled,
        ...(typeof attachments?.maxBytes === 'number' && Number.isFinite(attachments.maxBytes)
            ? { maxBytes: attachments.maxBytes }
            : {}),
        mediaTypes: enabled
            ? (attachments?.mediaTypes && attachments.mediaTypes.length > 0
                ? attachments.mediaTypes.filter((type) => typeof type === 'string' && type.trim() !== '')
                : ['image/*'])
            : [],
    };
}

/** Whether a MIME type matches one of the policy's patterns: exact, a type wildcard, or all. */
export function rigMediaTypeMatches(mediaTypes: readonly string[], mimeType: string | null | undefined): boolean {
    const actual = (mimeType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
    if (!actual) {
        return false;
    }
    return mediaTypes.some((pattern) => {
        const wanted = pattern.trim().toLowerCase();
        if (!wanted) {
            return false;
        }
        if (wanted === '*/*') {
            return true;
        }
        if (wanted.endsWith('/*')) {
            return actual.startsWith(`${wanted.slice(0, -1)}`);
        }
        return actual === wanted;
    });
}

/** Whether this attachment may travel with a rig message. */
export function rigAllowsAttachment(
    metadata: Metadata | null | undefined,
    mimeType: string | null | undefined,
    size?: number,
): boolean {
    const policy = getRigAttachmentPolicy(metadata);
    if (!policy.enabled || !rigMediaTypeMatches(policy.mediaTypes, mimeType)) {
        return false;
    }
    if (policy.maxBytes !== undefined && typeof size === 'number' && size > policy.maxBytes) {
        return false;
    }
    return true;
}

export function isRigAbortEnabled(metadata: Metadata | null | undefined): boolean {
    if (!isRigMetadata(metadata)) {
        return true;
    }
    return metadata?.capabilities?.abort !== false;
}

export function isRigSteeringEnabled(metadata: Metadata | null | undefined): boolean {
    if (!isRigMetadata(metadata)) {
        return true;
    }
    return metadata?.capabilities?.steering !== false;
}

/** The service tiers the selected model offers, in catalog order. */
export function getRigServiceTiers(metadata: Metadata | null | undefined, modelKey: string | null | undefined): string[] {
    if (!isRigMetadata(metadata) || !metadata) {
        return [];
    }
    const model = modelKey
        ? getRigModels(metadata).find((candidate) => candidate.key === modelKey)
        : getRigCurrentModel(metadata);
    return Array.from(new Set((model?.serviceTiers ?? []).filter((tier) => tier.trim() !== '')));
}

/**
 * The selected service tier for this model: a tier name, `null` for regular service, or
 * `undefined` when the model offers no tier choice. A stored tier the model no longer offers is
 * ignored rather than sent.
 */
export function getRigSelectedServiceTier(
    metadata: Metadata | null | undefined,
    modelKey: string | null | undefined,
): string | null | undefined {
    if (!isRigMetadata(metadata) || !metadata) {
        return undefined;
    }
    const tiers = getRigServiceTiers(metadata, modelKey);
    if (tiers.length === 0) {
        return undefined;
    }
    const mode = getRigComposerMode(metadata);
    if (mode && Object.prototype.hasOwnProperty.call(mode, 'serviceTier')) {
        if (mode.serviceTier === null) {
            return null;
        }
        if (typeof mode.serviceTier === 'string' && tiers.includes(mode.serviceTier)) {
            return mode.serviceTier;
        }
    }
    const accepted = metadata.session?.serviceTier;
    if (typeof accepted === 'string' && tiers.includes(accepted)) {
        return accepted;
    }
    return null;
}
