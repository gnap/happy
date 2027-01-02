import {
    selectDaemonSmartProfileDetailed,
    type DaemonSmartProfileSelection,
} from '@/daemon/unixSocketClient';
import { initialSmartProfileIdFromEnv } from '@/utils/profileEnv';

export class LegacySmartProfileError extends Error {
    readonly groupId: string;
    readonly blocked: Array<{ profileId: string; reason: string; detail?: string }>;

    constructor(
        groupId: string,
        message: string,
        blocked: Array<{ profileId: string; reason: string; detail?: string }> = [],
    ) {
        super(message);
        this.name = 'LegacySmartProfileError';
        this.groupId = groupId;
        this.blocked = blocked;
    }
}

/** The Smart Profile group the daemon selected for this session at spawn, if any. */
export function initialLegacySmartProfileId(): string | null {
    return initialSmartProfileIdFromEnv() ?? null;
}

/** Whether a message belongs to an automatic/background turn that must not re-rank members. */
export function isLegacySmartProfileAutoTurn(meta: Record<string, unknown> | undefined): boolean {
    if (!meta) return false;
    return meta.origin === 'a2a'
        || meta.auto === true
        || Object.prototype.hasOwnProperty.call(meta, 'bridgeTurn');
}

/**
 * Resolve a legacy session's Smart Profile group into one concrete profile for this turn.
 * Returns null when the message did not select a group. Throws a readable error when a group was
 * selected but has no usable member (the caller surfaces it as a failed turn/switch).
 */
export async function resolveLegacySmartProfileSelection(
    groupId: string | null | undefined,
    options: {
        harness: string;
        tier?: string | null;
        currentProfileId?: string | null;
        mode?: 'human' | 'auto';
    },
): Promise<DaemonSmartProfileSelection | null> {
    const id = groupId?.trim();
    if (!id) return null;
    const reply = await selectDaemonSmartProfileDetailed({
        groupId: id,
        harness: options.harness,
        tier: options.tier ?? null,
        currentProfileId: options.currentProfileId ?? null,
        mode: options.mode ?? 'human',
    });
    if (!reply) {
        throw new LegacySmartProfileError(id, `Smart Profile group ${id} could not be resolved: daemon unavailable`);
    }
    if (!reply.ok) {
        const blockedText = reply.blocked
            .map((member) => `${member.profileId}:${member.reason}${member.detail ? ` (${member.detail})` : ''}`)
            .join(', ');
        throw new LegacySmartProfileError(
            id,
            `Smart Profile group ${id}: ${reply.error}${blockedText ? ` [${blockedText}]` : ''}`,
            reply.blocked,
        );
    }
    return reply.selection;
}

/** Patch a legacy message meta from a resolved Smart Profile selection. */
export function applySmartProfileSelectionToMeta(
    meta: Record<string, unknown> | undefined,
    selection: DaemonSmartProfileSelection,
): Record<string, unknown> {
    return {
        ...(meta ?? {}),
        profileId: selection.profile.id,
        environmentVariables: selection.profile.environmentVariables,
        profileEnvFallback: true,
        smartProfileId: selection.groupId,
        ...(selection.profile.proxyViaRelay !== undefined
            ? { proxyViaRelay: selection.profile.proxyViaRelay }
            : {}),
    };
}

export type LegacySmartProfileMetaResolution =
    | { handled: false }
    | { handled: true; smartProfileId: null; meta: Record<string, unknown> }
    | {
        handled: true;
        smartProfileId: string;
        meta: Record<string, unknown>;
        selection: DaemonSmartProfileSelection;
    };

/**
 * Resolve the Smart Profile fields carried by one user message.
 *
 * - Absent `smartProfileId`: not handled here (the caller keeps existing concrete-profile rules).
 * - Explicit null: exit the Smart Profile group.
 * - Group id: ask the daemon for the member for this turn and patch the concrete profile fields.
 */
export async function resolveSmartProfileMetaForTurn(options: {
    meta: Record<string, unknown> | undefined;
    harness: string;
    tier?: string | null;
    currentProfileId?: string | null;
}): Promise<LegacySmartProfileMetaResolution> {
    const meta = options.meta;
    if (!meta || !Object.prototype.hasOwnProperty.call(meta, 'smartProfileId')) {
        return { handled: false };
    }
    const raw = meta.smartProfileId;
    if (raw === null || raw === undefined || (typeof raw === 'string' && raw.trim().length === 0)) {
        return { handled: true, smartProfileId: null, meta };
    }
    if (typeof raw !== 'string') {
        throw new LegacySmartProfileError('', 'Smart Profile selection must be a group id or null');
    }
    const tier = options.tier !== undefined
        ? options.tier
        : (typeof meta.model === 'string' ? meta.model : null);
    const selection = await resolveLegacySmartProfileSelection(raw, {
        harness: options.harness,
        tier,
        currentProfileId: options.currentProfileId,
        mode: isLegacySmartProfileAutoTurn(meta) ? 'auto' : 'human',
    });
    if (!selection) {
        throw new LegacySmartProfileError(raw, `Smart Profile group ${raw} has no available member`);
    }
    return {
        handled: true,
        smartProfileId: selection.groupId,
        meta: applySmartProfileSelectionToMeta(meta, selection),
        selection,
    };
}
