/**
 * Offline Reconnection Setup
 *
 * Handles the common pattern of creating an offline session stub with
 * automatic background reconnection for all backends (Codex, Gemini).
 *
 * @module setupOfflineReconnection
 */

import type { ApiClient } from '@/api/api';
import type { ApiSessionClient } from '@/api/apiSession';
import type { AgentState, Metadata, Session } from '@/api/types';
import { configuration } from '@/configuration';
import { resolveSessionUid } from '@/api/sessionUid';
import { createOfflineSessionStub } from '@/utils/offlineSessionStub';
import { startOfflineReconnection } from '@/utils/serverConnectionErrors';
import { delay } from '@/utils/time';
import { logger } from '@/ui/logger';

/**
 * Options for setting up offline reconnection.
 */
export interface SetupOfflineReconnectionOptions {
    /** API client instance */
    api: ApiClient;
    /** Unique session tag */
    sessionTag: string;
    /** Session metadata */
    metadata: Metadata;
    /** Agent state */
    state: AgentState;
    /** Initial API response (null if server unreachable) */
    response: Session | null;
    /**
     * The create request this process already started. A local-first start waits on this answer
     * in the background and adopts the server id instead of issuing a second create.
     */
    serverAnswer?: Promise<Session | null>;
    /**
     * True when `response` is a local-first identity (no server id yet). The session starts on
     * the durable offline client and adopts the server id when the create answers.
     */
    localFirst?: boolean;
    /** Existing encryption key for session reuse (avoids key mismatch on reconnection) */
    existingEncryptionKey?: Uint8Array;
    /** Writer identity, stamped onto envelopes queued while offline as `site`. */
    site?: string;
    /** Override initial lastSeq (e.g. daemon pre-wake seq) so HTTP sync fetches unread messages. */
    initialLastSeq?: number;
    /**
     * Callback invoked when session is swapped after reconnection.
     * Use this to update the session reference in the calling code.
     */
    onSessionSwap: (newSession: ApiSessionClient) => void;
}

/**
 * Result from setupOfflineReconnection.
 */
export interface SetupOfflineReconnectionResult {
    /** The session client (stub if offline, real if connected) */
    session: ApiSessionClient;
    /** Handle to the reconnection process, null if connected */
    reconnectionHandle: ReturnType<typeof startOfflineReconnection<ApiSessionClient>> | null;
    /** Whether we're in offline mode */
    isOffline: boolean;
}

/**
 * Sets up offline session handling with automatic background reconnection.
 *
 * If the server is unreachable (response is null), this creates an offline
 * session stub and starts background reconnection. When reconnection succeeds,
 * the `onSessionSwap` callback is invoked with the new real session.
 *
 * @param opts - Options including api, sessionTag, metadata, state, response, onSessionSwap
 * @returns Result with session, reconnectionHandle, and isOffline flag
 *
 * @example
 * ```typescript
 * let session: ApiSessionClient;
 *
 * const result = setupOfflineReconnection({
 *     api,
 *     sessionTag,
 *     metadata,
 *     state,
 *     response,
 *     onSessionSwap: (newSession) => { session = newSession; }
 * });
 *
 * session = result.session;
 * const reconnectionHandle = result.reconnectionHandle;
 * ```
 */
export function setupOfflineReconnection(opts: SetupOfflineReconnectionOptions): SetupOfflineReconnectionResult {
    const { api, sessionTag, metadata, state, response, existingEncryptionKey, onSessionSwap } = opts;
    const sessionClientOpts = opts.initialLastSeq !== undefined ? { initialLastSeq: opts.initialLastSeq } : undefined;
    const localFirst = opts.localFirst === true || response?.localFirst === true;

    let session: ApiSessionClient;
    let reconnectionHandle: ReturnType<typeof startOfflineReconnection<ApiSessionClient>> | null = null;

    // Note: connectionState.notifyOffline() was already called by api.ts with error details
    if (!response || localFirst) {
        // The stub encrypts and queues outbound messages rather than dropping them. It needs
        // the same key the reconnected client will use, so resolve it through the API client
        // (which persisted it before the failed create attempt) instead of inventing one here.
        const resolved = response
            ? { encryptionKey: response.encryptionKey, encryptionVariant: response.encryptionVariant }
            : api.resolveSessionEncryption(sessionTag, existingEncryptionKey);
        const stub = createOfflineSessionStub({
            tag: sessionTag,
            sessionUid: response?.sessionUid ?? resolveSessionUid(sessionTag),
            site: opts.site,
            metadata: response?.metadata ?? metadata,
            agentState: response?.agentState ?? state,
            encryptionKey: resolved.encryptionKey,
            encryptionVariant: resolved.encryptionVariant,
        });
        session = stub;

        if (localFirst) {
            // A local-first process exists before the server names it. The daemon's registrar
            // can replay the create on its own, but this process still needs the server id to
            // speak the server channel directly; adopt it as soon as the create settles,
            // keeping the state accumulated on the stub meanwhile.
            let cancelled = false;
            let adopted: ApiSessionClient | null = null;
            const adopt = async () => {
                const latestMetadata = () => stub.getMetadata() ?? metadata;
                const latestState = () => stub.getAgentState() ?? state;
                let fresh = await (opts.serverAnswer ?? api.getOrCreateSession({
                    tag: sessionTag,
                    site: opts.site,
                    metadata: latestMetadata(),
                    state: latestState(),
                    existingEncryptionKey,
                })).catch((error: unknown) => {
                    logger.debug('[START] Server create still pending for the local-first session:', error);
                    return null;
                });
                let wait = 5_000;
                while (!fresh && !cancelled) {
                    await delay(wait);
                    if (cancelled) return;
                    wait = Math.min(wait * 2, 60_000);
                    fresh = await api.getOrCreateSession({
                        tag: sessionTag,
                        site: opts.site,
                        metadata: latestMetadata(),
                        state: latestState(),
                        existingEncryptionKey,
                    }).catch((error: unknown) => {
                        logger.debug('[START] Still cannot reach the server for the local-first session:', error);
                        return null;
                    });
                }
                if (!fresh || cancelled) return;

                const localMetadata = stub.getMetadata();
                const localAgentState = stub.getAgentState();
                // The local-first stub starts from freshly built default metadata and knows nothing
                // about the conversation's stored operating mode, model, or sandbox. Keep the
                // server's fields as the base and overlay what this process changed locally, so
                // adopting the server id does not erase a stored permission mode (yolo) on restart.
                const mergedMetadata = localMetadata
                    ? { ...(fresh.metadata ?? {}), ...localMetadata }
                    : fresh.metadata;
                const adoptedSession = {
                    ...fresh,
                    ...(mergedMetadata ? { metadata: mergedMetadata } : {}),
                    ...(localAgentState ? { agentState: localAgentState } : {}),
                };
                const realSession = api.sessionSyncClient(adoptedSession, true, sessionClientOpts);
                adopted = realSession;
                // The stub wrote its messages to the tag-keyed outbox, and the new client's
                // constructor seeds and drains them; notify the runner to switch references.
                onSessionSwap(realSession);
                logger.debug(`[START] Adopted server session ${fresh.id} for local-first ${fresh.sessionUid ?? ''}`);
            };
            void adopt();
            reconnectionHandle = {
                cancel: () => { cancelled = true; },
                getSession: () => adopted,
                isReconnected: () => adopted !== null,
            };
            return { session, reconnectionHandle, isOffline: true };
        }

        // Start background reconnection
        reconnectionHandle = startOfflineReconnection<ApiSessionClient>({
            serverUrl: configuration.serverUrl,
            onReconnected: async () => {
                const resp = await api.getOrCreateSession({
                    tag: sessionTag,
                    site: opts.site,
                    metadata: stub.getMetadata() ?? metadata,
                    state: stub.getAgentState() ?? state,
                    existingEncryptionKey,
                });
                if (!resp) throw new Error('Server unavailable');
                const realSession = api.sessionSyncClient(resp, true, sessionClientOpts);
                // Notify caller to swap the session reference. The stub wrote its messages to
                // the tag-keyed outbox, so the new client's constructor seeds and drains them.
                onSessionSwap(realSession);
                return realSession;
            },
            onNotify: (msg) => {
                // Log to console - this matches Claude's behavior
                console.log(msg);
            }
        });

        return { session, reconnectionHandle, isOffline: true };
    } else {
        session = api.sessionSyncClient(response, true, sessionClientOpts);
        return { session, reconnectionHandle: null, isOffline: false };
    }
}
