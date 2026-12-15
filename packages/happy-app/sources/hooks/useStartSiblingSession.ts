import * as React from 'react';
import { useRouter } from 'expo-router';
import { Modal } from '@/modal';
import { t } from '@/text';
import { getSession, storage } from '@/sync/storage';
import { sync } from '@/sync/sync';
import type { Session } from '@/sync/storageTypes';
import type { SpawnSessionOptions } from '@/sync/ops';
import { delay } from '@/utils/time';
import { storeTempData } from '@/utils/tempDataStore';
import {
    buildComposerDataFromSession,
    buildSiblingSpawnOptions,
    sessionSiblingSnapshot,
} from '@/utils/siblingSession';

/** Put the chat's chosen modes onto the freshly spawned row so its first turn looks like the source. */
function applySpawnedSessionConfig(sessionId: string, source: Session): void {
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
    if (snapshot.agentType !== 'rig') {
        state.updateSessionSandboxIsolation(sessionId, snapshot.sandboxIsolation);
    }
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
) {
    const router = useRouter();
    const [starting, setStarting] = React.useState(false);
    const startingRef = React.useRef(false);

    const startSibling = React.useCallback(async () => {
        if (!session || startingRef.current) return;
        const source = session;
        startingRef.current = true;
        setStarting(true);
        try {
            const profiles = storage.getState().settings.profiles ?? [];
            const options = buildSiblingSpawnOptions(source, profiles);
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
            const sessionId = result.type === 'success'
                ? result.sessionId
                : (result.sessionUid ?? result.tag);
            if (!sessionId) {
                throw new Error(t('newSession.failedToStart'));
            }
            for (let attempt = 0; attempt < 10; attempt += 1) {
                await sync.fetchSessionListFromDaemons().catch(() => 0);
                await sync.refreshSessions();
                if (getSession(sessionId)) break;
                await delay(500);
            }
            if (!getSession(sessionId)) {
                Modal.alert(t('common.success'), t('newSession.sessionCreatedPending'));
                return;
            }
            applySpawnedSessionConfig(sessionId, source);
            openSession(sessionId);
        } catch (error) {
            console.error('Failed to start sibling session', error);
            const message = error instanceof Error && error.message
                ? error.message
                : t('newSession.failedToStart');
            Modal.alert(t('common.error'), message);
        } finally {
            startingRef.current = false;
            setStarting(false);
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

    return { startSibling, openComposer, starting };
}
