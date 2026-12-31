import * as React from 'react';
import { useRouter } from 'expo-router';
import { Modal } from '@/modal';
import { t } from '@/text';
import { getSession, getSessions, storage } from '@/sync/storage';
import { sync } from '@/sync/sync';
import type { Session } from '@/sync/storageTypes';
import type { SpawnSessionOptions } from '@/sync/ops';
import { delay } from '@/utils/time';
import { storeTempData } from '@/utils/tempDataStore';
import {
    buildComposerDataFromSession,
    buildSiblingSpawnOptions,
    findSpawnedSiblingSession,
    sessionSiblingSnapshot,
    type PendingSiblingStart,
} from '@/utils/siblingSession';

/** Put the chat's chosen modes onto the freshly spawned row so its first turn looks like the source. */
function applySpawnedSessionConfig(sessionId: string, source: Session): void {
    // The row may have arrived under a uid while the spawn answer carried a server id (or the
    // reverse). Refuse nothing silently: the caller has just resolved this id from the store.
    if (!getSession(sessionId)) return;
    const snapshot = sessionSiblingSnapshot(source);
    const state = storage.getState();
    state.updateSessionPermissionMode(sessionId, snapshot.permissionMode);
    if (snapshot.modelModeKey) {
        state.updateSessionModelMode(sessionId, snapshot.modelModeKey);
    }
    if (snapshot.maxMode !== undefined) {
        state.updateSessionMaxMode(sessionId, snapshot.maxMode);
    }
    if (snapshot.effort !== undefined) {
        state.updateSessionThinkingLevel(sessionId, snapshot.effort);
    }
    if (source.serviceTier !== undefined) {
        state.updateSessionServiceTier(sessionId, source.serviceTier ?? null);
    }
    if (snapshot.profileId !== null) {
        state.updateSessionProfileId(sessionId, snapshot.profileId);
    }
    if (snapshot.smartProfileId) {
        state.updateSessionSmartProfileId(sessionId, snapshot.smartProfileId);
    }
    state.updateSessionSandboxIsolation(sessionId, snapshot.sandboxIsolation);
}

async function spawnWithPendingRetry(options: SpawnSessionOptions) {
    let result = await sync.spawnSessionOnMachine(options);
    for (let attempt = 0; result.type === 'pending' && attempt < 6; attempt += 1) {
        const wait = Math.min(10_000, Math.max(250, result.retryAfterMs || 1000));
        await delay(wait);
        result = await sync.spawnSessionOnMachine({
            ...options,
            clientRequestId: result.clientRequestId,
            spawnRequestId: result.clientRequestId,
        });
    }
    return result;
}

/**
 * The `+` on the checkout tab strip:
 * - short press starts a sibling chat with the same configuration in the same directory;
 * - long press opens the full composer, prefilled from the current chat.
 */
export function useStartSiblingSession(
    session: Session | null | undefined,
    openSession: (sessionId: string) => void,
    knownSessionIds: readonly string[] = [],
) {
    const router = useRouter();
    const [pending, setPending] = React.useState<PendingSiblingStart | null>(null);
    const startingRef = React.useRef(false);
    // Read at the press rather than kept in the callback's dependencies: the tab strip passes a
    // fresh array every render and should not have its `onAdd` invalidated for that.
    const knownSessionIdsRef = React.useRef(knownSessionIds);
    knownSessionIdsRef.current = knownSessionIds;

    const startSibling = React.useCallback(async () => {
        if (!session || startingRef.current) return;
        const source = session;
        const startedAt = Date.now();
        const baseline = Array.from(new Set(knownSessionIdsRef.current));
        const pendingStart: PendingSiblingStart = { baseline, targets: [] };
        startingRef.current = true;
        setPending(pendingStart);
        try {
            const profiles = storage.getState().settings.profiles ?? [];
            const smartProfiles = storage.getState().settings.smartProfiles ?? [];
            const options = buildSiblingSpawnOptions(source, profiles, smartProfiles);
            const result = await spawnWithPendingRetry(options);
            if (result.type === 'pending') {
                Modal.alert(t('common.success'), t('newSession.sessionCreatedPending'));
                return;
            }
            if (result.type === 'error') {
                throw new Error(result.errorMessage);
            }
            if (result.type === 'requestToApproveDirectoryCreation') {
                // The source chat's directory already exists, so a daemon asking to create it is
                // answering a request it should not have received.
                throw new Error(t('newSession.failedToStart'));
            }
            const targets = Array.from(new Set(
                (result.type === 'success'
                    ? [result.sessionId]
                    : [result.sessionUid, result.tag, result.ref])
                    .filter((id): id is string => typeof id === 'string' && id.length > 0),
            ));
            if (targets.length === 0) {
                throw new Error(t('newSession.failedToStart'));
            }
            const pendingWithTargets: PendingSiblingStart = { baseline, targets };
            setPending(pendingWithTargets);

            // Channel choice and listing belong to the sync drivers: the spawn call above already
            // woke them, so this hook only watches the local read model for the row. No channel
            // fetch is awaited here — the server list alone can take 18-85s, which used to keep
            // the placeholder spinning after the daemon had answered.
            const deadline = Date.now() + 20_000;
            let target: Session | undefined;
            let firstFoundAt: number | null = null;
            while (Date.now() < deadline) {
                const candidate = findSpawnedSiblingSession(
                    Object.values(getSessions()),
                    pendingWithTargets,
                    source,
                    startedAt - 5_000,
                );
                // The daemon logs the accepted create before the process registers, so a
                // Scheduling row can arrive first with only a placeholder metadata object (host
                // empty, no flavor). Wait briefly for the registered row's metadata so the chat
                // does not flash wrong harness/profile controls, but never hold the press on a
                // missing mirror: the daemon row itself is the identity the user asked for.
                if (candidate) {
                    if (candidate.metadata?.host || candidate.metadata?.flavor) {
                        target = candidate;
                        break;
                    }
                    firstFoundAt ??= Date.now();
                    if (Date.now() - firstFoundAt >= 1_000) {
                        target = candidate;
                        break;
                    }
                }
                await delay(100);
            }
            if (!target) {
                Modal.alert(t('common.success'), t('newSession.sessionCreatedPending'));
                return;
            }
            applySpawnedSessionConfig(target.id, source);
            // Drop the placeholder before asking the route to move: the real tab is already in
            // the strip, and leaving both on screen for even a frame reads as two new chats.
            startingRef.current = false;
            setPending(null);
            openSession(target.id);
        } catch (error) {
            console.error('Failed to start sibling session', error);
            const message = error instanceof Error && error.message
                ? error.message
                : t('newSession.failedToStart');
            Modal.alert(t('common.error'), message);
        } finally {
            startingRef.current = false;
            setPending(null);
        }
    }, [session, openSession]);

    const openComposer = React.useCallback(() => {
        if (!session) return;
        const data = buildComposerDataFromSession(session);
        const dataId = storeTempData(data);
        const query = [
            `dataId=${encodeURIComponent(dataId)}`,
            ...(data.machineId ? [`machineId=${encodeURIComponent(data.machineId)}`] : []),
            ...(data.path ? [`path=${encodeURIComponent(data.path)}`] : []),
        ].join('&');
        router.push(`/new?${query}`);
    }, [session, router]);

    return { startSibling, openComposer, starting: pending !== null, pending };
}
