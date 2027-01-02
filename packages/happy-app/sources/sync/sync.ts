import '@/polyfills/readableStream';
import { readResponseTextCooperatively } from '@/utils/readBody';
import { yieldTask } from '@/utils/yieldTask';
import Constants from 'expo-constants';
import { apiSocket } from '@/sync/apiSocket';
import { AuthCredentials } from '@/auth/tokenStorage';
import { Encryption } from '@/sync/encryption/encryption';
import { decodeBase64, encodeBase64 } from '@/encryption/base64';
import { reinitSodium } from '@/encryption/libsodium';
import { storage, getSession, getSessionGitStatus, getSessionMessages, getSessions, sessionLive } from './storage';
import { ApiEphemeralUpdateSchema, ApiMessage, ApiUpdateContainerSchema } from './apiTypes';
import type { ApiEphemeralActivityUpdate } from './apiTypes';
import { Session, Machine } from './storageTypes';
import type { AgentState, GitStatus, Metadata } from './storageTypes';
import { InvalidateSync } from '@/utils/sync';
import { ActivityUpdateAccumulator } from './reducer/activityUpdateAccumulator';
import { randomUUID } from 'expo-crypto';
import * as Crypto from 'expo-crypto';
import { hmac_sha256 } from '@/encryption/hmac_sha256';
import sodium from '@/encryption/libsodium.lib';
import { relayBaseUrlFor, relayTagFor } from './lan/relayTag';
import * as Notifications from 'expo-notifications';
import * as Network from 'expo-network';
import { registerPushToken } from './apiPush';
import { Platform, AppState, InteractionManager, type AppStateStatus } from 'react-native';
import { isRunningOnMac, isRunningInTauri } from '@/utils/platform';
import { getIosNativeNetworkTimeoutMultiplier } from './iosNativeNetworkState';
import {
    getIosNativeNetworkDiagnostics,
    getIosNativePathState,
    subscribeIosNativePathChanges,
    type IosNativePathState,
} from './iosNativeNetwork';
import { NormalizedMessage, normalizeRawMessage, RawRecord } from './typesRaw';
import { asSubagentRootMessages, daemonReadNeedsServerFallback, subagentIdOfContent } from './subagentStream';
import type { MessageMeta } from './typesMessageMeta';
import { agyAuthReferencePlaceholder, applySettings, codexAuthReferencePlaceholder, getProfileEnvironmentVariables, isAgyAuthReference, isAgyAuthReferencePlaceholder, isCodexAuthReference, isCodexAuthReferencePlaceholder, isGrokAuthReference, isGrokAuthReferencePlaceholder, grokAuthReferencePlaceholder, Settings, settingsDefaults, settingsParse, SUPPORTED_SCHEMA_VERSION, type AIBackendProfile } from './settings';
import { resolveMessageSmartProfileId } from './smartProfiles';
import { Profile, profileParse } from './profile';
import { loadPendingSettings, savePendingSettings, loadWrappedMachineKeys, saveWrappedMachineKeys, loadProfileVaultRecipients, saveProfileVaultRecipients, loadLanWindows, saveLanWindows, loadRelayDirectoryMachineIds, saveRelayDirectoryMachineIds, type PersistedLanWindow } from './persistence';
import { decideSessionDelete, type SessionActionOutcome } from './sessionDelete';
import { initializeTracking, tracking } from '@/track';
import { parseToken } from '@/utils/parseToken';
import { RevenueCat, LogLevel, PaywallResult } from './revenueCat';
import { trackPaywallPresented, trackPaywallPurchased, trackPaywallCancelled, trackPaywallRestored, trackPaywallError } from '@/track';
import { getServerUrl } from './serverConfig';
import { config } from '@/config';
import { log } from '@/log';
import { gitStatusSync } from './gitStatusSync';
import { projectManager } from './projectManager';
import { AsyncLock } from '@/utils/lock';
import { voiceHooks } from '@/realtime/hooks/voiceHooks';
import { Message } from './typesMessage';
import { EncryptionCache } from './encryption/encryptionCache';
import { fetchIdentity, fetchSessions, LanRequestError, archiveSessionAt, deleteSessionAt, deleteSessionAtLegacy, fetchSessionSubagents, restartAskBody, restartSessionAt, sessionControlAt, sessionRpcAt, updateSessionRequirementsAt, fetchCliProxyServiceAt, fetchFederationStatus, linkFederationAt, unlinkFederationAt, clientVersion as lanClientVersion, type LanFederationStatus, type LanFederationLinkBody, type LanRequirementsVerdict, type LanRestartVerdict, type LanSessionRequirement, type RestartAsk } from './lan/client';
import { accountProofHeaders } from '@/auth/accountProof';
import { getLanCredential, invalidateLanCredential, withLanCredential } from './lan/credentials';
import { readSessionOverLan, listSessionsOverLan, toNormalizedMessages, type LanConnection, type LanSessionRead } from './lan/sessionChannel';
import { decryptLanEntries } from './lan/history';
import { SessionReadScheduler } from './sessionReadScheduler';
import { openLanSocket, type LanSocketHandle } from './lan/socket';
import { RelayHub, relayHubUrl, type HubMachine, type SocketLike } from './lan/relayHub';
import { fetchRelayRoutes } from './relayRoutes';
import type { RelayDirectoryEntry } from './lan/relayDirectory';
import { normalizeChannelPriority, pickChannel } from './lan/channelOrder';
import { rosterAnswersFromRelayDirectory, selectRelayRosterEndpoints } from './lan/relayRoster';
import { federationKeysFor } from './lan/federationKeys';
import { channelEnabled, enabledChannels } from '@/utils/enabledChannels';
import { channelDrivers as buildChannelDrivers, relayOriginFrom } from './channels/measure';
import { channelAvailability } from './channels/resolve';
import { isLocalNetworkAvailable } from './networkAvailability';
import { getNetworkEvents, recordNetworkEvent } from './networkDiagnostics';
import { candidateInputsFor, orderedCandidates } from './channels/candidates';
import { attemptFromStatus, carryOperation, type CarryOutcome, type HealthRecorder } from './channels/execute';
import { dropDeletedDaemonSessionRows, preferDaemonSessionAnswer } from './daemonSessionList';
import { daemonRosterNamesByMachine, staleDaemonSessionIds } from './daemonRosterReconcile';
import { fetchToolContent, fetchSessionListing, fetchSessionDiff, fetchPreviewGrant, fetchMachine, machineRpcAt, updateMachineMetadataAt, previewUrlFor, spawnSessionAt, type LanMachineMetadataUpdateResult, type LanSpawnRequest, type LanSpawnVerdict, type SessionListing } from './lan/client';
import { downloadSessionFileFromDaemon, downloadSessionFolderFromDaemon } from './lan/fileDownload';
import { getGitStatusFiles as getGitStatusFilesViaRpc, parseGitStatusFiles, type GitStatusFiles } from './gitStatusFiles';
import { getToolCallFullContent as getToolCallFullContentFromServer, machineSpawnNewSession, sessionBash, type GetToolCallFullContentResponse, type SpawnSessionOptions, type SpawnSessionResult } from './ops';
import { readRoutes } from './channels/readRoute';
import { endpointBaseUrl, type ChannelDriver, type ChannelOperation } from './channels/types';
import { sendBatch, type SendResult } from './channels/ops';
import type { ChannelReason } from './channels/types';
import { FetchSlots } from './fetchSlots';
import { DaemonConnections, type DaemonTarget } from './lan/daemonConnections';
import { AgentWireConnections, type AgentWireTarget } from './lan/agentWireConnections';
import { AgentApiSessions, AgentApiSessionController, type AgentApiTarget } from './agentApi/controller';
import type { AgentApiSendBody } from './agentApi/client';
import { agentApiAgentIdForSession } from './agentApi/identity';
import { machineSupportsAgentApi, shouldUseHappyHarnessAgentApi } from './agentApi/capability';
import { agentApiTargetsFromEndpoints, describeAgentApiNoTarget, orderedAgentApiEndpoints, type AgentApiEndpoint } from './agentApi/targets';
import { daemonSessionIdForRow } from './lan/sessionAddress';
import type { AgentApiSessionState } from './agentApi/store';
import { daemonPayloadSessionId, type AgentWireFetch, type AgentWireReady } from './lan/agentwire';
import { carryOlderThanPage, daemonWindowEdges, judgeDaemonPage, judgeStaleAnchor, pageHasNewerMessages, pageMovedTheLog, planDaemonRead } from './lan/windowPlan';
import type { CliProxyServiceSnapshot, DaemonRoute, LanSessionLogEntry, LanSessionSummary, LanSubagentSummary, LanSnapshotKnownVersions, SessionChannel } from './lan/types';
import { parseLanEndpoints, parseRelayEndpoint } from './lan/relay';
import { fetchWithTimeout } from '@/utils/fetchWithTimeout';
import {
    clearActiveRelayTransport,
    createTransportFetch,
    setActiveRelayTransport,
} from './transport/daemonTransport';
import { sessionIsWorking } from '@/utils/sessionDisplayState';
import { systemPrompt } from './prompt/systemPrompt';
import { fetchArtifact, fetchArtifacts, createArtifact, updateArtifact } from './apiArtifacts';
import { DecryptedArtifact, Artifact, ArtifactCreateRequest, ArtifactUpdateRequest } from './artifactTypes';
import { ArtifactEncryption } from './encryption/artifactEncryption';
import { getFriendsList, getUserProfile } from './apiFriends';
import { fetchFeed } from './apiFeed';
import { FeedItem } from './feedTypes';
import { UserProfile } from './friendTypes';
import { permissionModeToAgentWire, resolveMessageModeMeta, resolveMessageProfileEnv, resolveMessageProxyViaRelay, resolveProfileById, resolveRestartProfileEnv } from './messageMeta';
import type { AgentWireMode } from '@slopus/happy-wire';
import {
    buildVaultSnapshot,
    decideVaultConflict,
    decryptVaultSnapshotWithOpenBox,
    fetchVaultSnapshot,
    normalizeMemoryGitRemote,
    profileSnapshot,
    publishVaultSnapshot,
    setProfileVaultConflict,
    vaultIdForPublicKey,
    vaultProfilesNeedAuthEnvCanonicalization,
    vaultSnapshotCoversLocal,
    vaultSnapshotMatchesLocal,
    verifyVaultSnapshotProof,
    type VaultSmartProfileGroup,
} from './profileVault';
import { notifyRelayKvNudge } from './accountDocuments';
import {
    buildCodexAuthDocumentForLogin,
    codexAuthClaimsFromJson,
    codexAuthDocIdOf,
    decryptCodexAuthPayload,
    ensureCodexAuthDocumentWraps,
    fetchCodexAuthDocument,
    publishCodexAuthDocument,
    type CodexAuthMachineRecipient,
    type CodexAuthReference,
} from './codexAuthDocument';
import {
    agyAuthClaimsFromJson,
    agyAuthDocIdOf,
    buildAgyAuthDocumentForLogin,
    decryptAgyAuthPayload,
    ensureAgyAuthDocumentWraps,
    fetchAgyAuthDocument,
    publishAgyAuthDocument,
    type AgyAuthReference,
} from './agyAuthDocument';
import {
    buildGrokAuthDocumentForLogin,
    decryptGrokAuthPayload,
    ensureGrokAuthDocumentWraps,
    fetchGrokAuthDocument,
    grokAuthClaimsFromJson,
    grokAuthDocIdOf,
    publishGrokAuthDocument,
    type GrokAuthMachineRecipient,
    type GrokAuthReference,
} from './grokAuthDocument';
import {
    pruneProfileVaultRecipients,
    rememberProfileVaultRecipient,
    type ProfileVaultRecipient,
} from './profileVaultRecipients';
import { loadMessageCache, loadOlderCachedMessages, saveMessageCache, clearMessageCache, clearAllMessageCaches, preloadSessionCacheDB, getCachedLastSeq, compactCacheMessages } from './cache/messageCache';
import { hydrateWindowRelation, isPendingMessage, mergePageIntoWindow } from './messageIdentity';
import { carryReducerState } from './reducer/reducer';
import { findMessageGaps, type SessionMessageGap } from './messageGaps';
import { MAX_CACHED_MESSAGES } from './cache/limits';
import { preloadSessionsListCache, loadSessionsListCache, saveSessionsListCache, clearSessionsListCache } from './cache/sessionsListCache';
import { olderAfterSeq } from './cacheSegment';
import { messageIdentityKey } from './messageIdentity';
import { planServerPageApplication, resolveWindowEdges } from './pagingWindow';
import { overrideSessionCacheDB, IndexedDBSessionCacheDB } from './cache/sessionCacheDB';
import {
    getSessionThinkingPatchFromMessageContent,
    isSessionTurnStartMessageContent,
    isLaggingIdlePresence,
    isStalePresenceIdle,
    isStalePresenceThinking,
    nextThinkingBoundaryState,
    thinkingBoundaryFromMessage,
    type NormalizedThinkingBoundary,
} from './sessionThinkingLifecycle';

type V3GetSessionMessagesResponse = {
    messages: ApiMessage[];
    hasMore: boolean;
};


type OutboxMessage = {
    localId: string;
    content: string;
};

/** Why a session is on the channel it is on; the UI turns these into words. */
/**
 * What the last daemon read of a session established: the connection it used, the anchor that
 * follows the log forward, and the one that walks back from the window it loaded. Runtime state
 * only — a restart reads the newest page and establishes all three again.
 */
type LanLink = {
    machineId: string;
    /** Boundary above the newest message held: follow the log forward from here. */
    cursor: string;
    /** Boundary below the oldest message held: read further back from here. */
    older: string;
    hasOlder: boolean;
    connection: LanConnection;
};

/**
 * A message's seq when it has one. Log entries written before the server acknowledged them carry
 * no seq, so the window's edges are best-effort on this channel — the anchors, not these, are what
 * daemon paging actually uses.
 */
const minSeqOf = (messages: { seq?: number }[]): number => {
    const seqs = messages.map((m) => m.seq).filter((seq): seq is number => seq !== undefined);
    return seqs.length > 0 ? Math.min(...seqs) : 0;
};

const maxSeqOf = (messages: { seq?: number }[]): number => {
    const seqs = messages.map((m) => m.seq).filter((seq): seq is number => seq !== undefined);
    return seqs.length > 0 ? Math.max(...seqs) : 0;
};

export type { ChannelReason } from './channels/types';

/**
 * Frame-level tracing for the update pipeline, off unless the dev page turns debug mode on.
 *
 * These fire per frame and per message; a busy session produces thousands a minute, and each line
 * also walks the logger's listener list — a re-render for whatever log view is open. Takes a thunk
 * so the payload is never serialised when tracing is off, which is the whole cost of the call.
 */
function traceUpdate(message: () => string): void {
    if (storage.getState().localSettings.debugMode) {
        log.log(message());
    }
}

/**
 * The evaluation of this module that currently owns the App.
 *
 * A hot reload constructs a new Sync while the previous one's objects are still reachable from
 * timers and listeners. Stopping the previous one at evaluation time covers the normal case; this
 * is the backstop for an instance that was missed — a stale scheduler tick checks it and stops
 * itself instead of scheduling reads no screen asked for.
 */
let activeSyncInstance: object | null = null;

/**
 * The fetch used for SSE.
 *
 * React Native's default fetch does not expose a streaming response body, so on native the App
 * uses Expo's streaming fetch. Web (including the Tauri shell) already has a browser fetch whose
 * body is a ReadableStream. Any failure to load the native module falls back to the global fetch,
 * and the stream client then reports "no streaming body" — which is an unsupported signal, not a
 * crash, so the legacy socket keeps working.
 */
function agentWireStreamingFetch(): AgentWireFetch {
    let direct: AgentWireFetch;
    if (Platform.OS === 'web') {
        direct = (input, init) => fetch(input, init);
    } else {
        try {
            const expoFetch = require('expo/fetch') as {
                fetch?: (input: string, init?: RequestInit) => Promise<Response>;
            };
            if (typeof expoFetch.fetch === 'function') {
                direct = (input, init) => expoFetch.fetch!(input, init);
            } else {
                direct = (input, init) => fetch(input, init);
            }
        } catch {
            // Fall through to the global fetch below.
            direct = (input, init) => fetch(input, init);
        }
    }
    // Relay URLs that the active hub negotiated go over the hub's one WebSocket; LAN, relay
    // health, and older relays keep the streaming fetch above.
    return createTransportFetch(direct);
}

/** What became of a control call this App tried to hand to a machine's own channel. */
export type SessionControlResult =
    /** A channel carried it. */
    | { kind: 'done' }
    /** A machine answered and said no — with its words, when it sent any. */
    | { kind: 'refused'; status?: number; body?: string }
    /** A machine answered that the request itself cannot be served as sent. */
    | { kind: 'rejected'; status: number; body?: string }
    /** No channel answered, or none had the session: the server is the remaining road. */
    | { kind: 'unavailable' };

/** What a channel says about the lifecycle action it was asked to carry. */
type MachineLifecycleVerdict = {
    success?: boolean;
    applied?: boolean;
    reason?: string;
    message?: string;
    generation?: number;
};

/** The one sentence the link dialog can show for a carry that did not finish. */
function federationFailure(outcome: CarryOutcome<unknown>): string {
    if (outcome.kind === 'bad-request') {
        return outcome.body || `The machine rejected the request (${outcome.status}).`;
    }
    if (outcome.kind === 'refused') {
        return outcome.reason === 'unsupported'
            ? 'One of these machines cannot carry federation requests.'
            : outcome.body || `The machine refused the request (${outcome.status ?? 'refused'}).`;
    }
    if (outcome.kind === 'unreachable') {
        return 'No reachable channel answered the machine.';
    }
    return 'The machine did not confirm the link.';
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
    if (a.length !== b.length) return false;
    for (let index = 0; index < a.length; index += 1) {
        if (a[index] !== b[index]) return false;
    }
    return true;
}

export type SendHappyHarnessOptions = {
    toolRequest?: { name: string; arguments?: Record<string, unknown> };
};

class Sync {
    private static readonly BACKGROUND_SEND_TIMEOUT_MS = 30_000;
    private static readonly DESKTOP_SESSION_REFRESH_COOLDOWN_MS = 15_000;
    /** Minimum interval between full session list fetches (rate-limit). */
    private static readonly SESSION_REFRESH_COOLDOWN_MS = 30_000;
    /** Periodic fallback refresh interval when no events arrive. */
    private static readonly SESSION_REFRESH_INTERVAL_MS = 300_000; // 5 min
    private static readonly CONNECTION_HEALTH_INTERVAL_MS = 10_000;
    /** Interval between full (non-delta) session list refreshes to clean up stale cache. */
    private static readonly FULL_REFRESH_INTERVAL_MS = 600_000; // 10 min
    /**
     * How often machines the server channel is carrying are asked what build they run.
     *
     * Deliberately far apart. This is the one question the App cannot be told the answer to — a
     * rebuild on disk is invisible until someone asks — and the answer changes only when a person
     * changes it, so the cost of being late is a restart mark that appears a few minutes later,
     * against a poll that would otherwise be permanent.
     */
    private static readonly MACHINE_VERSION_SWEEP_MS = 10 * 60_000;
    /** Ignore stale ephemeral thinking=false shortly after turn-start (debounced session-alive). */
    private static readonly TURN_START_EPHEMERAL_GRACE_MS = 8_000;

    // ---- Fetch instrumentation ----
    private fetchMetrics = {
        count: 0,
        totalMs: 0,
        errors: 0,
        byPath: new Map<string, { count: number; totalMs: number; errors: number }>(),
    };
    private lastFetchMetricsLog = Date.now();
    private static readonly FETCH_METRICS_LOG_INTERVAL_MS = 60_000; // log summary every 60s

    /** Wrapper that instruments a fetch call and logs periodic summaries. */
    private async instrumentedFetch(url: string, init?: RequestInit): Promise<Response> {
        const t0 = performance.now();
        // Tauri's @tauri-apps/plugin-http uses reqwest with no default timeout.
        // Add a 30s deadline to prevent hung connections from stalling the app.
        const controller = new AbortController();
        const timeoutId = setTimeout(
            () => controller.abort(),
            30_000 * getIosNativeNetworkTimeoutMultiplier(),
        );
        const signal = controller.signal;
        if (init?.signal) {
            init.signal.addEventListener('abort', () => controller.abort(), { once: true });
        }
        let response: Response;
        try {
            response = await fetch(url, { ...init, signal });
        } catch (e) {
            clearTimeout(timeoutId);
            this.fetchMetrics.count++;
            this.fetchMetrics.errors++;
            const path = this.fetchMetricsPath(url);
            const p = this.fetchMetrics.byPath.get(path) ?? { count: 0, totalMs: 0, errors: 0 };
            p.count++; p.errors++;
            this.fetchMetrics.byPath.set(path, p);
            throw e;
        }
        clearTimeout(timeoutId);
        const elapsed = Math.round(performance.now() - t0);
        this.fetchMetrics.count++;
        this.fetchMetrics.totalMs += elapsed;
        const path = this.fetchMetricsPath(url);
        const p = this.fetchMetrics.byPath.get(path) ?? { count: 0, totalMs: 0, errors: 0 };
        p.count++; p.totalMs += elapsed;
        if (!response.ok) p.errors++;
        this.fetchMetrics.byPath.set(path, p);

        // Periodic summary
        if (Date.now() - this.lastFetchMetricsLog >= Sync.FETCH_METRICS_LOG_INTERVAL_MS) {
            this.lastFetchMetricsLog = Date.now();
            const lines: string[] = [
                `📊 HTTP stats (${Math.round((Date.now() - this.lastFetchMetricsLog + Sync.FETCH_METRICS_LOG_INTERVAL_MS) / 1000)}s window):`,
            ];
            for (const [path, m] of this.fetchMetrics.byPath) {
                const avg = Math.round(m.totalMs / m.count);
                lines.push(`  ${path}: ${m.count} req, avg ${avg}ms, ${m.errors} err`);
            }
            console.warn(lines.join('\n'));
        }

        return response;
    }

    private fetchMetricsPath(url: string): string {
        try { return new URL(url).pathname.replace(/\/[a-zA-Z0-9_-]{20,}/g, '/:id'); } catch { return url; }
    }
    // ---- End fetch instrumentation ----
    encryption!: Encryption;
    serverID!: string;
    anonID!: string;
    private credentials!: AuthCredentials;
    public encryptionCache = new EncryptionCache();
    private sessionsSync: InvalidateSync;
    private messagesSync = new Map<string, InvalidateSync>();
    private sendSync = new Map<string, InvalidateSync>();
    private sendAbortControllers = new Map<string, AbortController>();
    private sessionLastSeq = new Map<string, number>();
    private sessionLastFetchTime = new Map<string, number>(); // debounce re-fetches
    private sessionLastWsMessageAt = new Map<string, number>(); // track last WS delivery per session
    private pendingOutbox = new Map<string, OutboxMessage[]>();
    // In session-protocol mode user messages arrive back as session envelopes without localId.
    // We track sent message texts here so we can re-attach the localId when the echo arrives,
    // enabling deduplication with the already-displayed optimistic message.
    private sentMessageLocalIds = new Map<string, Array<{ localId: string; text: string }>>();
    // Once a (serverMsgId → localId) pair is claimed by either fetchMessages or handleUpdate,
    // record it here so the OTHER path can reuse the same localId rather than creating a duplicate.
    private claimedServerMessageIds = new Map<string, string>(); // serverMsgId → localId
    private sessionMessageQueue = new Map<string, NormalizedMessage[]>();
    private sessionQueueProcessing = new Set<string>();
    private _loggedMissingSessionForSid = new Set<string>();
    private sessionMessageLocks = new Map<string, AsyncLock>();
    /** Sessions whose persisted window has been consulted (and applied) in this process. */
    private hydratedSessions = new Set<string>();
    /**
     * Sessions whose in-memory window was built from cache or a channel page in this process.
     *
     * Unlike `hydratedSessions`, a held newer live slice that refused the cache is not confirmed:
     * the cache save guard must not write that one-message slice over the durable window even if a
     * later failed read marks the empty shell loaded.
     */
    private confirmedWindowSessions = new Set<string>();
    /** In-flight hydrations, so two opens of one session read the cache once. */
    private hydratingSessions = new Map<string, Promise<void>>();
    /**
     * Sessions whose message fetch ran before their encryption was initialized.
     *
     * A cold start applies the cached list and lets the screen open before the key batch lands.
     * The first `fetchMessages` then has nothing to decrypt with; without this set it returns and
     * nothing asks again, so the conversation stays on its spinner until another event happens.
     */
    private messagesAwaitingEncryption = new Set<string>();
    /**
     * The cold-start key restore for the cached session list, when one is running.
     *
     * The first session fetch must see the restored keys or it unwraps the same keys a second
     * time: the restore is what the cached list started, and the fetch is what follows it.
     */
    private sessionKeyRestore: Promise<void> | null = null;
    /**
     * How long a message lock may be held before it is treated as abandoned.
     *
     * Longer than the read path's own cap (a LAN page is bounded at 45s): a fetch legitimately
     * holding the lock that long is slow, not stuck. Past it, no `finally` is coming — the shape a
     * request the OS cancelled without rejecting leaves behind — and the next caller resets it.
     */
    /**
     * A read that has held the session's lock longer than this is reset.
     *
     * Measured on a device: one run held the lock 53 seconds (a page whose decrypt stalled), and
     * every open of that session — including the hydrate that would have shown cached messages
     * first — queued behind it, which is the "blank conversation after a reload" shape. The read
     * is abandoned, not cancelled; a fetch that does finish still applies its result.
     */
    private static readonly STUCK_MESSAGE_LOCK_MS = 10_000;
    private sessionSendLocks = new Map<string, AsyncLock>();
    /** Limit concurrent message fetches to avoid network congestion (e.g. 150 sessions all requesting at once on reconnect). */
    private static readonly MAX_CONCURRENT_MESSAGE_FETCHES = 5;
    /**
     * Past every timeout on the read path (a LAN read is capped at 45s), so a slot still held after
     * this is a fetch that will never release it — a suspended request whose abort was lost.
     */
    private static readonly MESSAGE_FETCH_LEASE_MS = 90_000;
    /**
     * How long a background trip has to last before what was in flight is treated as void. Matches
     * the socket's own trust window: past it, iOS has certainly suspended the JS thread, and a
     * fetch that was mid-request will not be resumed by anything this App can wait for.
     */
    private static readonly SUSPENDED_TRUST_MS = 45_000;
    /**
     * How long a file listing stays usable.
     *
     * The file screen asks for it twice in the same breath — the git section and the file index —
     * and both are answered by one request to the machine. This is the window in which the second
     * caller joins the first instead of asking again.
     */
    private static readonly LISTING_CACHE_MS = 2_000;
    /**
     * How long a trip through `background` has to last before its in-flight work is distrusted.
     *
     * Not the 45s above: iOS suspends the process within a few seconds of a real background, and a
     * fetch that was mid-request then may never settle. Waiting 45s to forget it is what leaves a
     * session's lock held and every later read queued behind a request that will never answer.
     * The floor exists because a pull-down of Control Center reports `inactive` and can bounce back
     * within a second; that is not a suspension and its sockets are still good.
     */
    private static readonly BACKGROUND_RECOVERY_MIN_MS = 5_000;
    private messageFetchSlots = new FetchSlots(Sync.MAX_CONCURRENT_MESSAGE_FETCHES, Sync.MESSAGE_FETCH_LEASE_MS);
    private messageFetchQueue: ((token: number) => void)[] = [];
    private sessionDataKeys = new Map<string, Uint8Array>(); // Store session data encryption keys internally
    private machineDataKeys = new Map<string, Uint8Array>(); // Store machine data encryption keys internally
    private artifactDataKeys = new Map<string, Uint8Array>(); // Store artifact data encryption keys internally
    /**
     * How often the visible session's fallback poll runs.
     *
     * One tick per two seconds, for one session: cheap, because the cursor means only newly
     * written entries come back. It used to be one such timer per session, which turned a server
     * outage into a fetch storm.
     */
    private static readonly LAN_POLL_INTERVAL_MS = 2_000;

    /**
     * How long the server socket must have been down before its return refreshes everything.
     *
     * A flap of a few seconds missed nothing a visible session's catch-up does not cover; a gap of
     * half a minute may have missed list and side-data events, so the refetch is worth its cost.
     */
    private static readonly RECONNECT_REFRESH_MS = 30_000;

    /**
     * The one thing that decides which session is read, and the single fallback poll for the one
     * on screen. Transports report changes; they do not own timers of their own.
     */
    private readScheduler = new SessionReadScheduler({
        read: (sessionId) => {
            if (activeSyncInstance === this) {
                this.getMessagesSync(sessionId).invalidate();
            }
        },
        shouldPoll: (sessionId) => activeSyncInstance === this && this.visibleNeedsPolling(sessionId),
        isActive: () => activeSyncInstance === this,
        intervalMs: Sync.LAN_POLL_INTERVAL_MS,
        log: (message) => { log.log(message); },
    });
    /**
     * Per-session LAN state: where to resume reading, and the connection that position came from.
     * Both are kept with the machine that issued them — a cursor addresses a position in one
     * machine's log, and a token only authenticates against that machine.
     */
    private daemonLinks = new Map<string, LanLink>();
    /** The same anchors as `daemonLinks`, kept across restarts so a window can be trusted. */
    private lanWindows = loadLanWindows();
    /**
     * The connection each machine was last reached over, keyed by machine rather than by session.
     *
     * A connection is a property of the machine — one address, one token, good for every session
     * it serves — but the per-session link above is keyed by session, so a session that had never
     * been read before had no connection of its own and paid a full mDNS browse to find one. A
     * browse is not returned early; it collects until its timeout elapses, so that was a flat 4s
     * per previously-unread session, on a channel polled every two seconds.
     */
    private lanMachineConnections = new Map<string, LanConnection>();
    /** Pending coalesced cache writes, one per session. */
    private cacheSaveTimers = new Map<string, ReturnType<typeof setTimeout>>();
    /**
     * How long the last cache write for a session took.
     *
     * A write is a synchronous SQLite statement on the JS thread, and a tool-heavy session can take
     * a second or more. With a fixed 1.5s debounce that is a ~60% duty cycle — the sustained CPU
     * the device's `cpu_resource` reports caught — so the next burst waits in proportion to the
     * cost of the last one instead of assuming writes are cheap.
     */
    private cacheSaveDurations = new Map<string, number>();
    /**
     * The live daemon socket per route, when one is open. The two routes are independent: a LAN
     * socket and a relay socket can be up at once, each carrying the sessions that resolve to its
     * route. Keyed by baseUrl within a route because the daemon's socket is machine-wide: one
     * connection carries every session on that machine, and the App demultiplexes on `body.sid`
     * exactly as it does for the server channel.
     */
    /**
     * How to reach one machine's daemon over the relay, or nothing when the hub cannot carry it.
     *
     * Returning nothing is deliberate rather than falling back to a per-machine socket: with the
     * relay as the hub, a machine it is not holding is simply not reachable that way, and a socket
     * opened around the hub would be a second, unmanaged path to the same daemon.
     */
    private relayStreamFor(machineId: string): (path: string, query: string) => SocketLike | null {
        // The relay is one connection. A socket to a machine behind it is a stream on the hub, and
        // there is no second way in: returning null when the hub (or this machine's tag) is not
        // there lets the connection layer retry, instead of falling through to the default — a
        // direct WebSocket to the per-machine relay path, which is exactly the extra connection
        // this avoids.
        return (path, query) => {
            const hub = this.relayHub;
            const tag = this.machineTags.get(machineId);
            if (!hub || !tag) {
                return null;
            }
            // The LAN socket answers an upgrade with its snapshot frames only when it has any. A
            // machine running no sessions sends nothing, so a stream opened to it would look like
            // one the daemon never accepted, and this App would report the relay as unavailable
            // for a machine that is answering perfectly well. The ping is the LAN protocol's own
            // liveness question; the pong that comes back is the stream being open.
            return hub.stream(tag, `${path}${query}`, JSON.stringify({ event: 'ping' }));
        };
    }

    /**
     * The metadata/agentState versions this device already holds across its sessions.
     *
     * Sent with a deferred LAN socket snapshot and with the versioned session roster POST, so the
     * daemon skips encrypted state the App already has. Keyed by every address a row can have on a
     * daemon — row id, server id, lineage uid and daemon tag — because a local-first row is keyed
     * by its uid while server-first rows use the server id.
     *
     * Deliberately not scoped by `metadata.machineId`: a machine's roster also carries sessions it
     * imported from the server, whose owner is another machine. Those rows hold the same versioned
     * ciphertext, and the daemon only matches keys naming a row it actually has; sending the full
     * version map lets imported rows be filtered too instead of re-sending hundreds of kilobytes.
     */
    private knownSessionStateVersionsFor(): LanSnapshotKnownVersions {
        const known: Record<string, { metadataVersion?: number; agentStateVersion?: number }> = {};
        const offer = (key: string | undefined, metadataVersion: number | undefined, agentStateVersion: number | undefined): void => {
            if (!key) return;
            const entry = known[key] ?? {};
            if (metadataVersion !== undefined && metadataVersion > (entry.metadataVersion ?? -1)) {
                entry.metadataVersion = metadataVersion;
            }
            if (agentStateVersion !== undefined && agentStateVersion > (entry.agentStateVersion ?? -1)) {
                entry.agentStateVersion = agentStateVersion;
            }
            if (entry.metadataVersion !== undefined || entry.agentStateVersion !== undefined) {
                known[key] = entry;
            }
        };
        for (const session of Object.values(getSessions())) {
            const metadataVersion = session.metadata ? session.metadataVersion : undefined;
            const agentStateVersion = session.agentState ? session.agentStateVersion : undefined;
            if (metadataVersion === undefined && agentStateVersion === undefined) {
                continue;
            }
            offer(session.id, metadataVersion, agentStateVersion);
            offer(session.serverSessionId, metadataVersion, agentStateVersion);
            offer(session.sessionUid, metadataVersion, agentStateVersion);
            offer(session.daemonTag, metadataVersion, agentStateVersion);
        }
        return known;
    }

    /**
     * The one connection per daemon route, and the only thing in the App that opens or closes one.
     * Everything here says what it wants; the manager makes that true (see `daemonConnections`).
     */
    private connections = new DaemonConnections({
        open: (target, handlers) => openLanSocket({
            baseUrl: target.baseUrl,
            machineKey: target.machineKey,
            snapshotKnown: () => this.knownSessionStateVersionsFor(),
            // A machine behind the relay is reached on the hub's one connection, as a stream the
            // relay routes to that machine. The protocol is identical — same upgrade path, same
            // frames — because the transport is the only thing that differs.
            connect: target.route === 'relay' ? this.relayStreamFor(target.machineId) : undefined,
            // The daemon forwards the session's own keepAlive now, so the LAN channel can say
            // "thinking" the way the server channel always has. Only while the server is not
            // delivering it: with both up, every heartbeat would land twice, and each application
            // rebuilds the session list — the channel exists for the case where the first is gone.
            onEphemeral: (payload) => {
                if (this.agentWireOwnsDaemonPayload(payload)) {
                    return;
                }
                if (storage.getState().socketStatus === 'connected') {
                    return;
                }
                this.handleEphemeralUpdate(payload);
            },
            ...handlers,
        }),
        onUpdate: (target, payload) => { this.onDaemonUpdate(target.route, payload); },
        onDelivered: (_target, result) => { this.onLanDelivered(result); },
        onReady: (target) => { this.onDaemonConnectionReady(target); },
        onDropped: (target) => { this.onDaemonConnectionDropped(target); },
        onAddressUnusable: (target, reason) => {
            // A relay socket is a stream on the hub; it is not the relay's HTTP address. The two
            // fail for different reasons — a stream open can time out while `/r/<tag>/…` answers
            // a read perfectly — and the address health is shared by both. Recording the stream's
            // failure here demoted the address for *reads*, emptied the candidate list, and turned
            // every history read into `absent` while the daemon was answering 200. Reads record
            // their own address failures in `fetchSessionFromDaemon`; this path must not.
            if (target.route === 'relay') {
                log.log(`📡 relay stream for ${target.machineId.slice(0, 8)} did not open: ${reason}`);
                return;
            }
            // A socket that will not open or stay open is evidence about the *address*, and the
            // candidate list ranks a socket's own address first. Recording it is what lets the
            // next reconcile move the socket to a sighting at the machine's new address instead
            // of retrying the old one for as long as the App runs.
            log.log(`📡 ${target.route} address did not work for ${target.machineId.slice(0, 8)} (${target.baseUrl}): ${reason}`);
            storage.getState().candidateFailed(target.machineId, target.route, target.baseUrl);
        },
        onHeartbeatUnsupported: (target) => { this.onDaemonHeartbeatUnsupported(target); },
        onStateChange: (id, state) => {
            storage.getState().setDaemonSocketStatus(id, state);
            // A connection that has just come live is the moment the App is talking to that machine
            // anyway — the cheapest possible time to ask what it is running, and the moment its
            // answer is most likely to have changed.
            if (state.phase === 'live') {
                const machineId = id.split(':')[0];
                // A relay socket coming live during startup would otherwise start a token
                // handshake and identity request per machine, before the roster confirmation has
                // even run. The delayed confirmation asks for the versions after startup settles;
                // LAN sockets stay immediate because they are local and cheap.
                if (state.route !== 'relay' || !this.isStartupSettling()) {
                    void this.refreshDaemonVersions([machineId]);
                } else {
                    // The delayed confirmation also asks each live relay machine for its version,
                    // so a startup socket does not lose its version check entirely.
                    this.scheduleRelayRosterConfirm();
                }
            }
        },
        // Only the LAN: over the relay the hub is the one that can see a daemon go, and it says so.
        heartbeatRoutes: ['lan'],
        log: (message) => { log.log(message); },
    });
    /**
     * The Happy Harness sessions whose daemon events currently arrive over AgentWire SSE.
     *
     * Only sessions the App has a live AgentWire handshake for are listed here. The legacy
     * machine-wide socket stays open — it is the write transport and still serves every other
     * session on the machine — but its duplicate update/ephemeral frames for these sessions are
     * ignored until the AgentWire stream drops, at which point the legacy socket takes over again.
     */
    private agentWireLive = new Map<string, DaemonRoute>();
    /** Related views (a sub-agent transcript) keeping their parent session's stream open. */
    private agentWireRetainedSessions = new Set<string>();
    /**
     * Per-session Happy Harness AgentWire streams (SSE), the additive path beside the legacy LAN
     * socket. Only the conversation on screen is followed here: the stream is per session, and
     * hidden sessions keep using the machine socket and their reads.
     */
    private agentWire = new AgentWireConnections({
        fetchImpl: agentWireStreamingFetch(),
        getToken: getLanCredential,
        invalidateToken: invalidateLanCredential,
        clientVersion: lanClientVersion(),
        onUpdate: (target, payload) => { this.onAgentWireUpdate(target, payload); },
        onEphemeral: (target, payload) => { this.onAgentWireEphemeral(target, payload); },
        onReady: (target, ready, reconnected) => { this.onAgentWireReady(target, ready, reconnected); },
        onLiveChange: (sessionId, live, target) => { this.onAgentWireLiveChange(sessionId, live, target); },
        onUnsupported: (target, reason) => { this.onAgentWireUnsupported(target, reason); },
        onRetryWanted: () => { this.reconcileAgentWireStreams(); },
        log: (message) => { log.log(message); },
    });
    /**
     * Happy Harness Agent API sessions (v0 bootstrap/messages + `/v0/events/stream`).
     *
     * Kept beside the legacy AgentWire transport while the new API becomes primary. Only visible
     * happy-agent sessions with a daemon route are held; a daemon/relay that does not serve `/v0`
     * reports unsupported and the legacy reducer/renderer continues untouched.
     */
    private agentApi = new AgentApiSessions({
        fetchImpl: agentWireStreamingFetch(),
        getToken: getLanCredential,
        invalidateToken: invalidateLanCredential,
        clientVersion: lanClientVersion(),
        onAvailability: (sessionId, availability) => {
            log.log(`[agent-api] session=${sessionId} availability=${availability}`);
        },
        onUnsupported: (sessionId, reason) => {
            log.log(`[agent-api] session=${sessionId} stream unavailable: ${reason}`);
        },
        onRetryWanted: () => { this.reconcileAgentWireStreams(); },
        log: (message) => { log.log(message); },
    });
    /** Machine ids the relay held in the last named directory this App saw. */
    private relayDirectoryKnownIds = new Set<string>();
    /**
     * The session key each LAN read unwrapped, by session. The live socket is handed entries with
     * no read and no wrapped key around them, so this is the only place it can come from.
     */
    private lanSessionKeys = new Map<string, Uint8Array>();
    /** The last listing per session, so the file screen's two questions cost one request. */
    private sessionListingCache = new Map<string, { at: number; value: SessionListing | null }>();
    /** LAN sends awaiting the session's verdict, so a lost one cannot sit "sending" forever. */
    private lanSendTimeouts = new Map<string, ReturnType<typeof setTimeout>>();
    /**
     * Sessions whose selected channel had no writable socket, and how many times in a row.
     *
     * The send itself does not switch channels; what changes is the channel layer's answer — a
     * reconnect, an address failure, a new resolution. This keeps looking until it does, with a
     * backoff, so a queued message is not stranded on a channel that has come back.
     */
    private sendRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
    private sendRetryAttempts = new Map<string, number>();
    /**
     * Session-list reconciliations scheduled after a send.
     *
     * A reply is normally pushed over the server socket, and that path applies it immediately.
     * When a push is missed — the socket is between reconnects, or the list sync is busy — the
     * visible read keeps comparing against the session's old seq and skips forever. These probes
     * ask the server list for the seq that advanced, so the reply arrives without a reload.
     */
    private replyReconcileTimers = new Map<string, ReturnType<typeof setTimeout>[]>();
    /**
     * When this App last asked a machine to start a session that had no process.
     *
     * One window, not one attempt forever: a session that exits again has to be wakeable, and two
     * flushes inside the window must not start it twice. Nothing else has to be running for a wake
     * — the daemon serves it, and after a reboot the daemon is the only thing up.
     */
    private lastSessionWakeAt = new Map<string, number>();
    /**
     * How long after a wake the session is treated as coming up, not as dead.
     *
     * A restart is accepted before the new process has authenticated and registered. A message
     * written in that gap is answered "no process" — and the old rule failed it on the second
     * such answer, so a session that was starting perfectly well produced a failed message. In
     * this window the queue keeps retrying instead: the message stays the user's, and the first
     * write the process can read settles it.
     */
    private wakingUntil = new Map<string, number>();
    /** How many times a single outgoing message has been answered with "no process". One retry. */
    private deliveryWakeAttempts = new Map<string, number>();
    /** Gap intervals already asked the server for, by session and bounds. */
    private readonly gapBackfillAttempts = new Map<string, number>();
    /** One backfill at a time per session: two would ask for the same interval twice. */
    private readonly gapBackfillSessions = new Set<string>();
    private static readonly GAP_BACKFILL_COOLDOWN_MS = 10 * 60_000;
    /**
     * The newest roster revision heard from each machine.
     *
     * A listing is a snapshot, and two reads can overlap: the answer captured before a change can
     * arrive after one that already includes it. The revision is the daemon's own counter (the
     * lifecycle log's), so an answer below the last one seen is not a new fact — it is an older
     * statement about the same machine, and applying it would move rows back to what they said
     * before the change. It is skipped and asked for again instead.
     */
    private readonly lastRosterRevision = new Map<string, number>();
    /**
     * How many answers in a row from one machine came in below its last revision.
     *
     * The counter is meant to be monotonic, but a machine whose lifecycle log was recreated (or
     * that was rebuilt with a fresh home) starts it over. Treating that as stale forever would
     * mean never reading that machine again, so after a few consecutive older answers the lower
     * number is accepted as the new baseline.
     */
    private readonly staleRosterAnswers = new Map<string, number>();
    private static readonly ROSTER_STALE_ANSWER_LIMIT = 3;
    private static readonly SESSION_WAKE_WINDOW_MS = 20_000;
    /**
     * How long a wake is allowed to take before a message aimed at it may be failed.
     *
     * The daemon answers a wake at acceptance; booting the CLI, authenticating and registering
     * the new process takes several seconds after that. The window is long enough for that and
     * short enough that a machine which accepted the wake and then never came up still ends with
     * the message failed rather than queued forever.
     */
    private static readonly WAKE_SETTLE_MS = 30_000;

    /** How long a LAN send waits for the session's verdict before it is treated as lost. */
    private static readonly LAN_DELIVERY_TIMEOUT_MS = 15_000;
    /**
     * The second look, after the verdict's window has passed: long enough for one read to come back
     * with the session's own record that it took the message in.
     */
    private static readonly LAN_DELIVERY_PROOF_MS = 30_000;
    /** Accumulated base64 dataEncryptionKey values from all fetchSessions responses.
     *  Merged across delta fetches so the cache always has the full key set. */
    private sessionEncryptionKeySources = new Map<string, string>();
    private settingsSync: InvalidateSync;
    private profileSync: InvalidateSync;
    private purchasesSync: InvalidateSync;
    private machinesSync: InvalidateSync;
    private pushTokenSync: InvalidateSync;
    private nativeUpdateSync: InvalidateSync;
    private artifactsSync: InvalidateSync;
    private friendsSync: InvalidateSync;
    private friendRequestsSync: InvalidateSync;
    private feedSync: InvalidateSync;
    private activityAccumulator: ActivityUpdateAccumulator;
    private pendingSettings: Partial<Settings> = loadPendingSettings();
    private appState: AppStateStatus = AppState.currentState;
    /** When the App went to the background, so a resume can tell a hop from a suspension. */
    private backgroundedAt: number | null = null;
    /**
     * Whether the last non-active transition was a real `background`, not the transient `inactive`
     * iOS reports for a notification shade or an app-switch animation. Only the former suspends
     * the process, and only the former invalidates a socket.
     */
    private wentToBackground = false;
    private appStateSubscription: ReturnType<typeof AppState.addEventListener> | null = null;
    private networkStateSubscription: ReturnType<typeof Network.addNetworkStateListener> | null = null;
    private nativePathSubscription: (() => void) | null = null;
    /**
     * The last native path snapshot. NWPathMonitor is the part that sees a route change even when
     * expo-network emits nothing (and while the App was suspended); `moves` is its own counter for
     * interface changes such as Wi-Fi → cellular.
     */
    private lastNativePath: { satisfied: boolean; interface: string; moves: number } | null = null;
    /** Undoes the server-socket reconnect subscription, for a superseded evaluation. */
    private reconnectedCleanup: (() => void) | null = null;
    currentVisibleSessionId: string | null = null;
    private lastDesktopSessionRefreshAt = 0;
    private lastSessionRefreshAt = 0;
    /** Timestamp of the last successful session fetch; used as delta base. */
    private lastSessionRefreshNonDeltaAt = 0;
    /** When true, the next fetchSessions must NOT overwrite lastSessionRefreshNonDeltaAt
     *  with Date.now() — the pending full refresh still needs to run on the double-invalidation cycle. */
    private _forceFullRefreshPending = false;
    private lastFullRefreshAt = 0;
    /** Per-session cooldown for single-session fetches (15s). */
    private sessionRefreshCooldowns = new Map<string, number>();
    /** Last user interaction timestamp (desktop idle detection). */
    private lastUserActivityAt = Date.now();
    /** Per-session turn-start time; used to drop lagging session-alive thinking=false. */
    private sessionTurnStartAt = new Map<string, number>();
    /**
     * The envelope time of the newest turn boundary applied per session.
     *
     * A backlog can deliver an old turn-start after the ready that closed it, and applying that
     * turn-start would put the session back into Working with no later boundary to end it.
     */
    private lastThinkingBoundaryAt = new Map<string, number>();
    /**
     * The envelope time of the newest turn-end applied per session.
     *
     * Presence is a second writer of the same fact and can be a beat behind. A `thinking=true`
     * frame whose turn started before this end is describing a turn that is already over, and
     * applying it is what leaves a finished session drawn as Working.
     */
    private lastTurnEndAt = new Map<string, number>();
    /** Last known network connectivity; null until first change event fires. */
    private lastNetworkConnected: boolean | null = null;
    /** Last known network type; used to detect interface switches (e.g. WiFi → Cellular). */
    private lastNetworkType: Network.NetworkStateType | null = null;
    /**
     * The device's own address last time we looked.
     *
     * The one fact that changes when a phone moves between two WiFi networks: `isConnected` stays
     * true and `type` stays WIFI, so the network listener below has no transition to report. Every
     * LAN address this App holds was derived against the old network, which is why a resume that
     * finds a different address has to be treated as a network move even though the OS never said
     * one happened.
     */
    private lastDeviceIp: string | null = null;
    private backgroundSendTimeout: ReturnType<typeof setTimeout> | null = null;
    private backgroundSendNotificationId: string | null = null;
    private backgroundSendStartedAt: number | null = null;
    private backgroundTaskId: string | null = null;
    private sessionsRefreshInterval: ReturnType<typeof setInterval> | null = null;
    /**
     * The server socket's liveness watchdog. A stalled cellular link does not necessarily produce
     * a network-path change; without a timer of its own the server socket could sit reconnecting
     * (or silently dead) until the five-minute session refresh happened to look.
     */
    private connectionHealthInterval: ReturnType<typeof setInterval> | null = null;
    revenueCatInitialized = false;

    // Generic locking mechanism
    private recalculationLockCount = 0;
    private lastRecalculationTime = 0;

    constructor() {
        // This evaluation owns the background work from here; any earlier instance's scheduler
        // will notice and stop itself.
        activeSyncInstance = this;
        // On web (browser + Tauri/Linux), expo-sqlite is unavailable – use IndexedDB for persistent cache
        // so desktop/Linux doesn't refetch on every launch (same behaviour as iOS SQLite cache).
        if (Platform.OS === 'web') {
            overrideSessionCacheDB(new IndexedDBSessionCacheDB());
        }

        // Every session-list fetch defers behind the interaction already under way — event-driven
        // ones (a reconnect, a push) included, not just the periodic timer. A full fetch is a
        // ~1MB response whose parse and decrypt are JS-thread work, and a reconnect tends to
        // happen exactly when a person has just come back and is tapping into a conversation:
        // without this the tap waited behind the whole cycle. What the screen shows meanwhile is
        // the cached list, which is what a session list is for.
        this.sessionsSync = new InvalidateSync(async () => {
            await new Promise<void>((resolve) => {
                InteractionManager.runAfterInteractions(() => resolve());
            });
            await this.fetchSessions();
        });
        this.settingsSync = new InvalidateSync(this.syncSettings);
        this.profileSync = new InvalidateSync(this.fetchProfile);
        this.purchasesSync = new InvalidateSync(this.syncPurchases);
        this.machinesSync = new InvalidateSync(this.fetchMachines);
        this.nativeUpdateSync = new InvalidateSync(this.fetchNativeUpdate);
        this.artifactsSync = new InvalidateSync(this.fetchArtifactsList);
        this.friendsSync = new InvalidateSync(this.fetchFriends);
        this.friendRequestsSync = new InvalidateSync(this.fetchFriendRequests);
        this.feedSync = new InvalidateSync(this.fetchFeed);

        const registerPushToken = async () => {
            if (__DEV__) {
                return;
            }
            await this.registerPushToken();
        }
        this.pushTokenSync = new InvalidateSync(registerPushToken);
        this.activityAccumulator = new ActivityUpdateAccumulator(this.flushActivityUpdates.bind(this), 2000);

        // Remove any previously registered listener (e.g. after Metro hot reload)
        // before adding a new one, so listeners don't accumulate.
        this.appStateSubscription?.remove();

        // Listen for app state changes to refresh purchases
        this.appStateSubscription = AppState.addEventListener('change', (nextAppState) => {
            this.appState = nextAppState;
            if (nextAppState === 'active') {
                const shouldFailAfterResume = this.backgroundSendStartedAt !== null
                    && this.hasPendingOutboxMessages()
                    && (Date.now() - this.backgroundSendStartedAt) >= Sync.BACKGROUND_SEND_TIMEOUT_MS;
                void this.cancelBackgroundSendTimeoutNotification();
                this.clearBackgroundSendWatchdog();
                if (shouldFailAfterResume) {
                    void this.notifyMessageSendFailed();
                    this.failPendingOutboxMessages('Message failed to send in background after 30s. Please retry.');
                }
                log.log('📱 App became active');
                // Ask where this device is now. A trip through `background` is the usual place a
                // network change hides: the listener was suspended, and a move between two WiFi
                // networks never produced a transition for it to report anyway.
                void this.detectNetworkMove();
                // In-flight fetches cannot be trusted across a real suspension, and the timers that
                // would have retried them are about to restart against locks they still hold.
                const suspendedFor = this.backgroundedAt === null ? 0 : Date.now() - this.backgroundedAt;
                const resumedFromBackground = this.wentToBackground;
                recordNetworkEvent('app-state', `active${resumedFromBackground ? ` after ${Math.round(suspendedFor / 1000)}s background` : ' (not background)'}`);
                this.backgroundedAt = null;
                this.wentToBackground = false;
                // A real trip through `background` suspends JS even when it is short, and it takes
                // the machine sockets with it. They read as open here — iOS kills the socket, not
                // the variable — so each one has to prove itself before anything is written on it.
                // The server socket is handled below; the daemon's LAN/relay sockets were not
                // handled at all, which is the minute-wide gap in which pushes stop, sends go into
                // a dead socket and the delivery timers have nothing to wait for.
                const transportRecentlyReset = Date.now() - this.lastTransportResetAt < Sync.NETWORK_RESET_DEDUPE_MS;
                if (resumedFromBackground) {
                    // Even a short suspension can tear down the relay socket without a close event.
                    // A real suspension is not trusted to a probe: queued pongs from before it can
                    // arrive after it, and the socket's task may be gone with no close delivered.
                    // Rebuilding the one hub connection is cheap and is what clears a blue badge
                    // that would otherwise stay until a heartbeat timeout (or forever). A native
                    // path event on the same wake may already have rebuilt it; do not reset twice.
                    const forceHub = suspendedFor >= Sync.BACKGROUND_RECOVERY_MIN_MS && !transportRecentlyReset;
                    if (forceHub) {
                        this.relayHub?.probeAfterResume({ force: true });
                        this.lastTransportResetAt = Date.now();
                    } else {
                        this.relayHub?.probeAfterResume();
                    }
                    // A resumed screen may still be showing the snapshot painted before suspension.
                    // Ask for the latest Agent API page now instead of waiting for a live event.
                    this.agentApi.refreshActive();
                }
                if (resumedFromBackground && suspendedFor >= Sync.BACKGROUND_RECOVERY_MIN_MS) {
                    this.recoverFetchesAfterSuspend();
                    // A real suspension invalidates the TCP sockets; reopening beats probing a
                    // socket that may still accept writes locally, and it avoids charging a
                    // healthy LAN address with a failed resume probe. If a native path change on
                    // this same wake already rebuilt them, leave that fresh attempt alone.
                    if (!transportRecentlyReset) {
                        this.connections.reconnectAllNow('app returned after suspension');
                        this.lastTransportResetAt = Date.now();
                    }
                    // SSE streams can read as open after a suspension while carrying nothing; drop
                    // and reconnect with the saved cursor, with the legacy socket covering the gap.
                    this.agentWire.reconnectNow();
                    this.agentApi.reconnectNow();
                    // Probe only covers sockets that still have a live entry. iOS can close a LAN
                    // socket during suspension without the App seeing the close, and a connection
                    // the manager no longer holds is never probed — the icon then sits "connecting"
                    // while sightings keep arriving. Reconciling re-establishes whatever the store
                    // says the App should be holding, and is idempotent for the rest.
                    this.reconcileDaemonSockets();
                    // A message waiting for a delivery verdict was waiting for a pong that died
                    // with the suspension. Requeue it now instead of at its own timeout, so the
                    // send ladder can use whatever channel the probe actually finds.
                    this.recoverPendingOutbox();
                }
                // A long suspension is long enough for a machine to have moved, and this device to
                // have moved with it. Nothing that failed before it is worth believing now.
                if (suspendedFor >= Sync.SUSPENDED_TRUST_MS) {
                    storage.getState().rearmCandidateHealth();
                }
                // Probe the socket first — a live connection responds in < 200ms.
                // If probe fails (1.5s timeout) a fresh connect is triggered.
                // Only invalidate syncs after the probe settles so data fetches
                // don't race against a dead socket.
                void apiSocket.resumeReconnection().then(() => {
                    this.#invalidateAllSyncs();
                    // Refresh the currently visible session's messages immediately.
                    // After background/foreground the session screen is still mounted
                    // so onSessionVisible doesn't fire — the scheduler's visible session is the
                    // thing to wake, not the screen lifecycle (which would re-announce the focus).
                    this.readScheduler.markStale();
                });
            } else if (nextAppState === 'background') {
                log.log(`📱 App state changed to: ${nextAppState}`);
                recordNetworkEvent('app-state', 'background');
                this.wentToBackground = true;
                // A coalesced cache write may be waiting on a timer that suspension will not run.
                // This is the last reliable moment before the App can be killed, so write now.
                this.backgroundedAt = Date.now();
                this.flushPendingCacheSaves();
                // Stop reconnection timers while suspended to avoid waking the
                // JS thread unnecessarily. A live connected socket is preserved so a short trip
                // to the background can resume on it — but `osSuspend` also arms a delayed reset,
                // because past the server's heartbeat timeout this socket is certainly closed
                // while `connected` still reads true.
                apiSocket.pauseReconnection({ osSuspend: true });
                this.maybeStartBackgroundSendWatchdog();
            } else {
                log.log(`📱 App state changed to: ${nextAppState}`);
                // `inactive` is an overlay (Control Center, an app-switch animation, and on macOS
                // simply another window taking focus). It can come back in a second and is not a
                // suspension: leave sockets and their reset timers alone. Treating it as one armed
                // a 45s reset and forced a reconnect on the next activation, which on desktop and
                // mobile alike looked like a dead connection that recovered.
            }
        });

        // Native NWPathMonitor changes. expo-network reports connectivity/type, but it is not
        // delivered while the App is suspended and a route move can happen without its type
        // changing. The native monitor sees interface/route moves directly, including cellular
        // (`pdp_ip0`), which also has no usable address from expo-network on iOS.
        this.nativePathSubscription?.();
        this.nativePathSubscription = null;
        this.lastNativePath = null;
        if (Platform.OS !== 'web') {
            const initialPath = getIosNativePathState();
            if (initialPath) {
                this.lastNativePath = {
                    satisfied: initialPath.satisfied,
                    interface: initialPath.interface,
                    moves: initialPath.moves,
                };
            }
            this.nativePathSubscription = subscribeIosNativePathChanges((path) => {
                this.onNativePathChanged(path);
            });
        }

        // Network reachability monitoring (iOS/Android only; expo-network behaves
        // differently on web and the socket handles reconnection there anyway).
        this.networkStateSubscription?.remove();
        if (Platform.OS !== 'web') {
            if (Platform.OS === 'ios' || Platform.OS === 'macos') {
                const initialPath = getIosNativePathState();
                if (initialPath) {
                    storage.getState().setLanNetworkAvailable(isLocalNetworkAvailable({
                        isConnected: initialPath.satisfied,
                        type: this.lastNetworkType,
                        nativeInterface: initialPath.interface,
                    }));
                }
            }
            void Network.getNetworkStateAsync()
                .then((state) => this.applyNetworkState(state, true))
                .catch(() => { /* the listener below still reports changes */ });
            this.networkStateSubscription = Network.addNetworkStateListener((state) => {
                this.applyNetworkState(state);
            });
        }

        // On web/Tauri, AppState never fires — bridge window visibility and OS
        // focus events to the same pause/resume logic used on iOS.
        if (Platform.OS === 'web') {
            this.#setupDesktopLifecycle();
        }

        // Periodic session list refresh so long-running foreground sessions
        // pick up new sessions from other devices without needing a restart.
        // Cooldown in fetchSessions prevents this from running back-to-back
        // with event-driven invalidations.
        // Skips refresh when the user has been idle for > 10 minutes (desktop).
        /**
         * The last time the machines reached through the server were asked what they run.
         *
         * The daemon's own channels notify: a connection coming live is the moment the App is
         * talking to that machine anyway, and that is when it asks. The server channel has no such
         * moment — it cannot tell the App that a machine was rebuilt and restarted, because to the
         * server a machine that changed looks exactly like one that has been sitting still. So on
         * the server channel the question is asked on a timer instead, and the timer is long: a
         * build changes when a person changes it, not on any schedule worth polling for.
         */
        let lastMachineVersionSweep = Date.now();

        // The foreground sockets get their own liveness watchdog instead of riding the five-minute
        // session refresh: a weak cellular link can silently stall without any network-path change,
        // and waiting up to five minutes before probing or retrying left the channel stuck. The
        // relay hub is the primary transport, so it gets the same foreground reset a background
        // wake performs; the server socket (the backup channel) and the per-session Agent SSE
        // streams are maintained alongside it. Agent streams are independent fetch connections
        // (not multiplexed on the hub yet), so hub health alone cannot recover them.
        this.connectionHealthInterval = setInterval(() => {
            this.relayHub?.maintainConnection();
            apiSocket.maintainConnection();
            this.agentApi.maintainConnection();
            this.agentWire.maintainConnection();
        }, Sync.CONNECTION_HEALTH_INTERVAL_MS);

        this.sessionsRefreshInterval = setInterval(() => {
            // The refresh waits for the UI to be idle. It is never urgent, and running it while a
            // screen is being opened was measured on a device as an extra 200-260ms before the
            // session's first render — the navigation was queued behind a list fetch.
            InteractionManager.runAfterInteractions(() => {
                // Only while the server channel is carrying the App at all — that is the channel
                // with nothing to notify with. A machine on a live LAN or relay socket has already
                // been asked, by that socket coming live, and asking it again on a timer would be
                // the poll this is trying not to be.
                if (Date.now() - lastMachineVersionSweep > Sync.MACHINE_VERSION_SWEEP_MS
                    && storage.getState().socketStatus === 'connected') {
                    lastMachineVersionSweep = Date.now();
                    void this.refreshDaemonVersions(this.machinesWithoutLiveSocket());
                }

                // The idle gate is a desktop rule. Nothing on iOS or Android feeds
                // `lastUserActivityAt` — only `#setupDesktopLifecycle` listens for input — so ten
                // minutes after launch this test was true for good and every periodic session
                // refresh stopped: the delta fetch, the daemon roster read and the full refresh.
                // A stale list then had no path back short of a cold start, which is exactly what
                // a kill looked like it was fixing. A phone on a desk with the app open is not a
                // desktop parked on another Space; keep the net running there.
                if (Platform.OS === 'web') {
                    const idleMs = Date.now() - this.lastUserActivityAt;
                    if (idleMs > 600_000) {
                        log.log(`🕐 Skipping periodic session refresh — idle for ${Math.round(idleMs / 1000)}s`);
                        return;
                    }
                }
                // Every FULL_REFRESH_INTERVAL, do a full fetch to purge stale sessions
                // that were deleted/archived on the server and won't appear in deltas.
                if (Date.now() - this.lastFullRefreshAt >= Sync.FULL_REFRESH_INTERVAL_MS) {
                    this.#refreshSessionsFull();
                    return; // refreshSessionsFull already invalidates
                }
                this.sessionsSync.invalidate();
            });
        }, Sync.SESSION_REFRESH_INTERVAL_MS);
    }

    /** Invalidate all data syncs (called on app resume / window becoming visible). */
    #invalidateAllSyncs() {
        // The list and the presence behind it first: they are what the screens being resumed draw.
        // Everything else updates state that is already on screen, and must not take the JS thread
        // at the same instant a session hydrates — measured on a device, a hydration that took
        // 50ms on a quiet thread took six seconds beside feed/artifacts/friends/machines landing
        // together. Spacing them out costs a second of freshness nobody is waiting on.
        this.sessionsSync.invalidate();
        this.machinesSync.invalidate();
        this.#invalidateBackgroundSyncs();
    }

    /** Syncs whose answers update a screen that is already rendered, spaced out behind an open. */
    #invalidateBackgroundSyncs(delayMs: number = 800) {
        const background = [
            this.profileSync,
            this.purchasesSync,
            this.pushTokenSync,
            this.nativeUpdateSync,
            this.artifactsSync,
            this.friendsSync,
            this.friendRequestsSync,
            this.feedSync,
        ];
        background.forEach((sync, index) => {
            // After the current interaction (a tap, a navigation animation), not in the middle of
            // it: these are updates to a screen that is already drawn.
            InteractionManager.runAfterInteractions(() => {
                setTimeout(() => sync.invalidate(), delayMs + index * 250);
            });
        });
    }

    /**
     * Full (non-delta) session list refresh to clean up stale cached state.
     * Delta fetches never remove sessions that were deleted or archived on another
     * device — a periodic full fetch is needed to purge them from local cache.
     */
    #refreshSessionsFull(force = false) {
        const now = Date.now();
        if (!force && now - this.lastFullRefreshAt < Sync.FULL_REFRESH_INTERVAL_MS) {
            return;
        }
        this.lastFullRefreshAt = now;
        log.log('🔄 Full sessions refresh — resetting delta base for cache cleanup');
        this.lastSessionRefreshNonDeltaAt = 0;
        this._forceFullRefreshPending = true; // prevent fetchSessions from overwriting with Date.now()
        if (force) {
            this.lastSessionRefreshAt = 0; // bypass fetch cooldown for user-triggered refresh
        }
        this.sessionsSync.invalidate();
    }

    #refreshSessionsAfterDesktopProbe() {
        const now = Date.now();
        if (now - this.lastDesktopSessionRefreshAt < Sync.DESKTOP_SESSION_REFRESH_COOLDOWN_MS) {
            log.log('🖥️ Desktop sessions refresh skipped — cooldown active');
            return;
        }

        this.lastDesktopSessionRefreshAt = now;
        log.log('🖥️ Desktop sessions refresh — invalidating sessions sync after confirmed connection');
        this.#refreshSessionsFull();
    }

    #refreshVisibleSessionAfterDesktopProbe() {
        const sessionId = this.currentVisibleSessionId;
        if (!sessionId) {
            return;
        }

        const now = Date.now();
        if (now - this.lastDesktopSessionRefreshAt < Sync.DESKTOP_SESSION_REFRESH_COOLDOWN_MS) {
            log.log('🖥️ Desktop visible session refresh skipped — cooldown active');
            return;
        }

        this.lastDesktopSessionRefreshAt = now;
        log.log(`🖥️ Desktop visible session refresh — invalidating messages for ${sessionId} after confirmed connection`);
        this.onSessionVisible(sessionId);
    }

    /**
     * Desktop (Tauri / browser) lifecycle management.
     *
     * visibilitychange is the suspension signal:
     *   hidden  → pauseReconnection  (window minimised or tab hidden)
     *   visible → resumeReconnection + full sync invalidation
     *
     * Window focus/blur is not suspension. A window can sit behind the terminal and still be
     * on screen and on the network, and pausing there made the server look down: the server
     * channel disappeared, sessions fell to the relay, and a machine whose daemon had no local
     * log for the session could never serve it — messages stayed at the cache. iOS, which has
     * no desktop blur, kept reading them from the server. So only `hidden` pauses; focus is a
     * reason to probe and refresh, never to tear the socket down.
     */
    async #setupDesktopLifecycle() {
        const recoverDesktopPendingWork = () => {
            log.log('🖥️ Desktop focused — recovering pending sends');
            this.recoverPendingOutbox();
        };

        document.addEventListener('visibilitychange', () => {
            if (document.hidden) {
                log.log('🖥️ Window hidden — pausing reconnection');
                apiSocket.pauseReconnection();
            } else {
                log.log('🖥️ Window visible — resuming and invalidating syncs');
                void apiSocket.resumeReconnection().then(() => {
                    this.#invalidateAllSyncs();
                    // Refresh the currently visible session's messages immediately.
                    // After sleep/wake the session screen is still mounted so
                    // onSessionVisible doesn't fire — the scheduler's visible session is the
                    // thing to wake, not the screen lifecycle (which would re-announce the focus).
                    this.readScheduler.markStale();
                });
                recoverDesktopPendingWork();
                // Full refresh after desktop wake to clean up stale cache.
                const FULL_REFRESH_DESKTOP_WAKE_DELAY_MS = 3_000;
                setTimeout(() => this.#refreshSessionsFull(), FULL_REFRESH_DESKTOP_WAKE_DELAY_MS);
            }
        });

        window.addEventListener('focus', () => {
            if (!isRunningInTauri()) {
                log.log('🖥️ Window focused — probing connection and recovering pending sends');
                void apiSocket.resumeReconnection();
                recoverDesktopPendingWork();
            }
        });
        // Deliberately no blur listener: losing focus is not losing the network. The socket's
        // ping/pong and `visibilitychange` are the facts that decide whether it is paused.

        // Track user activity for idle detection on desktop.
        // Skips periodic session refreshes when the user hasn't interacted
        // with the app for a while (e.g. app running in background on another
        // virtual desktop / space).
        const markActivity = () => { this.lastUserActivityAt = Date.now(); };
        document.addEventListener('mousemove', markActivity, { passive: true });
        document.addEventListener('keydown', markActivity, { passive: true });
        document.addEventListener('scroll', markActivity, { passive: true });
        document.addEventListener('touchstart', markActivity, { passive: true });

        // Match native `expo-network` behaviour: desktop has no reachability API, but the browser
        // exposes online/offline. Without this, a broken connect can sit in `error` until the next
        // visibility/focus event while socket.io backoff waits.
        let onlineDebounce: ReturnType<typeof setTimeout> | null = null;
        window.addEventListener('online', () => {
            if (onlineDebounce !== null) {
                clearTimeout(onlineDebounce);
            }
            onlineDebounce = setTimeout(() => {
                onlineDebounce = null;
                log.log('🌐 Window: network online — reinit sodium + resume socket');
                reinitSodium();
                apiSocket.resumeReconnection();
            }, 300);
        });
        window.addEventListener('offline', () => {
            if (onlineDebounce !== null) {
                clearTimeout(onlineDebounce);
                onlineDebounce = null;
            }
            log.log('🌐 Window: network offline — pausing socket');
            apiSocket.pauseReconnection();
        });

        if (isRunningInTauri()) {
            const { getCurrentWindow } = await import('@tauri-apps/api/window');
            const { TauriEvent } = await import('@tauri-apps/api/event');
            const appWindow = getCurrentWindow();
            appWindow.listen(TauriEvent.WINDOW_FOCUS, () => {
                if (!document.hidden) {
                    log.log('🖥️ Window focused (Tauri) — probing connection');
                    void apiSocket.resumeReconnection().then((connected) => {
                        if (connected) {
                            this.#refreshSessionsAfterDesktopProbe();
                            this.#refreshVisibleSessionAfterDesktopProbe();
                        }
                    });
                    recoverDesktopPendingWork();
                }
            });
            // No WINDOW_BLUR pause: a window behind another app is still on the network.
        }
    }

    /**
     * The account's ed25519 public key, for configuring a terminal that was paired before the App
     * started sending it. Public material only; logged in dev so it can be copied into
     * `HAPPY_ACCOUNT_SIGNING_PUBLIC_KEY` on the daemon.
     */
    private logAccountSigningKey(): void {
        if (!__DEV__ || !this.credentials?.secret) {
            return;
        }
        try {
            const keypair = sodium.crypto_sign_seed_keypair(decodeBase64(this.credentials.secret, 'base64url'));
            log.log(`🔑 account signing public key: ${encodeBase64(keypair.publicKey)}`);
        } catch { /* a malformed secret is reported by the auth flow */ }
    }

    async create(credentials: AuthCredentials, encryption: Encryption) {
        this.credentials = credentials;
        this.encryption = encryption;
        this.anonID = encryption.anonID;
        this.serverID = parseToken(credentials.token);
        this.logAccountSigningKey();
        await this.#init();

        // Await settings sync to have fresh settings
        await this.settingsSync.awaitQueue();

        // Await profile sync to have fresh profile
        await this.profileSync.awaitQueue();

        // Await purchases sync to have fresh purchases
        await this.purchasesSync.awaitQueue();
    }

    async restore(credentials: AuthCredentials, encryption: Encryption) {
        // NOTE: No awaiting anything here, we're restoring from a disk (ie app restarted)
        // Purchases sync is invalidated in #init() and will complete asynchronously
        this.credentials = credentials;
        this.encryption = encryption;
        this.anonID = encryption.anonID;
        this.serverID = parseToken(credentials.token);
        this.logAccountSigningKey();
        await this.#init();
    }

    /**
     * The machine key for a machine whose record has been decrypted, or null if it has not been
     * fetched yet. It is the 32-byte secret wrapped in the machine's `dataEncryptionKey`; the
     * App needs it both to decrypt `daemonState` and to answer the LAN API's challenge.
     */
    getMachineKey(machineId: string): Uint8Array | null {
        return this.machineDataKeys.get(machineId) ?? null;
    }

    async #init() {
        // Preload session cache DB (expo-sqlite) in background so opening a session doesn't block on first use.
        // Must not await here or init never completes and UI stays black (setInitState never runs).
        void preloadSessionCacheDB();
        void preloadSessionsListCache();
        for (const machineId of loadRelayDirectoryMachineIds()) {
            this.relayDirectoryKnownIds.add(machineId);
        }

        // Subscribe to updates
        this.subscribeToUpdates();

        // Machine keys from the last run, so the LAN can authenticate before the machines request
        // returns. A key that no longer unwraps (another account, rotated) is simply skipped.
        for (const [machineId, wrapped] of Object.entries(loadWrappedMachineKeys())) {
            const key = await this.encryption.decryptEncryptionKey(wrapped);
            if (key && !this.machineDataKeys.has(machineId)) {
                this.machineDataKeys.set(machineId, key);
            }
        }
        const storedVaultRecipients = loadProfileVaultRecipients();
        for (const [machineId, recipient] of Object.entries(storedVaultRecipients.recipients)) {
            this.profileVaultRecipients.set(machineId, recipient);
        }
        this.profileVaultRemovalPending = storedVaultRecipients.removalPending;
        void this.deriveRelayRoutes();
        if (this.profileVaultRemovalPending) {
            this.scheduleProfileVaultPublish();
        }

        // A machine on this network gets its live channel as soon as it is seen. Waiting for a
        // session to ask for the LAN was circular: the declaration that makes a session prefer it
        // arrives over the very socket this would open, and until then only the slow server list
        // could say so.
        if (!this.daemonSocketWatch) {
            this.daemonSocketWatch = storage.subscribe((state, previous) => {
                if (
                    state.lanSightings !== previous.lanSightings ||
                    state.lanNetworkAvailable !== previous.lanNetworkAvailable ||
                    // A published address is where a socket can be opened for a machine no browse
                    // ever finds, so it is as much a reason to reconcile as a sighting is — and
                    // without it here, a machine that publishes its address gets no socket at all.
                    state.lanEndpoints !== previous.lanEndpoints ||
                    // A machine the server reports active again is worth asking on its published
                    // LAN address; an inactive one stays skipped until it is seen or required.
                    state.machines !== previous.machines ||
                    // Health is what ranks one address over another for a socket. A machine whose
                    // address moved is reachable at the new one while the socket keeps retrying
                    // the old one — until the failure is recorded and this asks again.
                    state.candidateHealth !== previous.candidateHealth ||
                    state.socketStatus !== previous.socketStatus ||
                    state.channelOverride !== previous.channelOverride ||
                    // The relay's per-machine streams are wanted from the hub's directory: a machine
                    // the relay has just started carrying needs a stream, and one the hub has lost
                    // needs it dropped. Neither was watched here, so a stream's life depended on some
                    // unrelated event happening to reconcile next.
                    state.relayHubConnected !== previous.relayHubConnected ||
                    state.relayDirectory !== previous.relayDirectory ||
                    // The per-session AgentWire stream follows the visible conversation and the
                    // machine roster that says whether it is a happy-agent session.
                    state.visibleSessionId !== previous.visibleSessionId ||
                    state.daemonSessionList !== previous.daemonSessionList
                ) {
                    this.reconcileDaemonSockets();
                    // The Agent API and AgentWire targets follow the same address health and
                    // relay wiring, and reconcile is a no-op when a session's ordered endpoints
                    // did not move. Without this, a relay route that recovered after a reconnect
                    // stayed dropped until some unrelated event happened to reconcile next.
                    this.reconcileAgentWireStreams();
                }
                if (state.relayEndpoints !== previous.relayEndpoints) {
                    // A machine publishing the relay it dialled is how the App learns an isolated
                    // relay's origin; the hub must follow it rather than stay on the built-in
                    // default it connected to while no machine had said anything.
                    this.ensureRelayHub();
                    void this.refreshRelayRoutes();
                    // A newly learned relay address is a candidate the Agent API can be reached at.
                    this.reconcileAgentWireStreams();
                }
                if (state.localSettings.channelPriority !== previous.localSettings.channelPriority) {
                    // The relay being switched on or off is the hub's lifetime, not just a filter.
                    this.ensureRelayHub();
                    // A new order changes where every session reads from, so re-resolve them now
                    // instead of at each one's next scheduled fetch.
                    const serverWas = channelEnabled(previous.localSettings.channelPriority, 'server');
                    const serverNow = channelEnabled(state.localSettings.channelPriority, 'server');
                    if (serverWas !== serverNow) {
                        // Switching the server off has to drop the connection, not just stop
                        // choosing it: until the socket is gone the App is still talking to
                        // happy-server, which is the thing the setting is there to stop.
                        apiSocket.setServerEnabled(serverNow);
                    }
                    this.reconcileDaemonSockets();
                    // A new channel order reorders the Agent API endpoints too.
                    this.reconcileAgentWireStreams();
                    // A new channel order changes where the open conversation is read from; the
                    // hidden ones read on open. Invalidating every message sync here made one
                    // setting change into a read of every session at once.
                    this.readScheduler.markStale();
                }
            });
            this.reconcileDaemonSockets();
        }
        if (!this.agentWireSessionWatch) {
            let visibleFacts = '';
            this.agentWireSessionWatch = sessionLive.subscribeAll(() => {
                const ids = new Set<string>();
                if (this.currentVisibleSessionId) {
                    ids.add(this.currentVisibleSessionId);
                }
                for (const retained of this.agentWireRetainedSessions) {
                    ids.add(retained);
                }
                const next = [...ids].sort().map((sessionId) => {
                    const session = getSession(sessionId);
                    return session
                        ? `${session.id}\u0000${session.serverSessionId ?? ''}\u0000${session.sessionUid ?? ''}\u0000${session.daemonTag ?? ''}\u0000${session.metadata?.flavor ?? ''}\u0000${session.metadata?.machineId ?? ''}\u0000${session.agentState?.lanSocket === true ? '1' : '0'}`
                        : `${sessionId}\u0000missing`;
                }).join('|');
                if (next === visibleFacts) {
                    return;
                }
                visibleFacts = next;
                this.reconcileAgentWireStreams();
            });
        }

        // Sync initial PostHog opt-out state with stored settings
        if (tracking) {
            const currentSettings = storage.getState().settings;
            if (currentSettings.analyticsOptOut) {
                tracking.optOut();
            } else {
                tracking.optIn();
            }
        }

        // Load cached session list before network fetch so UI shows instantly.
        // Split into two phases:
        //   1. Apply cached sessions (already decrypted JSON) + mark ready
        //   2. Restore encryption keys in background (needed for NEW WS messages)
        // This avoids showing an empty-state placeholder while libsodium decrypts.
        let cachedEncryptionKeys: Record<string, string> | undefined;
        try {
            const cached = await loadSessionsListCache();
            if (cached && cached.sessions.length > 0) {
                log.log(`📦 sessionsListCache: applying ${cached.sessions.length} cached sessions (cachedAt=${cached.cachedAt})`);
                this.applySessions(cached.sessions);
                if (!this.lastSessionRefreshNonDeltaAt) {
                    this.lastSessionRefreshNonDeltaAt = cached.cachedAt;
                }
                cachedEncryptionKeys = cached.encryptionKeys;
            }
        } catch (e) {
            log.log(`📦 sessionsListCache: error applying cached list: ${e}`);
        }
        // Show cached data NOW — do NOT wait for encryption key decryption.
        // The sessions in the cache are already decrypted (metadata, agentState),
        // so the UI can render immediately. Encryption key restoration runs in
        // the background below and handles future WebSocket-delivered messages.
        storage.getState().applyReady();

        // Phase 2: Restore encryption keys in background.
        // Cached sessions are already visible (applyReady was called above).
        // The encryption keys are needed for NEW WebSocket messages; if a message
        // arrives before restoration completes, handleUpdate calls
        // fetchSessions(true) to recover — a brief recovery on first launch is
        // preferable to a visible delay every cold start.
        if (cachedEncryptionKeys && Object.keys(cachedEncryptionKeys).length > 0) {
            this.sessionKeyRestore = (async () => {
                const keyMap = new Map<string, Uint8Array | null>();
                for (const [sid, encKey] of Object.entries(cachedEncryptionKeys!)) {
                    try {
                        const decrypted = await this.encryption.decryptEncryptionKey(encKey);
                        if (decrypted) {
                            keyMap.set(sid, decrypted);
                            this.sessionEncryptionKeySources.set(sid, encKey);
                        }
                    } catch { /* skip corrupt keys */ }
                }
                if (keyMap.size > 0) {
                    await this.encryption.initializeSessions(keyMap);
                    log.log(`📦 sessionsListCache: restored ${keyMap.size} encryption keys from cache (background)`);
                    this.retryMessagesAwaitingEncryption();
                }
            })().catch((error) => {
                log.log(`📦 sessionsListCache: key restore failed: ${String(error)}`);
            });
            void this.sessionKeyRestore;
        }

        // Invalidate sync
        log.log('🔄 #init: Invalidating syncs');
        // The same split as a resume: the list, its machines and its settings now; the rest as
        // state updates after the first screen and the first session open have had the thread.
        this.#invalidateAllSyncs();
        this.settingsSync.invalidate();
        log.log('🔄 #init: Essential syncs invalidated, the rest staggered');

        // Wait for both sessions and machines to load, then mark as ready.
        // Use a timeout so we still call applyReady() if fetch keeps failing (e.g. network/401);
        // otherwise the UI would stay in loading state forever because backoff retries indefinitely.
        const READY_TIMEOUT_MS = 20_000;
        const readyPromise = Promise.all([
            this.sessionsSync.awaitQueue(),
            this.machinesSync.awaitQueue(),
            this.settingsSync.awaitQueue(),
        ]);
        let readyTimer: ReturnType<typeof setTimeout> | null = null;
        const timeoutPromise = new Promise<void>((resolve) => {
            readyTimer = setTimeout(() => {
                log.log('🔄 #init: ready timeout reached, applying ready anyway so UI can show');
                resolve();
            }, READY_TIMEOUT_MS);
        });
        const finishReady = () => {
            if (readyTimer !== null) {
                clearTimeout(readyTimer);
                readyTimer = null;
            }
            storage.getState().applyReady();
        };
        Promise.race([readyPromise, timeoutPromise]).then(finishReady).catch((error) => {
            log.log(`🔄 #init: initial sync error, applying ready so UI can show: ${String(error)}`);
            finishReady();
        });

        // Schedule a full refresh after startup settles to clean up stale cache entries.
        // It is a background cleanup, not something first paint waits for: the full list is
        // multi-megabyte and needs decrypting, so running it ten seconds after launch put a large
        // download and a JS-thread batch in the middle of the first session open. A minute gives
        // the initial list and the conversation the user opens time to settle first.
        const FULL_REFRESH_STARTUP_DELAY_MS = 60_000;
        setTimeout(() => {
            log.log('🔄 #init: scheduling full session refresh after startup settle');
            this.#refreshSessionsFull();
        }, FULL_REFRESH_STARTUP_DELAY_MS);
    }


    onSessionVisible = (sessionId: string) => {
        if (activeSyncInstance !== this) {
            return;
        }
        this.currentVisibleSessionId = sessionId;
        storage.getState().setVisibleSession(sessionId);
        storage.getState().markSessionRead(sessionId);
        // AgentWire follows the conversation on screen; opening it is the moment the per-session
        // stream becomes wanted (and any previous session's stream is dropped).
        this.reconcileAgentWireStreams();
        // A controller kept alive for a detail view (or one that survived a suspension) may still
        // hold a cached snapshot. Opening the session is also the moment to verify it against the
        // daemon rather than trusting the cache until the next event arrives.
        this.agentApi.refresh(sessionId);
        // The scheduler owns the fallback poll and the read order from here; setting the visible
        // session also wakes it once for the first read.
        this.readScheduler.setVisible(sessionId);
        // Start the cached window now, before the sync invalidation is scheduled: the tap's first
        // frame must not be a function of the network, a fetch slot or another fetch's lock.
        void this.hydrateSession(sessionId);
        this.getMessagesSync(sessionId).invalidate();

        // Only for a session whose CLI does not publish its working tree: those still have to be
        // asked over the socket, and that is the round trip this is replacing.
        if (!this.gitStatusPublished(sessionId)) {
            gitStatusSync.getSync(sessionId).invalidate();
        }

        // Rate-limited single-session refresh: when the user opens a cached
        // session, invalidate the sessions list sync so the delta fetch picks
        // up the latest metadata/agentState. Cooldown: 15s per session.
        const now = Date.now();
        const lastRefresh = this.sessionRefreshCooldowns.get(sessionId) ?? 0;
        if (now - lastRefresh >= 15_000) {
            this.sessionRefreshCooldowns.set(sessionId, now);
            this.sessionsSync.invalidate();
        }

        // If this session still has pending outbox messages, recover from stale
        // request state after the user returns to the session.
        if ((this.pendingOutbox.get(sessionId)?.length ?? 0) > 0) {
            this.recoverPendingOutbox();
        }

        // Notify voice assistant about session visibility
        const session = getSession(sessionId);
        if (session) {
            voiceHooks.onSessionFocus(sessionId, session.metadata || undefined);
        }
    }

    onSessionHidden = (sessionId: string) => {
        if (activeSyncInstance !== this) {
            return;
        }
        if (this.currentVisibleSessionId === sessionId) {
            this.currentVisibleSessionId = null;
            storage.getState().setVisibleSession(null);
            // The one fallback timer follows the screen. A hidden session refreshes when it is
            // opened again, not on a timer of its own.
            this.readScheduler.setVisible(null);
            this.reconcileAgentWireStreams();
        }
    }

    /**
     * Keep a session's AgentWire stream alive while a related read-only view is focused.
     *
     * A Happy Harness sub-agent transcript is part of the parent session's stream (the daemon
     * maps subagents into that one session), and opening it blurs the parent chat screen. Pinning
     * the parent keeps sub-agent entries arriving over AgentWire instead of dropping back to the
     * legacy machine socket; it does not make the parent the visible/read-polled session.
     */
    retainAgentWireSession(sessionId: string): void {
        if (activeSyncInstance !== this || this.agentWireRetainedSessions.has(sessionId)) {
            return;
        }
        this.agentWireRetainedSessions.add(sessionId);
        this.reconcileAgentWireStreams();
    }

    releaseAgentWireSession(sessionId: string): void {
        if (activeSyncInstance !== this || !this.agentWireRetainedSessions.delete(sessionId)) {
            return;
        }
        this.reconcileAgentWireStreams();
    }

    /**
     * Persist the current in-memory state for a session to SQLite.
     * Called after resolving lazy tool content so the full content is saved to cache.
     */
    /**
     * How long a burst of changes is allowed to coalesce before it is written.
     *
     * Long enough that a turn's worth of messages costs one write rather than one per message,
     * short enough that a force-quit shortly after reading loses little. Backgrounding flushes
     * immediately, which is the case a timer alone would lose.
     */
    private static readonly CACHE_SAVE_DEBOUNCE_MS = 1_500;

    /**
     * Schedules a cache write for a session, coalescing a burst into one.
     *
     * Persisting used to happen only after a *successful* server fetch, so a fetch that failed —
     * routine on a slow network, and the normal state of affairs during an outage — left whatever
     * had arrived meanwhile in memory alone. Killing the App then lost it, which is exactly the
     * "restart and it has to fetch everything again" jank. Tying the write to the store changing,
     * rather than to one channel's request succeeding, is what keeps the data and what keeps the
     * cache indifferent to which channel delivered it.
     */
    private scheduleCacheSave(sessionId: string): void {
        if (this.cacheSaveTimers.has(sessionId)) {
            return;
        }
        // Ten times the cost of the previous write, bounded: a write that took a second earns a
        // ten-second window (a ~10% duty cycle instead of ~60%), while a cheap session keeps the
        // original 1.5s. Backgrounding flushes pending saves immediately, so this only changes
        // how much of a live turn is spent writing, not whether it is persisted.
        const lastMs = this.cacheSaveDurations.get(sessionId) ?? 0;
        const delay = Math.min(30_000, Math.max(Sync.CACHE_SAVE_DEBOUNCE_MS, lastMs * 10));
        const timer = setTimeout(() => {
            this.cacheSaveTimers.delete(sessionId);
            const started = Date.now();
            void this.saveSessionCache(sessionId).finally(() => {
                this.cacheSaveDurations.set(sessionId, Date.now() - started);
            });
        }, delay);
        // Node/web only; keeps the timer from holding the process open in tests.
        (timer as unknown as { unref?: () => void }).unref?.();
        this.cacheSaveTimers.set(sessionId, timer);
    }

    /** Writes every pending save now, for the paths where a timer would not survive. */
    private flushPendingCacheSaves(): void {
        this.agentApi.flushPendingPersists();
        const pending = Array.from(this.cacheSaveTimers.keys());
        for (const sessionId of pending) {
            const timer = this.cacheSaveTimers.get(sessionId);
            if (timer) {
                clearTimeout(timer);
                this.cacheSaveTimers.delete(sessionId);
            }
        }
        for (const sessionId of pending) {
            void this.saveSessionCache(sessionId);
        }
    }

    saveSessionCache = async (
        sessionId: string,
        /**
         * What the caller just learned about the cache window. Omitted means "persist whatever the
         * store holds", which is right for a channel that only appends. A paged server fetch
         * knows better — `applyMessages` does not write `oldestSeq`/`hasOlderMessages`, so the
         * store can lag behind what the fetch actually established — and passes its own numbers.
         */
        watermark?: { lastSeq: number; oldestSeq: number; hasOlderMessages: boolean },
        /** Set for a daemon-channel write: where the window it just saved sits in the log. */
        window?: PersistedLanWindow,
    ): Promise<void> => {
        // This write supersedes any queued one: it is either the same state or a more precise
        // statement of it (a paged fetch knows the window better than the store does), so leaving
        // the timer armed would only write again a second later.
        const queued = this.cacheSaveTimers.get(sessionId);
        if (queued) {
            clearTimeout(queued);
            this.cacheSaveTimers.delete(sessionId);
        }

        const state = storage.getState();
        const session = getSession(sessionId);
        const sessionMsgs = getSessionMessages(sessionId);
        if (!session || !sessionMsgs) return;
        // A live socket applies entries for sessions the reader has not opened too. That creates a
        // store entry holding only those entries — an unloaded window of one message — and saving
        // it would overwrite the durable window with a near-empty one, which is how a conversation
        // reopened from cache came back as a single message. Only a window that was actually
        // loaded (hydrated, replaced, or paged) describes what the cache should keep.
        if (!sessionMsgs.isLoaded) return;
        // A loaded flag set by a failed/empty read after a background live push is not a window:
        // without a cache hydration or a channel page this store still holds only that live slice.
        if (!this.confirmedWindowSessions.has(sessionId) && sessionMsgs.messages.length > 0) return;
        const lastSeq = watermark?.lastSeq ?? this.sessionLastSeq.get(sessionId) ?? 0;
        const oldestSeq = watermark?.oldestSeq ?? sessionMsgs.oldestSeq;
        const hasOlderMessages = watermark?.hasOlderMessages ?? sessionMsgs.hasOlderMessages ?? false;
        // A session on a daemon channel is one the CLI keeps a log for, whatever the server has
        // managed to tell us about it.
        const servedByDaemon = this.preferredChannel(sessionId) !== 'server';
        // The store may hold a whole session in memory; the cache keeps the newest window and lets
        // the channel page the rest back if it is needed. `messages` is sorted newest-first.
        const cacheWindow = compactCacheMessages(sessionMsgs.messages);
        const cachedMessages = cacheWindow.length > MAX_CACHED_MESSAGES
            ? cacheWindow.slice(0, MAX_CACHED_MESSAGES)
            : cacheWindow;
        const saved = await saveMessageCache(session, cachedMessages, sessionMsgs.reducerState, lastSeq, oldestSeq, hasOlderMessages, servedByDaemon);
        // The window's anchors are written only once the messages they describe are on disk, and
        // never before. A crash between the two then leaves anchors *older* than the window they
        // belong to, which costs a re-read that dedup absorbs — the other order would leave them
        // newer, and a restart would skip everything between them and what it holds.
        if (saved && window) {
            this.lanWindows[sessionId] = window;
            saveLanWindows(this.lanWindows);
        }
    }

    /**
     * Clear the local message cache for a session and trigger a full refetch.
     * Only meaningful for Cursor sessions; safe to call on any session.
     */
    rebuildMessageCache = async (sessionId: string): Promise<void> => {
        log.log(`🔄 rebuildMessageCache: clearing cache for ${sessionId}`);

        // Clear the persisted cache
        await clearMessageCache(sessionId);

        // The window's anchors describe the cache that was just dropped, so they go with it. Kept,
        // they would claim a window the App no longer holds and skip everything between.
        delete this.lanWindows[sessionId];
        this.daemonLinks.delete(sessionId);
        saveLanWindows(this.lanWindows);

        // Reset in-memory seq so the next fetch starts from 0
        this.sessionLastSeq.delete(sessionId);
        this.serverNewestSeq.delete(sessionId);
        this.serverSessionSeq.delete(sessionId);

        // Clear the in-memory Zustand messages so the UI shows a loading state
        storage.getState().deleteSessionMessages(sessionId);
        // The hydration markers belong to the window that was just dropped.
        this.hydratedSessions.delete(sessionId);
        this.hydratingSessions.delete(sessionId);
        this.confirmedWindowSessions.delete(sessionId);

        // Trigger a fresh full fetch
        this.onSessionVisible(sessionId);
    }

    private getMessagesSync(sessionId: string): InvalidateSync {
        let sync = this.messagesSync.get(sessionId);
        if (!sync) {
            sync = new InvalidateSync(() => this.fetchMessages(sessionId));
            this.messagesSync.set(sessionId, sync);
        }
        return sync;
    }

    /**
     * The key batch that a skipped message fetch was waiting for has landed; ask again.
     * One retry per landing, not a timer loop: a session that still has no encryption is added
     * back by the fetch itself and waits for the next batch.
     */
    private retryMessagesAwaitingEncryption(): void {
        if (this.messagesAwaitingEncryption.size === 0) return;
        const ids = [...this.messagesAwaitingEncryption];
        this.messagesAwaitingEncryption.clear();
        for (const id of ids) {
            this.getMessagesSync(id).invalidate();
        }
    }

    private getSendSync(sessionId: string): InvalidateSync {
        let sync = this.sendSync.get(sessionId);
        if (!sync) {
            sync = new InvalidateSync(() => this.flushOutbox(sessionId));
            this.sendSync.set(sessionId, sync);
        }
        return sync;
    }

    private recoverPendingOutbox() {
        if (!this.hasPendingOutboxMessages()) {
            return;
        }

        for (const controller of this.sendAbortControllers.values()) {
            controller.abort();
        }
        this.sendAbortControllers.clear();

        for (const sessionId of this.pendingOutbox.keys()) {
            this.getSendSync(sessionId).invalidate();
        }
    }

    private enqueueMessages(sessionId: string, messages: NormalizedMessage[]) {
        if (messages.length === 0) {
            return;
        }

        // Track last WS delivery so fetchSessions can skip redundant HTTP fetches
        this.sessionLastWsMessageAt.set(sessionId, Date.now());

        let queue = this.sessionMessageQueue.get(sessionId);
        if (!queue) {
            queue = [];
            this.sessionMessageQueue.set(sessionId, queue);
        }
        queue.push(...messages);

        this.scheduleQueuedMessagesProcessing(sessionId);
    }

    private getSessionMessageLock(sessionId: string): AsyncLock {
        let lock = this.sessionMessageLocks.get(sessionId);
        if (!lock) {
            lock = new AsyncLock();
            this.sessionMessageLocks.set(sessionId, lock);
        }
        return lock;
    }

    private getSessionSendLock(sessionId: string): AsyncLock {
        let lock = this.sessionSendLocks.get(sessionId);
        if (!lock) {
            lock = new AsyncLock();
            this.sessionSendLocks.set(sessionId, lock);
        }
        return lock;
    }

    private scheduleQueuedMessagesProcessing(sessionId: string) {
        if (this.sessionQueueProcessing.has(sessionId)) {
            return;
        }

        this.sessionQueueProcessing.add(sessionId);
        const lock = this.getSessionMessageLock(sessionId);
        void lock.inLock(() => {
            while (true) {
                const pending = this.sessionMessageQueue.get(sessionId);
                if (!pending || pending.length === 0) {
                    break;
                }
                const batch = pending.splice(0, pending.length);
                this.applyMessages(sessionId, batch);
                // Live socket pushes arrive here rather than through a fetch; persist the window
                // now that it changed. The save guard skips unhydrated one-message entries.
                this.scheduleCacheSave(sessionId);
            }
        }).finally(() => {
            this.sessionQueueProcessing.delete(sessionId);
            const pending = this.sessionMessageQueue.get(sessionId);
            if (pending && pending.length > 0) {
                this.scheduleQueuedMessagesProcessing(sessionId);
            }
        });
    }

    /**
     * Whether any message is still *unsent*, as the outbox itself defines it.
     *
     * The queue is not the answer: an entry written over the daemon channel stays queued after the
     * session confirms it, deliberately, so a lost verdict can be repaired. Counting queue length
     * made a delivered message look pending, and the background watchdog then failed it after 30
     * seconds — the clock icon and the "will fail" notification at the same time. `sending` is the
     * only status that still owes the user a send; `acked` belongs to the server and `delivered` to
     * the session.
     */
    private hasPendingOutboxMessages() {
        return Object.values(storage.getState().outbox).some((entry) => entry.status === 'sending');
    }

    /** Drops settled entries from the resend queue; they are nobody's work any more. */
    private pruneSettledOutbox(sessionId: string): void {
        const pending = this.pendingOutbox.get(sessionId);
        if (!pending) {
            return;
        }
        const outbox = storage.getState().outbox;
        const outstanding = pending.filter((message) => outbox[message.localId]?.status === 'sending');
        pending.length = 0;
        pending.push(...outstanding);
        if (pending.length === 0) {
            this.pendingOutbox.delete(sessionId);
        }
    }

    /**
     * The last message settled: stop the suspension clock and its warning.
     *
     * Backgrounded with a message in flight, the App arms a 30-second deadline and a notification
     * saying it will fail. Both are about a send still owing an outcome; once nothing does, they
     * must go, or the warning outlives the fact it warns about.
     */
    private afterOutboxSettlement(): void {
        if (this.hasPendingOutboxMessages()) {
            return;
        }
        this.clearBackgroundSendWatchdog();
        void this.cancelBackgroundSendTimeoutNotification();
        this.backgroundSendStartedAt = null;
    }

    private async maybeStartBackgroundSendWatchdog() {
        if (Platform.OS === 'web' || this.appState === 'active') {
            return;
        }
        if (!this.hasPendingOutboxMessages() || this.backgroundSendTimeout) {
            return;
        }

        // Request iOS background execution time so the JS thread isn't
        // suspended before messages are sent. Works with personal team profiles.
        if (Platform.OS === 'ios' && this.backgroundTaskId === null) {
            try {
                const { beginBackgroundTask } = await import('./iosBackgroundTask');
                const result = await beginBackgroundTask('Send pending messages');
                if (result.success && result.taskId) {
                    this.backgroundTaskId = result.taskId;
                    log.log(`📨 Background task started (id=${result.taskId})`);
                }
            } catch (e) {
                log.log(`📨 Failed to start background task: ${e}`);
            }
        }

        log.log('📨 Pending messages detected in background. Starting 30s send watchdog.');
        this.backgroundSendStartedAt = Date.now();
        this.backgroundSendTimeout = setTimeout(() => {
            this.backgroundSendTimeout = null;
            void this.handleBackgroundSendTimeout();
        }, Sync.BACKGROUND_SEND_TIMEOUT_MS);
        void this.scheduleBackgroundSendTimeoutNotification();
    }

    private clearBackgroundSendWatchdog() {
        if (this.backgroundSendTimeout) {
            clearTimeout(this.backgroundSendTimeout);
            this.backgroundSendTimeout = null;
        }
        this.backgroundSendStartedAt = null;
        if (this.backgroundTaskId !== null) {
            void import('./iosBackgroundTask').then(m => m.endBackgroundTask(this.backgroundTaskId!));
            this.backgroundTaskId = null;
        }
    }

    private async scheduleBackgroundSendTimeoutNotification() {
        if (Platform.OS === 'web' || this.backgroundSendNotificationId) {
            return;
        }
        try {
            this.backgroundSendNotificationId = await Notifications.scheduleNotificationAsync({
                content: {
                    title: 'Message not sent',
                    body: 'A message is still sending in the background. It will fail in 30 seconds if not delivered.',
                    sound: true
                },
                trigger: {
                    type: Notifications.SchedulableTriggerInputTypes.TIME_INTERVAL,
                    seconds: Math.ceil(Sync.BACKGROUND_SEND_TIMEOUT_MS / 1000)
                }
            });
        } catch (error) {
            log.log(`Failed to schedule background send timeout notification: ${error}`);
        }
    }

    private async cancelBackgroundSendTimeoutNotification() {
        if (!this.backgroundSendNotificationId) {
            return;
        }
        try {
            await Notifications.cancelScheduledNotificationAsync(this.backgroundSendNotificationId);
        } catch (error) {
            log.log(`Failed to cancel background send timeout notification: ${error}`);
        } finally {
            this.backgroundSendNotificationId = null;
        }
    }

    private async notifyMessageSendFailed() {
        if (Platform.OS === 'web') {
            return;
        }
        try {
            await Notifications.scheduleNotificationAsync({
                content: {
                    title: 'Message failed',
                    body: 'A message failed to send while the app was in background. Open Happy and retry.',
                    sound: true
                },
                trigger: null
            });
        } catch (error) {
            log.log(`Failed to schedule message failure notification: ${error}`);
        }
    }

    private failPendingOutboxMessages(reasonText: string) {
        for (const controller of this.sendAbortControllers.values()) {
            controller.abort();
        }
        this.sendAbortControllers.clear();

        const failedLocalIds: string[] = [];
        const outbox = storage.getState().outbox;
        for (const [, pending] of this.pendingOutbox) {
            for (const msg of pending) {
                // Only what still owes a send. A message the session has confirmed may still be
                // queued for repair; failing it here would turn a receipt into a red bubble.
                if (outbox[msg.localId]?.status === 'sending') {
                    failedLocalIds.push(msg.localId);
                }
            }
        }
        this.pendingOutbox.clear();

        // Mark outbox entries as failed so UI can show retry
        if (failedLocalIds.length > 0) {
            storage.getState().failOutboxEntries(failedLocalIds, reasonText);
        }
    }

    private async handleBackgroundSendTimeout() {
        if (this.backgroundTaskId !== null) {
            const { endBackgroundTask } = await import('./iosBackgroundTask');
            await endBackgroundTask(this.backgroundTaskId);
            this.backgroundTaskId = null;
        }

        if (!this.hasPendingOutboxMessages()) {
            await this.cancelBackgroundSendTimeoutNotification();
            this.backgroundSendStartedAt = null;
            return;
        }

        await this.cancelBackgroundSendTimeoutNotification();
        await this.notifyMessageSendFailed();
        this.failPendingOutboxMessages('Message failed to send in background after 30s. Please retry.');
        this.backgroundSendStartedAt = null;
    }

    async sendMessage(sessionId: string, text: string, displayText?: string, existingLocalId?: string, files?: { name: string; size: number; mimeType: string; data: string; width?: number; height?: number }[], extraMeta?: Record<string, unknown>, sendOptions?: SendHappyHarnessOptions): Promise<boolean> {

        // Get encryption
        const encryption = this.encryption.getSessionEncryption(sessionId);
        if (!encryption) { // Should never happen
            console.error(`Session ${sessionId} not found`);
            return false;
        }

        // Get session data from storage
        const session = getSession(sessionId);
        if (!session) {
            console.error(`Session ${sessionId} not found in storage`);
            return false;
        }

        // Happy Harness writes go through its own Agent API when the daemon serves `/v0`;
        // the CLI mirrors the message into the legacy log/outbox so old clients keep seeing it.
        // Other harnesses never have a controller and stay on the original legacy send path.
        const agentApiController = session.metadata?.flavor === 'happy-agent'
            ? this.getAgentApiSession(sessionId)
            : undefined;
        const agentApiState = session.metadata?.flavor === 'happy-agent'
            ? this.getAgentApiSessionState(sessionId)
            : undefined;
        // Whether the owning daemon serves the Agent API is a durable property of the machine —
        // its advertised `agent-api` capability, persisted across restarts — never whether a
        // snapshot or a target happens to exist right now. A transient signal flipped a message
        // onto the legacy server copy the session could not read while the server was degraded,
        // which is the one path that must never happen for a daemon that serves `/v0`. A daemon
        // that does not advertise the capability (an older build) keeps the legacy path, because
        // that is the only one it has. The bootstrap-snapshot condition survives only as a
        // compatibility fallback for such daemons when an Agent API snapshot happens to exist.
        const machineId = session.metadata?.machineId;
        const useHappyHarnessApi = shouldUseHappyHarnessAgentApi({
            isHappyHarnessSession: session.metadata?.flavor === 'happy-agent',
            daemonSupportsAgentApi: machineSupportsAgentApi(
                machineId ? storage.getState().machineCapabilities[machineId]?.snapshot : undefined,
            ),
            availability: agentApiState?.availability,
            hasBootstrap: agentApiState?.bootstrap != null,
        });
        if (useHappyHarnessApi) {
            const localId = existingLocalId ?? randomUUID();
            try {
                await this.sendHappyHarnessMessage(
                    agentApiController ?? null,
                    session,
                    sessionId,
                    text,
                    displayText,
                    localId,
                    files,
                    extraMeta,
                    sendOptions,
                );
                return true;
            } catch (error) {
                log.log(`📤 Happy Harness Agent API send failed for ${sessionId.slice(-8)}: ${error instanceof Error ? error.message : String(error)}`);
                const state = this.getAgentApiSessionState(sessionId);
                const carried = state !== undefined && (
                    state.pending.some((message) => message.id === localId)
                    || state.runs.some((run) => (run.messages ?? []).some((message) => message.id === localId))
                );
                // The store keeps the failed bubble with retry; only restore the composer when
                // no message row survived to carry the failure.
                return carried;
            }
        }

        const { permissionMode, model, modelProviderId, maxMode, effort, serviceTier, sandboxIsolation } = resolveMessageModeMeta(session);
        const profileFields = this.messageProfileFields(session);

        // Reuse existing localId on retry so the same bubble is reused; generate fresh one otherwise.
        const localId = existingLocalId ?? randomUUID();

        // Track in outbox immediately (before encryption, so UI shows "sending" right away).
        // addOutboxEntry is keyed by localId, so this resets a 'failed' entry back to 'sending'.
        storage.getState().addOutboxEntry({ localId, sessionId, text, displayText, createdAt: Date.now() });

        // Track sent text → localId so we can re-attach localId when the session-envelope echo
        // arrives without one (session protocol mode: raw role:'user' messages are re-emitted as
        // session envelopes by the CLI, dropping the original localId).
        const sentPending = this.sentMessageLocalIds.get(sessionId) ?? [];
        sentPending.push({ localId, text });
        this.sentMessageLocalIds.set(sessionId, sentPending);

        // Determine sentFrom based on platform
        let sentFrom: string;
        if (Platform.OS === 'web') {
            sentFrom = 'web';
        } else if (Platform.OS === 'android') {
            sentFrom = 'android';
        } else if (Platform.OS === 'ios') {
            // Check if running on Mac (Catalyst or Designed for iPad on Mac)
            if (isRunningOnMac()) {
                sentFrom = 'mac';
            } else {
                sentFrom = 'ios';
            }
        } else {
            sentFrom = 'web'; // fallback
        }

        const fallbackModel: string | null = null;

        // Create user message content with metadata
        const hasFiles = files && files.length > 0;
        const content: RawRecord = {
            role: 'user',
            content: hasFiles ? {
                type: 'content',
                blocks: [
                    ...(text.trim() ? [{ type: 'text' as const, text }] : []),
                    ...(files ?? []).map((f) => ({
                        type: 'file' as const,
                        name: f.name,
                        size: f.size,
                        mimeType: f.mimeType,
                        data: f.data,
                        ...(f.width ? { width: f.width } : {}),
                        ...(f.height ? { height: f.height } : {}),
                    })),
                ],
            } : {
                type: 'text',
                text
            },
            meta: {
                sentFrom,
                // Do not decide the prompt's fate from the App's `thinking` flag. That flag can
                // lag the machine — the CLI may already be idle while this screen still says
                // working — and a `pending` mark the producer never resolves leaves the prompt
                // stuck outside every turn. Claude/Codex now report the real delivery
                // (queued/steered/started) from the machine; until then the prompt is drawn as a
                // normal opener, which is recoverable. Other harnesses keep the old mark.
                ...(sessionIsWorking(session)
                    && session.metadata?.flavor !== 'claude'
                    && session.metadata?.flavor !== 'codex'
                    ? { steering: true }
                    : {}),
                permissionMode,
                model,
                ...(modelProviderId ? { modelProviderId } : {}),
                fallbackModel,
                appendSystemPrompt: systemPrompt,
                ...(maxMode !== undefined ? { maxMode } : {}),
                ...(effort !== undefined ? { effort } : {}),
                ...(serviceTier !== undefined ? { serviceTier } : {}),
                ...(sandboxIsolation !== undefined ? { sandboxIsolation } : {}),
                profileId: profileFields.profileId,
                smartProfileId: profileFields.smartProfileId,
                ...(profileFields.environmentVariables ? { environmentVariables: profileFields.environmentVariables } : {}),
                ...(profileFields.profileEnvFallback ? { profileEnvFallback: true } : {}),
                ...(profileFields.proxyViaRelay !== undefined ? { proxyViaRelay: profileFields.proxyViaRelay } : {}),
                ...(displayText && { displayText }), // Add displayText if provided
                appMessageId: localId, // Carried through CLI round-trip for O(1) dedup
                ...(extraMeta ?? {}),
            }
        };

        // Optimistically insert the user message immediately so the UI responds without waiting
        // for the server round-trip. We construct the NormalizedMessage directly instead of going
        // through normalizeRawMessage because session-protocol mode (dev/preview) returns null
        // for role:'user' raw records (they're expected to arrive back as session envelopes).
        const createdAt = Date.now();
        const optimisticContent = hasFiles ? {
            type: 'content' as const,
            blocks: [
                ...(text.trim() ? [{ type: 'text' as const, text }] : []),
                ...(files ?? []).map((f) => ({
                    type: 'file' as const,
                    name: f.name,
                    size: f.size,
                    mimeType: f.mimeType,
                    data: f.data,
                    ...(f.width ? { width: f.width } : {}),
                    ...(f.height ? { height: f.height } : {}),
                })),
            ],
        } : { type: 'text' as const, text };
        const optimisticMessage: NormalizedMessage = {
            id: localId,
            localId,
            createdAt,
            role: 'user',
            content: optimisticContent,
            isSidechain: false,
            meta: content.meta as MessageMeta | undefined,
        };
        // Apply the optimistic message directly (bypass the queue/lock) so it appears in the UI
        // immediately without waiting for fetchMessages to release its lock.
        // applyMessages is a synchronous Zustand set, safe to call from any context.
        // Skip on retry (existingLocalId set): the bubble is already in the list.
        if (!existingLocalId) {
            this.applyMessages(sessionId, [optimisticMessage]);
        }

        // Serialize encryption + outbox-push per session so concurrent sendMessage calls
        // cannot reorder messages (encryption is async; whichever finishes first would otherwise
        // reach the outbox first, inverting the send order).
        try {
            await this.getSessionSendLock(sessionId).inLock(async () => {
                const encryptedRawRecord = await encryption.encryptRawRecord(content);
                let pending = this.pendingOutbox.get(sessionId);
                if (!pending) {
                    pending = [];
                    this.pendingOutbox.set(sessionId, pending);
                }
                pending.push({
                    localId,
                    content: encryptedRawRecord
                });
            });
        } catch (err) {
            console.warn(`📤 sendMessage encrypt failed for ${sessionId.slice(-8)}: ${err instanceof Error ? err.message : String(err)}`);
            storage.getState().failOutboxEntries([localId], 'Encryption failed');
            return false;
        }

        this.getSendSync(sessionId).invalidate();
        this.maybeStartBackgroundSendWatchdog();
        this.scheduleReplyReconcile(sessionId);
        return true;
    }

    /**
     * Build the official send body from the session's composer state and hand it to the Agent
     * API. The selected model tier rides `mode.modelId` so the CLI resolves it through the
     * profile exactly like a legacy message; the profile env/failure metadata rides the opaque
     * clientMetadata side channel the CLI maps back into its existing message meta.
     */
    private async sendHappyHarnessMessage(
        controller: AgentApiSessionController | null,
        session: Session,
        sessionId: string,
        text: string,
        displayText: string | undefined,
        localId: string,
        files: { name: string; size: number; mimeType: string; data: string; width?: number; height?: number }[] | undefined,
        extraMeta: Record<string, unknown> | undefined,
        sendOptions?: SendHappyHarnessOptions,
    ): Promise<void> {
        // The snapshot is a cache of the conversation, not the permission to write to it: a
        // session whose daemon serves the Agent API is sent to even before the first snapshot
        // landed. The mode falls back to the session metadata / the CLI's defaults when absent.
        const state = controller ? controller.store.getState() : this.getAgentApiSessionState(sessionId);
        const draft = state?.bootstrap?.draft?.value ?? null;
        const appliedMode = state?.bootstrap?.mode ?? null;
        const { permissionMode, model, effort, serviceTier, maxMode, sandboxIsolation } = resolveMessageModeMeta(session);
        const profileFields = this.messageProfileFields(session);
        const mode: AgentWireMode = {
            providerId: draft?.providerId ?? appliedMode?.providerId ?? 'happy',
            modelId: model ?? draft?.modelId ?? appliedMode?.modelId ?? session.metadata?.sessionModel ?? '',
            effort: effort ?? draft?.effort ?? appliedMode?.effort ?? session.metadata?.currentThoughtLevelCode ?? '',
            serviceTier: serviceTier !== undefined ? serviceTier : (draft?.serviceTier ?? appliedMode?.serviceTier ?? null),
            permissionMode: permissionModeToAgentWire(permissionMode),
        };
        // The top-level `text` already carries the prompt; rich content carries only blocks the
        // wire needs (files, images and a skill's tool_call_request) so the CLI does not store it twice.
        const content: Record<string, unknown>[] = [];
        for (const file of files ?? []) {
            if (file.mimeType.toLowerCase().startsWith('image/')) {
                content.push({
                    type: 'image',
                    mimeType: file.mimeType,
                    data: file.data,
                    ...(file.width !== undefined ? { width: file.width } : {}),
                    ...(file.height !== undefined ? { height: file.height } : {}),
                });
            } else {
                content.push({
                    type: 'file',
                    name: file.name,
                    size: file.size,
                    mimeType: file.mimeType,
                    data: file.data,
                    ...(file.width !== undefined ? { width: file.width } : {}),
                    ...(file.height !== undefined ? { height: file.height } : {}),
                });
            }
        }
        if (sendOptions?.toolRequest) {
            content.push({
                type: 'tool_call_request',
                name: sendOptions.toolRequest.name,
                ...(sendOptions.toolRequest.arguments ? { arguments: sendOptions.toolRequest.arguments } : {}),
            });
        }
        const sentFrom = Platform.OS === 'web'
            ? 'web'
            : Platform.OS === 'android'
                ? 'android'
                : Platform.OS === 'ios'
                    ? (isRunningOnMac() ? 'mac' : 'ios')
                    : 'web';
        const body: AgentApiSendBody = {
            id: localId,
            text,
            ...(content.length > 0 ? { content } : {}),
            // Mid-run sends steer; on an idle agent the CLI treats steer and queue identically.
            delivery: 'steer',
            mode,
            profile: session.profileId ?? null,
            clientMetadata: {
                sentFrom,
                ...(displayText ? { displayText } : {}),
                profileId: profileFields.profileId,
                smartProfileId: profileFields.smartProfileId,
                ...(profileFields.environmentVariables ? { environmentVariables: profileFields.environmentVariables } : {}),
                ...(profileFields.profileEnvFallback ? { profileEnvFallback: true } : {}),
                ...(profileFields.proxyViaRelay !== undefined ? { proxyViaRelay: profileFields.proxyViaRelay } : {}),
                ...(maxMode !== undefined ? { maxMode } : {}),
                ...(sandboxIsolation !== undefined ? { sandboxIsolation } : {}),
                ...(extraMeta ?? {}),
            },
        };
        // Fresh at send time: an address that failed or was demoted since the controller started
        // must not be tried first, and one that recovered must be tried again.
        const resolved = this.agentApiEndpointsFor(sessionId);
        const sendEndpoints = resolved
            ? agentApiTargetsFromEndpoints({
                sessionId: resolved.sessionId,
                agentId: resolved.agentId,
                machineId: resolved.machineId,
                machineKey: resolved.machineKey,
                endpoints: resolved.endpoints,
                onResult: this.recordAgentApiEndpointResult(resolved.machineId),
            })?.sendEndpoints
            : undefined;
        if (controller) {
            await controller.send(body, sendEndpoints ? { sendEndpoints } : undefined);
            return;
        }
        const target = this.agentApiTargetFor(sessionId);
        await this.agentApi.send(
            sessionId,
            body,
            target,
            target ? undefined : this.describeAgentApiNoTarget(sessionId),
            sendEndpoints,
        );
    }

    /**
     * Ask the server's list for this session's new seq a few times after a send.
     *
     * The reply usually arrives by push. If that push is missed, the visible read sees the old
     * `session.seq`, calls itself up-to-date, and the conversation stays one turn behind until a
     * reload. A delta list read updates the seq; the visible message read then pulls the reply.
     * The delays cover a normal turn and a slow one without polling forever.
     */
    private scheduleReplyReconcile(sessionId: string): void {
        const previous = this.replyReconcileTimers.get(sessionId);
        if (previous) {
            for (const timer of previous) clearTimeout(timer);
        }
        const timers = [5_000, 15_000, 45_000].map((delay) => setTimeout(() => {
            void (async () => {
                // `true` bypasses the list's cooldown; after the first fetch this is a delta, not
                // the 1MB full list. It must not wait behind InteractionManager either: nothing is
                // being tapped at this point, and the reply is what the reader is waiting for.
                await this.fetchSessions(true).catch((error) => {
                    log.log(`🔄 reply reconcile: session list failed for ${sessionId}: ${String(error)}`);
                });
                if (this.currentVisibleSessionId === sessionId) {
                    this.getMessagesSync(sessionId).invalidate();
                }
            })();
        }, delay));
        this.replyReconcileTimers.set(sessionId, timers);
    }

    /** The turn's answer arrived by push; the fallback probes are no longer needed. */
    private cancelReplyReconcile(sessionId: string): void {
        const timers = this.replyReconcileTimers.get(sessionId);
        if (!timers) return;
        for (const timer of timers) clearTimeout(timer);
        this.replyReconcileTimers.delete(sessionId);
    }

    applySettings = (delta: Partial<Settings>) => {
        storage.getState().applySettingsLocal(delta);

        // Save pending settings
        this.pendingSettings = { ...this.pendingSettings, ...delta };
        savePendingSettings(this.pendingSettings);

        // Sync PostHog opt-out state if it was changed
        if (tracking && 'analyticsOptOut' in delta) {
            const currentSettings = storage.getState().settings;
            if (currentSettings.analyticsOptOut) {
                tracking.optOut();
            } else {
                tracking.optIn();
            }
        }

        // Invalidate settings sync
        this.settingsSync.invalidate();
        this.scheduleProfileVaultPublish();
    }

    refreshPurchases = () => {
        this.purchasesSync.invalidate();
    }

    refreshProfile = async () => {
        await this.profileSync.invalidateAndAwait();
    }

    purchaseProduct = async (productId: string): Promise<{ success: boolean; error?: string }> => {
        try {
            // Check if RevenueCat is initialized
            if (!this.revenueCatInitialized) {
                return { success: false, error: 'RevenueCat not initialized' };
            }

            // Fetch the product
            const products = await RevenueCat.getProducts([productId]);
            if (products.length === 0) {
                return { success: false, error: `Product '${productId}' not found` };
            }

            // Purchase the product
            const product = products[0];
            const { customerInfo } = await RevenueCat.purchaseStoreProduct(product);

            // Update local purchases data
            storage.getState().applyPurchases(customerInfo);

            return { success: true };
        } catch (error: any) {
            // Check if user cancelled
            if (error.userCancelled) {
                return { success: false, error: 'Purchase cancelled' };
            }

            // Return the error message
            return { success: false, error: error.message || 'Purchase failed' };
        }
    }

    getOfferings = async (): Promise<{ success: boolean; offerings?: any; error?: string }> => {
        try {
            // Check if RevenueCat is initialized
            if (!this.revenueCatInitialized) {
                return { success: false, error: 'RevenueCat not initialized' };
            }

            // Fetch offerings
            const offerings = await RevenueCat.getOfferings();

            // Return the offerings data
            return {
                success: true,
                offerings: {
                    current: offerings.current,
                    all: offerings.all
                }
            };
        } catch (error: any) {
            return { success: false, error: error.message || 'Failed to fetch offerings' };
        }
    }

    presentPaywall = async (): Promise<{ success: boolean; purchased?: boolean; error?: string }> => {
        try {
            // Check if RevenueCat is initialized
            if (!this.revenueCatInitialized) {
                const error = 'RevenueCat not initialized';
                trackPaywallError(error);
                return { success: false, error };
            }

            // Track paywall presentation
            trackPaywallPresented();

            // Present the paywall
            const result = await RevenueCat.presentPaywall();

            // Handle the result
            switch (result) {
                case PaywallResult.PURCHASED:
                    trackPaywallPurchased();
                    // Refresh customer info after purchase
                    await this.syncPurchases();
                    return { success: true, purchased: true };
                case PaywallResult.RESTORED:
                    trackPaywallRestored();
                    // Refresh customer info after restore
                    await this.syncPurchases();
                    return { success: true, purchased: true };
                case PaywallResult.CANCELLED:
                    trackPaywallCancelled();
                    return { success: true, purchased: false };
                case PaywallResult.NOT_PRESENTED:
                    // Don't track error for NOT_PRESENTED as it's a platform limitation
                    return { success: false, error: 'Paywall not available on this platform' };
                case PaywallResult.ERROR:
                default:
                    const errorMsg = 'Failed to present paywall';
                    trackPaywallError(errorMsg);
                    return { success: false, error: errorMsg };
            }
        } catch (error: any) {
            const errorMessage = error.message || 'Failed to present paywall';
            trackPaywallError(errorMessage);
            return { success: false, error: errorMessage };
        }
    }

    async assumeUsers(userIds: string[]): Promise<void> {
        if (!this.credentials || userIds.length === 0) return;
        
        const state = storage.getState();
        // Filter out users we already have in cache (including null for 404s)
        const missingIds = userIds.filter(id => !(id in state.users));
        
        if (missingIds.length === 0) return;
        
        log.log(`👤 Fetching ${missingIds.length} missing users...`);
        
        // Fetch missing users in parallel
        const results = await Promise.all(
            missingIds.map(async (id) => {
                try {
                    const profile = await getUserProfile(this.credentials!, id);
                    return { id, profile };  // profile is null if 404
                } catch (error) {
                    console.error(`Failed to fetch user ${id}:`, error);
                    return { id, profile: null };  // Treat errors as 404
                }
            })
        );
        
        // Convert to Record<string, UserProfile | null>
        const usersMap: Record<string, UserProfile | null> = {};
        results.forEach(({ id, profile }) => {
            usersMap[id] = profile;
        });
        
        storage.getState().applyUsers(usersMap);
        log.log(`👤 Applied ${results.length} users to cache (${results.filter(r => r.profile).length} found, ${results.filter(r => !r.profile).length} not found)`);
    }

    //
    // Private
    //

    private fetchSessions = async (force = false) => {
        if (!this.credentials) {
            log.log('📥 fetchSessions: no credentials, skipping');
            return;
        }

        // Rate-limit: don't fetch more than once per cooldown period.
        // 'force' bypasses the cooldown — used by recovery paths (e.g. handleUpdate
        // when encryption keys are missing for a session whose messages are arriving
        // via WebSocket). Without this, a message arriving within the 30s cooldown
        // window would be silently dropped with no path to recovery.
        const now = Date.now();
        if (!force && now - this.lastSessionRefreshAt < Sync.SESSION_REFRESH_COOLDOWN_MS) {
            log.log(`⏱️ fetchSessions: skipped — cooldown (${now - this.lastSessionRefreshAt}ms since last)`);
            return;
        }
        this.lastSessionRefreshAt = now;

        // With the server channel switched off this App does not talk to happy-server, so the list
        // is asked of the daemons that can be reached instead. Without this the request below would
        // still go out and fail, which is the connection the setting exists to stop — the fallback
        // in the catch would reach the same place, but only after trying.
        if (!channelEnabled(this.channelPriority(), 'server')) {
            // In the background, not awaited: the list the App is showing is the cached one, and a
            // daemon list — which begins with an mDNS browse — is an update to that state, not a
            // prerequisite for rendering it. Awaiting it here made a local-first screen wait on
            // network I/O whose answer only adds rows.
            void this.fetchSessionListFromDaemons().catch((error) => {
                log.log(`📡 fetchSessions: daemon session list failed: ${String(error)}`);
            });
            return;
        }

        // The roster first, in the background: a LAN daemon answers in milliseconds and the relay
        // publishes its set every few seconds, while the server's list is a 1.1MB body measured at
        // 18-85s. Whichever answers first puts its rows on screen; the server's answer replaces
        // them with the full records when it lands. Not awaited — the fold below is the server's,
        // and a roster read must never delay it.
        const nowRoster = Date.now();
        if (!this.rosterFetchInFlight && nowRoster - this.lastRosterFetchAt >= Sync.ROSTER_FETCH_INTERVAL_MS) {
            this.lastRosterFetchAt = nowRoster;
            this.rosterFetchInFlight = true;
            void this.fetchSessionListFromDaemons()
                .catch((error) => {
                    log.log(`📡 fetchSessions: daemon roster alongside the server failed: ${String(error)}`);
                })
                .finally(() => { this.rosterFetchInFlight = false; });
        }

        // Restore the cached list's session keys before building the request when they are still
        // being unwrapped. The delta parameter is only sent while session encryption exists, and
        // the restore takes a few dozen milliseconds; starting the request just before it lands
        // turned a small `changedSince` delta into a full multi-megabyte list fetch.
        if (this.sessionKeyRestore) {
            await this.sessionKeyRestore;
        }

        // Full refresh when delta base is 0 (either first fetch or reset by #refreshSessionsFull).
        const fullRefresh = this.lastSessionRefreshNonDeltaAt === 0;

        try {
            const t0 = performance.now();
            const API_ENDPOINT = getServerUrl();
            type RawSessionRow = {
                id: string;
                tag: string;
                seq: number;
                metadata: string;
                metadataVersion: number;
                agentState: string | null;
                agentStateVersion: number;
                dataEncryptionKey: string | null;
                active: boolean;
                activeAt: number;
                thinking?: boolean;
                thinkingAt?: number;
                createdAt: number;
                updatedAt: number;
                lastMessage: ApiMessage | null;
            };
            const pageLimit = 200;
            const maxPages = 50;
            const rawSessions: RawSessionRow[] = [];
            let pages = 0;
            let networkMs = 0;
            let parseMs = 0;
            let respSizeKb = 0;
            let ciphertextKb = 0;
            let cursor: string | null = null;
            let hasNext = false;
            let usedDelta = false;
            // The server caps a page at 200 rows. Accounts larger than that used to lose the
            // tail of their list — including whichever session was not on the first page — so
            // follow its id cursor until it says there is no next page.
            do {
                const params = new URLSearchParams();
                if (this.lastSessionRefreshNonDeltaAt && this.encryption.hasAnySessionEncryption) {
                    params.set('changedSince', String(this.lastSessionRefreshNonDeltaAt));
                    usedDelta = true;
                }
                params.set('limit', String(pageLimit));
                if (cursor) {
                    params.set('cursor', cursor);
                }
                const qs = params.toString();
                const pageNumber = pages + 1;
                log.log(`📥 fetchSessions: GET ${API_ENDPOINT}/v2/sessions?${qs}`);
                const fetchStart = performance.now();
                const bodyController = new AbortController();
                // A full session list is ~1.1MB and takes 18–30s to arrive on a phone; the
                // ordinary 30s budget aborted healthy bodies, which left the pending full
                // refresh set and turned every reconnect into another huge GET. Use the same
                // platform-scaled budget as instrumentedFetch for the response body.
                const bodyDeadline = setTimeout(
                    () => bodyController.abort(),
                    30_000 * getIosNativeNetworkTimeoutMultiplier(),
                );
                try {
                    const response = await this.instrumentedFetch(`${API_ENDPOINT}/v2/sessions?${qs}`, {
                        headers: {
                            'Authorization': `Bearer ${this.credentials.token}`,
                            'Content-Type': 'application/json',
                            'Accept-Encoding': 'gzip, deflate',
                        },
                        signal: bodyController.signal,
                    });
                    networkMs += Math.round(performance.now() - fetchStart);

                    if (!response.ok) {
                        const body = await response.text();
                        log.log(`📥 fetchSessions: failed status=${response.status} body=${body.slice(0, 200)}`);
                        throw new Error(`Failed to fetch sessions: ${response.status}`);
                    }

                    const parseStart = performance.now();
                    const body = await readResponseTextCooperatively(response);
                    const rawText = body.text;
                    const data = JSON.parse(rawText) as {
                        sessions?: unknown;
                        nextCursor?: unknown;
                        hasNext?: unknown;
                    };
                    if (!Array.isArray(data.sessions)) {
                        log.log(`📥 fetchSessions: API did not return a sessions array (got ${typeof data.sessions})`);
                    }
                    const pageSessions = (Array.isArray(data.sessions) ? data.sessions : []) as RawSessionRow[];
                    const contentLength = response.headers.get('content-length');
                    respSizeKb += contentLength ? Math.round(parseInt(contentLength) / 1024) : 0;
                    ciphertextKb += Math.round(
                        pageSessions.reduce((total, session) =>
                            total
                            + (session.metadata?.length ?? 0)
                            + (session.agentState?.length ?? 0)
                            + (session.dataEncryptionKey?.length ?? 0)
                            + (session.lastMessage?.content?.c?.length ?? 0), 0) / 1024,
                    );
                    rawSessions.push(...pageSessions);
                    pages += 1;
                    parseMs += Math.round(performance.now() - parseStart);
                    cursor = typeof data.nextCursor === 'string' ? data.nextCursor : null;
                    hasNext = data.hasNext === true && cursor !== null;
                    log.log(`📥 fetchSessions: page ${pageNumber} ${pageSessions.length} sessions (hasNext=${hasNext}, ${Math.round(rawText.length / 1024)}KB)`);
                } finally {
                    clearTimeout(bodyDeadline);
                }
            } while (hasNext && cursor && pages < maxPages);
            if (hasNext) {
                log.log(`📥 fetchSessions: stopped after ${pages} pages; the server still reports more`);
            }
            const xferKb = respSizeKb || ciphertextKb;
            const sessions = rawSessions;

            // --- Cache: collect encryption keys for persistence ---
            // Merge new keys into the accumulated map so delta fetches don't overwrite
            // keys for sessions that weren't in the current response.
            for (const session of sessions) {
                if (session.dataEncryptionKey) {
                    this.sessionEncryptionKeySources.set(session.id, session.dataEncryptionKey);
                }
            }

            // The cached-list restore and this fetch both want the session keys. Letting the
            // restore finish first turns the fetch's key pass into a set of lookups instead of a
            // second unwrap of the same keys; it is bounded by the same small number of keys the
            // cached list started with.
            if (this.sessionKeyRestore) {
                await this.sessionKeyRestore;
            }
            // One hop per *chunk of work*, not one per session. A fixed hop costs a timer turn on
            // web whether or not the session had anything to decrypt, and seven fast sessions
            // spent more time yielding than decrypting. Eight milliseconds is the same starvation
            // bound the old loop was aiming at: a tap waits at most one chunk, and a large
            // account still yields between chunks instead of holding the thread.
            let lastYieldAt = performance.now();
            const cooperativeYield = async (): Promise<void> => {
                if (performance.now() - lastYieldAt < 8) return;
                lastYieldAt = performance.now();
                await yieldTask();
            };
            // Initialize all session encryptions first
            const keyDecryptStart = performance.now();
            let keyYieldMs = 0;
            const sessionKeys = new Map<string, Uint8Array | null>();
            // Retry decryption up to 3 times with backoff — libsodium WASM can be
            // unstable after Linux sleep/wake, causing transient crypto_box_open_easy failures.
            const decryptWithRetry = async (encryptedKey: string, sessionId: string, maxRetries = 3): Promise<Uint8Array | null> => {
                for (let attempt = 0; attempt < maxRetries; attempt++) {
                    const decrypted = await this.encryption.decryptEncryptionKey(encryptedKey);
                    if (decrypted) return decrypted;
                    if (attempt < maxRetries - 1) {
                        console.warn(`[encryption] Decrypt retry ${attempt + 1}/${maxRetries} for session ${sessionId}`);
                        await new Promise(r => setTimeout(r, 500 * (attempt + 1)));
                    }
                }
                return null;
            };
            for (const session of sessions) {
                // Yield by chunk, not by session. A burst of decrypts is otherwise a long
                // unbroken stay on the JS thread, and it starts exactly when the user comes back
                // to the App (a reconnect is what asked for the list). Measured on a device: 91
                // sessions = 17.5s of decrypt, during which a tap from the list starved for
                // seconds behind the batch. The time budget keeps a tap's wait bounded while not
                // paying a timer turn for a session with nothing to do.
                const keyYieldStartedAt = performance.now();
                await cooperativeYield();
                keyYieldMs += performance.now() - keyYieldStartedAt;
                // A cold start restores the cached session list's keys in the background before
                // this fetch. Unwrapping them again is pure repeated work: the key is immutable
                // for the session, and `initializeSessions` would skip the registered one anyway.
                if (this.encryption.getSessionEncryption(session.id)) {
                    continue;
                }
                if (session.dataEncryptionKey) {
                    let decrypted = await decryptWithRetry(session.dataEncryptionKey, session.id);
                    if (!decrypted) {
                        console.error(`Failed to decrypt data encryption key for session ${session.id}`);
                        continue;
                    }
                    sessionKeys.set(session.id, decrypted);
                } else {
                    sessionKeys.set(session.id, null);
                }
            }
            await this.encryption.initializeSessions(sessionKeys);
            const keyDecryptMs = Math.round(performance.now() - keyDecryptStart);
            this.retryMessagesAwaitingEncryption();

            // Decrypt sessions. The key phase has its own budget; start this one fresh so the
            // first metadata iteration is not charged for the key batch's time and forced into a
            // timer turn before it has done any work of its own.
            lastYieldAt = performance.now();
            const metadataDecryptStart = performance.now();
            let loopYieldMs = 0;
            let decryptedSessions: (Omit<Session, 'presence'> & { presence?: "online" | number })[] = [];
            for (const session of sessions) {
                // Same chunked hop as the key loop above: metadata + agentState per session is
                // the larger half of the batch (17.5s of 91), and it is paid on the JS thread.
                const yieldStartedAt = performance.now();
                await cooperativeYield();
                loopYieldMs += performance.now() - yieldStartedAt;
                // Get session encryption (should always exist after initialization)
                const sessionEncryption = this.encryption.getSessionEncryption(session.id);
                if (!sessionEncryption) {
                    console.error(`Session encryption not found for ${session.id} - this should never happen`);
                    continue;
                }

                // The cached list carries decrypted metadata, but the server sends ciphertext and
                // this cache is in memory only. Decrypt; the EncryptionCache makes a repeat of the
                // same version+ciphertext cheap within one run.
                const existingThinking = getSession(session.id);
                const metadata = await sessionEncryption.decryptMetadata(session.metadataVersion, session.metadata);
                const agentState = await sessionEncryption.decryptAgentState(session.agentStateVersion, session.agentState);

                // Put it all together
                // The deployed server has no presence field in its list response. Keep what this
                // device already knows rather than resetting every session to idle on each fetch;
                // a turn transition still arrives immediately over the activity frame.
                const existingIsLocalFirst = existingThinking?.origin === 'daemon'
                    && (existingThinking.sessionUid ?? existingThinking.metadata?.sessionUid) !== undefined;
                const processedOrigin: 'daemon' | 'server' = existingIsLocalFirst ? 'daemon' : 'server';
                const processedSession = {
                    ...session,
                    // A local-first row keeps the machine as its origin across server refreshes;
                    // the server did not create it, it merely caught up with it. A server-id row a
                    // daemon roster imported first is still the server's, so a later full refresh
                    // can remove it when it is gone.
                    origin: processedOrigin,
                    thinking: session.thinking ?? existingThinking?.thinking ?? false,
                    thinkingAt: session.thinkingAt
                        ?? (session.thinking !== undefined
                            ? (session.thinking ? session.activeAt : 0)
                            : existingThinking?.thinkingAt ?? 0),
                    metadata,
                    agentState
                };
                decryptedSessions.push(processedSession);
            }
            // Stop the decrypt timer here: the apply below is a different phase and was being
            // folded into "meta", which made a list rebuild look like crypto.
            const metadataDecryptMs = Math.round(performance.now() - metadataDecryptStart);

            // Apply to storage — full refresh replaces stale cache, delta merges.
            const applyStart = performance.now();
            this.applySessions(decryptedSessions, fullRefresh);
            this.applyPublishedGitStatus(decryptedSessions);
            // The server answered, so the LAN's view of the list is no longer the fallback.
            storage.getState().applyDaemonSessionList(null);
            // Record timestamp for next delta fetch.
            // During forceFullRefresh, only the actual full fetch (fullRefresh=true)
            // should clear the flag — the stale in-flight fetch must not overwrite
            // the delta base or the flag.
            if (this._forceFullRefreshPending) {
                if (!fullRefresh) {
                    // This delta fetch began before the pending full refresh was requested.
                    // Let the queued follow-up start without waiting out the cooldown that
                    // this fetch's own start timestamp would otherwise impose.
                    this.lastSessionRefreshAt = 0;
                    return; // stale fetch: don't overwrite anything
                }
                this._forceFullRefreshPending = false; // real full refresh succeeded
            }
            this.lastSessionRefreshNonDeltaAt = Date.now();
            // A full fetch with no delta base is the same cleanup a scheduled full refresh does;
            // remember it so the startup timer does not download and decrypt the whole list again
            // ten seconds later.
            if (!usedDelta && pages > 0 && !hasNext) {
                this.lastFullRefreshAt = Date.now();
            }
            const applyMs = Math.round(performance.now() - applyStart);
            const totalMs = Math.round(performance.now() - t0);
            // The phase timers include any cooperative yield. On a busy main thread that wait can
            // be much larger than the work, and reporting it as "decrypt" made the list fetch look
            // like crypto. Separate the work from the wait; the wall time is `totalMs`.
            const yieldTotalMs = Math.round(keyYieldMs + loopYieldMs);
            const keyWorkMs = Math.round(keyDecryptMs - keyYieldMs);
            const metaWorkMs = Math.round(metadataDecryptMs - loopYieldMs);
            const decryptWorkMs = keyWorkMs + metaWorkMs;
            console.warn(
                `⏱️ fetchSessions: ${totalMs}ms total | ` +
                `network ${networkMs}ms | parse ${parseMs}ms (${respSizeKb}KB${xferKb !== respSizeKb ? `, ${xferKb}KB on wire` : ''}) | ` +
                `decrypt ${decryptWorkMs}ms (keys ${keyWorkMs}ms + meta ${metaWorkMs}ms, yield ${yieldTotalMs}ms) | ` +
                `apply ${applyMs}ms | ${decryptedSessions.length} sessions (${fullRefresh ? 'full' : 'delta'}, ${pages} pages)`
            );
            // Save full merged state (cached + delta), not just the delta results.
            const fullState = getSessions();
            const allValues = Object.values(fullState).map(({ presence, ...s }) => s);
            // Use the accumulated key map (merged across all fetches since startup)
            // rather than only the current response's keys. Delta fetches return a
            // subset — without merging, they'd overwrite the full key set in cache.
            const accumulatedKeys: Record<string, string> = {};
            for (const [sid, key] of this.sessionEncryptionKeySources) {
                accumulatedKeys[sid] = key;
            }
            void saveSessionsListCache(allValues, accumulatedKeys);
            this._loggedMissingSessionForSid.clear();

            // Eagerly catch up messages for the currently visible session only. A daemon socket
            // pushes `log-grew` for every session on its machine, so a background agent's messages
            // arrive without a fetch; and a session the user is not looking at hydrates from the
            // hot window when opened. Invalidating every "active" session here was the fetch storm
            // that delayed the one session the user was actually opening — on a daemon channel the
            // active flag is stale (every online session reads active), so it matched six or more.
            void (async () => {
                const visibleId = this.currentVisibleSessionId;
                if (!visibleId) return;
                for (const session of decryptedSessions) {
                    // The server names an adopted local-first row by its own id; the row, its
                    // cache and its message sync all live under the uid. Resolve before doing
                    // any of that work, or the fetch schedules a sync for a session the store
                    // does not hold.
                    const rowId = this.rowIdForServerId(session.id);
                    if (rowId !== visibleId) continue;
                    try {
                        const cached = await getCachedLastSeq(rowId);
                        if (cached != null && cached < session.seq) {
                            const gapSize = session.seq - cached;
                            const lastWsAt = this.sessionLastWsMessageAt.get(rowId) ?? 0;
                            const wsGap = Date.now() - lastWsAt;
                            if (gapSize < 100 && wsGap < 5000) {
                                log.log(`📥 fetchSessions: skipping redundant message fetch for ${rowId} (gap=${gapSize}, WS delivered ${wsGap}ms ago, cached=${cached} < seq=${session.seq})`);
                                continue;
                            }
                            if (!this.encryption.getSessionEncryption(rowId)) {
                                log.log(`📥 fetchSessions: skipping message sync for ${rowId} — encryption not ready`);
                                continue;
                            }
                            log.log(`📥 fetchSessions: cached lastSeq ${cached} < session.seq ${session.seq} for ${rowId}, invalidating message sync`);
                            this.getMessagesSync(rowId).invalidate();
                        }
                    } catch (e) {
                        log.log(`📥 fetchSessions: getCachedLastSeq for ${rowId}: ${e}`);
                    }
                }
            })();
        } catch (err) {
            log.log(`📥 fetchSessions failed: ${err instanceof Error ? err.message : String(err)}`);
            // Deliberately leave the store untouched. This used to call applySessions([]) "so the
            // UI shows an empty state instead of an endless spinner" — but on a full refresh
            // applySessions replaces the whole map, so any transient failure wiped every session
            // the user had. That is exactly what iOS does to an in-flight request when the app
            // backgrounds, and a full refresh of a large account is slow enough (~1MB / 15s for
            // 104 sessions) that backgrounding mid-fetch reliably emptied the list while the
            // separate, smaller fetchMachines kept the machine list populated.
            //
            // Ask the LAN what it knows before giving up. The session list itself is untouched
            // (the app's own copy survives, and `sessionsListCache` covers a cold start), but the
            // daemon can say which sessions exist and are alive right now — including one this app
            // has never seen, which is exactly the case a cached list cannot cover.
            // Fire and forget, for the same reason as the server-disabled branch above: this is a
            // state update fed by the LAN, and the screen already has the cached list. Awaiting it
            // put a 4-second mDNS browse behind every failed server fetch, which read as the list
            // itself being slow.
            void this.fetchSessionListFromDaemons().catch((lanError) => {
                log.log(`📡 fetchSessions: LAN list failed: ${String(lanError)}`);
            });
            // No spinner risk: sessionListViewData is initialised to [] on applyReady, so an
            // empty store already renders the empty state. _forceFullRefreshPending is also only
            // cleared inside the try, so a failed attempt stays pending and the next invalidation
            // retries the full refresh.
        }
    }

    private decryptSingleSession = async (raw: {
        id: string; tag: string; seq: number;
        metadata: string; metadataVersion: number;
        agentState: string | null; agentStateVersion: number;
        dataEncryptionKey: string | null;
        active: boolean; activeAt: number;
        thinking?: boolean; thinkingAt?: number;
        createdAt: number; updatedAt: number;
    }): Promise<(Omit<Session, 'presence'> & { presence?: 'online' | number }) | null> => {
        try {
            if (raw.dataEncryptionKey) {
                const key = await this.encryption.decryptEncryptionKey(raw.dataEncryptionKey);
                if (key) {
                    const keyMap = new Map<string, Uint8Array | null>();
                    keyMap.set(raw.id, key);
                    await this.encryption.initializeSessions(keyMap);
                    // Accumulate so the next cache save includes this key.
                    this.sessionEncryptionKeySources.set(raw.id, raw.dataEncryptionKey);
                }
            }
            const sessionEncryption = this.encryption.getSessionEncryption(raw.id);
            if (!sessionEncryption) {
                // No encryption key yet — return raw session with null metadata.
                return {
                    ...raw,
                    metadata: null,
                    agentState: null,
                    thinking: raw.thinking ?? false,
                    thinkingAt: raw.thinkingAt ?? (raw.thinking ? raw.activeAt : 0),
                };
            }
            const metadata = await sessionEncryption.decryptMetadata(raw.metadataVersion, raw.metadata);
            const agentState = await sessionEncryption.decryptAgentState(raw.agentStateVersion, raw.agentState);
            return {
                ...raw,
                metadata,
                agentState,
                thinking: raw.thinking ?? false,
                thinkingAt: raw.thinkingAt ?? (raw.thinking ? raw.activeAt : 0),
            };
        } catch {
            return null;
        }
    }

    public refreshMachines = async () => {
        return this.fetchMachines();
    }

    public refreshSessions = async () => {
        // User-triggered refresh → force full fetch to purge stale sessions
        this.#refreshSessionsFull(true);
        return this.sessionsSync.invalidateAndAwait();
    }

    public getCredentials() {
        return this.credentials;
    }

    // Artifact methods
    public fetchArtifactsList = async (): Promise<void> => {
        log.log('📦 fetchArtifactsList: Starting artifact sync');
        if (!this.credentials) {
            log.log('📦 fetchArtifactsList: No credentials, skipping');
            return;
        }

        try {
            log.log('📦 fetchArtifactsList: Fetching artifacts from server');
            const artifacts = await fetchArtifacts(this.credentials);
            log.log(`📦 fetchArtifactsList: Received ${artifacts.length} artifacts from server`);
            const decryptedArtifacts: DecryptedArtifact[] = [];

            for (const artifact of artifacts) {
                try {
                    // Decrypt the data encryption key
                    const decryptedKey = await this.encryption.decryptEncryptionKey(artifact.dataEncryptionKey);
                    if (!decryptedKey) {
                        console.error(`Failed to decrypt key for artifact ${artifact.id}`);
                        continue;
                    }

                    // Store the decrypted key in memory
                    this.artifactDataKeys.set(artifact.id, decryptedKey);

                    // Create artifact encryption instance
                    const artifactEncryption = new ArtifactEncryption(decryptedKey);

                    // Decrypt header
                    const header = await artifactEncryption.decryptHeader(artifact.header);
                    
                    decryptedArtifacts.push({
                        id: artifact.id,
                        title: header?.title || null,
                        sessions: header?.sessions,  // Include sessions from header
                        draft: header?.draft,        // Include draft flag from header
                        body: undefined, // Body not loaded in list
                        headerVersion: artifact.headerVersion,
                        bodyVersion: artifact.bodyVersion,
                        seq: artifact.seq,
                        createdAt: artifact.createdAt,
                        updatedAt: artifact.updatedAt,
                        isDecrypted: !!header,
                    });
                } catch (err) {
                    console.error(`Failed to decrypt artifact ${artifact.id}:`, err);
                    // Add with decryption failed flag
                    decryptedArtifacts.push({
                        id: artifact.id,
                        title: null,
                        body: undefined,
                        headerVersion: artifact.headerVersion,
                        seq: artifact.seq,
                        createdAt: artifact.createdAt,
                        updatedAt: artifact.updatedAt,
                        isDecrypted: false,
                    });
                }
            }

            log.log(`📦 fetchArtifactsList: Successfully decrypted ${decryptedArtifacts.length} artifacts`);
            storage.getState().applyArtifacts(decryptedArtifacts);
            log.log('📦 fetchArtifactsList: Artifacts applied to storage');
        } catch (error) {
            log.log(`📦 fetchArtifactsList: Error fetching artifacts: ${error}`);
            console.error('Failed to fetch artifacts:', error);
            throw error;
        }
    }

    public async fetchArtifactWithBody(artifactId: string): Promise<DecryptedArtifact | null> {
        if (!this.credentials) return null;

        try {
            const artifact = await fetchArtifact(this.credentials, artifactId);

            // Decrypt the data encryption key
            const decryptedKey = await this.encryption.decryptEncryptionKey(artifact.dataEncryptionKey);
            if (!decryptedKey) {
                console.error(`Failed to decrypt key for artifact ${artifactId}`);
                return null;
            }

            // Store the decrypted key in memory
            this.artifactDataKeys.set(artifact.id, decryptedKey);

            // Create artifact encryption instance
            const artifactEncryption = new ArtifactEncryption(decryptedKey);

            // Decrypt header and body
            const header = await artifactEncryption.decryptHeader(artifact.header);
            const body = artifact.body ? await artifactEncryption.decryptBody(artifact.body) : null;

            return {
                id: artifact.id,
                title: header?.title || null,
                sessions: header?.sessions,  // Include sessions from header
                draft: header?.draft,        // Include draft flag from header
                body: body?.body || null,
                headerVersion: artifact.headerVersion,
                bodyVersion: artifact.bodyVersion,
                seq: artifact.seq,
                createdAt: artifact.createdAt,
                updatedAt: artifact.updatedAt,
                isDecrypted: !!header,
            };
        } catch (error) {
            console.error(`Failed to fetch artifact ${artifactId}:`, error);
            return null;
        }
    }

    public async createArtifact(
        title: string | null, 
        body: string | null,
        sessions?: string[],
        draft?: boolean
    ): Promise<string> {
        if (!this.credentials) {
            throw new Error('Not authenticated');
        }

        try {
            // Generate unique artifact ID
            const artifactId = this.encryption.generateId();

            // Generate data encryption key
            const dataEncryptionKey = ArtifactEncryption.generateDataEncryptionKey();
            
            // Store the decrypted key in memory
            this.artifactDataKeys.set(artifactId, dataEncryptionKey);
            
            // Encrypt the data encryption key with user's key
            const encryptedKey = await this.encryption.encryptEncryptionKey(dataEncryptionKey);
            
            // Create artifact encryption instance
            const artifactEncryption = new ArtifactEncryption(dataEncryptionKey);
            
            // Encrypt header and body
            const encryptedHeader = await artifactEncryption.encryptHeader({ title, sessions, draft });
            const encryptedBody = await artifactEncryption.encryptBody({ body });
            
            // Create the request
            const request: ArtifactCreateRequest = {
                id: artifactId,
                header: encryptedHeader,
                body: encryptedBody,
                dataEncryptionKey: encodeBase64(encryptedKey, 'base64'),
            };
            
            // Send to server
            const artifact = await createArtifact(this.credentials, request);
            
            // Add to local storage
            const decryptedArtifact: DecryptedArtifact = {
                id: artifact.id,
                title,
                sessions,
                draft,
                body,
                headerVersion: artifact.headerVersion,
                bodyVersion: artifact.bodyVersion,
                seq: artifact.seq,
                createdAt: artifact.createdAt,
                updatedAt: artifact.updatedAt,
                isDecrypted: true,
            };
            
            storage.getState().addArtifact(decryptedArtifact);
            
            return artifactId;
        } catch (error) {
            console.error('Failed to create artifact:', error);
            throw error;
        }
    }

    public async updateArtifact(
        artifactId: string, 
        title: string | null, 
        body: string | null,
        sessions?: string[],
        draft?: boolean
    ): Promise<void> {
        if (!this.credentials) {
            throw new Error('Not authenticated');
        }

        try {
            // Get current artifact to get versions and encryption key
            const currentArtifact = storage.getState().artifacts[artifactId];
            if (!currentArtifact) {
                throw new Error('Artifact not found');
            }

            // Get the data encryption key from memory or fetch it
            let dataEncryptionKey = this.artifactDataKeys.get(artifactId);
            
            // Fetch full artifact if we don't have version info or encryption key
            let headerVersion = currentArtifact.headerVersion;
            let bodyVersion = currentArtifact.bodyVersion;
            
            if (headerVersion === undefined || bodyVersion === undefined || !dataEncryptionKey) {
                const fullArtifact = await fetchArtifact(this.credentials, artifactId);
                headerVersion = fullArtifact.headerVersion;
                bodyVersion = fullArtifact.bodyVersion;
                
                // Decrypt and store the data encryption key if we don't have it
                if (!dataEncryptionKey) {
                    const decryptedKey = await this.encryption.decryptEncryptionKey(fullArtifact.dataEncryptionKey);
                    if (!decryptedKey) {
                        throw new Error('Failed to decrypt encryption key');
                    }
                    this.artifactDataKeys.set(artifactId, decryptedKey);
                    dataEncryptionKey = decryptedKey;
                }
            }

            // Create artifact encryption instance
            const artifactEncryption = new ArtifactEncryption(dataEncryptionKey);

            // Prepare update request
            const updateRequest: ArtifactUpdateRequest = {};
            
            // Check if header needs updating (title, sessions, or draft changed)
            if (title !== currentArtifact.title || 
                JSON.stringify(sessions) !== JSON.stringify(currentArtifact.sessions) ||
                draft !== currentArtifact.draft) {
                const encryptedHeader = await artifactEncryption.encryptHeader({ 
                    title, 
                    sessions, 
                    draft 
                });
                updateRequest.header = encryptedHeader;
                updateRequest.expectedHeaderVersion = headerVersion;
            }

            // Only update body if it changed
            if (body !== currentArtifact.body) {
                const encryptedBody = await artifactEncryption.encryptBody({ body });
                updateRequest.body = encryptedBody;
                updateRequest.expectedBodyVersion = bodyVersion;
            }

            // Skip if no changes
            if (Object.keys(updateRequest).length === 0) {
                return;
            }

            // Send update to server
            const response = await updateArtifact(this.credentials, artifactId, updateRequest);
            
            if (!response.success) {
                // Handle version mismatch
                if (response.error === 'version-mismatch') {
                    throw new Error('Artifact was modified by another client. Please refresh and try again.');
                }
                throw new Error('Failed to update artifact');
            }

            // Update local storage
            const updatedArtifact: DecryptedArtifact = {
                ...currentArtifact,
                title,
                sessions,
                draft,
                body,
                headerVersion: response.headerVersion !== undefined ? response.headerVersion : headerVersion,
                bodyVersion: response.bodyVersion !== undefined ? response.bodyVersion : bodyVersion,
                updatedAt: Date.now(),
            };
            
            storage.getState().updateArtifact(updatedArtifact);
        } catch (error) {
            console.error('Failed to update artifact:', error);
            throw error;
        }
    }

    private fetchMachines = async () => {
        if (!this.credentials) {
            log.log('🖥️ fetchMachines: no credentials, skipping');
            return;
        }

        const API_ENDPOINT = getServerUrl();
        const knownMachineIdsAtStart = new Set([
            ...this.profileVaultRecipients.keys(),
            ...this.machineTags.keys(),
            ...this.machineDataKeys.keys(),
        ]);
        log.log(`🖥️ fetchMachines: GET ${API_ENDPOINT}/v1/machines`);
        const response = await fetchWithTimeout(`${API_ENDPOINT}/v1/machines`, {
            headers: {
                'Authorization': `Bearer ${this.credentials.token}`,
                'Content-Type': 'application/json'
            }
        });

        if (!response.ok) {
            const body = await response.text();
            log.log(`🖥️ fetchMachines: failed status=${response.status} body=${body.slice(0, 200)}`);
            return;
        }

        const data = await response.json();
        const count = Array.isArray(data) ? data.length : 0;
        log.log(`🖥️ fetchMachines: got ${count} machines from server`);
        const machines = data as Array<{
            id: string;
            metadata: string;
            metadataVersion: number;
            daemonState?: string | null;
            daemonStateVersion?: number;
            dataEncryptionKey?: string | null; // Add support for per-machine encryption keys
            seq: number;
            active: boolean;
            activeAt: number;  // Changed from lastActiveAt
            createdAt: number;
            updatedAt: number;
        }>;

        // First, collect and decrypt encryption keys for all machines
        const machineKeysMap = new Map<string, Uint8Array | null>();
        const wrappedKeys: Record<string, string> = {};
        let learnedMachineKey = false;
        for (const machine of machines) {
            if (machine.dataEncryptionKey) {
                const decryptedKey = await this.encryption.decryptEncryptionKey(machine.dataEncryptionKey);
                if (!decryptedKey) {
                    console.error(`Failed to decrypt data encryption key for machine ${machine.id}`);
                    continue;
                }
                const previous = this.machineDataKeys.get(machine.id);
                if (!previous || !sameBytes(previous, decryptedKey)) learnedMachineKey = true;
                machineKeysMap.set(machine.id, decryptedKey);
                this.machineDataKeys.set(machine.id, decryptedKey);
                wrappedKeys[machine.id] = machine.dataEncryptionKey;
            } else {
                machineKeysMap.set(machine.id, null);
            }
        }

        saveWrappedMachineKeys({ ...loadWrappedMachineKeys(), ...wrappedKeys });
        // A key that arrives after the sighting is what makes the machine usable; nothing else re-checks.
        this.reconcileDaemonSockets();
        if (learnedMachineKey) {
            void this.deriveRelayRoutes();
        }

        // Initialize machine encryptions
        await this.encryption.initializeMachines(machineKeysMap);

        // Process all machines first, then update state once
        const decryptedMachines: Machine[] = [];

        for (const machine of machines) {
            // Get machine-specific encryption (might exist from previous initialization)
            const machineEncryption = this.encryption.getMachineEncryption(machine.id);
            if (!machineEncryption) {
                console.error(`Machine encryption not found for ${machine.id} - this should never happen`);
                continue;
            }

            try {

                // Use machine-specific encryption (which handles fallback internally)
                const metadata = machine.metadata
                    ? await machineEncryption.decryptMetadata(machine.metadataVersion, machine.metadata)
                    : null;

                const daemonState = machine.daemonState
                    ? await machineEncryption.decryptDaemonState(machine.daemonStateVersion || 0, machine.daemonState)
                    : null;

                decryptedMachines.push({
                    id: machine.id,
                    seq: machine.seq,
                    createdAt: machine.createdAt,
                    updatedAt: machine.updatedAt,
                    active: machine.active,
                    activeAt: machine.activeAt,
                    metadata,
                    metadataVersion: machine.metadataVersion,
                    daemonState,
                    daemonStateVersion: machine.daemonStateVersion || 0
                });
            } catch (error) {
                console.error(`Failed to decrypt machine ${machine.id}:`, error);
                // Still add the machine with null metadata
                decryptedMachines.push({
                    id: machine.id,
                    seq: machine.seq,
                    createdAt: machine.createdAt,
                    updatedAt: machine.updatedAt,
                    active: machine.active,
                    activeAt: machine.activeAt,
                    metadata: null,
                    metadataVersion: machine.metadataVersion,
                    daemonState: null,
                    daemonStateVersion: 0
                });
            }
        }

        // Publish the machines (presence included) before their addresses. Applying a LAN
        // endpoint first used to open sockets for machines the same response reports offline,
        // before their active=false was in the store.
        storage.getState().applyMachines(decryptedMachines, true);
        for (const machine of decryptedMachines) {
            storage.getState().applyRelayEndpoint(machine.id, parseRelayEndpoint(machine.id, machine.daemonState));
            storage.getState().applyLanEndpoint(machine.id, parseLanEndpoints(machine.id, machine.daemonState));
        }
        const validMachineIds = new Set(machines.map((machine) => machine.id));
        if (this.forgetMachinesMissingFrom(validMachineIds, knownMachineIdsAtStart)) {
            log.log('🔐 profile vault: a machine left the account; republishing without its wrap');
            this.scheduleProfileVaultPublish();
        }
        log.log(`🖥️ fetchMachines completed - processed ${decryptedMachines.length} machines`);
    }

    private fetchFriends = async () => {
        if (!this.credentials) return;
        
        try {
            log.log('👥 Fetching friends list...');
            const friendsList = await getFriendsList(this.credentials);
            storage.getState().applyFriends(friendsList);
            log.log(`👥 fetchFriends completed - processed ${friendsList.length} friends`);
        } catch (error) {
            console.error('Failed to fetch friends:', error);
            // Silently handle error - UI will show appropriate state
        }
    }

    private fetchFriendRequests = async () => {
        // Friend requests are now included in the friends list with status='pending'
        // This method is kept for backward compatibility but does nothing
        log.log('👥 fetchFriendRequests called - now handled by fetchFriends');
    }

    private fetchFeed = async () => {
        if (!this.credentials) return;

        try {
            log.log('📰 Fetching feed...');
            const state = storage.getState();
            const existingItems = state.feedItems;
            const head = state.feedHead;
            
            // Load feed items - if we have a head, load newer items
            let allItems: FeedItem[] = [];
            let hasMore = true;
            let cursor = head ? { after: head } : undefined;
            let loadedCount = 0;
            const maxItems = 500;
            
            // Keep loading until we reach known items or hit max limit
            while (hasMore && loadedCount < maxItems) {
                const response = await fetchFeed(this.credentials, {
                    limit: 100,
                    ...cursor
                });
                
                // Check if we reached known items
                const foundKnown = response.items.some(item => 
                    existingItems.some(existing => existing.id === item.id)
                );
                
                allItems.push(...response.items);
                loadedCount += response.items.length;
                hasMore = response.hasMore && !foundKnown;
                
                // Update cursor for next page
                if (response.items.length > 0) {
                    const lastItem = response.items[response.items.length - 1];
                    cursor = { after: lastItem.cursor };
                }
            }
            
            // If this is initial load (no head), also load older items
            if (!head && allItems.length < 100) {
                const response = await fetchFeed(this.credentials, {
                    limit: 100
                });
                allItems.push(...response.items);
            }
            
            // Collect user IDs from friend-related feed items
            const userIds = new Set<string>();
            allItems.forEach(item => {
                if (item.body && (item.body.kind === 'friend_request' || item.body.kind === 'friend_accepted')) {
                    userIds.add(item.body.uid);
                }
            });
            
            // Fetch missing users
            if (userIds.size > 0) {
                await this.assumeUsers(Array.from(userIds));
            }
            
            // Filter out items where user is not found (404)
            const users = storage.getState().users;
            const compatibleItems = allItems.filter(item => {
                // Keep text items
                if (item.body.kind === 'text') return true;
                
                // For friend-related items, check if user exists and is not null (404)
                if (item.body.kind === 'friend_request' || item.body.kind === 'friend_accepted') {
                    const userProfile = users[item.body.uid];
                    // Keep item only if user exists and is not null
                    return userProfile !== null && userProfile !== undefined;
                }
                
                return true;
            });
            
            // Apply only compatible items to storage
            storage.getState().applyFeedItems(compatibleItems);
            log.log(`📰 fetchFeed completed - loaded ${compatibleItems.length} compatible items (${allItems.length - compatibleItems.length} filtered)`);
        } catch (error) {
            console.error('Failed to fetch feed:', error);
        }
    }

    private syncSettings = async () => {
        if (!this.credentials) return;

        const API_ENDPOINT = getServerUrl();
        const maxRetries = 3;
        let retryCount = 0;

        // Apply pending settings
        if (Object.keys(this.pendingSettings).length > 0) {

            while (retryCount < maxRetries) {
                let version = storage.getState().settingsVersion;
                let settings = applySettings(storage.getState().settings, this.pendingSettings);
                const response = await fetchWithTimeout(`${API_ENDPOINT}/v1/account/settings`, {
                    method: 'POST',
                    body: JSON.stringify({
                        settings: await this.encryption.encryptRaw(settings),
                        expectedVersion: version ?? 0
                    }),
                    headers: {
                        'Authorization': `Bearer ${this.credentials.token}`,
                        'Content-Type': 'application/json'
                    }
                });
                const data = await response.json() as {
                    success: false,
                    error: string,
                    currentVersion: number,
                    currentSettings: string | null
                } | {
                    success: true
                };
                if (data.success) {
                    this.pendingSettings = {};
                    savePendingSettings({});
                    break;
                }
                if (data.error === 'version-mismatch') {
                    // Parse server settings
                    const serverSettings = data.currentSettings
                        ? settingsParse(await this.encryption.decryptRaw(data.currentSettings))
                        : { ...settingsDefaults };

                    // Merge: server base + our pending changes (our changes win)
                    const mergedSettings = applySettings(serverSettings, this.pendingSettings);

                    // Update local storage with merged result at server's version
                    storage.getState().applySettings(mergedSettings, data.currentVersion);
                    this.scheduleProfileVaultPublish();

                    // Sync tracking state with merged settings
                    if (tracking) {
                        mergedSettings.analyticsOptOut ? tracking.optOut() : tracking.optIn();
                    }

                    // Log and retry
                    console.log('settings version-mismatch, retrying', {
                        serverVersion: data.currentVersion,
                        retry: retryCount + 1,
                        pendingKeys: Object.keys(this.pendingSettings)
                    });
                    retryCount++;
                    continue;
                } else {
                    throw new Error(`Failed to sync settings: ${data.error}`);
                }
            }
        }

        // If exhausted retries, throw to trigger outer backoff delay
        if (retryCount >= maxRetries) {
            throw new Error(`Settings sync failed after ${maxRetries} retries due to version conflicts`);
        }

        // Run request
        const response = await fetchWithTimeout(`${API_ENDPOINT}/v1/account/settings`, {
            headers: {
                'Authorization': `Bearer ${this.credentials.token}`,
                'Content-Type': 'application/json'
            }
        });
        if (!response.ok) {
            throw new Error(`Failed to fetch settings: ${response.status}`);
        }
        const data = await response.json() as {
            settings: string | null,
            settingsVersion: number
        };

        // Parse response
        let parsedSettings: Settings;
        if (data.settings) {
            parsedSettings = settingsParse(await this.encryption.decryptRaw(data.settings));
        } else {
            parsedSettings = { ...settingsDefaults };
        }

        // Log a summary, never the settings themselves: the profiles carry environment values
        // (API tokens among them), and a console log reaches Metro's terminal and its log file.
        console.log('settings', JSON.stringify({
            version: data.settingsVersion,
            profiles: Array.isArray(parsedSettings.profiles) ? parsedSettings.profiles.length : 0,
        }));

        // Apply settings to storage
        storage.getState().applySettings(parsedSettings, data.settingsVersion);
        this.scheduleProfileVaultPublish();

        // Sync PostHog opt-out state with settings
        if (tracking) {
            if (parsedSettings.analyticsOptOut) {
                tracking.optOut();
            } else {
                tracking.optIn();
            }
        }
    }

    private fetchProfile = async () => {
        if (!this.credentials) return;

        const API_ENDPOINT = getServerUrl();
        const response = await fetchWithTimeout(`${API_ENDPOINT}/v1/account/profile`, {
            headers: {
                'Authorization': `Bearer ${this.credentials.token}`,
                'Content-Type': 'application/json'
            }
        });

        if (!response.ok) {
            throw new Error(`Failed to fetch profile: ${response.status}`);
        }

        const data = await response.json();
        const parsedProfile = profileParse(data);

        // Log profile data for debugging
        console.log('profile', JSON.stringify({
            id: parsedProfile.id,
            timestamp: parsedProfile.timestamp,
            firstName: parsedProfile.firstName,
            lastName: parsedProfile.lastName,
            hasAvatar: !!parsedProfile.avatar,
            hasGitHub: !!parsedProfile.github
        }));

        // Apply profile to storage
        storage.getState().applyProfile(parsedProfile);
    }

    private fetchNativeUpdate = async () => {
        try {
            // Skip in development
            if ((Platform.OS !== 'android' && Platform.OS !== 'ios') || !Constants.expoConfig?.version) {
                return;
            }
            if (Platform.OS === 'ios' && !Constants.expoConfig?.ios?.bundleIdentifier) {
                return;
            }
            if (Platform.OS === 'android' && !Constants.expoConfig?.android?.package) {
                return;
            }

            const serverUrl = getServerUrl();

            // Get platform and app identifiers
            const platform = Platform.OS;
            const version = Constants.expoConfig?.version!;
            const appId = (Platform.OS === 'ios' ? Constants.expoConfig?.ios?.bundleIdentifier! : Constants.expoConfig?.android?.package!);

            const response = await fetchWithTimeout(`${serverUrl}/v1/version`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                    platform,
                    version,
                    app_id: appId,
                }),
            });

            if (!response.ok) {
                console.log(`[fetchNativeUpdate] Request failed: ${response.status}`);
                return;
            }

            const data = await response.json();
            console.log('[fetchNativeUpdate] Data:', data);

            // Apply update status to storage
            if (data.update_required && data.update_url) {
                storage.getState().applyNativeUpdateStatus({
                    available: true,
                    updateUrl: data.update_url
                });
            } else {
                storage.getState().applyNativeUpdateStatus({
                    available: false
                });
            }
        } catch (error) {
            console.log('[fetchNativeUpdate] Error:', error);
            storage.getState().applyNativeUpdateStatus(null);
        }
    }

    private syncPurchases = async () => {
        try {
            // Initialize RevenueCat if not already done
            if (!this.revenueCatInitialized) {
                // Get the appropriate API key based on platform
                let apiKey: string | undefined;

                if (Platform.OS === 'ios') {
                    apiKey = config.revenueCatAppleKey;
                } else if (Platform.OS === 'android') {
                    apiKey = config.revenueCatGoogleKey;
                } else if (Platform.OS === 'web') {
                    apiKey = config.revenueCatStripeKey;
                }

                if (!apiKey) {
                    console.log(`RevenueCat: No API key found for platform ${Platform.OS}`);
                    return;
                }

                // Configure RevenueCat
                if (__DEV__) {
                    RevenueCat.setLogLevel(LogLevel.DEBUG);
                }

                // Initialize with the public ID as user ID
                RevenueCat.configure({
                    apiKey,
                    appUserID: this.serverID, // In server this is a CUID, which we can assume is globaly unique even between servers
                    useAmazon: false,
                });

                this.revenueCatInitialized = true;
                console.log('RevenueCat initialized successfully');
            }

            // Sync purchases
            await RevenueCat.syncPurchases();

            // Fetch customer info
            const customerInfo = await RevenueCat.getCustomerInfo();

            // Apply to storage (storage handles the transformation)
            storage.getState().applyPurchases(customerInfo);

        } catch (error) {
            console.error('Failed to sync purchases:', error);
            // Don't throw - purchases are optional
        }
    }

    private flushOutbox = async (sessionId: string) => {
        const pending = this.pendingOutbox.get(sessionId);
        if (!pending || pending.length === 0) {
            return;
        }

        /**
         * Entries leave the queue when they *settle*, not when they are written.
         *
         * A write is not an outcome. On the daemon channels it proves only that this side handed
         * bytes to a socket — a socket whose peer may already be gone, in which case the write
         * succeeds, the session never sees the message, and the entry used to be dropped from the
         * queue here on the strength of that write alone. The user's next message then went
         * through fine, which is what made this look like "the first message is always lost".
         * Keeping it queued means a later flush — the delivery timer below, a fresh connection, or
         * simply the next message — can send it again, and the session dedups repeats on `localId`,
         * so sending it twice costs nothing.
         */
        const outstanding = pending.filter((msg) => storage.getState().outbox[msg.localId]?.status === 'sending');
        if (outstanding.length !== pending.length) {
            pending.length = 0;
            pending.push(...outstanding);
        }
        if (pending.length === 0) {
            this.pendingOutbox.delete(sessionId);
            return;
        }
        const batch = pending.slice();

        // A session the machine itself reports as not running cannot take a message, and writing
        // one anyway is what times out: the socket accepts it, no process is there to read it.
        // Starting the process is the daemon's own call, so it works when this is the only session
        // and it is down — which is the state a reboot leaves every session in.
        if (this.sessionReportedDown(sessionId)) {
            // A wake that is still coming up is not a dead session: look again once the new
            // process has had time to register. Writing now is the gap that turns "starting"
            // into "the session could not read this message".
            if (this.isWaking(sessionId)) {
                this.scheduleSendRetry(sessionId);
                return;
            }
            const wake = await this.wakeSession(sessionId);
            if (wake === 'failed') {
                for (const msg of batch) {
                    storage.getState().failOutboxEntries(
                        [msg.localId],
                        'The session is not running, and this machine could not start it.',
                    );
                }
                pending.splice(0, batch.length);
                if (pending.length === 0) {
                    this.pendingOutbox.delete(sessionId);
                }
                return;
            }
            // The daemon accepted the wake before the process registered; keep the batch queued
            // and try again rather than writing into the gap.
            this.scheduleSendRetry(sessionId);
            return;
        }

        // The walk itself lives in `channels/ops.ts`, where its order and what each rung's answer
        // means are pinned down by tests rather than by reading this method. What stays here is the
        // queue: what leaving it means, and what each outcome settles.
        const controller = new AbortController();
        this.sendAbortControllers.set(sessionId, controller);
        const selectedChannel = this.preferredChannel(sessionId);
        const daemon = this.daemonSendTarget(sessionId)?.handle ?? null;
        const pinned = storage.getState().channelOverride[sessionId] !== undefined;
        // A relay (or LAN) session whose live stream is retrying still reads over the daemon's HTTP
        // route, but a daemon socket is the only way to send on that channel. Keep the session's
        // read channel and deliver this batch through the server instead of leaving it stuck in the
        // outbox while the stream reconnects. A pinned channel stays deliberate, and a server
        // switched off in the channel priority is not a fallback.
        const allowServerFallback = selectedChannel !== 'server'
            && !pinned
            && daemon === null
            && enabledChannels(this.channelPriority()).server;
        let result: SendResult;
        try {
            if (allowServerFallback) {
                log.log(`📮 send ${sessionId}: ${selectedChannel} has no writable socket; sending via server`);
            }
            result = await sendBatch({
                channel: selectedChannel,
                daemon,
                server: apiSocket,
                sessionId: this.daemonSessionIdForRow(sessionId),
                // The server channel uses its own name for a local-first row; the daemon path
                // keeps the uid the machine's roster and log are addressed by.
                serverSessionId: this.serverIdForRow(sessionId),
                batch,
                signal: controller.signal,
                allowServerFallback,
            });
        } finally {
            this.sendAbortControllers.delete(sessionId);
        }

        if (result.kind === 'channel-unavailable') {
            // The selected channel has no socket that can be written to. The channel layer is the
            // one that decides what that means — it reconnects, records the address failure and
            // re-resolves — so the only correct move here is to keep the message queued and look
            // again shortly. Writing it somewhere else would send on a channel this device did not
            // choose, which is exactly the send/read disagreement this path must not create.
            log.log(`📮 send ${sessionId}: the selected ${result.channel} channel has no writable connection; keeping the batch queued`);
            this.scheduleSendRetry(sessionId);
            return;
        }
        if (result.kind === 'unconfirmed') {
            // A write over the machine's own channel is not a delivery. There the server echoes the
            // message back so a fast-ack is a claim it will honour; here nothing confirms the write
            // but the session itself, and treating the write as the delivery is exactly what hides
            // a dropped message. Each entry waits for that verdict, and fails if it never arrives.
            this.clearSendRetry(sessionId);
            for (const msg of batch) {
                this.awaitLanDelivery(msg.localId);
            }
            return;
        }
        if (result.kind === 'failed') {
            this.maybeStartBackgroundSendWatchdog();
            throw result.error;
        }

        pending.splice(0, batch.length);
        this.clearSendRetry(sessionId);
        // Server confirmed – mark as acked (green check). The echo (fast-ack or text-matched
        // session-protocol echo) will remove it.
        for (const msg of batch) {
            storage.getState().markOutboxMessageAcked(msg.localId);
        }
        if (result.over === 'socket') {
            // WS send has no seq ack — pull receive cursor forward via HTTP.
            this.getMessagesSync(sessionId).invalidate();
        } else if (result.advanceTo !== undefined) {
            // The one path that says where the session now stands: the server answered with the seqs
            // it assigned, so the receive cursor moves with it rather than being pulled.
            const currentLastSeq = this.sessionLastSeq.get(sessionId) ?? 0;
            if (result.advanceFrom !== undefined && result.advanceFrom > currentLastSeq + 1) {
                // Another writer's message committed at the sequence just after the cursor while
                // this batch was allocated. Jumping to the batch's max would skip it; read the gap
                // instead. The batch's own localIds keep its copy from being applied twice.
                log.log(`📮 send ${sessionId}: batch starts at seq ${result.advanceFrom} but the cursor is ${currentLastSeq}; reading the gap first`);
                this.getMessagesSync(sessionId).invalidate();
            } else if (result.advanceTo > currentLastSeq) {
                this.sessionLastSeq.set(sessionId, result.advanceTo);
            }
        }

        if (pending.length === 0) {
            this.pendingOutbox.delete(sessionId);
        }
        if (!this.hasPendingOutboxMessages()) {
            this.clearBackgroundSendWatchdog();
            await this.cancelBackgroundSendTimeoutNotification();
            this.backgroundSendStartedAt = null;
        } else if (this.appState !== 'active') {
            this.maybeStartBackgroundSendWatchdog();
        }
    }

    /**
     * How long a waiter for a fetch slot waits before looking again.
     *
     * The pool reclaims an expired lease on its own, but only when someone asks it for a slot — and
     * the queue of waiters was pumped *only* by a release. So a holder that never released (a fetch
     * suspended mid-request on iOS, or one waiting on a wedged SQLite call, whose `finally` never
     * ran) left every waiter behind it parked for the life of the process, even though its own slot
     * had long since been reclaimed: opening a session printed "acquiring lock" and then nothing.
     * A waiter that looks again on its own is what makes the lease worth having.
     */
    private static readonly FETCH_SLOT_RETRY_MS = 2_000;

    /** The one timer that keeps looking while waiters exist, so waiting is not tied to a release. */
    private fetchSlotTimer: ReturnType<typeof setTimeout> | null = null;

    private acquireMessageFetchSlot = (): Promise<number> => {
        const token = this.messageFetchSlots.tryAcquire(Date.now());
        if (token !== null) {
            return Promise.resolve(token);
        }
        return new Promise<number>((resolve) => {
            this.messageFetchQueue.push(resolve);
            this.armMessageFetchPump();
        });
    };

    private releaseMessageFetchSlot = (token: number): void => {
        // False means the lease was reclaimed while this fetch was still running: the slot already
        // belongs to someone else, and freeing it again would let one more fetch through than the
        // limit allows.
        if (!this.messageFetchSlots.release(token)) {
            return;
        }
        this.pumpMessageFetchQueue();
    };

    /** Keeps one timer alive for as long as anyone is waiting, and no longer. */
    private armMessageFetchPump = (): void => {
        if (this.fetchSlotTimer !== null || this.messageFetchQueue.length === 0) {
            return;
        }
        this.fetchSlotTimer = setTimeout(() => {
            this.fetchSlotTimer = null;
            this.pumpMessageFetchQueue();
            this.armMessageFetchPump();
        }, Sync.FETCH_SLOT_RETRY_MS);
        (this.fetchSlotTimer as unknown as { unref?: () => void }).unref?.();
    };

    private pumpMessageFetchQueue = (): void => {
        while (this.messageFetchQueue.length > 0) {
            const token = this.messageFetchSlots.tryAcquire(Date.now());
            if (token === null) {
                return;
            }
            const next = this.messageFetchQueue.shift();
            if (!next) {
                this.messageFetchSlots.release(token);
                return;
            }
            next(token);
        }
    };

    /**
     * The daemon channel's reaction to the network moving under it.
     *
     * The server channel hears about a network change twice over — socket.io's transport fails on
     * its own, and this listener probes — but a daemon socket is a plain WebSocket to an address
     * that belongs to the network we were on. On WiFi → cellular that address is not reachable and
     * the socket is not told; worse, a session whose socket still looks alive has neither a push
     * (the socket is dead) nor a poll (polling stops while a socket is up), so it simply goes
     * quiet. What is stale is everything about *how* to reach a machine: the address, the token
     * bound to the connection, the socket, and the sightings that described the old network.
     */
    /**
     * A native path change: a Wi-Fi ↔ cellular switch, a route move, or connectivity returning.
     *
     * Mirrors what the upstream native client does with its shared NWPathMonitor: a move resets
     * the transport instead of waiting for the old TCP connection to notice it is dead.
     */
    private updateLocalNetworkAvailability(
        connected: boolean,
        type: Network.NetworkStateType | null,
        nativeInterface?: string | null,
    ): void {
        const native = nativeInterface ?? getIosNativePathState()?.interface ?? null;
        const available = isLocalNetworkAvailable({ isConnected: connected, type, nativeInterface: native });
        const state = storage.getState();
        if (state.lanNetworkAvailable === available) {
            return;
        }
        recordNetworkEvent(
            'lan-network',
            `${state.lanNetworkAvailable ? 'available' : 'unavailable'} → ${available ? 'available' : 'unavailable'}`
            + ` (connected=${connected}, type=${type ?? '-'}, native=${native ?? '-'})`,
        );
        // Update the availability first: a reconcile triggered by either write must already know
        // that LAN is unavailable before stale sightings are removed.
        state.setLanNetworkAvailable(available);
        if (!available) {
            state.clearLanSightings();
        }
        this.reconcileDaemonSockets();
    }

    private applyNetworkState(next: Network.NetworkState, initial = false): void {
        const connected = next.isConnected ?? false;
        const type = next.type ?? null;
        const previousConnected = this.lastNetworkConnected;
        const previousType = this.lastNetworkType;
        if (previousConnected === connected && previousType === type) {
            return;
        }
        recordNetworkEvent(
            'network-state',
            `${initial ? 'initial' : 'change'}: connected ${previousConnected ?? '?'} → ${connected}, type ${previousType ?? '?'} → ${type ?? '?'}`,
        );
        this.lastNetworkConnected = connected;
        this.lastNetworkType = type;
        this.updateLocalNetworkAvailability(connected, type);

        if (initial || previousConnected === null) {
            // The first report is the current state, not a transition.
            return;
        }

        if (connected && !previousConnected) {
            log.log('🌐 Network became reachable, triggering reconnect');
            apiSocket.resumeReconnection();
            this.onNetworkChanged('regained');
        } else if (!connected && previousConnected) {
            log.log('🌐 Network lost, pausing reconnection');
            apiSocket.pauseReconnection();
            this.onNetworkChanged('lost');
        } else if (connected && type !== previousType) {
            // Network interface switched (e.g. WiFi → Cellular) while staying
            // connected. The underlying TCP connection may have been silently
            // dropped; probe immediately to confirm liveness.
            log.log(`🌐 Network interface changed (${previousType} → ${type}), probing connection`);
            apiSocket.resumeReconnection();
            this.onNetworkChanged('switched');
        }
    }

    private onNativePathChanged(path: IosNativePathState): void {
        const previous = this.lastNativePath;
        this.lastNativePath = {
            satisfied: path.satisfied,
            interface: path.interface,
            moves: path.moves,
        };
        this.updateLocalNetworkAvailability(path.satisfied, this.lastNetworkType, path.interface);
        if (!previous) {
            return;
        }
        if (
            previous.satisfied === path.satisfied
            && previous.interface === path.interface
            && previous.moves === path.moves
        ) {
            return;
        }
        recordNetworkEvent(
            'native-path',
            `satisfied ${previous.satisfied} → ${path.satisfied}, interface ${previous.interface} → ${path.interface}, moves ${previous.moves} → ${path.moves}`,
        );
        if (!path.satisfied) {
            log.log(`🌐 Native network path lost (${previous.interface} → ${path.interface})`);
            this.onNetworkChanged('lost');
            return;
        }
        if (!previous.satisfied) {
            log.log(`🌐 Native network path returned (${previous.interface} → ${path.interface})`);
            apiSocket.resumeReconnection();
            this.onNetworkChanged('regained');
            return;
        }
        log.log(`🌐 Native network path moved (${previous.interface} → ${path.interface}, moves ${previous.moves} → ${path.moves})`);
        apiSocket.resumeReconnection();
        this.onNetworkChanged('switched');
    }

    /**
     * Treats a changed device address or native path as the network move it is.
     *
     * `expo-network` reports connectivity and interface type, not which network: a phone that
     * joins another WiFi is still connected, still `WIFI`, and the listener stays silent. Its own
     * address is the difference, and it is the fact every LAN candidate was evaluated against —
     * so a change here re-arms what the last network taught us, exactly as a reported switch does.
     * The native path snapshot adds the moves expo-network cannot see while suspended.
     */
    private async detectNetworkMove(): Promise<void> {
        if (Platform.OS === 'web') {
            return;
        }
        let moved = false;
        const nativePath = getIosNativePathState();
        if (nativePath) {
            const previous = this.lastNativePath;
            this.lastNativePath = {
                satisfied: nativePath.satisfied,
                interface: nativePath.interface,
                moves: nativePath.moves,
            };
            if (
                previous
                && (
                    previous.satisfied !== nativePath.satisfied
                    || previous.interface !== nativePath.interface
                    || previous.moves !== nativePath.moves
                )
            ) {
                moved = true;
                // The path monitor is often the first observer of a transport change after wake.
                this.updateLocalNetworkAvailability(nativePath.satisfied, this.lastNetworkType, nativePath.interface);
                if (!nativePath.satisfied) {
                    log.log(`🌐 Native network path lost on resume (${previous.interface} → ${nativePath.interface})`);
                    this.onNetworkChanged('lost');
                } else if (!previous.satisfied) {
                    log.log(`🌐 Native network path returned on resume (${previous.interface} → ${nativePath.interface})`);
                    apiSocket.resumeReconnection();
                    this.onNetworkChanged('regained');
                } else {
                    log.log(`🌐 Native network path moved on resume (${previous.interface} → ${nativePath.interface}, moves ${previous.moves} → ${nativePath.moves})`);
                    apiSocket.resumeReconnection();
                    this.onNetworkChanged('switched');
                }
            }
        }
        if (moved) {
            return;
        }
        let ip: string;
        try {
            ip = await Network.getIpAddressAsync();
        } catch {
            return; // no address to compare is not evidence of a move
        }
        if (!ip || ip === '0.0.0.0') {
            return;
        }
        const previous = this.lastDeviceIp;
        this.lastDeviceIp = ip;
        if (previous !== null && previous !== ip) {
            log.log(`🌐 Device address changed (${previous} → ${ip}); treating it as a network move`);
            apiSocket.resumeReconnection();
            this.onNetworkChanged('switched');
        }
    }

    private onNetworkChanged(reason: 'lost' | 'regained' | 'switched'): void {
        // Only what is *known* about reaching a machine is discarded — the cached address and the
        // token bound to it, and the sightings, which describe the network we were on.
        this.lanMachineConnections.clear();
        // And what each address has done, for the same reason: an address that did not answer on the
        // last network is not evidence about this one. This is one of the few things that re-arms a
        // demoted address, and it is why a device that moves networks recovers without waiting out a
        // backoff.
        storage.getState().rearmCandidateHealth();
        if (reason !== 'regained') {
            // A device that never lost connectivity may have moved networks without a gap — but a
            // return to connectivity is the same network it left.
            storage.getState().clearLanSightings();
        }
        // Rate-limited per state: the listeners are chatty and repeat the same transition, so a
        // storm of identical reports is one reset. A different state is never suppressed by the
        // cooldown — a fast Wi-Fi → cellular handover can report lost and regained in the same
        // second, and swallowing the regained half would leave every socket on the dead path.
        const now = Date.now();
        if (
            reason === this.lastNetworkChangeReason
            && now - this.lastNetworkChangeHandledAt < Sync.NETWORK_CHANGE_COOLDOWN_MS
        ) {
            return;
        }
        this.lastNetworkChangeHandledAt = now;
        this.lastNetworkChangeReason = reason;
        recordNetworkEvent(
            'network-change',
            `${reason} (lan ${storage.getState().lanNetworkAvailable ? 'available' : 'unavailable'}, reset ${Math.round(now - this.lastTransportResetAt)}ms after last)`,
        );
        // A device that moved networks has left its LAN, and the relay is the channel it still
        // has. Reconcile the desired sockets first so a move to cellular drops LAN targets before
        // any reconnect resets them; otherwise reconnecting would open fresh LAN sockets on a
        // network where they can never work.
        this.reconcileDaemonSockets();
        if (reason === 'lost') {
            this.relayHub?.probeAfterResume();
            this.connections.probeAfterResume();
        } else if (now - this.lastTransportResetAt >= Sync.NETWORK_RESET_DEDUPE_MS) {
            this.lastTransportResetAt = now;
            this.relayHub?.networkMoved();
            this.connections.reconnectAllNow(`network ${reason}`);
        }
        this.agentWire.reconnectNow();
        this.agentApi.reconnectNow();
        log.log(`🔁 network ${reason}: relay hub and machine sockets ${reason === 'lost' ? 'probed' : 'reset'} (${Object.keys(storage.getState().relayDirectory).length} machine(s) in the directory)`);
        // A network change invalidating every session causes a fetch storm that delays the
        // session the user is actually looking at. Use the scheduler instead.
        this.readScheduler.markStale();
    }

    /** A network report is a hint, not an event: several arrive for one change. */
    private static readonly NETWORK_CHANGE_COOLDOWN_MS = 10_000;
    /** The same wake can be described by AppState and a native path event; reset transports once. */
    private static readonly NETWORK_RESET_DEDUPE_MS = 2_000;
    private lastNetworkChangeHandledAt = 0;
    private lastNetworkChangeReason: 'lost' | 'regained' | 'switched' | null = null;
    private lastTransportResetAt = 0;

    /**
     * What the channel currently holds for a session, for the Dev Tools page.
     *
     * A conversation that is missing messages cannot be diagnosed from the outside: "delivered but
     * not opened", "the window never covered it" and "the reader believes it is up to date" all look
     * the same from a log of reads. These are the numbers that tell them apart.
     */
    channelDiagnostics(sessionId: string | null): {
        channel: string;
        window: string;
        hasOlder: boolean;
        readTo: string | null;
        pushedTo: string | null;
        logHead: string | null;
        lastRead: string;
    } | null {
        if (!sessionId) {
            return null;
        }
        const state = storage.getState();
        const messages = getSessionMessages(sessionId);
        const link = this.daemonLinks.get(sessionId);
        const lastRead = messages?.isFetching ? 'in flight' : 'idle';
        return {
            channel: this.preferredChannel(sessionId),
            window: messages ? `${messages.oldestSeq}–${messages.newestSeq} (${messages.messages.length} messages)` : 'none',
            hasOlder: messages?.hasOlderMessages ?? false,
            readTo: link?.cursor ?? null,
            pushedTo: this.pushedPositions.get(sessionId) ?? null,
            logHead: this.lastHintHeads.get(sessionId) ?? null,
            lastRead,
        };
    }

    /** The fetch pool as the Dev Tools page reads it: a stuck pool is otherwise invisible. */
    fetchSlotStats(): { inFlight: number; queued: number; oldestMs: number } {
        return {
            inFlight: this.messageFetchSlots.inFlight,
            queued: this.messageFetchQueue.length,
            oldestMs: this.messageFetchSlots.oldestHeldFor(Date.now()),
        };
    }

    /** Drop and re-dial the relay hub, the same reset used on a background wake. */
    forceRelayReconnect(reason = 'dev tools'): boolean {
        if (!this.relayHub) {
            return false;
        }
        this.relayHub.forceReconnectNow(reason);
        return true;
    }

    /** Live network facts and recent connection events for Developer Tools → Network Diagnostics. */
    networkDiagnostics() {
        const state = storage.getState();
        return {
            now: Date.now(),
            appState: this.appState,
            backgroundedAt: this.backgroundedAt,
            wentToBackground: this.wentToBackground,
            lastNetworkConnected: this.lastNetworkConnected,
            lastNetworkType: this.lastNetworkType,
            lanNetworkAvailable: state.lanNetworkAvailable,
            lastNetworkChangeReason: this.lastNetworkChangeReason,
            lastNetworkChangeHandledAt: this.lastNetworkChangeHandledAt,
            lastTransportResetAt: this.lastTransportResetAt,
            lastNativePath: this.lastNativePath,
            nativePath: getIosNativePathState(),
            nativeNetwork: getIosNativeNetworkDiagnostics(),
            server: apiSocket.getDiagnostics(),
            relay: this.relayHub?.getDiagnostics() ?? null,
            agentApi: this.agentApi.getDiagnostics(),
            agentWire: this.agentWire.getDiagnostics(),
            daemonSockets: state.daemonSockets,
            lanSightings: state.lanSightings,
            lanEndpoints: state.lanEndpoints,
            events: getNetworkEvents().slice(-120),
        };
    }

    /**
     * Stops what a superseded module evaluation left running.
     *
     * Metro replaces this module on a hot reload without tearing down the old instance's timers or
     * listeners. The two then share the store and the socket: the old one kept a two-second poll
     * alive for a session no longer on screen (observed as `read scheduled … (visible)` for a
     * session the user had already left) and both reacted to every push. One evaluation owns the
     * background work; the next stops it before taking over.
     */
    stopBackgroundWork(): void {
        if (this.relayHub) clearActiveRelayTransport(this.relayHub);
        this.readScheduler.stop();
        this.agentWire.closeAll('sync stopped');
        this.agentApi.closeAll('sync stopped');
        this.agentWireRetainedSessions.clear();
        if (this.sessionsRefreshInterval !== null) {
            clearInterval(this.sessionsRefreshInterval);
            this.sessionsRefreshInterval = null;
        }
        if (this.connectionHealthInterval !== null) {
            clearInterval(this.connectionHealthInterval);
            this.connectionHealthInterval = null;
        }
        for (const timer of this.cacheSaveTimers.values()) {
            clearTimeout(timer);
        }
        this.cacheSaveTimers.clear();
        for (const timer of this.logGrewReadTimers.values()) {
            clearTimeout(timer);
        }
        this.logGrewReadTimers.clear();
        for (const timer of this.messageReadDeadlines.values()) {
            clearTimeout(timer);
        }
        this.messageReadDeadlines.clear();
        for (const timer of this.pushedEntryTimers.values()) {
            clearTimeout(timer);
        }
        this.pushedEntryTimers.clear();
        this.pushedEntryBatches.clear();
        if (this.rosterRefreshTimer) {
            clearTimeout(this.rosterRefreshTimer);
            this.rosterRefreshTimer = null;
        }
        if (this.relayRosterConfirmTimer) {
            clearTimeout(this.relayRosterConfirmTimer);
            this.relayRosterConfirmTimer = null;
        }
        if (this.relaySocketsSettleTimer) {
            clearTimeout(this.relaySocketsSettleTimer);
            this.relaySocketsSettleTimer = null;
        }
        this.reconnectedCleanup?.();
        this.reconnectedCleanup = null;
        this.appStateSubscription?.remove();
        this.appStateSubscription = null;
        this.networkStateSubscription?.remove();
        this.networkStateSubscription = null;
        this.nativePathSubscription?.();
        this.nativePathSubscription = null;
        this.agentWireSessionWatch?.();
        this.agentWireSessionWatch = null;
        for (const sync of this.messagesSync.values()) {
            sync.stop();
        }
        this.messagesSync.clear();
        for (const sync of this.sendSync.values()) {
            sync.stop();
        }
        this.sendSync.clear();
    }

    recoverFetchesAfterSuspend(): void {
        const waiting = this.messageFetchQueue.length;
        this.messageFetchSlots.reset();
        this.pumpMessageFetchQueue();
        // A hydration suspended mid-read will never settle either; drop it so the next open reads
        // again instead of awaiting a promise from the previous JS execution.
        this.hydratingSessions.clear();
        for (const lock of this.sessionMessageLocks.values()) {
            lock.reset();
        }
        log.log(`📱 Cleared fetch state after a suspension (${waiting} queued, ${this.sessionMessageLocks.size} session locks)`);
    }

    /**
     * Retry a previously failed outbox message identified by its localId.
     * Reuses the same localId so the existing bubble is reused (no duplicate).
     */
    retryMessage = async (localId: string): Promise<void> => {
        const entry = storage.getState().outbox[localId];
        if (!entry || entry.status !== 'failed') return;

        // Pass existingLocalId so sendMessage resets the outbox entry to 'sending'
        // and skips creating a second optimistic bubble.
        await this.sendMessage(entry.sessionId, entry.text, entry.displayText, localId);
    }

    /**
     * Returns true if a fetchMessages error is a transient network/HTTP failure
     * worth retrying via InvalidateSync's backoff. Logical errors (decryption,
     * normalization, malformed data) return false — retrying them would spin
     * forever with no chance of success.
     */
    private isRetryableMessageFetchError(err: unknown): boolean {
        if (!(err instanceof Error)) return false;
        const msg = err.message.toLowerCase();
        // HTTP status errors (5xx/4xx) — server may be transiently unavailable.
        if (/failed to fetch messages/.test(msg)) return true;
        // Network-level failures and timeouts.
        if (/network|fetch failed|timeout|econnrefused|econnreset|etimedout|enotfound|abort/i.test(msg)) return true;
        return false;
    }

    /**
     * If we later see the server echo a user message that matches one of our optimistic
     * outbox entries, treat it as delivered even if the original POST is still retrying.
     * This prevents Linux/Tauri foreground sends from spinning forever after a lost response.
     */
    private markOutboxMessageDelivered(sessionId: string, localId: string) {
        storage.getState().removeOutboxEntry(localId);

        const pending = this.pendingOutbox.get(sessionId);
        if (pending) {
            const remaining = pending.filter((message) => message.localId !== localId);
            if (remaining.length !== pending.length) {
                if (remaining.length === 0) {
                    this.pendingOutbox.delete(sessionId);

                    // If the queue is now empty but the original request is still hung,
                    // abort it so InvalidateSync can settle and future sends are not blocked.
                    const controller = this.sendAbortControllers.get(sessionId);
                    if (controller) {
                        controller.abort();
                    }
                } else {
                    this.pendingOutbox.set(sessionId, remaining);
                }
            }
        }

        if (!this.hasPendingOutboxMessages()) {
            this.clearBackgroundSendWatchdog();
            void this.cancelBackgroundSendTimeoutNotification();
            this.backgroundSendStartedAt = null;
        }
    }

    /**
     * In session-protocol mode, user messages are echoed back as session envelopes without
     * the original localId. This method checks if an incoming user message (with localId=null)
     * matches a recently sent message and, if so, claims and returns the original localId.
     * Returns null if no match found.
     */
    private claimSentMessageLocalId(sessionId: string, text: string): string | null {
        const pending = this.sentMessageLocalIds.get(sessionId);
        if (!pending || pending.length === 0) return null;
        const idx = pending.findIndex(e => e.text === text);
        if (idx === -1) return null;
        const localId = pending[idx].localId;
        pending.splice(idx, 1);
        if (pending.length === 0) {
            this.sentMessageLocalIds.delete(sessionId);
        }
        return localId;
    }

    /**
     * Resolve a localId for an incoming server message (serverMsgId) that arrived without one.
     *
     * Race-condition-safe: handleUpdate and fetchMessages may both process the same server
     * message. The first caller claims the localId from sentMessageLocalIds and registers the
     * mapping in claimedServerMessageIds. The second caller finds it already registered and
     * reuses it – preventing the reducer from creating a second, duplicate message.
     */
    private resolveLocalIdForIncoming(sessionId: string, serverMsgId: string, text: string, incomingLocalId?: string | null): string | null {
        // Already claimed by another code path → reuse the same localId.
        const existing = this.claimedServerMessageIds.get(serverMsgId);
        if (existing) return existing;

        // O(1) direct match: CLI echoed back the app's localId via envelope.id → server localId
        let localId: string | null = null;
        if (incomingLocalId) {
            localId = this.claimSentMessageLocalIdByValue(sessionId, incomingLocalId);
            if (localId) {
                console.log(`[Sync] resolveLocalId: ${serverMsgId} → ${localId} (direct localId match)`);
            }
        }
        // Fallback: text-based matching (legacy path for old CLI versions)
        if (!localId) {
            localId = this.claimSentMessageLocalId(sessionId, text);
        }
        if (localId) {
            this.claimedServerMessageIds.set(serverMsgId, localId);
            // Text match = session-protocol echo. Mark as acked (green).
            // The CLI pop echo (via echoedMessageId) will remove.
            storage.getState().markOutboxMessageAcked(localId);
        }
        return localId;
    }

    /** Direct localId lookup in sentMessageLocalIds — O(n) by value, avoids text ambiguity. */
    private claimSentMessageLocalIdByValue(sessionId: string, localId: string): string | null {
        const pending = this.sentMessageLocalIds.get(sessionId);
        if (!pending || pending.length === 0) return null;
        const idx = pending.findIndex(e => e.localId === localId);
        if (idx === -1) return null;
        pending.splice(idx, 1);
        if (pending.length === 0) {
            this.sentMessageLocalIds.delete(sessionId);
        }
        return localId;
    }

    /**
     * Fetch the latest page of messages for a session (up to 100).
     * Uses session.seq to compute the starting point so we only fetch the
     * newest 100 messages on cold start instead of paginating the full history.
     * Incremental updates (after a cache hit) still fetch from lastSeq forward.
     */
    /**
     * Applies the persisted window to the store, before anything takes the message lock.
     *
     * This used to run *inside* that lock, so a tap waited for whatever fetch was already in
     * flight for the same session — usually the one that hung and is the reason the lock is stuck.
     * Reading local state has no business waiting for network work, and the screen's first frame is
     * exactly this read; the lock now protects only the network half.
     *
     * It is also retried when a session is marked hydrated but holds nothing: the old code marked
     * before the read, so a cancelled read (backgrounding, a reload) left the session permanently
     * skipped — the "opens empty every time" shape.
     */
    private hydrateSession = async (sessionId: string): Promise<void> => {
        const inFlight = this.hydratingSessions.get(sessionId);
        if (inFlight) {
            return inFlight;
        }
        const state = storage.getState();
        const session = getSession(sessionId);
        if (!session) {
            return;
        }
        const existing = getSessionMessages(sessionId)?.messages ?? [];
        if (existing.length > 0 && this.hydratedSessions.has(sessionId)) {
            // A window is already on screen and it came from this process's cache. Nothing to do.
            return;
        }
        if (existing.length > 0) {
            // Messages are held, but nothing has been hydrated in this process — after a reload
            // that is a live push that beat the cache to the store, not a window. Measured on a
            // device: ten pushed messages arrived 170ms after a tap and the cache's sixty-message
            // window was then refused ("already holds 10; nothing to load") for the rest of the
            // process. The cache is read and merged into what is held.
        }
        this.hydratedSessions.delete(sessionId);

        type Loaded = Awaited<ReturnType<typeof loadMessageCache>>;
        const apply = (cached: Loaded, startedAt: number): void => {
            if (!cached) {
                return;
            }
            // A live delivery may have landed while the cache was being read. That window is not
            // newer than the cache — it is usually a few pushed messages that belong *inside* the
            // cached one. It used to win by default, and after a reload that meant the screen kept
            // ten pushed messages and refused the sixty-message window it had on disk. Merge by
            // identity so neither side is dropped.
            const heldWindow = getSessionMessages(sessionId);
            const held = heldWindow?.messages ?? [];
            // An optimistic bubble is a pending send, not a delivered page. Keep it out of the
            // window comparison — otherwise sending a message while the cache is still loading
            // makes the held slice look newer than the cache and drops the history — and attach
            // it back to whichever window wins below.
            const pendingHeld = held.filter(isPendingMessage);
            // A cached window is only joined when it shares a message with what the channel just
            // delivered, or when the server sequences prove the windows are adjacent. Two
            // disjoint windows stay apart: their union would draw a continuous conversation
            // across a range neither of them holds.
            const relation = held.length > 0
                ? hydrateWindowRelation(held, cached.messages, { cachedLastSeq: cached.rawLastSeq })
                : 'cached-newer';
            if (relation === 'held-newer') {
                this.hydratedSessions.add(sessionId);
                log.log(`💬 hydrate: ${sessionId} holds a newer window than the cache; keeping it`);
                return;
            }
            const merged = relation === 'overlap' ? mergePageIntoWindow(held, cached.messages) : null;
            if (held.length > 0 && relation === 'overlap' && !merged) {
                this.hydratedSessions.add(sessionId);
                log.log(`💬 hydrate: ${sessionId} already held all ${held.length} cached message(s)`);
                return;
            }
            const useCacheWindow = relation === 'cached-newer';
            const pendingMerge = useCacheWindow && pendingHeld.length > 0
                ? mergePageIntoWindow(cached.messages, pendingHeld)
                : null;
            const messages = merged
                ? merged.messages
                : useCacheWindow
                    ? (pendingMerge ? pendingMerge.messages : cached.messages)
                    : (held.length > 0 ? held : cached.messages);
            const heldNewestSeq = held.reduce((max, message) =>
                typeof message.seq === 'number' && message.seq > max ? message.seq : max, 0);
            // The edges of the union, so a merged window never claims to be smaller — or newer —
            // than what it already held. A cache-only replacement takes the cache's own edges:
            // the discarded live slice may have carried a newer seq without the history behind it.
            const lastSeq = held.length > 0 && !useCacheWindow
                ? Math.max(cached.lastSeq, heldWindow?.newestSeq ?? 0, heldNewestSeq)
                : cached.lastSeq;
            const oldestSeq = held.length > 0 && !useCacheWindow
                ? (cached.oldestSeq > 0 && (heldWindow?.oldestSeq ?? 0) > 0
                    ? Math.min(cached.oldestSeq, heldWindow!.oldestSeq)
                    : Math.max(cached.oldestSeq, heldWindow?.oldestSeq ?? 0))
                : cached.oldestSeq;
            const hasOlderMessages = useCacheWindow
                ? cached.hasOlderMessages
                : cached.hasOlderMessages || (heldWindow?.hasOlderMessages ?? false);
            carryReducerState(
                cached.reducerState,
                heldWindow?.reducerState,
                new Set(messages.map((message) => message.id)),
            );
            storage.getState().applyHydratedCache(
                sessionId,
                messages,
                cached.reducerState,
                oldestSeq,
                hasOlderMessages,
                lastSeq,
            );
            this.confirmedWindowSessions.add(sessionId);
            // The cached transcript carries the same durable boundaries. Apply its newest one so
            // a reload does not wait for a server presence frame to learn that the open turn is
            // still running (or that the cached one already ended).
            this.applyThinkingBoundaryFromMessages(sessionId, messages);
            // The watermark describes the window that is actually held, not everything this
            // process has ever fetched. A truncated cache (the hot window was evicted, or a
            // web/Tauri cache could not keep the whole window) hydrates with `lastSeq` at 0 or
            // far behind; keeping an older, higher value made the next server read answer
            // "already up-to-date" and skip, leaving the conversation at the cached slice.
            // The server-axis watermark is dropped rather than reused: cache entries may have
            // been written from a daemon read, whose numbering is not the server's.
            this.sessionLastSeq.set(sessionId, lastSeq);
            this.serverNewestSeq.delete(sessionId);
            // Marked only once the window is in the store. Marking first meant a cancelled read
            // disabled the cache for the rest of the process.
            this.hydratedSessions.add(sessionId);
            // A live slice that beat the cache is part of this window now; persist the merge even
            // when the network read that follows is slow or fails. Without one this is just the
            // window already on disk, so do not pay for rewriting it on every open.
            if (held.some((message) => !isPendingMessage(message))) {
                this.scheduleCacheSave(sessionId);
            }
            log.log(
                `💬 hydrate: applied ${messages.length} cached messages for ${sessionId}` +
                ` in ${Date.now() - startedAt}ms (lastSeq=${lastSeq}, oldestSeq=${oldestSeq}` +
                `${merged ? `, +${merged.added.length} from cache` : ''})`
            );
        };

        const run = (async () => {
            const startedAt = Date.now();
            try {
                const pending = loadMessageCache(session, this.preferredChannel(sessionId) !== 'server');
                // The hot window resolves before the first await, so this deadline only ever bites
                // the SQLite fallback — and on a device that fallback was measured at 19–31s while
                // the cache connection was contended. Waiting that long is what an empty screen is;
                // the channel can fill the session, and the read is left running so its result is
                // still applied if it lands while the store is empty.
                const outcome = await Promise.race([
                    pending,
                    new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 2_000)),
                ]);
                if (outcome === 'timeout') {
                    log.log(`💬 hydrate: cache read for ${sessionId} still running after 2s; the channel will fill it`);
                    void pending
                        .then((cached) => { apply(cached, startedAt); })
                        .catch(() => { /* the channel is already carrying this session */ });
                    return;
                }
                if (!outcome) {
                    log.log(`💬 hydrate: no cache for ${sessionId} (will read from the channel)`);
                    return;
                }
                apply(outcome, startedAt);
            } catch (error) {
                log.log(`💬 hydrate: failed for ${sessionId}: ${String(error)}`);
            } finally {
                this.hydratingSessions.delete(sessionId);
            }
        })();
        this.hydratingSessions.set(sessionId, run);
        return run;
    };

    /**
     * The deadline for a message read that fell through to the server.
     *
     * A disconnected socket is the server saying it is not answering, so an HTTP read to it is not
     * going to fare better — and that read holds this session's only read lock, which means every
     * tick behind it waits too. Measured on a device during a daemon restart with the server down:
     * one request sat on its thirty-second deadline and the session showed nothing new the whole
     * time. A short deadline lets the next tick try the channel that is actually up.
     */
    /**
     * A short abort for a read taken while the server socket is down — except a cold history
     * read, which has nowhere else to go and is the one read a person is waiting on.
     *
     * The 5s bound exists so a dead server does not hold a session's read lock while the LAN
     * could answer. A first read has no LAN answer to fall back to (the daemon already said it
     * has no log), and the server commonly streams a full page for longer than that. Aborting it
     * left a freshly opened session on a spinner and asked the same slow request again. Its own
     * 60s deadline is the bound that matters there.
     */
    private serverReadOptions(coldStart = false): RequestInit | undefined {
        if (apiSocket.isConnected || apiSocket.connectionStatus === 'connecting' || coldStart) {
            return undefined;
        }
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 5_000);
        (timer as unknown as { unref?: () => void }).unref?.();
        return { signal: controller.signal };
    }

    /** Deadlines for in-flight server message reads, so `stopBackgroundWork` can clear them. */
    private messageReadDeadlines = new Map<string, ReturnType<typeof setTimeout>>();

    /**
     * The highest server-seq this App actually holds, per session — the server axis's watermark.
     *
     * Written only where server bytes were applied (this path and its fetch result); a daemon
     * read advancing its own counter must not move it, which is the whole point of the field:
     * the store's `newestSeq` cannot say this, because both channels write it.
     */
    private serverNewestSeq = new Map<string, number>();
    /**
     * The last seq the server itself reported for a session, learned from a server-served list.
     *
     * `session.seq` in the store cannot be trusted for the axis: when the server cannot answer,
     * the session list is served by a daemon, whose per-session counter is a different numbering.
     * This map remembers the server's number past such a fallback, so the up-to-date guard keeps
     * comparing like with like even while the list itself is daemon-numbered.
     */
    private serverSessionSeq = new Map<string, number>();
    /**
     * Which axis the session list in the store is currently numbered on. A daemon-served list
     * sets 'daemon', a server answer sets 'server'.
     */
    private sessionsListAxis: 'server' | 'daemon' = 'server';
    /**
     * When the eager roster last ran, and whether one is running.
     *
     * The roster is what puts a session on screen before the server's list arrives, but it is a
     * browse plus a request per machine: run on every list refresh it dominated the JS thread and
     * rewrote the session store several times a minute (measured: 180 roster answers and 576
     * channel resolutions in half an hour). One read a minute is enough to discover sessions.
     */
    private lastRosterFetchAt = 0;
    private rosterFetchInFlight = false;
    private static readonly ROSTER_FETCH_INTERVAL_MS = 60_000;
    /** When this sync instance began, for the one-time startup settle window. */
    private readonly syncStartedAt = Date.now();
    /** Keep relay roster confirmation off the startup relay load; first paint waits on none of it. */
    private static readonly STARTUP_SETTLE_MS = 10_000;
    /** Let the per-machine relay sockets settle before the direct roster read shares the relay. */
    private static readonly RELAY_ROSTER_CONFIRM_DELAY_MS = 15_000;
    /** The delayed direct relay read that confirms revision and tombstones after startup. */
    private relayRosterConfirmTimer: ReturnType<typeof setTimeout> | null = null;
    /** Opens the per-machine relay sockets after startup; first paint uses directory/server/LAN. */
    private relaySocketsSettleTimer: ReturnType<typeof setTimeout> | null = null;
    /**
     * A roster read queued because a machine said its log moved.
     *
     * The log itself is the daemon's transaction and this App does not replay it — but the moved
     * log is a statement that the *state* it projects has changed, and reading that state is the
     * App's business. Debounced because one write can produce several hints (a create and the
     * session's own reachable entry), and they all want the same answer.
     */
    private rosterRefreshTimer: ReturnType<typeof setTimeout> | null = null;
    private static readonly ROSTER_REFRESH_DEBOUNCE_MS = 2_000;

    /**
     * The server-axis position of a session, for guards and fetch anchors.
     *
     * When the list came from the server, its `seq` is exactly that and is always the freshest
     * such number this App has. When the list came from a daemon, the store's `seq` is on the
     * daemon's axis and comparing against it would be meaningless in both directions — the last
     * number the server itself reported is used instead, and zero (never seen) means "no basis
     * to skip a fetch", which is the only safe answer.
     */
    private serverAxisSeq(sessionId: string, storeSeq: number): number {
        if (this.sessionsListAxis === 'server') {
            return storeSeq;
        }
        return this.serverSessionSeq.get(sessionId) ?? 0;
    }

    private fetchMessages = async (sessionId: string) => {
        const sessionBeforeRead = getSession(sessionId);
        if (sessionBeforeRead && this.isHappyAgentSession(sessionBeforeRead)) {
            // Happy Harness history comes from the Agent API; the legacy session log is only
            // the CLI's durable mirror and must not be read or interpreted here.
            log.log(`💬 fetchMessages: skipping legacy history for Happy Harness session ${sessionId}`);
            return;
        }
        // The cached window first, outside the lock: this is the tap's first frame. The two
        // numbers are logged separately because they answer different questions: hydrate is the
        // tap's time to first content, the total is how long the read behind it took.
        const startedAt = performance.now();
        await this.hydrateSession(sessionId);
        const hydratedAt = performance.now();
        log.log(`💬 fetchMessages starting for session ${sessionId} - acquiring lock`);
        const lock = this.getSessionMessageLock(sessionId);
        const held = lock.heldFor(Date.now());
        if (held > Sync.STUCK_MESSAGE_LOCK_MS) {
            log.log(`💬 fetchMessages: resetting a message lock held ${Math.round(held / 1000)}s for ${sessionId}`);
            lock.reset();
        }
        const lockRequestedAt = Date.now();
        await lock.inLock(async () => {
            const waited = Date.now() - lockRequestedAt;
            if (waited > 500) {
                log.log(`💬 fetchMessages: waited ${waited}ms for the message lock (${sessionId})`);
            }
            const slot = await this.acquireMessageFetchSlot();
            log.log(`💬 fetchMessages: got lock for ${sessionId}`);
            try {
                // A channel is chosen per session, and everything after this point is the same
                // whichever one it was: the read's bytes go through `ingestChannelRead`.
                //
                // The daemon's channel is read on the daemon — but only while the daemon can serve
                // the session. A machine that is not running it answers nothing for it: the session
                // belongs to a process that lives elsewhere, or died, or has no log on that machine
                // at all. Polling there forever leaves the conversation at whatever the cache holds,
                // which is what a session that "will not load" is — and the server is the other
                // channel that session may be on, so a tick the daemon could not serve falls through
                // to it rather than returning with nothing.
                //
                // A pin is the one exception: it exists to make the daemon path testable, so it must
                // mean the daemon and nothing else.
                if (this.preferredChannel(sessionId) !== 'server') {
                    const skipDaemonUntil = this.daemonHistoryAbsentUntil.get(sessionId) ?? 0;
                    if (skipDaemonUntil > Date.now()) {
                        log.log(`📡 fetchMessages: daemon had no local history for ${sessionId}; reading the server copy`);
                    } else {
                        if (skipDaemonUntil > 0) this.daemonHistoryAbsentUntil.delete(sessionId);
                        const served = await this.fetchMessagesViaDaemon(sessionId);
                        if (served) {
                            this.daemonHistoryAbsentUntil.delete(sessionId);
                            log.log(
                                `💬 fetchMessages completed for ${sessionId} via daemon in ${Math.round(performance.now() - startedAt)}ms` +
                                ` (hydrate ${Math.round(hydratedAt - startedAt)}ms)`
                            );
                            return;
                        }
                        if (storage.getState().channelOverride[sessionId] !== undefined) {
                            // A pin chose this channel deliberately; it is the one place a read must
                            // not disagree with the selection.
                            log.log(`📡 fetchMessages: pinned daemon could not serve ${sessionId}; keeping the pin`);
                            return;
                        }
                        if (this.daemonReadOutcome.get(sessionId) === 'absent') {
                            // History is data, not transport. Remember only to skip the daemon for
                            // this legacy read and use the server copy; the session's channel,
                            // Agent API target and sends stay on the reachable transport.
                            this.daemonHistoryAbsentUntil.set(
                                sessionId,
                                Date.now() + Sync.DAEMON_HISTORY_ABSENT_TTL_MS,
                            );
                            log.log(`📡 fetchMessages: daemon has no local history for ${sessionId}; reading the server copy without changing channel`);
                            // Fall through to the server read below.
                        } else {
                            // Nothing answered there. That is a fact about the address, not about the
                            // session's channel; keep it and let the next tick try again.
                            log.log(`📡 fetchMessages: daemon did not answer for ${sessionId}; keeping the session's channel`);
                            return;
                        }
                    }
                }

                const encryption = this.encryption.getSessionEncryption(sessionId);
                if (!encryption) {
                    log.log(`💬 fetchMessages: Session encryption not ready for ${sessionId}, waiting for the key batch`);
                    this.messagesAwaitingEncryption.add(sessionId);
                    return;
                }

                const cachedLastSeq = this.sessionLastSeq.get(sessionId) ?? 0;
                const currentSession = getSession(sessionId);
                // The server's own numbering, and nothing else. The store's newestSeq mixes axes —
                // daemon reads and the daemon's session list both carry the daemon's counter —
                // so comparing it against the server's said "already up to date" about messages
                // this App had never seen (measured: local 3260 vs server 3082 on one session),
                // and anchoring a fetch from it asked the server for a position past its end,
                // which it answered with nothing. The server-axis watermark below is written
                // only by this path, so the comparison is at last apples to apples.
                const sessionSeq = this.serverAxisSeq(sessionId, currentSession?.seq ?? 0);
                const storedNewestSeq = this.serverNewestSeq.get(sessionId) ?? 0;

                // Without the server's own seq there is no way to ask for the latest page:
                // `after_seq=0` is the oldest page, and treating it as the present is how a
                // long conversation opened on its first messages and then refused to scroll.
                // The cache and the daemon can still answer; the server read waits for the
                // server-served list to say where its end is.
                if (sessionSeq <= 0) {
                    log.log(`💬 fetchMessages: no server seq for ${sessionId} yet; keeping the local window`);
                    return;
                }

                // Already up-to-date: skip the API call and loading indicator entirely.
                if (storedNewestSeq > 0 && storedNewestSeq >= sessionSeq && sessionSeq > 0) {
                    log.log(`💬 fetchMessages: already up-to-date for ${sessionId} (serverNewestSeq=${storedNewestSeq} >= serverSeq=${sessionSeq}), skipping fetch`);
                    return;
                }

                // Only show the loading indicator now that we know a network request is needed.
                // Cold-start uses the full-screen loader (isLoaded=false), not this bottom spinner.
                // Skip the spinner when the seq increment is caused by our own outgoing message
                // (already shown optimistically) — avoids a spurious flash while the send is in flight.
                const alreadyLoaded = getSessionMessages(sessionId)?.isLoaded ?? false;
                const hasPendingOutbox = (this.pendingOutbox.get(sessionId)?.length ?? 0) > 0;
                if (alreadyLoaded && !hasPendingOutbox) {
                    storage.getState().setFetching(sessionId, true);
                }

                // Always anchor to the latest 100 messages from session.seq.
                // If storedNewestSeq is recent (gap < 100), afterSeq = storedNewestSeq (incremental).
                // If storedNewestSeq is stale (gap > 100), afterSeq = sessionSeq - 100 (jump to latest).
                // Using the store's newestSeq (not sessionLastSeq) ensures a missed-message gap
                // is re-fetched from the last message actually in the list, not from a seq that
                // was only ever seen over the wire.
                const pageLimit = 100;
                const latestAnchor = Math.max(0, sessionSeq - pageLimit);
                const afterSeq = storedNewestSeq > 0
                    ? Math.max(storedNewestSeq, latestAnchor)
                    : latestAnchor;

                log.log(`💬 fetchMessages: requesting after_seq=${afterSeq} for ${sessionId} (storedNewestSeq=${storedNewestSeq}, sessionSeq=${sessionSeq})`);
                // The deadline covers the body as well as the request. The socket's own abort
                // stops a request that never answered, but a response that arrived and then
                // stalled mid-body is past it: nothing rejects the `json()` read, and a read that
                // neither completes nor fails holds this session's lock, fetch slot and sync for
                // as long as it sits there. Measured on a device against a sick server: one read
                // wedged a session for minutes with every later invalidate swallowed behind it.
                // The server knows a local-first session by its own id; the window/lock stay on
                // the row's stable uid, and only the URL crosses into the server's naming.
                const serverSessionId = this.serverIdForRow(sessionId);
                const read = (async () => {
                    const response = await apiSocket.request(
                        `/v3/sessions/${serverSessionId}/messages?after_seq=${afterSeq}&limit=${pageLimit}`,
                        this.serverReadOptions(storedNewestSeq === 0),
                    );
                    if (!response.ok) {
                        throw new Error(`Failed to fetch messages for ${sessionId}: ${response.status}`);
                    }
                    return await response.json() as V3GetSessionMessagesResponse;
                })();
                read.catch(() => { /* the race below may already have moved on */ });
                let data: V3GetSessionMessagesResponse;
                try {
                    data = await Promise.race([
                        read,
                        new Promise<never>((_, reject) => {
                            this.messageReadDeadlines.set(
                                sessionId,
                                // The server can spend tens of seconds streaming a full history
                                // page (measured ~35s for 100 messages on a long session). A
                                // deadline below that turned a slow answer into a failed read,
                                // and the retry started the same expensive request again.
                                setTimeout(() => reject(new Error('server read stalled past its deadline')), 60_000),
                            );
                        }),
                    ]);
                } finally {
                    const timer = this.messageReadDeadlines.get(sessionId);
                    if (timer) {
                        clearTimeout(timer);
                        this.messageReadDeadlines.delete(sessionId);
                    }
                }
                const messages = Array.isArray(data.messages) ? data.messages : [];

                let maxSeq = afterSeq;
                let minSeqInPage = afterSeq > 0 ? afterSeq + 1 : 1;
                for (const message of messages) {
                    if (message.seq > maxSeq) maxSeq = message.seq;
                    if (message.seq < minSeqInPage) minSeqInPage = message.seq;
                }

                const decryptedMessages = await encryption.decryptMessages(messages);
                const normalizedMessages: NormalizedMessage[] = [];
                for (let i = 0; i < decryptedMessages.length; i++) {
                    const decrypted = decryptedMessages[i];
                    if (!decrypted) continue;
                    let normalized = normalizeRawMessage(decrypted.id, decrypted.localId, decrypted.createdAt, decrypted.content);
                    if (!normalized) continue;
                    // Carry the server-assigned seq for cache dedup.
                    normalized = { ...normalized, seq: messages[i]?.seq };
                    // Session envelopes carry their own server-assigned localId (different from
                    // the original user message localId), so resolve by text for ALL user messages.
                    if (normalized.role === 'user') {
                        // A user message can be plain text or a block list (file attachments), and
                        // only the former carries `text` — read it through the discriminant.
                        const previewText = normalized.content.type === 'text' ? normalized.content.text : '';
                        const claimedLocalId = this.resolveLocalIdForIncoming(sessionId, normalized.id, previewText, decrypted.localId);
                        if (claimedLocalId) {
                            normalized = { ...normalized, localId: claimedLocalId };
                        }
                    }
                    normalizedMessages.push(normalized);

                    // The envelope's own time, not the server insertion time: a backlog flush can
                    // insert a message the CLI wrote minutes ago, and judging the boundary by the
                    // flush would let it close a turn that started after the original write.
                    this.applySessionThinkingFromRawContent(sessionId, decrypted.content, normalized.createdAt);
                    // A page can be a hundred entries and each one is a JSON parse plus the
                    // reducer's normalization — all on the JS thread. One hop per 25 bounds any
                    // interaction's wait to a chunk instead of the whole page (the daemon path
                    // was given the same treatment; this is the server path).
                    if ((i + 1) % 25 === 0) {
                        await yieldTask();
                    }
                }

                const heldWindowBeforePage = getSessionMessages(sessionId);
                const heldBeforePage = heldWindowBeforePage?.messages ?? [];
                const disposition = planServerPageApplication({
                    heldMessages: heldBeforePage,
                    pageMessages: normalizedMessages,
                    previousLastSeq: cachedLastSeq,
                });
                if (disposition === 'replace') {
                    // The latest page and the cached window are disjoint with a hole between
                    // them. Merging would draw one conversation across that hole and take its
                    // floor from the old window; the page becomes the window and paging back
                    // fills the range behind it.
                    const pageOldestSeq = minSeqOf(normalizedMessages);
                    const pageNewestSeq = maxSeqOf(normalizedMessages);
                    if (normalizedMessages.length > 1) {
                        const gaps = findMessageGaps(normalizedMessages);
                        if (gaps.length > 0) {
                            this.backfillMessageGaps(sessionId, gaps);
                        }
                    }
                    // A pending send is local UI, not part of the old range; replacing the
                    // window must not make the user's unsent bubble disappear. Carry its reducer
                    // identity too, or its echo would allocate a second bubble. If the page
                    // already carries the echo, the page's own copy settles it instead.
                    const pageKeys = new Set(normalizedMessages.map((message) => messageIdentityKey(message)));
                    const carriedPending = heldBeforePage.filter((message) =>
                        isPendingMessage(message) && !pageKeys.has(messageIdentityKey(message)));
                    storage.getState().replaceWindow(
                        sessionId,
                        normalizedMessages,
                        pageOldestSeq,
                        pageNewestSeq,
                        pageOldestSeq > 1,
                        carriedPending.length > 0
                            ? { messages: carriedPending, reducerState: heldWindowBeforePage?.reducerState }
                            : undefined,
                    );
                    this.scheduleCacheSave(sessionId);
                    log.log(
                        `💬 fetchMessages: ${sessionId} latest page [${pageOldestSeq}-${pageNewestSeq}] is disjoint from the held window; replacing it`,
                    );
                } else {
                    this.ingestChannelRead(sessionId, { messages: normalizedMessages });
                }
                // A fresh session has no hydrated cache; this page is its first loaded window.
                // Mark it loaded before the save below, which the guard would otherwise skip.
                if (normalizedMessages.length > 0) {
                    this.confirmedWindowSessions.add(sessionId);
                }
                storage.getState().applyMessagesLoaded(sessionId);

                // The server answered, so this session is back on the primary channel — stop the
                // polling an outage started.
                this.stopDaemonPolling(sessionId);

                this.sessionLastSeq.set(sessionId, maxSeq);

                // Determine pagination state. A cached hot window and this read's anchor need not
                // meet: the cache may hold rows 141-200 while the latest page carries 103-202, in
                // which case the held window really did grow older and the cache's previous edges
                // are now too narrow. `resolveWindowEdges` takes the floor from what is actually
                // held; see its comment for why preserving the cache's answer stalls scrollback.
                const stateAfterMerge = getSessionMessages(sessionId);
                const { oldestSeq, hasOlderMessages } = resolveWindowEdges({
                    heldMessages: stateAfterMerge?.messages ?? [],
                    previousOldestSeq: stateAfterMerge?.oldestSeq ?? 0,
                    previousHasOlderMessages: stateAfterMerge?.hasOlderMessages ?? false,
                    pageMinSeq: messages.length > 0 ? minSeqInPage : 0,
                    coldStart: cachedLastSeq === 0,
                });

                log.log(
                    `💬 fetchMessages completed for ${sessionId}: ${normalizedMessages.length} messages, ` +
                    `maxSeq=${maxSeq}, oldestSeq=${oldestSeq}, hasOlderMessages=${hasOlderMessages}, sessionSeq=${sessionSeq}, ` +
                    `in ${Math.round(performance.now() - startedAt)}ms (hydrate ${Math.round(hydratedAt - startedAt)}ms)`
                );

                // If we're still behind session.seq, kick off another fetch — but only if
                // the last re-invalidation wasn't too recent (debounce 2s) to avoid tight
                // spin-loops when the agent produces messages faster than fetches return.
                if (maxSeq < sessionSeq) {
                    const lastRevalidate = this.sessionLastFetchTime.get(sessionId) ?? 0;
                    const elapsed = Date.now() - lastRevalidate;
                    if (elapsed >= 2000) {
                        this.sessionLastFetchTime.set(sessionId, Date.now());
                        log.log(`💬 fetchMessages: still behind (maxSeq=${maxSeq} < sessionSeq=${sessionSeq}), re-invalidating`);
                        this.getMessagesSync(sessionId).invalidate();
                    } else {
                        log.log(`💬 fetchMessages: still behind but debounced (maxSeq=${maxSeq} < sessionSeq=${sessionSeq}, elapsed=${elapsed}ms), skipping re-invalidate`);
                    }
                }

                // Patch the window edges when this read established different ones. The hydrated
                // cache can be narrower (or claim less history) than the page just read, so the
                // cold/incremental distinction no longer decides whether the store needs the
                // correction; the empty patch is a no-op when both values already agree.
                if (stateAfterMerge) {
                    storage.getState().applyOlderMessages(sessionId, [], oldestSeq, hasOlderMessages);
                }

                // Update the high-water mark for the progress bar.
                storage.getState().setNewestSeq(sessionId, maxSeq);
                // The server axis moved: both the watermark of what is held and the last
                // position the server itself reported for this session. The latter is what the
                // up-to-date guard compares against while the session list is daemon-numbered.
                this.serverNewestSeq.set(sessionId, Math.max(this.serverNewestSeq.get(sessionId) ?? 0, maxSeq));
                this.serverSessionSeq.set(sessionId, Math.max(this.serverSessionSeq.get(sessionId) ?? 0, maxSeq));

                // --- Cache: persist once the page has settled ---
                // With the window this fetch established, not the store's — `applyMessages` does not
                // write `oldestSeq`/`hasOlderMessages`, so the store can still lag what the page
                // actually proved until `applyOlderMessages` above has run.
                void this.saveSessionCache(sessionId, {
                    lastSeq: maxSeq,
                    oldestSeq,
                    hasOlderMessages,
                });
            } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                log.log(`💬 fetchMessages failed for session ${sessionId}: ${msg}`);
                if (err instanceof Error && err.stack) {
                    log.log(`💬 fetchMessages stack: ${err.stack}`);
                }
                // Re-throw network/HTTP errors so InvalidateSync's backoff retries
                // automatically. This is the self-heal path: when the network comes
                // back (or the server recovers), the message sync retries on its own.
                // Logical errors (decrypt/normalize) are swallowed — retrying them
                // would spin forever without any chance of success.
                // A session committed to the server must not fall back, so a pin to `server`
                // actually proves something when it is used to test that the LAN stays out of the
                // way. Note this is the *pin*, not the preference: a session the preference puts
                // on the server should still reach for the LAN when the server fails, which is
                // how a machine that has just come onto the network gets picked up.
                const machineId = getSession(sessionId)?.metadata?.machineId;
                const now = Date.now();
                const daemonReadable = machineId !== undefined && this.channelDrivers().some(
                    (driver) => driver.channel !== 'server' && driver.accepts('read', machineId, now),
                );
                if (this.isRetryableMessageFetchError(err) && storage.getState().channelOverride[sessionId] !== 'server' && daemonReadable) {
                    // The server is unreachable. Before handing this over to the retry backoff,
                    // try the other channel: the daemon that owns this session keeps its own log
                    // of everything the session process saw, and it may be sitting on this very
                    // network. This is the channel switch, and it is driven by the failure itself
                    // rather than by a status flag — so it covers every reason the server can be
                    // unreachable, not just the ones a status enum happens to model.
                    try {
                        const read = await this.fetchSessionFromDaemon(sessionId);
                        if (read) {
                            log.log(`📡 fetchMessages: server unreachable — read ${read.messages.length} message(s) over the LAN for ${sessionId}`);
                            // The LAN only serves snapshots, so without this the session would
                            // freeze at the moment of the switch. Keep reading until the server
                            // answers again (stopped in the success path below).
                            this.startDaemonPolling(sessionId);
                        }
                    } catch (lanError) {
                        // The LAN is best-effort. A failure here must not mask the original error.
                        //
                        // Which endpoint was tried, because "Load failed" is what a webview says for
                        // every transport-level refusal — no CORS headers on the far side, an address
                        // on a network this device is not on, a port that is closed — and the three
                        // have nothing in common but the message. The route is what tells them apart.
                        const machineId = getSession(sessionId)?.metadata?.machineId;
                        const relay = machineId ? storage.getState().relayEndpoints[machineId]?.baseUrl : undefined;
                        const lan = machineId ? this.lanMachineConnections.get(machineId)?.baseUrl : undefined;
                        log.log(`📡 fetchMessages: fallback failed for ${sessionId} (machine ${machineId ?? '?'}, relay ${relay ?? '-'}, lan ${lan ?? '-'}, via ${this.preferredChannel(sessionId)}): ${String(lanError)}`);
                    }
                    // Still re-throw: the LAN log only covers what that process has seen since it
                    // started, so it supplements the server rather than replacing it, and the
                    // backoff keeps trying for the fuller channel.
                    throw err;
                }
            } finally {
                storage.getState().applyMessagesLoaded(sessionId);
                this.releaseMessageFetchSlot(slot);
            }
        });
    }

    /**
     * Fetch the next older page of messages (100 before the currently oldest loaded seq).
     * Called when the user scrolls to the top of the message list.
     */
    fetchOlderMessages = async (sessionId: string, opts?: { force?: boolean }): Promise<void> => {
        const sessionForRead = getSession(sessionId);
        if (sessionForRead && this.isHappyAgentSession(sessionForRead)) {
            return;
        }
        const stateNow = getSessionMessages(sessionId);
        const preferred = this.preferredChannel(sessionId);
        const pinned = storage.getState().channelOverride[sessionId] !== undefined;
        // A daemon log is only what its process saw. When it runs out, the server's copy may
        // still hold the rest of the conversation, so a daemon window is allowed to continue
        // through the server even though its own `hasOlderMessages` is false. A pin keeps the
        // daemon channel deliberate and does not fall through.
        const mayFallBackToServer = preferred !== 'server' && !pinned;
        log.log(
            `💬 fetchOlderMessages: ${sessionId} ` +
            `(hasOlder=${stateNow?.hasOlderMessages ?? false} loading=${stateNow?.isLoadingOlder ?? false} ` +
            `paused=${stateNow?.olderPaused ?? false} channel=${preferred})`,
        );
        if (!stateNow) return;
        if (stateNow.isLoadingOlder) return;
        if (!stateNow.hasOlderMessages && !mayFallBackToServer) return;
        if (stateNow.olderPaused && !opts?.force) return;
        if (opts?.force) {
            storage.getState().resumeOlder(sessionId);
        }
        // Claim the gate before the first await: the cache lookup below yields, and
        // `onEndReached` fires again across that yield if the flag is still false. Two
        // concurrent calls each read the same page and race the lock.
        storage.getState().setLoadingOlder(sessionId, true);
        storage.getState().setOlderError(sessionId, null);

        // The local cache is a page source in its own right. Opening reads only the newest
        // sixty rows, while the same save wrote up to five hundred; the rows immediately behind
        // the window are already reduced and contiguous, so reaching for the network before
        // asking them is what made a cached conversation spin on every scroll. The read is
        // bounded by the coverage edge the save wrote, so it cannot join two windows across a
        // gap.
        const oldestLoaded = stateNow.messages.length > 0
            ? stateNow.messages[stateNow.messages.length - 1]
            : null;
        if (oldestLoaded) {
            const cached = await loadOlderCachedMessages(
                sessionId,
                { createdAt: oldestLoaded.createdAt, messageId: messageIdentityKey(oldestLoaded) },
                100,
            );
            if (cached && cached.messages.length > 0) {
                // The cache page is contiguous in LOCAL order. Its server seqs only advance the
                // server cursor when they actually abut it; otherwise the page is shown, but
                // the server cursor stays where it was until a page that does abut arrives.
                const cachedOldestSeq = minSeqOf(cached.messages);
                const cachedNewestSeq = maxSeqOf(cached.messages);
                const abutsServerCursor = cachedNewestSeq === 0
                    || stateNow.oldestSeq === 0
                    || cachedNewestSeq >= stateNow.oldestSeq - 1;
                const newOldestSeq = abutsServerCursor && cachedOldestSeq > 0
                    ? cachedOldestSeq
                    : stateNow.oldestSeq;
                const hasOlder = cached.hasMore || stateNow.hasOlderMessages;
                const beforeVisible = stateNow.messages.length;
                storage.getState().applyCachedOlderMessages(sessionId, cached.messages, newOldestSeq, hasOlder);
                this.confirmedWindowSessions.add(sessionId);
                const afterVisible = getSessionMessages(sessionId)?.messages.length ?? beforeVisible;
                storage.getState().noteOlderPage(sessionId, afterVisible > beforeVisible);
                void this.saveSessionCache(sessionId, {
                    lastSeq: this.sessionLastSeq.get(sessionId) ?? 0,
                    oldestSeq: newOldestSeq,
                    hasOlderMessages: hasOlder,
                });
                return;
            }
        }

        // A session on a daemon channel scrolls back through the daemon's log first. Same window,
        // same prepend, different transport — the window fields and the UI gate are shared, so
        // only the page request differs. That log is not the durable history: when it has no more
        // pages, the server still might, and the window continues there below.
        if (preferred !== 'server') {
            const outcome = await this.fetchOlderViaDaemon(sessionId);
            if (outcome === 'has-older' || pinned) {
                return;
            }
        }

        storage.getState().setLoadingOlder(sessionId, true);

        const lock = this.getSessionMessageLock(sessionId);
        await lock.inLock(async () => {
            const slot = await this.acquireMessageFetchSlot();
            try {
                const encryption = this.encryption.getSessionEncryption(sessionId);
                if (!encryption) throw new Error(`Session encryption not ready for ${sessionId}`);

                let currentState = getSessionMessages(sessionId);
                if (!currentState) return;

                // The server cursor is a property of the oldest message we actually hold,
                // not of a cache row: the cache is ordered by our own message identity, and
                // its rows may have come from the daemon, where server seqs do not exist.
                // A daemon window that has run out of its own log has no cursor either; read the
                // server's newest page, merge it by identity into that window, and take the floor
                // of that page as the cursor. Refusing this left a restarted CLI's conversation
                // with a handful of messages and no way back into the server's older history.
                let oldestLoaded: Message | undefined = currentState.messages[currentState.messages.length - 1];
                let oldestSeq = oldestLoaded && typeof oldestLoaded.seq === 'number'
                    ? oldestLoaded.seq
                    : 0;
                if (oldestSeq === 0) {
                    log.log(`💬 fetchOlderMessages: no server cursor at the local boundary for ${sessionId}; reading the newest server page to anchor history`);
                    oldestSeq = await this.fetchServerAnchorPage(sessionId);
                    currentState = getSessionMessages(sessionId);
                    if (!currentState) return;
                    oldestLoaded = currentState.messages[currentState.messages.length - 1];
                    if (oldestSeq === 0) {
                        // The newest server page did not overlap the held window, so joining them
                        // would hide the range between. Stop paging here instead of spinning.
                        storage.getState().applyOlderMessages(
                            sessionId,
                            [],
                            currentState?.oldestSeq ?? 0,
                            false,
                        );
                        return;
                    }
                }
                if (oldestSeq <= 1) {
                    storage.getState().applyOlderMessages(sessionId, [], oldestSeq, false);
                    return;
                }
                // Align to the segment boundary that precedes oldestSeq so that:
                //  1. The new oldestSeq lands on a segment start after the fetch.
                //  2. The bitmap can mark the entire newly-loaded segment as cached.
                // olderAfterSeq targets the segment CONTAINING (oldestSeq-1), not oldestSeq itself,
                // which avoids re-fetching the current page when oldestSeq is already a segment start.
                // Example: oldestSeq=401 → target=400 → segment 3 (301-400) → afterSeq=300 → fetch 301-400.
                const alignedAfterSeq = olderAfterSeq(oldestSeq);
                log.log(`💬 fetchOlderMessages: requesting after_seq=${alignedAfterSeq} limit=100 for ${sessionId} (oldestSeq=${oldestSeq})`);

                const serverSessionId = this.serverIdForRow(sessionId);
                const response = await apiSocket.request(`/v3/sessions/${serverSessionId}/messages?after_seq=${alignedAfterSeq}&limit=100`);
                if (!response.ok) throw new Error(`Failed to fetch older messages: ${response.status}`);

                const data = await response.json() as V3GetSessionMessagesResponse;
                const messages = Array.isArray(data.messages) ? data.messages : [];

                // Keep only messages strictly before the current oldest to avoid overlap
                const olderApiMessages = messages.filter(m => m.seq < oldestSeq);

                // An empty page is the server saying there is nothing older; a page whose
                // newest seq is not adjacent would join two ranges across a hole, so it is
                // refused rather than merged.
                if (messages.length === 0) {
                    storage.getState().applyOlderMessages(sessionId, [], oldestSeq, false);
                    return;
                }
                const olderPageMaxSeq = maxSeqOf(olderApiMessages);
                if (olderPageMaxSeq > 0 && olderPageMaxSeq < oldestSeq - 1) {
                    log.log(`💬 fetchOlderMessages: refusing a disjoint page for ${sessionId} (page max ${olderPageMaxSeq}, cursor ${oldestSeq})`);
                    return;
                }

                // Compute new oldestSeq from the raw API messages (seq is always present there)
                let newOldestSeq = oldestSeq;
                for (const m of olderApiMessages) {
                    if (m.seq < newOldestSeq) newOldestSeq = m.seq;
                }

                const pageStartedAt = performance.now();
                const decryptedMessages = await encryption.decryptMessages(olderApiMessages);
                const normalizedMessages: NormalizedMessage[] = [];
                for (let i = 0; i < decryptedMessages.length; i++) {
                    const decrypted = decryptedMessages[i];
                    if (!decrypted) continue;
                    let normalized = normalizeRawMessage(decrypted.id, decrypted.localId, decrypted.createdAt, decrypted.content);
                    if (normalized) {
                        // The older window's next page is addressed by the oldest message's
                        // server seq. Without it the boundary has no cursor and the reader can
                        // only reload the newest page, which is the "cannot scroll past the
                        // first older page" failure on a long session.
                        normalized = { ...normalized, seq: olderApiMessages[i]?.seq };
                        normalizedMessages.push(normalized);
                    }
                    if ((i + 1) % 25 === 0) {
                        await yieldTask();
                    }
                }

                const newHasOlderMessages = newOldestSeq > 1;
                const decodeMs = Math.round(performance.now() - pageStartedAt);

                log.log(`💬 fetchOlderMessages: got ${normalizedMessages.length} older messages for ${sessionId}, newOldestSeq=${newOldestSeq}, hasMore=${newHasOlderMessages}, decode ${decodeMs}ms`);

                if (normalizedMessages.length > 1) {
                    const gaps = findMessageGaps(normalizedMessages);
                    if (gaps.length > 0) {
                        this.backfillMessageGaps(sessionId, gaps);
                    }
                }

                const beforeVisible = currentState.messages.length;
                const applyStartedAt = performance.now();
                storage.getState().applyOlderMessages(sessionId, normalizedMessages, newOldestSeq, newHasOlderMessages);
                if (normalizedMessages.length > 0) {
                    this.confirmedWindowSessions.add(sessionId);
                }
                const applyMs = Math.round(performance.now() - applyStartedAt);
                if (__DEV__ && applyMs >= 16) {
                    log.log(`💬 fetchOlderMessages: applied ${normalizedMessages.length} older messages in ${applyMs}ms for ${sessionId}`);
                }
                const afterVisible = getSessionMessages(sessionId)?.messages.length ?? beforeVisible;
                storage.getState().noteOlderPage(sessionId, afterVisible > beforeVisible);

                // Persist updated cache, with the window this page established.
                void this.saveSessionCache(sessionId, {
                    lastSeq: this.sessionLastSeq.get(sessionId) ?? 0,
                    oldestSeq: newOldestSeq,
                    hasOlderMessages: newHasOlderMessages,
                });
            } catch (err) {
                log.log(`💬 fetchOlderMessages failed for ${sessionId}: ${err}`);
                storage.getState().setOlderError(sessionId, err instanceof Error ? err.message : String(err));
            } finally {
                // In `finally`, because a path that returns early — a window that no longer wants
                // older messages — used to leave the flag set, and the spinner above the history
                // then turned for the life of the session with nothing loading.
                storage.getState().setLoadingOlder(sessionId, false);
                this.releaseMessageFetchSlot(slot);
            }
        });
    }

    /**
     * Ask the owning machine for the counters a gap names.
     *
     * A missing `n` is a record the author wrote and this reader does not have; the machine that
     * wrote it is the authority on whether it exists, and its log carries the plaintext `(site, n)`
     * mirror precisely so this can be answered without the server's sequence. The server stays a
     * delivery channel, never the place a gap is addressed.
     *
     * A gap the machine cannot fill is a real loss, and asking again will not change it. The
     * signature is remembered for a while, so a loss does not become a loop.
     */
    private backfillMessageGaps(sessionId: string, gaps: readonly SessionMessageGap[]): void {
        const targets = gaps.filter((gap) => gap.missing.length > 0).slice(0, 2);
        if (targets.length === 0 || this.gapBackfillSessions.has(sessionId)) {
            return;
        }
        const now = Date.now();
        const fresh = targets.filter((gap) => {
            const key = `${sessionId}|${gap.site}|${gap.missing[0]}-${gap.missing[gap.missing.length - 1]}`;
            const attemptedAt = this.gapBackfillAttempts.get(key);
            if (attemptedAt !== undefined && now - attemptedAt < Sync.GAP_BACKFILL_COOLDOWN_MS) {
                return false;
            }
            this.gapBackfillAttempts.set(key, now);
            return true;
        });
        if (fresh.length === 0) {
            return;
        }
        this.gapBackfillSessions.add(sessionId);
        void (async () => {
            try {
                for (const gap of fresh) {
                    await this.readGapFromMachine(sessionId, gap);
                }
            } catch (error) {
                log.log(`🕳️ gap backfill ${sessionId} failed: ${String(error)}`);
            } finally {
                this.gapBackfillSessions.delete(sessionId);
            }
        })();
    }

    /** One writer's missing counters, read from the machine that wrote them. */
    private async readGapFromMachine(sessionId: string, gap: SessionMessageGap): Promise<void> {
        const fromN = gap.missing[0];
        const toN = gap.missing[gap.missing.length - 1];
        const read = await this.readOverLan(sessionId, { kind: 'range', site: gap.site, fromN, toN });
        if (!read || read.messages.length === 0) {
            log.log(`🕳️ gap ${sessionId}: ${gap.site} [${gap.missing.join(',')}] — the machine has no such entries`);
            return;
        }
        log.log(`🕳️ gap ${sessionId}: ${gap.site} [${gap.missing.join(',')}] — ${read.messages.length} entries from the machine`);
        this.applyMessages(sessionId, read.messages);
        this.scheduleCacheSave(sessionId);
    }

    /**
     * Puts a server cursor on a window that only carries daemon messages.
     *
     * The daemon's log is not the durable history: a CLI process that restarted holds only what
     * it has seen since. Its page has no server `seq`, so the App cannot ask the server for the
     * rows behind it. Reading the newest server page — addressed by the session's server seq —
     * and merging it by message identity gives the window those coordinates and, when the page
     * overlaps what is held, makes the rest of the server history reachable through the ordinary
     * older-page path.
     *
     * Returns the page's floor, or 0 when no page can be joined. A page with no shared message is
     * never merged: joining two disjoint ranges would hide everything between them.
     */
    private async fetchServerAnchorPage(sessionId: string): Promise<number> {
        const session = getSession(sessionId);
        const serverSeq = this.serverAxisSeq(sessionId, session?.seq ?? 0);
        if (serverSeq <= 0) {
            return 0;
        }
        const encryption = this.encryption.getSessionEncryption(sessionId);
        if (!encryption) {
            return 0;
        }
        const afterSeq = Math.max(0, serverSeq - 100);
        const serverSessionId = this.serverIdForRow(sessionId);
        const response = await apiSocket.request(
            `/v3/sessions/${serverSessionId}/messages?after_seq=${afterSeq}&limit=100`,
            this.serverReadOptions(),
        );
        if (!response.ok) {
            throw new Error(`Failed to anchor older messages for ${sessionId}: ${response.status}`);
        }
        const data = await response.json() as V3GetSessionMessagesResponse;
        const raw = Array.isArray(data.messages) ? data.messages : [];
        if (raw.length === 0) {
            return 0;
        }

        const decryptedMessages = await encryption.decryptMessages(raw);
        const normalized: NormalizedMessage[] = [];
        for (let i = 0; i < decryptedMessages.length; i++) {
            const decrypted = decryptedMessages[i];
            if (!decrypted) continue;
            let message = normalizeRawMessage(decrypted.id, decrypted.localId, decrypted.createdAt, decrypted.content);
            if (!message) continue;
            message = { ...message, seq: raw[i]?.seq };
            if (message.role === 'user') {
                const previewText = message.content.type === 'text' ? message.content.text : '';
                const claimedLocalId = this.resolveLocalIdForIncoming(sessionId, message.id, previewText, decrypted.localId);
                if (claimedLocalId) {
                    message = { ...message, localId: claimedLocalId };
                }
            }
            normalized.push(message);
            if ((i + 1) % 25 === 0) {
                await yieldTask();
            }
        }
        if (normalized.length === 0) {
            return 0;
        }

        const held = getSessionMessages(sessionId)?.messages ?? [];
        if (held.length > 0) {
            const heldIdentities = new Set(held.map((message) => messageIdentityKey(message)));
            const overlaps = normalized.some((message) => heldIdentities.has(messageIdentityKey(message)));
            if (!overlaps) {
                log.log(`💬 fetchServerAnchorPage: newest server page does not overlap the held window for ${sessionId}; not joining`);
                return 0;
            }
        }

        const pageMinSeq = minSeqOf(normalized);
        const pageMaxSeq = maxSeqOf(normalized);
        storage.getState().applyWindow(sessionId, normalized, pageMinSeq, pageMaxSeq, pageMinSeq > 1);
        this.confirmedWindowSessions.add(sessionId);
        this.serverNewestSeq.set(sessionId, Math.max(this.serverNewestSeq.get(sessionId) ?? 0, pageMaxSeq));
        this.serverSessionSeq.set(sessionId, Math.max(this.serverSessionSeq.get(sessionId) ?? 0, pageMaxSeq));
        const merged = getSessionMessages(sessionId);
        void this.saveSessionCache(sessionId, {
            lastSeq: Math.max(this.sessionLastSeq.get(sessionId) ?? 0, pageMaxSeq),
            oldestSeq: merged?.oldestSeq ?? pageMinSeq,
            hasOlderMessages: merged?.hasOlderMessages ?? pageMinSeq > 1,
        });
        log.log(`💬 fetchServerAnchorPage: merged ${normalized.length} server messages into ${sessionId} (floor ${pageMinSeq})`);
        return pageMinSeq;
    }

    /**
     * Whether the server may hold history this daemon window does not.
     *
     * True only while the window has no server coordinate: once a server page has been merged,
     * its floor answers the question on the server's own axis. A session that has never reached
     * the server (seq 0) has nowhere else to read.
     */
    private serverProbablyHasOlder(sessionId: string): boolean {
        const state = getSessionMessages(sessionId);
        if (!state || state.oldestSeq > 0) {
            return false;
        }
        return this.serverMayHaveHistory(sessionId);
    }

    /** Whether this session has ever reached the server, so its durable copy may hold history. */
    private serverMayHaveHistory(sessionId: string): boolean {
        const session = getSession(sessionId);
        return this.serverAxisSeq(sessionId, session?.seq ?? 0) > 0;
    }

    /** Happy Harness keeps sub-agent streams in the same file; read the main thread separately. */
    private mainThreadReadFor(sessionId: string): boolean {
        const flavor = getSession(sessionId)?.metadata?.flavor;
        return flavor === 'happy-agent' || flavor === 'happy';
    }

    /**
     * Scrolls back one page through the daemon's log.
     *
     * The anchor comes from the read that established the window — every daemon page carries both
     * of its edges — so this needs no seq arithmetic: the log is addressed by position, and the
     * position of the page before this one is what the last read already handed back. A session
     * whose window came from the cache and has never been read in this process has no anchor yet,
     * so the first scroll reads the newest page to establish one before walking back from it.
     */
    private async fetchOlderViaDaemon(sessionId: string): Promise<'has-older' | 'exhausted' | 'unavailable'> {
        storage.getState().setLoadingOlder(sessionId, true);
        let outcome: 'has-older' | 'exhausted' | 'unavailable' = 'unavailable';
        const lock = this.getSessionMessageLock(sessionId);
        await lock.inLock(async () => {
            const slot = await this.acquireMessageFetchSlot();
            try {
                if (!this.daemonLinks.has(sessionId)) {
                    await this.fetchSessionFromDaemon(sessionId);
                }
                const link = this.daemonLinks.get(sessionId);
                const machineKey = link ? this.getMachineKey(link.machineId) : null;
                if (!link || !machineKey) {
                    outcome = 'unavailable';
                    return;
                }
                if (!link.hasOlder) {
                    // The daemon's own log is spent. The caller may continue on the server.
                    outcome = 'exhausted';
                    return;
                }
                // Paging back stays on the route the window was read over — that is the address
                // this session is known to answer at — and the candidate list puts it first.
                const attempt = await readSessionOverLan({
                    sessionId: this.daemonSessionIdForRow(sessionId),
                    machineId: link.machineId,
                    accountPublicKey: this.encryption.contentDataKey,
                    machineKey,
                    encryption: this.encryption,
                    page: { kind: 'older', before: link.older },
                    ...(this.mainThreadReadFor(sessionId) ? { mainThread: true } : {}),
                    connection: link.connection,
                    candidates: this.readCandidates(link.machineId, [link.connection.route]),
                });
                const read = attempt.kind === 'read' ? attempt.read : null;
                // The same accounting the forward read does. Paging back is how a machine gets read
                // again after a quiet spell, and it used to be the one path that learned nothing
                // from what it found — so an address that failed here was not held against it, and
                // one that answered was not credited.
                if (attempt.kind === 'unreachable' && attempt.baseUrl) {
                    storage.getState().candidateFailed(link.machineId, link.connection.route, attempt.baseUrl);
                } else if (attempt.kind === 'read') {
                    storage.getState().candidateSucceeded(link.machineId, attempt.read.connection.route, attempt.read.connection.baseUrl);
                }
                if (!read) {
                    outcome = 'unavailable';
                    return;
                }
                this.daemonLinks.set(sessionId, { ...link, older: read.older, hasOlder: read.hasOlder });
                if (read.messages.length > 1) {
                    const gaps = findMessageGaps(read.messages);
                    if (gaps.length > 0) {
                        this.backfillMessageGaps(sessionId, gaps);
                    }
                }
                // A daemon page has no server seq. When its own log ends, the window is not
                // necessarily the whole conversation — the server's durable copy may continue
                // behind it — so the gate stays open until a server page supplies a floor.
                const hasOlder = read.hasOlder || this.serverProbablyHasOlder(sessionId);
                const oldestSeq = read.messages.length > 0
                    ? minSeqOf(read.messages)
                    : getSessionMessages(sessionId)?.oldestSeq ?? 0;
                const beforeVisible = getSessionMessages(sessionId)?.messages.length ?? 0;
                if (read.reset) {
                    // The daemon did not honour the requested older anchor. This page is a
                    // range of its own, not a predecessor of the held window; replacing is
                    // the only merge that cannot leave a hole between the two.
                    const newestSeq = maxSeqOf(read.messages);
                    const existingWindow = getSessionMessages(sessionId);
                    const pageKeys = new Set(read.messages.map((message) => messageIdentityKey(message)));
                    const carriedPending = (existingWindow?.messages ?? []).filter((message) =>
                        isPendingMessage(message) && !pageKeys.has(messageIdentityKey(message)));
                    storage.getState().replaceWindow(
                        sessionId,
                        read.messages,
                        oldestSeq,
                        newestSeq,
                        hasOlder,
                        carriedPending.length > 0
                            ? { messages: carriedPending, reducerState: existingWindow?.reducerState }
                            : undefined,
                    );
                } else {
                    storage.getState().applyOlderMessages(sessionId, read.messages, oldestSeq, hasOlder);
                }
                if (read.messages.length > 0) {
                    this.confirmedWindowSessions.add(sessionId);
                }
                const afterVisible = getSessionMessages(sessionId)?.messages.length ?? beforeVisible;
                storage.getState().noteOlderPage(sessionId, afterVisible > beforeVisible);
                void this.saveSessionCache(
                    sessionId,
                    { lastSeq: this.sessionLastSeq.get(sessionId) ?? 0, oldestSeq, hasOlderMessages: hasOlder },
                    // The anchor describes the daemon's own log, not the server fallback gate.
                    { machineId: link.machineId, cursor: link.cursor, floor: read.older, hasOlder: read.hasOlder },
                );
                outcome = read.hasOlder ? 'has-older' : 'exhausted';
                log.log(`📡 fetchOlderViaDaemon: ${read.messages.length} older read for ${sessionId} (hasOlder=${read.hasOlder}, serverFallback=${hasOlder && !read.hasOlder})`);
            } catch (error) {
                log.log(`📡 fetchOlderViaDaemon failed for ${sessionId}: ${String(error)}`);
                storage.getState().setOlderError(sessionId, error instanceof Error ? error.message : String(error));
                outcome = 'unavailable';
            } finally {
                // Every outcome clears the gate: a successful page used to
                // leave it set, so the next `onEndReached` returned early and
                // the conversation stopped paging after the first page.
                storage.getState().setLoadingOlder(sessionId, false);
                this.releaseMessageFetchSlot(slot);
            }
        });
        return outcome;
    }

    private registerPushToken = async () => {
        log.log('registerPushToken');
        // Only register on mobile platforms
        if (Platform.OS === 'web') {
            return;
        }

        // Request permission
        const { status: existingStatus } = await Notifications.getPermissionsAsync();
        let finalStatus = existingStatus;
        log.log('existingStatus: ' + JSON.stringify(existingStatus));

        if (existingStatus !== 'granted') {
            const { status } = await Notifications.requestPermissionsAsync();
            finalStatus = status;
        }
        log.log('finalStatus: ' + JSON.stringify(finalStatus));

        if (finalStatus !== 'granted') {
            console.log('Failed to get push token for push notification!');
            return;
        }

        // Get push token
        const projectId = Constants?.expoConfig?.extra?.eas?.projectId ?? Constants?.easConfig?.projectId;

        const tokenData = await Notifications.getExpoPushTokenAsync({ projectId });
        log.log('tokenData: ' + JSON.stringify(tokenData));

        // Register with server
        try {
            await registerPushToken(this.credentials, tokenData.data);
            log.log('Push token registered successfully');
        } catch (error) {
            log.log('Failed to register push token: ' + JSON.stringify(error));
        }
    }

    private subscribeToUpdates = () => {
        // Subscribe to message updates
        apiSocket.onMessage('update', this.handleUpdate.bind(this));
        apiSocket.onMessage('ephemeral', this.handleEphemeralUpdate.bind(this));

        // Subscribe to connection state changes
        this.reconnectedCleanup = apiSocket.onReconnected(() => {
            log.log('🔌 Socket reconnected');
            // Only a gap long enough to have missed events is worth refetching everything. The
            // server socket can flap every few seconds (observed on a device), and invalidating
            // the session list, the machine list and four side syncs on each flap kept the JS
            // thread busy exactly when a conversation was being opened — the navigation waited
            // behind work that the next event or the periodic refresh would have done anyway.
            const downFor = Date.now() - (storage.getState().socketLastDisconnectedAt ?? 0);
            // The list is always re-read, however short the outage. A `new-session` push that
            // arrived while the socket was down is gone for good, and the periodic refresh that
            // would eventually cover it runs every five minutes and is skipped entirely when the
            // person has been idle — which is exactly the "a session I created in another client
            // does not appear here" shape. One delta request behind a 30s cooldown is the cheap
            // half of this handler; the side syncs below are the expensive half and keep the gap
            // threshold.
            this.lastDesktopSessionRefreshAt = Date.now();
            this.sessionsSync.invalidate();
            if (downFor >= Sync.RECONNECT_REFRESH_MS) {
                this.machinesSync.invalidate();
                this.artifactsSync.invalidate();
                this.friendsSync.invalidate();
                this.friendRequestsSync.invalidate();
                this.feedSync.invalidate();
            }
            // Refresh the session the user is looking at, and only that one.
            //
            // This used to fan out over every session the store reports as *active*, which in this
            // fork never means "the agent is running" — `active` is set from the session online
            // flag, so with a daemon on the LAN keeping every session online it matched all of
            // them. On a cold start that was 38 sessions each hydrating from SQLite at once, and
            // because expo-sqlite serialises everything down one connection, a single-row read was
            // measured at ~1.3s purely from queueing behind the rest. The session the user was
            // actually opening was at the back of that queue, which is the blank conversation
            // after the navigation animation.
            //
            // Scoping it down loses nothing. A session that is not loaded yet hydrates from cache
            // when it is opened (`onSessionVisible`), and one that is already loaded receives
            // anything new over the socket — `new-message` updates are applied whether or not the
            // session is on screen.
            if (this.currentVisibleSessionId) {
                this.getMessagesSync(this.currentVisibleSessionId).invalidate();
                if (!this.gitStatusPublished(this.currentVisibleSessionId)) {
                    gitStatusSync.invalidate(this.currentVisibleSessionId);
                }
            }
            for (const sync of this.sendSync.values()) {
                sync.invalidate();
            }
            this.recoverPendingOutbox();
        });
    }

    private handleUpdate = async (update: unknown) => {
        traceUpdate(() => `🔄 Sync: handleUpdate called with: ${JSON.stringify(update).substring(0, 300)}`);
        const validatedUpdate = ApiUpdateContainerSchema.safeParse(update);
        if (!validatedUpdate.success) {
            console.log('❌ Sync: Invalid update received:', validatedUpdate.error);
            console.error('❌ Sync: Invalid update data:', update);
            return;
        }
        const updateData = validatedUpdate.data;
        traceUpdate(() => `🔄 Sync: Validated update type: ${updateData.body.t}`);

        if (updateData.body.t === 'new-message') {

            // The server names a local-first session differently from the row the App holds;
            // resolve to the one row/live store before touching encryption or messages.
            const sid = this.rowIdForServerId(updateData.body.sid);

            // Get encryption
            const encryption = this.encryption.getSessionEncryption(sid);
            if (!encryption) {
                // Session encryption not yet initialized (e.g. cache hasn't restored keys,
                // or a previous fetchSessions cooldown-blocked the recovery). Force-refetch
                // now to decrypt the dataEncryptionKey from the server response. Without
                // 'force' the cooldown would silently drop the recovery and leave the app
                // permanently unable to decrypt messages for this session.
                if (!this._loggedMissingSessionForSid.has(sid)) {
                    this._loggedMissingSessionForSid.add(sid);
                    log.log(`Session ${sid} not found (refetching sessions)`);
                }
                this.fetchSessions(true);
                return;
            }

            // Decrypt message
            let lastMessage: NormalizedMessage | null = null;
            let didFastPath = false;
            if (updateData.body.message) {
                // Fast ack: if the incoming localId matches a pending sent message,
                // this is our own user message echo. Ack it without decrypting.
                const incomingLocalId = (updateData.body as { message: { localId?: string | null } }).message.localId ?? undefined;
                if (incomingLocalId && this.claimSentMessageLocalIdByValue(sid, incomingLocalId)) {
                    // Fast-ack: mark as acked (green). Only the CLI pop echo
                    // (via echoedMessageId in session-protocol user text) removes.
                    storage.getState().markOutboxMessageAcked(incomingLocalId);
                    const session2 = getSession(sid);
                    if (session2) {
                        this.applySessions([{ ...session2, updatedAt: updateData.createdAt, seq: updateData.body.message.seq }]);
                    }
                    this.sessionLastSeq.set(sid, updateData.body.message.seq);
                    didFastPath = true;
                } else {
                    const decrypted = await encryption.decryptMessage(updateData.body.message);
                    if (decrypted) {
                        lastMessage = normalizeRawMessage(decrypted.id, decrypted.localId, decrypted.createdAt, decrypted.content);

                        // Filter A2A inbox notification messages from appearing as user bubbles.
                        // Server-sent notifications have origin='a2a' and text starts with "A2A inbox".
                        if (lastMessage && lastMessage.role === 'user' && lastMessage.meta?.origin === 'a2a'
                            && (lastMessage as any).content?.text?.startsWith?.('A2A inbox')) {
                            lastMessage = null;
                        }

                        // CLI pop echo: mark as delivered (green check) via echoedMessageId.
                        // Also set localId so the reducer deduplicates with the optimistic bubble.
                        const echoedId = lastMessage?.meta?.echoedMessageId;
                        if (echoedId) {
                            storage.getState().markOutboxMessageDelivered(echoedId);
                            if (lastMessage && lastMessage.role === 'user') {
                                lastMessage = { ...lastMessage, localId: echoedId };
                                this.claimedServerMessageIds.set(lastMessage.id, echoedId);
                            }
                        } else if (lastMessage && lastMessage.role === 'user') {
                            // See the block-list note above: only the plain-text variant has `text`.
                            const previewText = lastMessage.content.type === 'text' ? lastMessage.content.text : '';
                            const claimedLocalId = this.resolveLocalIdForIncoming(sid, lastMessage.id, previewText, decrypted.localId);
                            if (claimedLocalId) {
                                lastMessage = { ...lastMessage, localId: claimedLocalId };
                            }
                        }
                        // Carry the server coordinate onto the live message too, so it can be
                        // ordered/paged and joined to the cached window at its sequence seam.
                        if (lastMessage && typeof updateData.body.message.seq === 'number') {
                            lastMessage = { ...lastMessage, seq: updateData.body.message.seq };
                        }
                    }

                    const thinkingPatch = this.applySessionThinkingFromRawContent(
                        sid,
                        decrypted?.content,
                        // `lastMessage.createdAt` is the envelope's own time. The server's
                        // `updateData.createdAt` is only when it stored the message — an outbox
                        // catch-up can be minutes late and must not end a newer turn.
                        lastMessage?.createdAt ?? updateData.createdAt,
                    );
                    const shouldClearThinking = thinkingPatch?.thinking === false;

                    const session = getSession(sid);
                    if (session) {
                        this.applySessions([{
                            ...session,
                            updatedAt: updateData.createdAt,
                            seq: updateData.body.message.seq,
                        }]);
                    } else {
                        // Fetch sessions again if we don't have this session.
                        // Force-bypass cooldown: the message was already decrypted but the
                        // session is missing from storage — waiting 30s is unacceptable.
                        this.fetchSessions(true);
                    }

                    // Fast-path: apply message directly when seq is strictly consecutive.
                    // Lenient path: when there is a seq gap (e.g. session-protocol mode where
                    // the raw user message occupies a seq slot but normalizes to null), still
                    // enqueue the message immediately so it appears in the UI without waiting
                    // for fetchMessages. fetchMessages is still triggered to fill any real gaps;
                    // the reducer's messageIds deduplication handles re-delivery of the same msg.
                    const currentLastSeq = this.sessionLastSeq.get(sid);
                    const incomingSeq = updateData.body.message.seq;
                    // The channel is one answer, for reads *and* writes. A push from the server says
                    // what the server's log holds; when this session is served by a daemon, the
                    // server's copy is a second source writing the same conversation into the same
                    // store — the duplicates measured at 1793527483300 came from exactly that: two
                    // writers, no shared identity between a server id and the log's local id.
                    const channelCarriesMessages = this.preferredChannel(sid) === 'server';
                    const isFastPath = lastMessage !== null && currentLastSeq !== undefined && incomingSeq === currentLastSeq + 1;
                    if (isFastPath && lastMessage && channelCarriesMessages) {
                        traceUpdate(() => `🔄 Sync: Applying message (fast path): ${JSON.stringify(lastMessage).substring(0, 300)}`);
                        this.enqueueMessages(sid, [lastMessage]);
                        this.sessionLastSeq.set(sid, incomingSeq);
                        // Advance the store's newestSeq so fetchMessages' up-to-date check
                        // reflects messages actually applied (not just seen on the wire).
                        storage.getState().setNewestSeq(sid, incomingSeq);
                        didFastPath = true;
                    } else {
                        // Seq gap → trigger fetch to fill missing messages.
                        // Skip invalidate when the message normalized to null — the gap is
                        // caused by a null-normalized message (e.g. session-protocol user msg),
                        // not by actual missing data, so no fetch is needed.
                        //
                        // And skip it on a daemon channel, where this fetch is not the cheap no-op
                        // it is on the server: that path checks "am I already up to date" before
                        // asking, while the daemon branch reads before it can know. Every pushed
                        // message would therefore cost a read that finds nothing, because the
                        // message was just applied — the daemon's own `log-grew` hint, sent after
                        // a burst, is what fills a frame the socket actually missed.
                        if (lastMessage && channelCarriesMessages) {
                            this.getMessagesSync(sid).invalidate();
                        }
                        // Enqueue immediately so the UI updates without waiting for fetchMessages.
                        // Neither sessionLastSeq nor newestSeq is advanced here — the gap must
                        // be filled by fetchMessages before the store is considered caught up.
                        if (lastMessage && channelCarriesMessages) {
                            traceUpdate(() => `🔄 Sync: Applying message (lenient path, seq gap): ${JSON.stringify(lastMessage).substring(0, 300)}`);
                            this.enqueueMessages(sid, [lastMessage]);
                        }
                    }
                    // Refresh git status only when turn is done (ready), not on every mutable tool
                    // result — and not at all for a session whose CLI publishes it: the last tool
                    // result already scheduled a fresh one.
                    if (shouldClearThinking && !this.gitStatusPublished(sid)) {
                        gitStatusSync.invalidate(sid);
                    }

                    // When the agent responds, clean up acked outbox entries for this session.
                    // The server already received and processed our message(s) — any sending/acked
                    // entries should be removed since the agent turn is now producing output.
                    if (lastMessage && lastMessage.role !== 'user') {
                        // The answer arrived through the live channel; no reconciliation needed.
                        this.cancelReplyReconcile(sid);
                        storage.getState().removeOutboxEntriesForSession(sid);
                    }
                }
            }

            // Fast path already applied the message and updated sessionLastSeq —
            // nothing more to read.
            //
            // A push says this session changed, not that anyone is looking at it. Calling
            // onSessionVisible here made every pushed message of every active session claim to be
            // the screen: it moved the scheduler's poll, re-ran the voice focus announcement
            // ("Session became focused" for conversations not on screen, several times a second),
            // refreshed git status and the session list. On a device with two agents running that
            // was a continuous stream of work on a thread the screen was waiting for.
            // Only the server channel needs a read here. On a daemon channel the push itself was
            // applied above and the daemon sends its own `log-grew` hint for a frame the socket
            // missed — reading on every push cost a full page per message (measured: a read per
            // 300ms per active session, each one a store write and a re-render of the list).
            if (!didFastPath && this.preferredChannel(sid) === 'server') {
                this.readScheduler.wake(sid, 'push');
            }

        } else if (updateData.body.t === 'new-session') {
            log.log('🆕 New session update received');
            const { id, createdAt, updatedAt } = updateData.body;
            if (id && createdAt && updatedAt) {
                // 1. Immediately insert a lightweight placeholder so the session
                //    appears in the list without waiting for any network round-trip.
                //    Minimal metadata with path set to a sentinel so getSessionName
                //    renders a localized "Creating…" label instead of "unknown".
                //
                // A local-first row is already on screen under its uid, and this event carries
                // only the server's name for it; inserting a second placeholder would draw one
                // session twice until a delta fetch could undo it. The delta fetch below maps
                // the server record into the existing row by uid.
                const localFirstPending = Object.values(getSessions()).some((session) =>
                    session.origin === 'daemon' && session.serverSessionId === undefined);
                try {
                    if (localFirstPending) {
                        throw new Error('local-first row already present');
                    }
                    storage.getState().applySessions([{
                        id,
                        seq: 0,
                        createdAt: createdAt,
                        updatedAt: updatedAt,
                        active: true,
                        activeAt: createdAt,
                        metadata: {
                            path: '​creating​', // zero-width-space sentinel
                            host: '',
                        } as any,
                        metadataVersion: 0,
                        agentState: null,
                        agentStateVersion: 0,
                        thinking: false,
                        thinkingAt: 0,
                        presence: 'online' as const,
                    }]);
                } catch { /* best-effort placeholder */ }

            }
            // 2. Full list sync via delta fetch picks up the new session's metadata.
            //    /v1/sessions/{id} was removed; delta is the canonical path.
            this.sessionsSync.invalidate();
        } else if (updateData.body.t === 'delete-session') {
            log.log('🗑️ Delete session update received');
            const serverSessionId = updateData.body.sid;
            const sessionId = this.rowIdForServerId(serverSessionId);

            // Remove session from storage
            storage.getState().deleteSession(sessionId);
            this.agentWire.forget(sessionId);
            this.agentApi.forget(sessionId);

            // Remove encryption keys from memory. A local-first row may have been registered
            // under both names; neither should survive the deletion.
            this.encryption.removeSessionEncryption(sessionId);
            if (serverSessionId !== sessionId) {
                this.encryption.removeSessionEncryption(serverSessionId);
            }

            // Remove from project manager
            projectManager.removeSession(sessionId);

            // Clear any cached git status
            gitStatusSync.clearForSession(sessionId);
            this.messagesSync.delete(sessionId);
            this.sendSync.delete(sessionId);
            this.pendingOutbox.delete(sessionId);
            this.sessionLastSeq.delete(sessionId);
            this.serverNewestSeq.delete(sessionId);
            this.serverSessionSeq.delete(sessionId);
            this.sentMessageLocalIds.delete(sessionId);
            // claimedServerMessageIds is keyed by serverId not sessionId, so we can't easily
            // bulk-delete by session. It's small and self-limiting (only live claims), so just
            // leave entries to expire naturally (they'll never match again after session deletion).
            this.sessionMessageLocks.delete(sessionId);
            this.hydratedSessions.delete(sessionId);
            this.hydratingSessions.delete(sessionId);
            this.confirmedWindowSessions.delete(sessionId);
            this.sessionMessageQueue.delete(sessionId);
            this.sessionQueueProcessing.delete(sessionId);

            // Clear local message cache for the deleted session
            void clearMessageCache(sessionId);

            log.log(`🗑️ Session ${sessionId} deleted from local storage`);
        } else if (updateData.body.t === 'update-session') {
            const id = this.rowIdForServerId(updateData.body.id);
            const session = getSession(id);
            if (session) {
                // Get session encryption
                const sessionEncryption = this.encryption.getSessionEncryption(id);
                if (!sessionEncryption) {
                    // Encryption key not yet initialised for this session — the cache may
                    // have been missing the key or a previous fetch may have been cooldown-blocked.
                    // Force-fetch sessions to recover rather than silently dropping the update.
                    log.log(`Session encryption not found for ${id} — force-fetching sessions to recover`);
                    this.fetchSessions(true);
                    return;
                }

                const agentState = updateData.body.agentState && sessionEncryption
                    ? await sessionEncryption.decryptAgentState(updateData.body.agentState.version, updateData.body.agentState.value)
                    : session.agentState;
                const decryptedMetadata = updateData.body.metadata && sessionEncryption
                    ? await sessionEncryption.decryptMetadata(updateData.body.metadata.version, updateData.body.metadata.value).catch(() => null)
                    : session.metadata;
                // A metadata frame we cannot open (for example a key that does not match the
                // sender's) must not erase what the row already knows: replacing it with null
                // turns the chat into an anonymous "unknown" row.
                const metadataDecoded = !updateData.body.metadata || decryptedMetadata != null;
                const metadata = metadataDecoded ? decryptedMetadata : session.metadata;

                // What the machine may say about a session, which no amount of the session's own
                // state can express: everything else here is ciphertext from the session process,
                // and during a restart there is no session process to send any. Absent means this
                // update says nothing about restarting — only an explicit null calls one off.
                const restartingAt = updateData.body.restartingAt !== undefined
                    ? updateData.body.restartingAt ?? null
                    : session.restartingAt;

                // The projection beside the timestamp is runtime state, not persisted session
                // state: it goes to the in-memory store below, where the next listing and the
                // next push meet, and a server refresh cannot freeze it into the cache.
                if (updateData.body.phase !== undefined
                    || updateData.body.generation !== undefined
                    || updateData.body.divergence !== undefined
                    || updateData.body.desiredLifecycle !== undefined) {
                    storage.getState().applySessionRuntime([{
                        sessionId: id,
                        phase: updateData.body.phase ?? undefined,
                        generation: updateData.body.generation ?? undefined,
                        observedGeneration: updateData.body.observedGeneration ?? undefined,
                        observedAt: updateData.body.observedAt ?? undefined,
                        reason: updateData.body.reason ?? undefined,
                        desiredLifecycle: updateData.body.desiredLifecycle ?? undefined,
                        // `null` is the machine saying the want has been realized; absent means this
                        // update says nothing about it, which must not clear a stored verdict.
                        ...(updateData.body.divergence !== undefined
                            ? { divergence: updateData.body.divergence ?? null }
                            : {}),
                    }]);
                }

                // Do not set seq from updateData.seq (global); keep session.seq as session-internal so it matches GET /v1/sessions
                this.applySessions([{
                    ...session,
                    restartingAt,
                    agentState,
                    agentStateVersion: updateData.body.agentState
                        ? updateData.body.agentState.version
                        : session.agentStateVersion,
                    metadata,
                    metadataVersion: updateData.body.metadata && metadataDecoded
                        ? updateData.body.metadata.version
                        : session.metadataVersion,
                    updatedAt: updateData.createdAt
                }]);
                if (id === this.currentVisibleSessionId
                    && (session.metadata?.flavor !== metadata?.flavor
                        || session.metadata?.machineId !== metadata?.machineId
                        || session.agentState?.lanSocket !== agentState?.lanSocket)) {
                    // The visible session's identity/channel facts may just have changed; this is
                    // what opens the per-session AgentWire stream once `flavor: happy-agent` and
                    // the daemon-channel declaration have arrived.
                    this.reconcileAgentWireStreams();
                }

                // A working tree the session published is the badge, as soon as it says so — no
                // round trip, and no waiting for a turn boundary.
                if (metadata?.gitStatus) {
                    this.applyPublishedGitStatus([{ id: id, metadata }]);
                }

                // Git status is refreshed on ready/turn-end only (see new-message), not on every agentState push
                if (updateData.body.agentState) {
                    // Check for new permission requests and notify voice assistant
                    if (agentState?.requests && Object.keys(agentState.requests).length > 0) {
                        const requestIds = Object.keys(agentState.requests);
                        const firstRequest = agentState.requests[requestIds[0]];
                        const toolName = firstRequest?.tool;
                        voiceHooks.onPermissionRequested(id, requestIds[0], toolName, firstRequest?.arguments);
                    }

                    // Re-fetch messages when control returns to mobile (local -> remote mode switch)
                    // This catches up on any messages that were exchanged while desktop had control
                    const wasControlledByUser = session.agentState?.controlledByUser;
                    const isNowControlledByUser = agentState?.controlledByUser;
                    if (!wasControlledByUser && isNowControlledByUser) {
                        log.log(`🔄 Control returned to mobile for session ${id}, re-fetching messages`);
                        this.readScheduler.wake(id, 'control returned');
                    }
                }
            }
        } else if (updateData.body.t === 'update-account') {
            const accountUpdate = updateData.body;
            const currentProfile = storage.getState().profile;

            // Build updated profile with new data
            const updatedProfile: Profile = {
                ...currentProfile,
                firstName: accountUpdate.firstName !== undefined ? accountUpdate.firstName : currentProfile.firstName,
                lastName: accountUpdate.lastName !== undefined ? accountUpdate.lastName : currentProfile.lastName,
                avatar: accountUpdate.avatar !== undefined ? accountUpdate.avatar : currentProfile.avatar,
                github: accountUpdate.github !== undefined ? accountUpdate.github : currentProfile.github,
                timestamp: updateData.createdAt // Update timestamp to latest
            };

            // Apply the updated profile to storage
            storage.getState().applyProfile(updatedProfile);

            // Handle settings updates (new for profile sync)
            if (accountUpdate.settings?.value) {
                try {
                    const decryptedSettings = await this.encryption.decryptRaw(accountUpdate.settings.value);
                    const parsedSettings = settingsParse(decryptedSettings);

                    // Version compatibility check
                    const settingsSchemaVersion = parsedSettings.schemaVersion ?? 1;
                    if (settingsSchemaVersion > SUPPORTED_SCHEMA_VERSION) {
                        console.warn(
                            `⚠️ Received settings schema v${settingsSchemaVersion}, ` +
                            `we support v${SUPPORTED_SCHEMA_VERSION}. Update app for full functionality.`
                        );
                    }

                    storage.getState().applySettings(parsedSettings, accountUpdate.settings.version);
                    this.scheduleProfileVaultPublish();
                    log.log(`📋 Settings synced from server (schema v${settingsSchemaVersion}, version ${accountUpdate.settings.version})`);
                } catch (error) {
                    console.error('❌ Failed to process settings update:', error);
                    // Don't crash on settings sync errors, just log
                }
            }
        } else if (updateData.body.t === 'new-machine') {
            const machineUpdate = updateData.body;
            const machineId = machineUpdate.machineId;

            // This event is the only machine notification that carries the wrapped per-machine
            // data key. `update-machine` cannot be decrypted without it, so a client that ignores
            // this leaves a newly registered machine unnamed until the next full `/v1/machines`
            // fetch — which only happens on resume or a long reconnect.
            let dataKey: Uint8Array | null = null;
            if (machineUpdate.dataEncryptionKey) {
                dataKey = await this.encryption.decryptEncryptionKey(machineUpdate.dataEncryptionKey);
            }
            if (dataKey === null && !this.encryption.getMachineEncryption(machineId)) {
                log.log(`🖥️ new-machine ${machineId}: no key yet, refetching the machine list`);
                this.machinesSync.invalidate();
                return;
            }
            let learnedMachineKey = false;
            if (dataKey) {
                const previous = this.machineDataKeys.get(machineId);
                learnedMachineKey = !previous || !sameBytes(previous, dataKey);
                this.machineDataKeys.set(machineId, dataKey);
                saveWrappedMachineKeys({
                    ...loadWrappedMachineKeys(),
                    [machineId]: machineUpdate.dataEncryptionKey!,
                });
            }
            await this.encryption.initializeMachines(new Map([[machineId, dataKey]]));
            if (learnedMachineKey) {
                void this.deriveRelayRoutes();
            }

            const machineEncryption = this.encryption.getMachineEncryption(machineId);
            if (!machineEncryption) {
                this.machinesSync.invalidate();
                return;
            }

            // Keep whatever the row already had (a reconnect can race the two events); the event
            // supplies the rest.
            const previous = storage.getState().machines[machineId];
            const machine: Machine = {
                id: machineId,
                seq: machineUpdate.seq,
                createdAt: machineUpdate.createdAt,
                updatedAt: machineUpdate.updatedAt,
                active: machineUpdate.active,
                activeAt: machineUpdate.activeAt,
                metadata: previous?.metadata ?? null,
                metadataVersion: previous?.metadataVersion ?? 0,
                daemonState: previous?.daemonState ?? null,
                daemonStateVersion: previous?.daemonStateVersion ?? 0,
            };
            if (machineUpdate.metadata) {
                try {
                    machine.metadata = await machineEncryption.decryptMetadata(machineUpdate.metadataVersion, machineUpdate.metadata);
                    machine.metadataVersion = machineUpdate.metadataVersion;
                } catch (error) {
                    console.error(`Failed to decrypt machine metadata for ${machineId}:`, error);
                }
            }
            if (machineUpdate.daemonState) {
                try {
                    machine.daemonState = await machineEncryption.decryptDaemonState(
                        machineUpdate.daemonStateVersion ?? 0,
                        machineUpdate.daemonState,
                    );
                    machine.daemonStateVersion = machineUpdate.daemonStateVersion ?? 0;
                } catch (error) {
                    console.error(`Failed to decrypt machine daemonState for ${machineId}:`, error);
                }
            }

            storage.getState().applyRelayEndpoint(machineId, parseRelayEndpoint(machineId, machine.daemonState));
            storage.getState().applyLanEndpoint(machineId, parseLanEndpoints(machineId, machine.daemonState));
            storage.getState().applyMachines([machine]);
            // A new machine means new endpoints to consider for the daemon sockets.
            this.reconcileDaemonSockets();
        } else if (updateData.body.t === 'update-machine') {
            const machineUpdate = updateData.body;
            const machineId = machineUpdate.machineId;  // Changed from .id to .machineId
            const machine = storage.getState().machines[machineId];

            // Create or update machine with all required fields
            const updatedMachine: Machine = {
                id: machineId,
                seq: updateData.seq,
                createdAt: machine?.createdAt ?? updateData.createdAt,
                updatedAt: updateData.createdAt,
                active: machineUpdate.active ?? true,
                activeAt: machineUpdate.activeAt ?? updateData.createdAt,
                metadata: machine?.metadata ?? null,
                metadataVersion: machine?.metadataVersion ?? 0,
                daemonState: machine?.daemonState ?? null,
                daemonStateVersion: machine?.daemonStateVersion ?? 0
            };

            // Get machine-specific encryption (might not exist if machine wasn't initialized on this device)
            const machineEncryption = this.encryption.getMachineEncryption(machineId);
            if (!machineEncryption) {
                // Machine was likely registered from another device. The wrapped key rides on
                // `new-machine` (which may have been missed) and on `/v1/machines`, never on this
                // event — fetching is the only way to learn the name.
                if (__DEV__) {
                    console.warn(`Sync: update-machine for ${machineId} without a key — refetching the machine list`);
                }
                this.machinesSync.invalidate();
                return;
            }

            // If metadata is provided, decrypt and update it
            const metadataUpdate = machineUpdate.metadata;
            if (metadataUpdate) {
                try {
                    const metadata = await machineEncryption.decryptMetadata(metadataUpdate.version, metadataUpdate.value);
                    updatedMachine.metadata = metadata;
                    updatedMachine.metadataVersion = metadataUpdate.version;
                } catch (error) {
                    console.error(`Failed to decrypt machine metadata for ${machineId}:`, error);
                }
            }

            // If daemonState is provided, decrypt and update it
            const daemonStateUpdate = machineUpdate.daemonState;
            if (daemonStateUpdate) {
                try {
                    const daemonState = await machineEncryption.decryptDaemonState(daemonStateUpdate.version, daemonStateUpdate.value);
                    updatedMachine.daemonState = daemonState;
                    updatedMachine.daemonStateVersion = daemonStateUpdate.version;
                } catch (error) {
                    console.error(`Failed to decrypt machine daemonState for ${machineId}:`, error);
                }
            }

            // A machine row without metadata has no name to show. The update never carries the
            // metadata unless it changed, so ask for the full list once instead of drawing an id
            // until the next resume.
            if (!updatedMachine.metadata && !machineUpdate.metadata) {
                this.machinesSync.invalidate();
            }

            storage.getState().applyRelayEndpoint(machineId, parseRelayEndpoint(machineId, updatedMachine.daemonState));
            storage.getState().applyLanEndpoint(machineId, parseLanEndpoints(machineId, updatedMachine.daemonState));
            // Update storage using applyMachines which rebuilds sessionListViewData
            storage.getState().applyMachines([updatedMachine]);
        } else if (updateData.body.t === 'relationship-updated') {
            log.log('👥 Received relationship-updated update');
            const relationshipUpdate = updateData.body;
            
            // Apply the relationship update to storage
            storage.getState().applyRelationshipUpdate({
                fromUserId: relationshipUpdate.fromUserId,
                toUserId: relationshipUpdate.toUserId,
                status: relationshipUpdate.status,
                action: relationshipUpdate.action,
                fromUser: relationshipUpdate.fromUser,
                toUser: relationshipUpdate.toUser,
                timestamp: relationshipUpdate.timestamp
            });
            
            // Invalidate friends data to refresh with latest changes
            this.friendsSync.invalidate();
            this.friendRequestsSync.invalidate();
            this.feedSync.invalidate();
        } else if (updateData.body.t === 'new-artifact') {
            log.log('📦 Received new-artifact update');
            const artifactUpdate = updateData.body;
            const artifactId = artifactUpdate.artifactId;
            
            try {
                // Decrypt the data encryption key
                const decryptedKey = await this.encryption.decryptEncryptionKey(artifactUpdate.dataEncryptionKey);
                if (!decryptedKey) {
                    console.error(`Failed to decrypt key for new artifact ${artifactId}`);
                    return;
                }
                
                // Store the decrypted key in memory
                this.artifactDataKeys.set(artifactId, decryptedKey);
                
                // Create artifact encryption instance
                const artifactEncryption = new ArtifactEncryption(decryptedKey);
                
                // Decrypt header
                const header = await artifactEncryption.decryptHeader(artifactUpdate.header);
                
                // Decrypt body if provided
                let decryptedBody: string | null | undefined = undefined;
                if (artifactUpdate.body && artifactUpdate.bodyVersion !== undefined) {
                    const body = await artifactEncryption.decryptBody(artifactUpdate.body);
                    decryptedBody = body?.body || null;
                }
                
                // Add to storage
                const decryptedArtifact: DecryptedArtifact = {
                    id: artifactId,
                    title: header?.title || null,
                    body: decryptedBody,
                    headerVersion: artifactUpdate.headerVersion,
                    bodyVersion: artifactUpdate.bodyVersion,
                    seq: artifactUpdate.seq,
                    createdAt: artifactUpdate.createdAt,
                    updatedAt: artifactUpdate.updatedAt,
                    isDecrypted: !!header,
                };
                
                storage.getState().addArtifact(decryptedArtifact);
                log.log(`📦 Added new artifact ${artifactId} to storage`);
            } catch (error) {
                console.error(`Failed to process new artifact ${artifactId}:`, error);
            }
        } else if (updateData.body.t === 'update-artifact') {
            log.log('📦 Received update-artifact update');
            const artifactUpdate = updateData.body;
            const artifactId = artifactUpdate.artifactId;
            
            // Get existing artifact
            const existingArtifact = storage.getState().artifacts[artifactId];
            if (!existingArtifact) {
                console.error(`Artifact ${artifactId} not found in storage`);
                // Fetch all artifacts to sync
                this.artifactsSync.invalidate();
                return;
            }
            
            try {
                // Get the data encryption key from memory
                let dataEncryptionKey = this.artifactDataKeys.get(artifactId);
                if (!dataEncryptionKey) {
                    console.error(`Encryption key not found for artifact ${artifactId}, fetching artifacts`);
                    this.artifactsSync.invalidate();
                    return;
                }
                
                // Create artifact encryption instance
                const artifactEncryption = new ArtifactEncryption(dataEncryptionKey);
                
                // Update artifact with new data  
                const updatedArtifact: DecryptedArtifact = {
                    ...existingArtifact,
                    seq: updateData.seq,
                    updatedAt: updateData.createdAt,
                };
                
                // Decrypt and update header if provided
                if (artifactUpdate.header) {
                    const header = await artifactEncryption.decryptHeader(artifactUpdate.header.value);
                    updatedArtifact.title = header?.title || null;
                    updatedArtifact.sessions = header?.sessions;
                    updatedArtifact.draft = header?.draft;
                    updatedArtifact.headerVersion = artifactUpdate.header.version;
                }
                
                // Decrypt and update body if provided
                if (artifactUpdate.body) {
                    const body = await artifactEncryption.decryptBody(artifactUpdate.body.value);
                    updatedArtifact.body = body?.body || null;
                    updatedArtifact.bodyVersion = artifactUpdate.body.version;
                }
                
                storage.getState().updateArtifact(updatedArtifact);
                log.log(`📦 Updated artifact ${artifactId} in storage`);
            } catch (error) {
                console.error(`Failed to process artifact update ${artifactId}:`, error);
            }
        } else if (updateData.body.t === 'delete-artifact') {
            log.log('📦 Received delete-artifact update');
            const artifactUpdate = updateData.body;
            const artifactId = artifactUpdate.artifactId;
            
            // Remove from storage
            storage.getState().deleteArtifact(artifactId);
            
            // Remove encryption key from memory
            this.artifactDataKeys.delete(artifactId);
        } else if (updateData.body.t === 'new-feed-post') {
            log.log('📰 Received new-feed-post update');
            const feedUpdate = updateData.body;
            
            // Convert to FeedItem with counter from cursor
            const feedItem: FeedItem = {
                id: feedUpdate.id,
                body: feedUpdate.body,
                cursor: feedUpdate.cursor,
                createdAt: feedUpdate.createdAt,
                repeatKey: feedUpdate.repeatKey,
                counter: parseInt(feedUpdate.cursor.substring(2), 10)
            };
            
            // Check if we need to fetch user for friend-related items
            if (feedItem.body && (feedItem.body.kind === 'friend_request' || feedItem.body.kind === 'friend_accepted')) {
                await this.assumeUsers([feedItem.body.uid]);
                
                // Check if user fetch failed (404) - don't store item if user not found
                const users = storage.getState().users;
                const userProfile = users[feedItem.body.uid];
                if (userProfile === null || userProfile === undefined) {
                    // User was not found or 404, don't store this item
                    log.log(`📰 Skipping feed item ${feedItem.id} - user ${feedItem.body.uid} not found`);
                    return;
                }
            }
            
            // Apply to storage (will handle repeatKey replacement)
            storage.getState().applyFeedItems([feedItem]);
        }
    }

    private flushActivityUpdates = (updates: Map<string, ApiEphemeralActivityUpdate>) => {
        // log.log(`🔄 Flushing activity updates for ${updates.size} sessions - acquiring lock`);


        const sessions: Session[] = [];

        const now = Date.now();
        for (const [sessionId, update] of updates) {
            // Activity frames from the server carry its id for the session; an adopted local-first
            // row is stored under the uid. Without this the frame is dropped on the floor.
            const rowId = this.rowIdForServerId(sessionId);
            const session = getSession(rowId);
            if (session) {
                let thinking = update.thinking ?? false;
                // The transition's own time, not the heartbeat's: "thinking since" must not drift
                // with every activity frame. Old servers omit it, so keep an existing start.
                let thinkingAt = thinking
                    ? (update.thinkingAt ?? (session.thinking ? session.thinkingAt : update.activeAt))
                    : 0;
                // Presence can trail the turn-end it is describing. A true frame whose turn
                // started before the newest end applied from the transcript is stale, and
                // applying it is what keeps a finished turn lit as Working.
                if (isStalePresenceThinking(thinking, thinkingAt, this.lastTurnEndAt.get(rowId))) {
                    thinking = false;
                    thinkingAt = 0;
                }
                // A delayed idle frame from before this turn started must not close it. Tool
                // rounds produce long turns while the transcript carries no new boundary, so a
                // stale false here is what drew Completed between two calls.
                if (!thinking && session.thinking && isStalePresenceIdle(update.activeAt, session.thinkingAt)) {
                    thinking = true;
                    thinkingAt = session.thinkingAt;
                }
                if (
                    thinking === false
                    && session.thinking
                    && isLaggingIdlePresence(
                        update.activeAt,
                        this.sessionTurnStartAt.get(rowId),
                        now,
                        Sync.TURN_START_EPHEMERAL_GRACE_MS,
                    )
                ) {
                    thinking = true;
                    thinkingAt = session.thinkingAt;
                }
                // A duplicate that survived the accumulator must not rebuild the list.
                if (
                    session.active === update.active
                    && session.activeAt === update.activeAt
                    && session.thinking === thinking
                    && session.thinkingAt === thinkingAt
                ) {
                    continue;
                }
                sessions.push({
                    ...session,
                    active: update.active,
                    activeAt: update.activeAt,
                    thinking,
                    thinkingAt,
                });
            }
        }

        if (sessions.length > 0) {
            // console.log('flushing activity updates ' + sessions.length);
            this.applySessions(sessions);
            // log.log(`🔄 Activity updates flushed - updated ${sessions.length} sessions`);
        }
    }

    private handleEphemeralUpdate = (update: unknown) => {
        const validatedUpdate = ApiEphemeralUpdateSchema.safeParse(update);
        if (!validatedUpdate.success) {
            console.log('Invalid ephemeral update received:', validatedUpdate.error);
            console.error('Invalid ephemeral update received:', update);
            return;
        } else {
            // console.log('Ephemeral update received:', update);
        }
        const updateData = validatedUpdate.data;

        // Process activity updates through smart debounce accumulator
        if (updateData.type === 'activity') {
            // console.log('adding activity update ' + updateData.id);
            this.activityAccumulator.addUpdate(updateData);
        }

        // Handle machine activity updates
        if (updateData.type === 'machine-activity') {
            // Update machine's active status and lastActiveAt
            const machine = storage.getState().machines[updateData.id];
            if (machine) {
                const updatedMachine: Machine = {
                    ...machine,
                    active: updateData.active,
                    activeAt: updateData.activeAt
                };
                storage.getState().applyMachines([updatedMachine]);
            }
        }

        // daemon-status ephemeral updates are deprecated, machine status is handled via machine-activity
    }

    //
    // LAN channel
    //

    /**
     * Reads a session over the local network and merges what it finds into the store.
     *
     * The App is a reader on both channels and nothing here writes. This exists so a session can
     * still be read when the server is not answering: the daemon keeps its own log of everything
     * the session process saw, and serves it over the LAN.
     *
     * Dedup happens *here*, not in the reducer. The reducer keys on `msg.id`, but the same message
     * legitimately carries different ids on the two routes — the CLI logs its own outbound
     * messages under its local id, while the server hands them back under a server-assigned id.
     * `localId` is the one field both routes agree on, so messages already in the store are
     * indexed by it (and by id, for records that carry no localId) and the LAN set is filtered
     * against that index before it reaches the reducer. Without this, every message the CLI
     * itself sent would appear twice after a switch.
     *
     * Note the LAN log is *not* a complete history: the CLI only records what its process saw
     * since it started, so this is a supplement to the server's copy, never a replacement.
     *
     * Returns null when there is nothing to read over the LAN — see `readSessionOverLan` for the
     * cases that covers.
     */
    /** Every machine this App can reach, with the address it last reached it over and by which route. */
    /**
     * Every machine this device could ask something about.
     *
     * Ids, not addresses: which address to use is the channel's answer, and this used to be a second
     * address builder beside the drivers' — one that consulted neither the health of an address nor
     * the order the machine ranks them in.
     */
    private knownMachineIds(): string[] {
        const state = storage.getState();
        return [...new Set([
            ...Object.keys(state.machines),
            ...Object.keys(state.lanEndpoints),
            ...Object.keys(state.relayEndpoints),
            ...Object.keys(state.lanSightings),
            ...Object.keys(state.relayDirectory),
        ])];
    }

    /**
     * The same set, minus the machines this App is already on a live socket with.
     *
     * Those are the ones nothing has told us about lately: a machine the server channel is carrying,
     * or one whose own socket has dropped. A machine on a live LAN or relay socket is left out, since
     * that socket coming live is what asked it, and the answer it gave then is the freshest thing
     * anyone could have.
     */
    private machinesWithoutLiveSocket(): string[] {
        const sockets = Object.entries(storage.getState().daemonSockets);
        return this.knownMachineIds().filter((machineId) => !sockets.some(
            ([key, socket]) => key.startsWith(`${machineId}:`) && socket.phase === 'live'
        ));
    }

    /**
     * Asks each machine what build it is running, and records it. Never fatal.
     *
     * Asked on occasions, never on a schedule of its own: the caller decides, and each of the three
     * callers is something that happened — a socket came live, the server could not answer, or the
     * long server-channel sweep came round. A machine is asked once per occasion, with nothing
     * remembered about when it last answered, because there is no such thing as holding this answer
     * too freshly: whoever asks has a reason to.
     */
    private async refreshDaemonVersions(machineIds: string[]): Promise<void> {
        for (const machineId of machineIds) {
            if (this.daemonVersionChecks.has(machineId)) {
                continue;
            }
            this.daemonVersionChecks.add(machineId);
            try {
                const carried = await this.carryChannelAction<{ running: string; onDisk: string | null; restartRequired: boolean }>(null, {
                    machineId,
                    operation: 'identity',
                    run: async (baseUrl, token) => {
                        const identity = await fetchIdentity(baseUrl, token) as { versions?: { running: string; onDisk: string | null; restartRequired: boolean } };
                        return identity.versions ?? null;
                    },
                });
                if (carried.kind === 'done' && carried.value) {
                    const versions = carried.value;
                    storage.getState().applyDaemonVersion(machineId, versions);
                    log.log(`📡 daemon ${machineId.slice(0, 8)} is running ${versions.running}${versions.restartRequired ? ' (restart required)' : ''}`);
                }
            } catch {
                // Best effort: a machine that will not answer is reported by its silence elsewhere.
            } finally {
                this.daemonVersionChecks.delete(machineId);
            }
        }
    }

    /** Machines whose version has been asked for, so a burst of reads does not ask repeatedly. */
    private daemonVersionChecks = new Set<string>();

    /** Machine key bootstraps in flight, and when each machine was last tried. */
    private machineIdentityInFlight = new Set<string>();
    private machineIdentityLastAttempt = new Map<string, number>();

    /**
     * Learns a machine's key and record over its own LAN endpoint.
     *
     * The machine key is the transport credential every daemon channel authenticates with, and
     * the server is normally the one that hands it out wrapped to the account key. A device that
     * has the account key but never got that record from the server — a fresh restore, or one
     * whose server has not answered since it started — can only learn it from the daemon itself:
     * mDNS names the machine and its address, and `/lan/machine` returns the same wrapped key
     * plus the encrypted machine records for an account-signed request. Without this, a sighted
     * machine is unreachable over every channel because the App cannot even open a LAN handshake.
     */
    private async ensureMachineIdentityFromLan(machineId: string): Promise<boolean> {
        if (this.getMachineKey(machineId)) {
            return true;
        }
        if (this.machineIdentityInFlight.has(machineId)) {
            return false;
        }
        const now = Date.now();
        if (now - (this.machineIdentityLastAttempt.get(machineId) ?? 0) < 10_000) {
            return false;
        }
        this.machineIdentityLastAttempt.set(machineId, now);
        this.machineIdentityInFlight.add(machineId);
        try {
            const state = storage.getState();
            const addresses = [
                state.lanSightings[machineId]?.baseUrl,
                ...(state.lanEndpoints[machineId]?.baseUrls ?? []),
            ].filter((value): value is string => typeof value === 'string' && value.length > 0);
            for (const baseUrl of [...new Set(addresses)]) {
                try {
                    // A proof is one-shot; a failed address must not spend the next one's nonce.
                    const proof = await accountProofHeaders({ operation: 'machine', target: machineId });
                    if (!proof) {
                        return false;
                    }
                    const info = await fetchMachine(baseUrl, proof);
                    if (info.machineId !== machineId || typeof info.dataEncryptionKey !== 'string') {
                        continue;
                    }
                    const key = await this.encryption.decryptEncryptionKey(info.dataEncryptionKey);
                    if (!key) {
                        continue;
                    }
                    this.machineDataKeys.set(machineId, key);
                    saveWrappedMachineKeys({ ...loadWrappedMachineKeys(), [machineId]: info.dataEncryptionKey });
                    await this.encryption.initializeMachines(new Map([[machineId, key]]));
                    const machineEncryption = this.encryption.getMachineEncryption(machineId);
                    const previous = storage.getState().machines[machineId];
                    const at = Date.now();
                    const machine: Machine = {
                        id: machineId,
                        seq: previous?.seq ?? 0,
                        createdAt: previous?.createdAt ?? at,
                        updatedAt: at,
                        active: previous?.active ?? false,
                        activeAt: previous?.activeAt ?? at,
                        metadata: previous?.metadata ?? null,
                        metadataVersion: previous?.metadataVersion ?? 0,
                        daemonState: previous?.daemonState ?? null,
                        daemonStateVersion: previous?.daemonStateVersion ?? 0,
                    };
                    if (machineEncryption && typeof info.metadata === 'string') {
                        try {
                            const metadata = await machineEncryption.decryptMetadata(info.metadataVersion ?? 0, info.metadata);
                            if (metadata) {
                                machine.metadata = metadata;
                                machine.metadataVersion = info.metadataVersion ?? 0;
                            }
                        } catch {
                            // The key is already useful; a metadata parse failure leaves the row bare.
                        }
                    }
                    if (machineEncryption && typeof info.daemonState === 'string') {
                        try {
                            machine.daemonState = await machineEncryption.decryptDaemonState(
                                info.daemonStateVersion ?? 0,
                                info.daemonState,
                            );
                            machine.daemonStateVersion = info.daemonStateVersion ?? 0;
                        } catch {
                            // Same: keep the row and the key even when daemon state cannot be opened.
                        }
                    }
                    storage.getState().applyRelayEndpoint(machineId, parseRelayEndpoint(machineId, machine.daemonState));
                    storage.getState().applyLanEndpoint(machineId, parseLanEndpoints(machineId, machine.daemonState));
                    storage.getState().applyMachines([machine]);
                    this.machineIdentityLastAttempt.delete(machineId);
                    log.log(`🖥️ machine ${machineId.slice(0, 8)}: learned its key over the LAN`);
                    void this.deriveRelayRoutes();
                    this.reconcileDaemonSockets();
                    return true;
                } catch {
                    // Another address, or the next sighting, may answer.
                }
            }
            return false;
        } finally {
            this.machineIdentityInFlight.delete(machineId);
        }
    }

    /** Live listeners for one sub-agent's envelopes, keyed by session + sub-agent id. */
    private subagentMessageListeners = new Map<string, Set<(message: NormalizedMessage) => void>>();

    /**
     * Follow one sub-agent's conversation as envelopes arrive on whichever channel is live.
     *
     * The agent chat also reads a page on open; this is what turns that snapshot into a live
     * transcript for both the server push and the daemon log-entry paths, which all funnel
     * through applyMessages with the normalized row's subagent id.
     */
    subscribeSubagentMessages(
        sessionId: string,
        subagentId: string,
        listener: (message: NormalizedMessage) => void,
    ): () => void {
        const key = `${sessionId}\u0000${subagentId}`;
        let listeners = this.subagentMessageListeners.get(key);
        if (!listeners) {
            listeners = new Set();
            this.subagentMessageListeners.set(key, listeners);
        }
        listeners.add(listener);
        return () => {
            const current = this.subagentMessageListeners.get(key);
            if (!current) return;
            current.delete(listener);
            if (current.size === 0) {
                this.subagentMessageListeners.delete(key);
            }
        };
    }

    private notifySubagentMessages(sessionId: string, messages: readonly NormalizedMessage[]): void {
        if (this.subagentMessageListeners.size === 0) return;
        for (const message of messages) {
            if (!message.subagent) continue;
            const listeners = this.subagentMessageListeners.get(`${sessionId}\u0000${message.subagent}`);
            if (!listeners) continue;
            for (const listener of [...listeners]) {
                listener(message);
            }
        }
    }

    /**
     * The sub-agent streams the owning machine's log holds for a session.
     *
     * Asked of the machine, not the server: the server has no notion of a sub-agent stream, and a
     * build that predates the split answers 404. Null covers both — the screen shows an empty list
     * rather than an error, because there is nothing the person could do about either.
     */
    async listSessionSubagents(sessionId: string): Promise<LanSubagentSummary[] | null> {
        const daemonSessionId = this.daemonSessionIdForRow(sessionId);
        const outcome = await this.carryChannelAction<LanSubagentSummary[]>(sessionId, {
            operation: 'read',
            path: `/lan/sessions/${encodeURIComponent(daemonSessionId)}/subagents`,
            run: (baseUrl, token) => fetchSessionSubagents(baseUrl, token, daemonSessionId),
        });
        return outcome.kind === 'done' ? outcome.value : null;
    }

    /**
     * One page of a sub-agent's own stream.
     *
     * The same read path as the main conversation, with the daemon filtering its log by the
     * sub-agent id; the page's anchors are its own, so older pages of this stream are walked
     * without touching the session's window. Null is "no page" for any reason, like the main read.
     */
    async readSubagentPage(
        sessionId: string,
        subagentId: string,
        page: { kind: 'tail' } | { kind: 'follow'; cursor: string } | { kind: 'older'; before: string },
    ): Promise<LanSessionRead | null> {
        return this.readOverLan(sessionId, page, subagentId);
    }

    /**
     * The initial read for a sub-agent's chat.
     *
     * The daemon log is the canonical stream while this machine holds one, but a server-only
     * session (or a daemon that restarted with a short log) has no daemon page even though the
     * session channel already carries the sub-agent's envelopes. Try the daemon, then derive the
     * stream from the server's recent messages so the page has a clear answer instead of a blank.
     * An empty server answer and a missing channel are distinguished: the former is a real "no
     * transcript", the latter is unavailable rather than empty.
     */
    async loadSubagentStream(
        sessionId: string,
        subagentId: string,
    ): Promise<
        | { source: 'daemon'; read: LanSessionRead }
        | { source: 'session'; messages: NormalizedMessage[] }
        | { source: 'empty' }
        | { source: 'unavailable' }
    > {
        const read = await this.readSubagentPage(sessionId, subagentId, { kind: 'tail' });
        if (read && read.messages.length > 0) {
            return { source: 'daemon', read };
        }
        let fallback: { messages: NormalizedMessage[] } | null = null;
        try {
            fallback = await this.readSubagentFromSessionChannel(sessionId, subagentId);
        } catch (error) {
            log.log(`💬 loadSubagentStream: session fallback failed for ${sessionId}/${subagentId}: ${String(error)}`);
        }
        if (fallback && fallback.messages.length > 0) {
            return { source: 'session', messages: fallback.messages };
        }
        if (read) {
            return { source: 'daemon', read };
        }
        if (fallback) {
            return { source: 'empty' };
        }
        return { source: 'unavailable' };
    }

    /** The sub-agent envelopes in the server's recent session messages, reduced as roots. */
    private async readSubagentFromSessionChannel(
        sessionId: string,
        subagentId: string,
    ): Promise<{ messages: NormalizedMessage[] } | null> {
        const encryption = this.encryption.getSessionEncryption(sessionId);
        if (!encryption) {
            return null;
        }
        const session = getSession(sessionId);
        const serverSeq = this.serverAxisSeq(sessionId, session?.seq ?? 0);
        const serverSessionId = this.serverIdForRow(sessionId);
        const pageSize = 500;
        let pageEnd = serverSeq;
        let decryptedCount = 0;
        for (let page = 0; page < 10; page += 1) {
            const afterSeq = pageEnd > pageSize ? pageEnd - pageSize : 0;
            const response = await apiSocket.request(
                `/v3/sessions/${serverSessionId}/messages?after_seq=${afterSeq}&limit=${pageSize}`,
                this.serverReadOptions(),
            );
            if (!response.ok) {
                log.log(`💬 subagent session fallback: ${sessionId} answered ${response.status}`);
                return null;
            }
            const data = await response.json() as V3GetSessionMessagesResponse;
            const raw = Array.isArray(data.messages) ? data.messages : [];
            if (raw.length === 0) {
                return { messages: [] };
            }
            const decryptedMessages = await encryption.decryptMessages(raw);
            const normalized: NormalizedMessage[] = [];
            for (let i = 0; i < decryptedMessages.length; i++) {
                const decrypted = decryptedMessages[i];
                if (!decrypted) continue;
                decryptedCount += 1;
                if (subagentIdOfContent(decrypted.content) !== subagentId) continue;
                const message = normalizeRawMessage(decrypted.id, decrypted.localId, decrypted.createdAt, decrypted.content);
                if (message) {
                    normalized.push(message);
                }
                if ((i + 1) % 25 === 0) {
                    await yieldTask();
                }
            }
            log.log(`💬 subagent session fallback: ${sessionId}/${subagentId} raw=${raw.length} decrypted=${decryptedCount} matched=${normalized.length} after=${afterSeq}`);
            if (normalized.length > 0) {
                return { messages: asSubagentRootMessages(normalized) };
            }
            // A sub-agent from earlier in a long session is not in the newest page; walk back
            // page by page until its stream appears rather than claiming it has no transcript.
            if (afterSeq === 0) {
                return { messages: [] };
            }
            pageEnd = afterSeq;
        }
        return { messages: [] };
    }

    /**
     * One read over the session's own machine, with the caller's page.
     *
     * The machine is the addressing authority here: `(site, n)` is its own counter, and the page
     * kinds are all positions in its log. The server is not offered as a substitute — a repair
     * that asked the server for a range would be addressing by a number the author never minted.
     */
    private async readOverLan(
        sessionId: string,
        page:
            | { kind: 'tail' }
            | { kind: 'follow'; cursor: string }
            | { kind: 'older'; before: string }
            | { kind: 'range'; site: string; fromN: number; toN: number },
        subagent?: string,
    ): Promise<LanSessionRead | null> {
        const machineId = getSession(sessionId)?.metadata?.machineId;
        const machineKey = machineId ? this.getMachineKey(machineId) : null;
        if (!machineId || !machineKey) {
            return null;
        }
        const link = this.daemonLinks.get(sessionId);
        const attempt = await readSessionOverLan({
            sessionId: this.daemonSessionIdForRow(sessionId),
            machineId,
            accountPublicKey: this.encryption.contentDataKey,
            machineKey,
            encryption: this.encryption,
            page,
            ...(subagent !== undefined ? { subagent } : {}),
            ...(subagent === undefined && this.mainThreadReadFor(sessionId) ? { mainThread: true } : {}),
            connection: link?.connection ?? this.lanMachineConnections.get(machineId),
            candidates: this.readCandidates(machineId, this.readRoutes(sessionId, machineId)),
        });
        return attempt.kind === 'read' ? attempt.read : null;
    }

    /**
     * One read over whichever daemon route this session is on.
     *
     * Null is "this attempt produced no page", for any reason at all. Why is the daemon's own
     * business — whether it has a log for the session, whether it answered, whether the address was
     * reachable — and it is answered by looking at the daemon, not by teaching the App's channel
     * design a taxonomy of daemon states. The caller's only decision is whether it got a page.
     */
    async fetchSessionFromDaemon(sessionId: string, forceRoute?: DaemonRoute): Promise<LanSessionRead | null> {
        const accountPublicKey = this.encryption?.contentDataKey;
        if (!accountPublicKey) {
            return null;
        }

        const machineId = getSession(sessionId)?.metadata?.machineId;
        const machineKey = machineId ? this.getMachineKey(machineId) : null;
        const remembered = this.daemonLinks.get(sessionId);
        const inMemory = remembered && remembered.machineId === machineId ? remembered : undefined;
        // What this App holds of the session's log, from this process or the last one. Without it a
        // restart has no way to tell whether the newest page abuts what it already holds, and a
        // window and a page that are not adjacent must never be joined.
        //
        // The persisted anchor is only usable together with the window it describes: it says "I
        // hold everything up to here", and a read from it returns only what came after. If the
        // cache is gone — cleared, never written, a fresh install — that anchor is a claim about
        // messages that are not there, and reading from it produces a window holding nothing but
        // whatever was appended since, which is to say a blank conversation with a live socket.
        const loadedWindow = getSessionMessages(sessionId);
        const hasWindow = !!loadedWindow?.isLoaded && loadedWindow.messages.length > 0;
        const persisted = hasWindow ? this.lanWindows[sessionId] : undefined;
        const anchor = inMemory
            ? { cursor: inMemory.cursor, older: inMemory.older, hasOlder: inMemory.hasOlder }
            : persisted && persisted.machineId === machineId
                ? { cursor: persisted.cursor, older: persisted.floor, hasOlder: persisted.hasOlder }
                : null;
        /**
         * Whether the window the store holds was read from this daemon.
         *
         * Only then may a replacement carry its older messages across: a window that came from
         * the server numbers and identifies its messages differently, so joining the two would
         * duplicate what both carry. A daemon window's ids are the ones the replacement page uses.
         */
        const daemonWindowHeld = inMemory !== undefined
            || (persisted !== undefined && persisted.machineId === machineId);
        const routes = this.readRoutes(sessionId, machineId, forceRoute);
        // The session's own connection when it has one, otherwise whatever this machine was last
        // reached over — same machine, so the same address and a token that covers it.
        const knownConnection = inMemory?.connection ?? (machineId ? this.lanMachineConnections.get(machineId) : undefined);
        const candidates = this.readCandidates(machineId, routes);
        /**
         * One read, with what it learned about the address written down.
         *
         * Only "nothing answered there" counts against an address: a daemon with no log for this
         * session, or one that refused this device, has said something about itself or the session
         * and nothing about whether the address works.
         */
        let lastReadFailure: string | null = null;
        // The read layer separates "this daemon has no log for the session" from "nothing answered
        // the address". Only the former means this channel can never serve the row.
        let sawAbsent = false;
        // What this read already holds: the daemon answers with a whole bounded page, and
        // entries the store already has are dropped before the decryptor sees them. Without this
        // a poll re-decrypts and re-normalises hundreds of entries to learn about a handful.
        const knownIdentities = new Set<string>();
        for (const message of getSessionMessages(sessionId)?.messages ?? []) {
            knownIdentities.add(message.id);
            const localId = 'localId' in message ? message.localId : null;
            if (localId) {
                knownIdentities.add(localId);
            }
        }
        const daemonSessionId = this.daemonSessionIdForRow(sessionId);
        const readPage = async (
            page: Parameters<typeof readSessionOverLan>[0]['page'],
            connection: LanConnection | null | undefined,
            includeKnown = true,
        ) => {
            const attempt = await readSessionOverLan({
                sessionId: daemonSessionId,
                machineId,
                accountPublicKey,
                machineKey,
                encryption: this.encryption,
                page,
                ...(this.mainThreadReadFor(sessionId) ? { mainThread: true } : {}),
                connection,
                candidates,
                // Known entries are skipped only for a read that extends the held window. A tail
                // read replaces the window: filtering what the App already holds out of it would
                // drop those messages when the replacement lands (user bubbles sent from another
                // client are the common casualty). `carryOlderThanPage` only preserves messages
                // older than the page, not held messages inside its range.
                isKnown: includeKnown
                    ? (id: string, localId: string | null) => knownIdentities.has(id) || (localId !== null && knownIdentities.has(localId))
                    : undefined,
            });
            if (machineId && attempt.kind === 'unreachable' && attempt.baseUrl) {
                storage.getState().candidateFailed(machineId, routes.includes('relay') && attempt.baseUrl.includes('/r/') ? 'relay' : 'lan', attempt.baseUrl);
            } else if (machineId && attempt.kind === 'read') {
                storage.getState().candidateSucceeded(machineId, attempt.read.connection.route, attempt.read.connection.baseUrl);
            }
            if (attempt.kind !== 'read') {
                if (attempt.kind === 'absent') {
                    sawAbsent = true;
                }
                lastReadFailure = `${attempt.kind}${'reason' in attempt && typeof attempt.reason === 'string' ? `: ${attempt.reason}` : ''}`;
            }
            return attempt.kind === 'read' ? attempt.read : null;
        };

        // Converge from where this App is, and only fall back to the newest page when the log has
        // moved further than one page away. Reading forward one page per tick through a backlog is
        // what leaves a reader minutes behind on a long session; carrying the backlog is not the
        // point of the channel — seeing the newest is.
        const plan = planDaemonRead(anchor);
        let read = await readPage(plan.page, knownConnection, !plan.replace);
        // A cursor restored from the last process can name a log that has since been pruned,
        // rotated, or written under another site. The daemon answers a cursor past its end with
        // an empty page and `reset: false` — indistinguishable from "caught up" — so the saved
        // window would stay stranded at an anchor that no longer exists. The newest page is the
        // only truthful answer; re-read it once, when the anchor is the persisted one.
        let stalePersistedAnchor = false;
        if (!inMemory && anchor && plan.page.kind === 'follow' && read && read.messages.length === 0) {
            const tail = await readPage({ kind: 'tail' }, read.connection, false);
            if (tail && tail.messages.length > 0) {
                log.log(`📡 fetchSessionFromDaemon: stale saved cursor for ${sessionId}; re-read the newest page`);
                read = tail;
                stalePersistedAnchor = true;
            }
        }
        // Whether a window is replaced, re-read from the newest end, or merely extended — and the
        // refusal to empty a conversation on the strength of an empty page. Both invariants live in
        // `judgeDaemonPage`, where they are stated once and tested, rather than inline here.
        let verdict = stalePersistedAnchor
            ? judgeStaleAnchor({ hasWindow })
            : judgeDaemonPage({
                planned: plan,
                hasWindow,
                read: read ? { hasNewer: read.hasNewer, reset: read.reset } : null,
            });
        if (verdict.kind === 'replace-from-tail') {
            // The page just read is not adjacent to what is held, so the window is not joined to it:
            // it is re-read from the newest end and *that* page is the window. A tail read that does
            // not come back leaves the window alone — there is nothing to replace it with, and what
            // is held is still what the user was looking at.
            const tail = await readPage({ kind: 'tail' }, read!.connection, false);
            if (!tail) {
                log.log(`📡 fetchSessionFromDaemon: no newest page for ${sessionId}; keeping the window`);
                return null;
            }
            read = tail;
            verdict = { kind: 'replace' };
        }
        const replace = verdict.kind === 'replace';
        if (read && replace && read.messages.length === 0 && hasWindow) {
            // A replacement is the whole window, so an empty one would empty the conversation. An
            // empty page is not evidence that the session has no messages — it is evidence that
            // this read learned nothing — so it is treated as a failed read instead, which leaves
            // what is held intact and lets the backoff try again. Only when a window is held: with
            // nothing to lose, an empty page is simply what the tail is.
            log.log(`📡 fetchSessionFromDaemon: empty replacement page for ${sessionId}; keeping the window`);
            return null;
        }
        // A replacement page that carries nothing newer than the window would only shrink it —
        // a fresh daemon with a short log replacing a long server-sourced window, which is the
        // "switched channels and the conversation got shorter and older" shape. `createdAt`,
        // not seq: the two channels number messages on different axes. The read still counts as
        // served below — key registration, cursors and outbox settling all carry on; only the
        // store's window is left alone.
        let keepWindow = false;
        if (read && replace && hasWindow) {
            const held = getSessionMessages(sessionId)?.messages ?? [];
            if (!pageHasNewerMessages(held, read.messages)) {
                keepWindow = true;
                log.log(`📡 fetchSessionFromDaemon: replacement page for ${sessionId} is not newer than the window; keeping the window`);
            }
        }
        if (!read) {
            // Every address was tried and none served this session. What that says about each one has
            // already been recorded per address, by the read that tried it — a route is no longer
            // marked down as a whole, which is what used to take a working address out of the
            // running along with a broken one.
            this.daemonReadOutcome.set(sessionId, sawAbsent ? 'absent' : 'unreachable');
            log.log(`📡 fetchSessionFromDaemon: no page for ${sessionId} on ${routes.join('>')}${machineId ? ` (${machineId.slice(0, 8)})` : ''}: ${lastReadFailure ?? 'no candidate answered'}`);
            return null;
        }
        this.daemonReadOutcome.delete(sessionId);
        this.settleReceivedMessages(read.received);
        const edges = daemonWindowEdges({
            replace,
            staleReRead: stalePersistedAnchor,
            ...(anchor ? { anchor } : {}),
            read,
        });
        const window = { cursor: read.cursor, ...edges };
        this.daemonLinks.set(sessionId, {
            machineId: read.machineId,
            ...window,
            connection: read.connection,
        });
        this.lanMachineConnections.set(read.machineId, read.connection);
        // The machine answered, so bring the live channel up alongside the poll, on the route that
        // answered. Fire-and-forget: polling is what keeps the session readable, and the socket
        // only removes the delay between a message being written and being seen.
        if (machineKey) {
            this.connections.want({
                route: read.connection.route,
                baseUrl: read.connection.baseUrl,
                machineId: read.machineId,
                machineKey,
            });
        }

        // A daemon replacement lands on the newest page, and a page is bounded by bytes: the newest
        // page of a long conversation can be a handful of messages. Keeping only those is what
        // makes a conversation the reader already had look erased, so a daemon window carries its
        // older messages across the replacement. The next "load older" walks back from the page
        // and fills whatever stretch lies between them, deduplicated by id.
        const heldWindowBeforeReplace = replace && !keepWindow
            ? getSessionMessages(sessionId)
            : undefined;
        const heldBeforeReplace = heldWindowBeforeReplace?.messages ?? [];
        const carried = replace && !keepWindow && hasWindow && daemonWindowHeld
            ? carryOlderThanPage(
                heldBeforeReplace.filter((message) => !isPendingMessage(message)),
                read.messages,
            )
            : [];
        const oldestSeq = minSeqOf(read.messages);
        const newestSeq = maxSeqOf(read.messages);
        // A replacement discards the previous window's server edges, so the daemon's own
        // `hasOlder` cannot be the only answer: the server may hold the history behind this
        // page. Keeping the gate open lets the first scroll-back anchor on the server.
        const daemonWindowHasOlder = read.hasOlder || (replace && this.serverMayHaveHistory(sessionId));
        if (replace && !keepWindow) {
            // The page becomes the window: everything before it is "older", reachable by scrolling.
            // The daemon window's own older messages are carried rather than thrown away; the two
            // spans may not abut, and paging back is what closes the gap.
            const pageKeys = new Set(read.messages.map((message) => messageIdentityKey(message)));
            const carriedPending = heldBeforeReplace.filter((message) =>
                isPendingMessage(message) && !pageKeys.has(messageIdentityKey(message)));
            storage.getState().replaceWindow(
                sessionId,
                read.messages,
                oldestSeq,
                newestSeq,
                daemonWindowHasOlder,
                carriedPending.length > 0
                    ? { messages: carriedPending, reducerState: heldWindowBeforeReplace?.reducerState }
                    : undefined,
            );
            if (carried.length > 0) {
                storage.getState().applyCachedOlderMessages(
                    sessionId,
                    carried,
                    minSeqOf(carried),
                    daemonWindowHasOlder,
                );
            }
            // A replacement window bypasses `ingestChannelRead`, and its newest boundary is the
            // machine's current answer about the turn. The daemon channel has no presence of its
            // own, so without this a replaced window would leave thinking on the server's frame.
            this.applyThinkingBoundaryFromMessages(sessionId, read.messages);
            this.sessionLastSeq.set(sessionId, Math.max(this.sessionLastSeq.get(sessionId) ?? 0, newestSeq));
        } else if (!replace) {
            // Adjacent by construction, so the shared pipeline's append and dedup apply: a repeat
            // of a page already applied lands as "nothing new". (A kept window takes neither
            // branch: the page had nothing newer than it.)
            // of a page already applied lands as "nothing new".
            this.ingestChannelRead(sessionId, { messages: read.messages, sessionKey: read.sessionKey });
            if (newestSeq > 0) {
                storage.getState().setNewestSeq(sessionId, newestSeq);
            }
            // A follow page keeps the link's older edge rather than the page's (the page's
            // `hasOlder` only describes entries before its own cursor). That edge can just have
            // been restored from the persisted anchor or re-established by a stale-anchor
            // re-read, while the store/cache still carried `false` from an earlier window. Keep
            // the store's gate in sync so a short conversation still shows Load older and
            // scrolling can trigger `fetchOlderMessages`; the server may also have history
            // behind a daemon window that has not been anchored to a server floor yet.
            const current = getSessionMessages(sessionId);
            const hasOlderMessages = window.hasOlder
                || (current?.hasOlderMessages ?? false)
                || this.serverProbablyHasOlder(sessionId);
            if (current && current.hasOlderMessages !== hasOlderMessages) {
                storage.getState().applyOlderMessages(sessionId, [], current.oldestSeq, hasOlderMessages);
            }
        }
        if (((replace && !keepWindow) || !replace) && read.messages.length > 0) {
            this.confirmedWindowSessions.add(sessionId);
        }
        // No "still behind" retry here, and none is needed: a page that came back cut short was
        // answered above by reading the newest one, and that page is the end of the log by
        // construction. Coming back for more is what walking a backlog means, and walking it is
        // what left a session opened after a day idle showing the start of the day.

        // The session key has to be registered on both paths: the live socket decrypts each pushed
        // entry with it, and a replaced window has had no `ingestChannelRead` to do it.
        if (read.sessionKey) {
            this.lanSessionKeys.set(sessionId, read.sessionKey);
            void this.encryption.initializeSessions(new Map([[sessionId, read.sessionKey]]));
        }
        // A page with no entries moved neither edge, so there is nothing to persist — and this is
        // the common case for a session that is simply being watched, where the alternative is
        // serialising the whole reducer state and rewriting the row every tick to say so.
        if (read.messages.length > 0) {
            void this.saveSessionCache(
                sessionId,
                {
                    lastSeq: newestSeq,
                    // The cache now holds the carried older messages too, so its floor is theirs.
                    oldestSeq: carried.length > 0 ? minSeqOf(carried) : oldestSeq,
                    // A follow page says nothing about the window's history behind it.
                    hasOlderMessages: replace
                        ? daemonWindowHasOlder
                        : getSessionMessages(sessionId)?.hasOlderMessages ?? read.hasOlder,
                },
                { machineId: read.machineId, cursor: window.cursor, floor: window.older, hasOlder: window.hasOlder },
            );
        }
        log.log(
            `📡 fetchSessionFromDaemon: ${read.messages.length} read ` +
            `(${read.decryptedCount}/${read.total} decrypted, tag ${read.tag}` +
            `${replace ? ', replaced window' : `, since ${inMemory?.cursor ?? anchor?.cursor}`}` +
            `${carried.length > 0 ? `, kept ${carried.length} older` : ''}` +
            `${read.hasOlder ? ', older available' : ''}${read.reset ? ', anchor reset' : ''})`
        );
        return read;
    }

    /**
     * Asks a machine to restart one of its sessions, over a channel this App already has to it.
     *
     * Null when there is no such channel — no machine key, no address, or an address that did not
     * answer — and the caller then asks the server, which is what every restart used to do. That
     * single route is why a restart failed with "socket disconnected" while the machine was sitting
     * there answering reads on the LAN: what makes a session need restarting is that its machine has
     * been rebuilt, and at that moment the machine's own channel is the one that is up.
     *
     * The address tried first is the one this session was last reached over, because it is the only
     * address known to work for this machine; the relay is tried after it, for when that address has
     * moved since. Neither is discovered afresh: a restart is a rare, deliberate act and one that has
     * already failed is better reported than turned into a browse.
     */
    /**
     * A request/response session RPC over whichever channel carries the session.
     *
     * Parameters are encrypted once here; daemon channels forward the ciphertext and return the
     * session's encrypted result, while the server channel's RPC encrypts/decrypts its own copy.
     * Both are attempts on the same carry, in channel priority order — the server is not a fallback
     * branch outside the channel layer.
     */
    async sessionRpc<T, A = unknown>(sessionId: string, method: string, params: A): Promise<T> {
        const encryption = this.encryption?.getSessionEncryption(sessionId);
        if (!encryption) {
            throw new Error(`Session encryption not found for ${sessionId}`);
        }
        const encrypted = await encryption.encryptRaw(params);
        const daemonSessionId = this.daemonSessionIdForRow(sessionId);
        const outcome = await this.carryChannelAction<T>(sessionId, {
            operation: 'rpc',
            proof: { operation: 'rpc', target: daemonSessionId },
            run: async (baseUrl, token, proof) => {
                const result = await sessionRpcAt(baseUrl, token, daemonSessionId, method, encrypted, proof);
                if (result === null) return null;
                if (typeof result !== 'string') return undefined as T;
                return await encryption.decryptRaw(result) as T;
            },
            onServer: () => apiSocket.sessionRPC<T, A>(this.serverIdForRow(sessionId), method, params),
        });
        if (outcome.kind === 'done') {
            return outcome.value;
        }
        if (outcome.kind === 'bad-request') {
            throw new Error(`The machine rejected this request (${outcome.status}): ${outcome.body ?? 'no explanation'}`);
        }
        if (outcome.kind === 'refused' && outcome.reason === 'no-endpoint') {
            throw new Error(outcome.body
                ? `The machine refused this action (${outcome.status ?? 'refused'}): ${outcome.body}`
                : 'The machine refused this action. It needs the account to authorise it.');
        }
        if (outcome.kind === 'unreachable' && outcome.channel === 'server') {
            throw outcome.error instanceof Error
                ? outcome.error
                : new Error(outcome.error !== undefined ? String(outcome.error) : 'RPC call failed');
        }
        throw new Error('No enabled channel could carry this request to the session.');
    }

    /**
     * One tool call's full input and result, from whichever channel has it.
     *
     * The message stream carries a truncated copy — that is what keeps a session's log, its pages
     * and its relay traffic small — and the detail view asks for the rest when the user opens it.
     * The machine keeps that rest beside the session's working tree and serves it to an
     * account-signed request; the session process serves the same payload over the server RPC.
     * Asking the machine first is what lets the detail view open when the server is the thing that
     * is down, which is the case the LAN channel exists for.
     */
    async getToolCallFullContent(sessionId: string, callId: string): Promise<GetToolCallFullContentResponse> {
        const daemonSessionId = this.daemonSessionIdForRow(sessionId);
        const outcome = await this.carryChannelAction<GetToolCallFullContentResponse>(sessionId, {
            operation: 'read',
            // The daemon serves this one only to the account: the payload is plaintext, unlike
            // the ciphertext every other route carries.
            proof: { operation: 'tool-content', target: `${daemonSessionId}:${callId}` },
            run: async (baseUrl, token, proof) => {
                const carried = await fetchToolContent(baseUrl, token, daemonSessionId, callId, proof);
                if (!carried) return null;
                return {
                    success: true,
                    // The file on disk was written from the tool's arguments, which is an object;
                    // the daemon passes the JSON through without inspecting it.
                    args: carried.args as Record<string, unknown> | undefined,
                    result: carried.result,
                };
            },
            // The server is a peer channel on the same carry: the session process serves the
            // same payload over its RPC, tried in the device's channel order.
            onServer: () => getToolCallFullContentFromServer(sessionId, callId),
        });
        if (outcome.kind === 'done') {
            return outcome.value;
        }
        if (outcome.kind === 'refused' && outcome.reason === 'no-endpoint') {
            // The machine answered and said no. The server's copy of this payload is the
            // truncated one, and standing it in for the full text is what a refusal used to be
            // silently swapped for — its own words are worth more than a lesser copy.
            return { success: false, error: `the machine refused (${outcome.status ?? 'refused'}): ${outcome.body ?? 'it needs the account to authorise it'}` };
        }
        if (outcome.kind === 'bad-request') {
            return { success: false, error: `the machine rejected this request (${outcome.status}): ${outcome.body ?? 'no explanation'}` };
        }
        return { success: false, error: 'No enabled channel could load the full tool call.' };
    }

    /**
     * A file from a session's working tree, downloaded over the machine's own channel.
     *
     * The same shape as the tool-content read above: the machine answers on its own channel, the
     * account signs for the plaintext, and the server is not in the path. There is deliberately no
     * server fallback — the `readFile` RPC that used to carry this is the slow route the App is
     * trying to stop depending on, and a viewer that waits a minute on it is worse than one that
     * says the machine could not be reached.
     *
     * `onProgress` is per address attempt: a failed LAN attempt may have reported a few kilobytes
     * before the relay retried from zero. The caller treats it as a hint, which is what a progress
     * bar is.
     */
    async downloadSessionFile(
        sessionId: string,
        path: string,
        options?: { onProgress?: (written: number, total: number) => void },
    ): Promise<{ ok: true; uri?: string; bytes?: Uint8Array; size: number } | { ok: false; error: string }> {
        // A folder has no bytes. Asking a machine for one is a directory path and comes back as
        // "not on this machine (or its daemon is too old)" — true of the request, not of the file.
        if (path.endsWith('/')) {
            return { ok: false, error: 'That is a folder, not a file' };
        }
        const machineId = getSession(sessionId)?.metadata?.machineId;
        if (!machineId) {
            return { ok: false, error: 'This session does not say which machine it is on' };
        }
        if (!this.getMachineKey(machineId)) {
            return { ok: false, error: 'This device holds no key for that machine' };
        }
        const daemonSessionId = this.daemonSessionIdForRow(sessionId);
        const carried = await this.carryChannelAction<{ uri?: string; bytes?: Uint8Array; size: number }>(sessionId, {
            machineId,
            operation: 'read',
            // Plaintext file contents: the account signs for this, exactly as it does for a tool
            // call's full payload.
            proof: { operation: 'file', target: `${daemonSessionId}:${path}` },
            run: async (baseUrl, token, proof) => {
                const result = await downloadSessionFileFromDaemon({
                    baseUrl,
                    token,
                    sessionId: daemonSessionId,
                    path,
                    proof,
                    onProgress: options?.onProgress,
                });
                if (result.kind === 'done') {
                    return { uri: result.uri, size: result.size };
                }
                // No file system to write to: the bytes are the answer, and the viewer reads
                // characters and images straight from them.
                return result.kind === 'bytes' ? { bytes: result.bytes, size: result.size } : null;
            },
        });
        if (carried.kind === 'done') {
            log.log(`📄 file ${sessionId} ${path}: done via ${carried.channel} (${carried.value.size} bytes)`);
            return { ok: true, ...carried.value };
        }
        log.log(`📄 file ${sessionId} ${path}: ${carried.kind}`);
        if (carried.kind === 'absent') {
            return { ok: false, error: 'That file is not on this machine (or its daemon is too old to serve files)' };
        }
        if (carried.kind === 'refused') {
            return {
                ok: false,
                error: carried.reason === 'no-endpoint'
                    ? `The machine refused the file request${carried.status ? ` (${carried.status})` : ''}`
                    : 'No channel can carry files for this machine',
            };
        }
        if (carried.kind === 'bad-request') {
            return {
                ok: false,
                error: carried.status === 413
                    ? 'That file is too large to preview'
                    : `The machine rejected the file request (${carried.status}): ${carried.body ?? 'no explanation'}`,
            };
        }
        return { ok: false, error: 'The machine did not answer over LAN or relay' };
    }

    /**
     * One directory of a session's working tree, packed by the machine that holds it.
     *
     * The archive is built there rather than by asking for a file at a time: a tree is thousands
     * of round trips otherwise, and the machine already has the files. Same carry, same
     * account-signed request; the caller saves the bytes.
     */
    async downloadSessionFolder(
        sessionId: string,
        path: string,
    ): Promise<{ ok: true; uri?: string; bytes?: Uint8Array; name: string } | { ok: false; error: string }> {
        const machineId = getSession(sessionId)?.metadata?.machineId;
        if (!machineId) {
            return { ok: false, error: 'This session does not say which machine it is on' };
        }
        if (!this.getMachineKey(machineId)) {
            return { ok: false, error: 'This device holds no key for that machine' };
        }
        const daemonSessionId = this.daemonSessionIdForRow(sessionId);
        const carried = await this.carryChannelAction<{ uri?: string; bytes?: Uint8Array; name: string }>(sessionId, {
            machineId,
            operation: 'read',
            // A directory's contents are as plaintext as the files in it, so the account signs.
            proof: { operation: 'folder', target: `${daemonSessionId}:${path}` },
            run: async (baseUrl, token, proof) => {
                const result = await downloadSessionFolderFromDaemon({
                    baseUrl,
                    token,
                    sessionId: daemonSessionId,
                    path,
                    proof,
                });
                if (result.kind === 'done') {
                    return { uri: result.uri, name: result.name };
                }
                return result.kind === 'bytes' ? { bytes: result.bytes, name: result.name } : null;
            },
        });
        if (carried.kind === 'done') {
            log.log(`🗂️ folder ${sessionId} ${path || '.'}: done via ${carried.channel}`);
            return { ok: true, ...carried.value };
        }
        log.log(`🗂️ folder ${sessionId} ${path || '.'}: ${carried.kind}`);
        if (carried.kind === 'absent') {
            return { ok: false, error: 'That folder is not on this machine (or its daemon is too old to pack folders)' };
        }
        if (carried.kind === 'refused') {
            return {
                ok: false,
                error: carried.reason === 'no-endpoint'
                    ? `The machine refused the folder request${carried.status ? ` (${carried.status})` : ''}`
                    : 'No channel can carry folder downloads for this machine',
            };
        }
        if (carried.kind === 'bad-request') {
            return {
                ok: false,
                error: `The machine rejected the folder request (${carried.status}): ${carried.body ?? 'no explanation'}`,
            };
        }
        return { ok: false, error: 'The machine did not answer over LAN or relay' };
    }

    /**
     * A URL an HTML file can be loaded from, so its own references work.
     *
     * Drawing the page from its bytes cannot resolve a stylesheet, a script or a runtime `fetch`:
     * the document has no origin the rest of the tree lives on. The machine mints a read-only
     * capability for the tree after the account signs for it, and the URL carries that capability
     * — which is the only credential an iframe's subresource requests can send. Null means a
     * machine that cannot mint (an older daemon, no reachable channel), and the caller keeps the
     * bytes-only preview it had.
     */
    async getHtmlPreviewUrl(sessionId: string, path: string): Promise<string | null> {
        const machineId = getSession(sessionId)?.metadata?.machineId;
        if (!machineId || !this.getMachineKey(machineId)) {
            return null;
        }
        const daemonSessionId = this.daemonSessionIdForRow(sessionId);
        const carried = await this.carryChannelAction<{ url: string }>(sessionId, {
            machineId,
            operation: 'read',
            // The account signs for reading the tree; the token it mints is scoped and short-lived.
            proof: { operation: 'preview', target: `${daemonSessionId}:${path}` },
            run: async (baseUrl, token, proof) => {
                const grant = await fetchPreviewGrant(baseUrl, token, daemonSessionId, path, proof);
                return grant ? { url: previewUrlFor(baseUrl, grant.token, path) } : null;
            },
        });
        if (carried.kind === 'done') {
            log.log(`🖼️ preview ${sessionId} ${path}: served via ${carried.channel}`);
            return carried.value.url;
        }
        log.log(`🖼️ preview ${sessionId} ${path}: ${carried.kind}; drawing from bytes`);
        return null;
    }

    /**
     * The file browser's listing, from the machine that holds the working tree.
     *
     * Git status and the project's file paths are the same question about the same directory the
     * viewer reads from, so they travel the same way: the machine's own channel, one request.
     * Null means the machine cannot answer — an old daemon without the route, or no reachable
     * channel — and the caller keeps the server RPC it used before.
     */
    async getSessionListing(sessionId: string): Promise<SessionListing | null> {
        const cached = this.sessionListingCache.get(sessionId);
        if (cached && Date.now() - cached.at < Sync.LISTING_CACHE_MS) {
            return cached.value;
        }
        const machineId = getSession(sessionId)?.metadata?.machineId;
        let value: SessionListing | null = null;
        if (machineId && this.getMachineKey(machineId)) {
            const daemonSessionId = this.daemonSessionIdForRow(sessionId);
            const carried = await this.carryChannelAction<SessionListing>(sessionId, {
                machineId,
                operation: 'read',
                // File names and the branch are plaintext; the account signs for them exactly as
                // it signs for the file bytes themselves.
                proof: { operation: 'listing', target: daemonSessionId },
                run: (baseUrl, token, proof) => fetchSessionListing(baseUrl, token, daemonSessionId, proof),
            });
            if (carried.kind === 'done') {
                value = carried.value;
            }
            log.log(`📄 listing ${sessionId}: ${carried.kind}${carried.kind === 'done' ? ` via ${carried.channel}` : ''}`);
        }
        this.sessionListingCache.set(sessionId, { at: Date.now(), value });
        return value;
    }

    /**
     * The file screen's git section, preferring the machine's listing.
     *
     * A directory that is not a repository answers null, which the screen draws as "not under git";
     * a machine that could not answer at all falls back to the session RPC, so a daemon from
     * before the listing route still fills the list.
     */
    async getGitStatusFiles(sessionId: string): Promise<GitStatusFiles | null> {
        const listing = await this.getSessionListing(sessionId);
        if (listing) {
            return listing.gitRepo ? parseGitStatusFiles(listing.gitStatus, listing.gitDiff) : null;
        }
        return getGitStatusFilesViaRpc(sessionId);
    }

    /**
     * One file's unstaged diff, from the machine that holds the tree.
     *
     * The viewer used to ask the session's shell for this through the server — the same request
     * that made the Diff tab slow to appear or never appear at all. The machine can run `git diff`
     * itself, and the answer travels back the way the file and its listing now do. The session RPC
     * remains for daemons that predate the route.
     */
    async getFileDiff(sessionId: string, path: string): Promise<string | null> {
        const daemonSessionId = this.daemonSessionIdForRow(sessionId);
        const outcome = await this.carryChannelAction<{ diff: string }>(sessionId, {
            operation: 'read',
            proof: { operation: 'diff', target: `${daemonSessionId}:${path}` },
            run: async (baseUrl, token, proof) => {
                const diff = await fetchSessionDiff(baseUrl, token, daemonSessionId, path, proof);
                return diff === null ? null : { diff };
            },
            // Same carry, server channel as a peer: an older daemon without the diff route asks
            // the session's bash RPC for the same command.
            onServer: async () => {
                const sessionPath = getSession(sessionId)?.metadata?.path;
                if (!sessionPath) return null;
                const response = await sessionBash(sessionId, {
                    // If someone is using a custom diff tool like difftastic, the parser would break. So
                    // instead force git to use the built in diff tool.
                    command: `git diff --no-ext-diff -- "${path}"`,
                    cwd: sessionPath,
                    timeout: 5000,
                });
                return response.success && response.stdout.trim() ? { diff: response.stdout } : null;
            },
        });
        if (outcome.kind === 'done') {
            return outcome.value.diff.trim() ? outcome.value.diff : null;
        }
        log.log(`📄 diff ${sessionId} ${path}: ${outcome.kind}`);
        return null;
    }
    /**
     * Hands a control call to the session over a channel this App already has to its machine.
     *
     * `unavailable` — no channel answered, or none had the session — is the one answer that goes
     * on to the server, which is where every one of these went before. A machine's refusal and a
     * rejection of the request itself do not: the server would be the same machine by another road,
     * or a substitution for an action it declined. The reason to prefer the machine's own channel
     * is the same one restart has: the session is running on that machine, and the channel that is
     * up is not always the server's.
     *
     * `params` is the ciphertext `sessionRPC` would have sent. The daemon forwards it without being
     * able to read it — which is why this can be offered over a plain-HTTP channel at all.
     */
    async sessionControl(
        sessionId: string,
        method: 'abort' | 'permission',
        params: unknown,
    ): Promise<SessionControlResult> {
        const encryption = this.encryption?.getSessionEncryption(sessionId);
        if (!encryption) {
            return { kind: 'unavailable' };
        }
        // Daemon routes carry the ciphertext; the server channel encrypts the same parameters
        // itself on the way out. One carry, one driver order: server is a peer channel here too,
        // not a second attempt written outside the channel layer.
        const encrypted = await encryption.encryptRaw(params);
        const daemonSessionId = this.daemonSessionIdForRow(sessionId);
        const outcome = await this.carryChannelAction<boolean>(sessionId, {
            operation: 'send',
            path: `/lan/sessions/${encodeURIComponent(daemonSessionId)}/control`,
            proof: { operation: 'control', target: daemonSessionId },
            run: (baseUrl, token, proof) => sessionControlAt(baseUrl, token, daemonSessionId, method, encrypted, proof).then((ok) => (ok ? true : null)),
            onServer: async () => {
                await apiSocket.sessionRPC<void, unknown>(this.serverIdForRow(sessionId), method, params);
                return true;
            },
        });
        if (outcome.kind === 'done') {
            log.log(`🔄 ${method} ${sessionId}: handed to the session via ${outcome.channel}`);
            return { kind: 'done' };
        }
        if (outcome.kind === 'bad-request') {
            return { kind: 'rejected', status: outcome.status, body: outcome.body };
        }
        if (outcome.kind === 'refused' && outcome.reason === 'no-endpoint') {
            return { kind: 'refused', status: outcome.status, body: outcome.body };
        }
        if (outcome.kind === 'unreachable' && outcome.channel === 'server') {
            // The server channel was asked and its RPC threw: surface what it said, as the old
            // server fallback did, rather than flattening it into "no channel".
            throw outcome.error instanceof Error
                ? outcome.error
                : new Error(outcome.error !== undefined ? String(outcome.error) : 'RPC call failed');
        }
        return { kind: 'unavailable' };
    }

    /** Reads a carry outcome as the answer to the lifecycle action it carried. */
    private lifecycleOutcome(outcome: CarryOutcome<MachineLifecycleVerdict>): SessionActionOutcome {
        if (outcome.kind === 'done') {
            return outcome.value.applied === false
                ? { kind: 'refused', body: outcome.value.message }
                : { kind: 'applied' };
        }
        if (outcome.kind === 'absent') {
            return { kind: 'unsupported' };
        }
        if (outcome.kind === 'refused') {
            return outcome.reason === 'unsupported'
                ? { kind: 'unsupported' }
                : { kind: 'refused', status: outcome.status, body: outcome.body };
        }
        if (outcome.kind === 'bad-request') {
            return { kind: 'refused', status: outcome.status, body: outcome.body };
        }
        return { kind: 'unavailable' };
    }

    /**
     * Deletes a session by asking the machine that owns it, as a transaction in its own log.
     *
     * The App's own removal is local and forgettable; a machine's log survives this App, this
     * phone and this account's other devices, and the daemon replays it to the server until the
     * server agrees. So the machine is asked first, even when the row was born on the server: that
     * is what makes "deleted" a fact rather than a screen that is no longer showing something.
     *
     * The server is one of the channels, not a substitute for the machine: when no LAN or relay
     * address answers, the daemon is asked over its server socket (`deleteSession`, with
     * `killSession` as the name older builds registered). The deletion stays the machine's
     * transaction in every case — the server only carries the request.
     */
    private async deleteSessionOnMachine(sessionId: string, machineId: string): Promise<SessionActionOutcome> {
        const daemonSessionId = this.daemonSessionIdForRow(sessionId);
        const serverSessionId = this.serverIdForRow(sessionId);
        const path = `/lan/v2/sessions/${encodeURIComponent(daemonSessionId)}/delete`;
        const outcome = await this.carryChannelAction<MachineLifecycleVerdict>(sessionId, {
            machineId,
            operation: 'delete',
            path,
            proof: { operation: 'delete', target: daemonSessionId },
            run: (baseUrl, token, proof) => deleteSessionAt(baseUrl, token, daemonSessionId, proof ?? undefined)
                .then((ok) => (ok ? { applied: true as const } : null)),
            onServer: async () => {
                try {
                    const verdict = await apiSocket.machineRPC<MachineLifecycleVerdict | undefined, { sessionId: string }>(
                        machineId,
                        'deleteSession',
                        { sessionId: serverSessionId },
                    );
                    return await this.readVerdict(verdict);
                } catch (error) {
                    // A build from before the RPC name: the method is unknown, which is "this
                    // channel cannot carry it", not "the machine said no". The legacy pass below
                    // asks the name it does know.
                    if (error instanceof Error && /not found/i.test(error.message)) {
                        return null;
                    }
                    throw error;
                }
            },
        });
        if (outcome.kind !== 'absent' && !(outcome.kind === 'refused' && outcome.reason === 'unsupported')) {
            return this.lifecycleOutcome(outcome);
        }

        // The canonical route and RPC did not exist on this machine, so it is a build from before
        // they did. The old path always meant a deletion; asking it with the words that build
        // checks is how a delete still lands there.
        const legacy = await this.carryChannelAction<MachineLifecycleVerdict>(sessionId, {
            machineId,
            operation: 'archive',
            path: `/lan/sessions/${encodeURIComponent(sessionId)}/archive`,
            proof: { operation: 'archive', target: sessionId },
            run: (baseUrl, token, proof) => deleteSessionAtLegacy(baseUrl, token, sessionId, proof ?? undefined)
                .then((ok) => (ok ? { applied: true as const } : null)),
            onServer: async () => this.readVerdict(await apiSocket.machineRPC<MachineLifecycleVerdict | undefined, { sessionId: string }>(
                machineId,
                'killSession',
                { sessionId: serverSessionId },
            )),
        });
        return this.lifecycleOutcome(legacy);
    }

    /** Reads one machine answer as a verdict about a lifecycle action. */
    private readVerdict(verdict: MachineLifecycleVerdict | undefined): MachineLifecycleVerdict | null {
        if (!verdict) {
            return null;
        }
        if (verdict.success === false || verdict.applied === false) {
            return {
                success: false,
                applied: false,
                ...(verdict.reason ? { reason: verdict.reason } : {}),
                ...(verdict.message ? { message: verdict.message } : {}),
            };
        }
        return { success: true, applied: true };
    }

    /**
     * Archives a session: stop it and keep the row, its history and the server's record.
     *
     * Not a deletion dressed differently. A machine that does not know the archive route is a
     * build from before this action existed, and the caller must not turn that into a delete:
     * replacing a session the person asked to keep with one gone for good is the one substitution
     * this must never make.
     */
    async archiveSession(sessionId: string, machineId?: string): Promise<SessionActionOutcome> {
        const owner = machineId ?? getSession(sessionId)?.metadata?.machineId;
        if (!owner) {
            return { kind: 'unavailable' };
        }
        const daemonSessionId = this.daemonSessionIdForRow(sessionId);
        const serverSessionId = this.serverIdForRow(sessionId);
        const outcome = await this.carryChannelAction<MachineLifecycleVerdict>(sessionId, {
            machineId: owner,
            operation: 'archive',
            path: `/lan/v2/sessions/${encodeURIComponent(daemonSessionId)}/archive`,
            proof: { operation: 'archive', target: daemonSessionId },
            run: (baseUrl, token, proof) => archiveSessionAt(baseUrl, token, daemonSessionId, proof ?? undefined)
                .then((ok) => (ok ? { applied: true as const } : null)),
            onServer: async () => {
                try {
                    return this.readVerdict(
                        await apiSocket.machineRPC<MachineLifecycleVerdict | undefined, { sessionId: string }>(
                            owner,
                            'archiveSession',
                            { sessionId: serverSessionId },
                        ),
                    );
                } catch (error) {
                    // A build from before this action existed. It is "this channel cannot carry
                    // it", not "the machine declined" — and it must never turn into a delete.
                    if (error instanceof Error && /not found/i.test(error.message)) {
                        return null;
                    }
                    throw error;
                }
            },
        });
        const answer = this.lifecycleOutcome(outcome);
        log.log(`📦 archive ${sessionId}: ${answer.kind}`);
        return answer;
    }

    /**
     * Deletes a session as the person asked.
     *
     * A row that names a machine belongs to that machine, and the machine is asked over its own
     * channels: the LAN first, the relay next, then the server socket it holds. There is no queue
     * for another time — if no channel answers, the deletion failed and the person is told. The
     * server is never asked to stand in for a sleeping machine, because its delete would remove
     * the account's row while the machine kept running a session nobody meant to keep.
     *
     * A row with no machine owner, or a machine whose build predates the machine-side deletion,
     * uses the server's delete, which is where every deletion used to go.
     */
    async sessionDelete(sessionId: string): Promise<{ success: boolean; message?: string }> {
        const machineId = getSession(sessionId)?.metadata?.machineId;
        if (!machineId) {
            return this.deleteSessionOnServer(sessionId);
        }
        const outcome = await this.deleteSessionOnMachine(sessionId, machineId);
        const decision = decideSessionDelete(outcome);
        if (decision.kind === 'applied') {
            // The machine's log is the durable record; this device's tombstone is what keeps a
            // stale server or daemon listing from putting the row back before the replay lands.
            storage.getState().deleteSession(sessionId);
            return { success: true };
        }
        if (decision.kind === 'legacy-server') {
            return this.deleteSessionOnServer(sessionId);
        }
        return { success: false, message: decision.message };
    }

    /**
     * The server's delete: how every deletion worked before a machine could record one.
     *
     * Reached only for a row with no machine owner, or for a machine whose build answered that it
     * has no archive route. The local cleanup on an ambiguous answer is deliberate and predates
     * this path: the person asked for the row to be gone, and a server that cannot confirm a delete
     * must not leave a row on screen that no other party will remove either.
     */
    private async deleteSessionOnServer(sessionId: string): Promise<{ success: boolean; message?: string }> {
        try {
            const serverSessionId = this.serverIdForRow(sessionId);
            const response = await apiSocket.request(`/v1/sessions/${serverSessionId}`, {
                method: 'DELETE'
            });

            if (response.ok) {
                return { success: true };
            }

            // Session already deleted on another device — silently remove from local state.
            if (response.status === 404) {
                storage.getState().deleteSession(sessionId);
                return { success: true };
            }

            // For other server errors, still clean up locally — the user explicitly asked to
            // delete and the session may already be gone. Only block on 403 (forbidden).
            if (response.status !== 403) {
                storage.getState().deleteSession(sessionId);
                return { success: true };
            }

            const error = await response.text();
            return {
                success: false,
                message: error || 'Failed to delete session'
            };
        } catch (_error) {
            // Network error — server unreachable. Clean up locally anyway since the session is
            // likely already gone from the server (deleted from another device).
            storage.getState().deleteSession(sessionId);
            return { success: true };
        }
    }

    /** Whether this session's CLI publishes its working tree in metadata. */
    private gitStatusPublished(sessionId: string): boolean {
        return getSession(sessionId)?.metadata?.gitStatus !== undefined;
    }

    /**
     * Takes the working tree a session published and makes it the App's badge.
     *
     * The CLI computes it where the tree is; this is the other end of that. Equal values are
     * skipped rather than rewritten — the metadata arrives again on every reconnect and on every
     * list refresh, and an unchanged badge is not news.
     */
    private applyPublishedGitStatus(sessions: readonly { id: string; metadata?: Metadata | null }[]): void {
        const store = storage.getState();
        for (const session of sessions) {
            const status = session.metadata?.gitStatus;
            if (!status) {
                continue;
            }
            // Badges are read for the row on screen, which is keyed by uid for a local-first row.
            const id = this.rowIdForServerId(session.id);
            const current = getSessionGitStatus(id);
            if (current && this.sameGitStatus(current, status)) {
                continue;
            }
            store.applyGitStatus(id, status);
        }
    }

    /** Everything the badge draws, without the timestamp that changes on every computation. */
    private sameGitStatus(a: GitStatus, b: GitStatus): boolean {
        return a.branch === b.branch
            && a.isDirty === b.isDirty
            && a.modifiedCount === b.modifiedCount
            && a.untrackedCount === b.untrackedCount
            && a.stagedCount === b.stagedCount
            && a.stagedLinesAdded === b.stagedLinesAdded
            && a.stagedLinesRemoved === b.stagedLinesRemoved
            && a.unstagedLinesAdded === b.unstagedLinesAdded
            && a.unstagedLinesRemoved === b.unstagedLinesRemoved
            && a.linesAdded === b.linesAdded
            && a.linesRemoved === b.linesRemoved
            && a.linesChanged === b.linesChanged
            && (a.upstreamBranch ?? null) === (b.upstreamBranch ?? null)
            && (a.aheadCount ?? 0) === (b.aheadCount ?? 0)
            && (a.behindCount ?? 0) === (b.behindCount ?? 0)
            && (a.stashCount ?? 0) === (b.stashCount ?? 0);
    }

    /**
     * An action a channel carries for a session or a machine: spawn, restart, delete, archive,
     * control, subagents.
     *
     * One method for all of them, because they differ only in what they ask for. The server and
     * the machine's own routes are peers here: the order comes from the device's channel priority
     * (or the session's selected channel), each driver declares whether it accepts the operation,
     * and its endpoints come from the driver itself. The same rules apply everywhere — credential
     * per daemon address when a daemon channel is tried, account proof of this request, and an
     * unanswered address is a reason to try the next address/channel, while a refusal ends the
     * carry.
     *
     * Returns the carry's own outcome, so a caller answers "what did the machine say" from what it
     * actually said rather than from which bucket the answer was filed in.
     */
    private async carryChannelAction<T>(
        sessionId: string | null,
        action: {
            operation: ChannelOperation;
            path?: string;
            /**
             * The machine to ask, when the caller knows it without the row — a queued deletion
             * outlives the local session, and the intent is where its owner is remembered.
             */
            machineId?: string;
            /** The account's proof names this, not the path: a path changes with the route. */
            proof?: { operation: string; target: string };
            run: (baseUrl: string, token: string, proof: Record<string, string> | undefined) => Promise<T | null>;
            /**
             * How the *server* channel carries this action, when the server is the channel that
             * accepts it. Left out by callers whose action only a machine can do — and when it is
             * left out, the server is not offered the action at all, rather than being asked and
             * made to answer "cannot" in a form indistinguishable from the machine saying no.
             */
            onServer?: () => Promise<T | null>;
        },
    ): Promise<CarryOutcome<T>> {
        const machineId = action.machineId ?? (sessionId ? getSession(sessionId)?.metadata?.machineId : undefined);
        if (!machineId) {
            return { kind: 'refused', reason: 'unsupported', channel: null };
        }
        const machineKey = this.getMachineKey(machineId);
        // The same decision the session's messages are read over, when there is a session; a
        // machine action with no session yet (spawn) follows the device's channel order directly.
        // The server is one of the channels here, not a special case bolted on outside: which
        // channel carries it is `accepts` and the order, and a channel that fails is where the
        // next one starts.
        const preferred = sessionId ? this.preferredChannel(sessionId) : null;
        const enabled = enabledChannels(this.channelPriority());
        // Structural, so it is decided before any attempt rather than answered by one: a server
        // with no way to carry this action, a channel switched off, and a machine this device
        // holds no key for are channels that were never candidates — and inventing an answer from
        // them is how "refused via server" once said something no machine ever said.
        const drivers = this.channelDrivers().filter(
            (driver): driver is ChannelDriver =>
                driver.channel === 'server'
                    ? enabled.server === true && !!action.onServer && driver.supports(action.operation)
                    : enabled[driver.channel as DaemonRoute] === true && !!machineKey,
        );
        // A real comparison: the preferred channel first, the rest in the order the device lists
        // them. `sort` needs an answer that does not depend on which side it is asked about.
        const rank = (channel: SessionChannel): number => (preferred !== null && channel === preferred ? 0 : 1);
        const order = preferred === null
            ? drivers
            : [...drivers].sort((a, b) => rank(a.channel) - rank(b.channel));

        // Which channels this action will actually be offered to, and why — the list's answer and
        // this one are computed from different facts (reach vs usable addresses), and when they
        // disagree the action silently goes somewhere the screen never said it would.
        log.log(
            `🔄 carry ${action.operation} ${sessionId ?? machineId}: preferred=${preferred ?? 'priority'}` +
            ` order=[${order.map((d) => d.channel).join('>')}]` +
            ` accepts=[${order.filter((d) => d.accepts(action.operation, machineId, Date.now())).map((d) => d.channel).join('>')}]` +
            ` machineKey=${machineKey ? 'yes' : 'no'}`
        );
        const outcome = await carryOperation<T>({
            drivers: order,
            operation: action.operation,
            machineId,
            attempt: async (endpoint) => {
                if (endpoint.kind === 'server') {
                    try {
                        const value = await action.onServer!();
                        return value === null ? { kind: 'absent' } : { kind: 'done', value };
                    } catch (error) {
                        // Not `refused`: the RPC may well have reached the daemon and started the
                        // work, and the answer is what did not come back. Calling that a refusal is
                        // how a restart that *did* happen gets reported as one no channel would do.
                        return { kind: 'unreachable', error };
                    }
                }
                try {
                    // The credential and the proof are inside the try for the same reason the run
                    // is: a handshake the daemon answers is an answer, and it used to escape this
                    // block as silence — recording a healthy address as failing for saying no.
                    // A token minted before a daemon restart is replaced and tried once more;
                    // its 401 came from the token check, before the route or the proof ran.
                    const value = await withLanCredential(endpoint.baseUrl, machineKey!, async (token) => {
                        const proof = action.proof ? await accountProofHeaders(action.proof) : null;
                        return await action.run(endpoint.baseUrl, token, proof ?? undefined);
                    });
                    return value === null ? { kind: 'absent' } : { kind: 'done', value };
                } catch (error) {
                    if (error instanceof LanRequestError) {
                        // A daemon's answer, sorted by what it is about — a refusal of this device
                        // or this action, or a statement about the request itself. Where each ends
                        // the carry is the loop's business, not this closure's.
                        return attemptFromStatus(error.status, error.body);
                    }
                    throw error;
                }
            },
            recorder: this.healthRecorder(),
        });
        const detail = outcome.kind === 'refused' || outcome.kind === 'bad-request'
            ? ` status=${outcome.status ?? '-'} body=${outcome.body ?? '-'}`
            : outcome.kind === 'unreachable' && outcome.error !== undefined
                ? ` error=${String(outcome.error).slice(0, 200)}`
                : '';
        log.log(`🔄 carry ${action.operation} ${sessionId}: ${outcome.kind} via ${outcome.kind === 'done' || outcome.kind === 'absent' ? outcome.channel : outcome.kind === 'unreachable' ? outcome.channel : ''}${detail}`);
        return outcome;
    }


    /**
     * A machine-scoped RPC over whichever channel carries it, with the server as a peer.
     *
     * The parameters are encrypted once with the machine key; the daemon's handler manager opens
     * them with the same key, runs the registered handler and answers encrypted, exactly as the
     * server's `rpc-call` forwards the same bytes. A machine that refuses ends the carry (the
     * server would be asking the same machine by another road); silence moves to the next channel.
     */
    async machineRpc<R, A>(
        machineId: string,
        method: string,
        params: A,
        options?: { timeoutMs?: number },
    ): Promise<R> {
        const machineEncryption = this.encryption.getMachineEncryption(machineId);
        if (!machineEncryption) {
            throw new Error(`Machine encryption not found for ${machineId}`);
        }
        const encryptedParams = await machineEncryption.encryptRaw(params);
        const outcome = await this.carryChannelAction<R>(null, {
            machineId,
            operation: 'machineRpc',
            proof: { operation: 'machine-rpc', target: machineId },
            run: async (baseUrl, token, proof) => {
                const answer = await machineRpcAt(
                    baseUrl,
                    token,
                    method,
                    encryptedParams,
                    proof ?? undefined,
                    options?.timeoutMs,
                );
                return await machineEncryption.decryptRaw(answer) as R;
            },
            onServer: async () => await apiSocket.machineRPC<R, A>(machineId, method, params),
        });
        if (outcome.kind === 'done') {
            return outcome.value;
        }
        if (outcome.kind === 'refused') {
            throw new Error(outcome.body
                ? `The machine refused this action (${outcome.status ?? 'refused'}): ${outcome.body}`
                : 'The machine refused this action. It needs the account to authorise it.');
        }
        if (outcome.kind === 'bad-request') {
            throw new Error(outcome.body
                ? `The machine rejected this request (${outcome.status}): ${outcome.body}`
                : 'The machine rejected this request.');
        }
        if (outcome.kind === 'unreachable') {
            const detail = outcome.error instanceof Error ? outcome.error.message : undefined;
            throw new Error(detail ? `RPC call failed: ${detail}` : 'The machine did not answer the request');
        }
        throw new Error('RPC method not available');
    }

    /**
     * Updates a machine's metadata over whichever channel carries it, with the server as a peer.
     *
     * The caller encrypts the metadata with the machine key once; the daemon opens it, forwards it
     * to the server when that socket is up, or queues it locally for replay on the next connect.
     * The answer keeps the server's ack shape, so the caller's optimistic-concurrency retry works
     * on every channel.
     */
    async machineUpdateMetadata(
        machineId: string,
        encryptedMetadata: string,
        expectedVersion: number,
    ): Promise<LanMachineMetadataUpdateResult> {
        const outcome = await this.carryChannelAction<LanMachineMetadataUpdateResult>(null, {
            machineId,
            operation: 'machineMetadata',
            proof: { operation: 'machine-metadata', target: machineId },
            run: (baseUrl, token, proof) => updateMachineMetadataAt(
                baseUrl,
                token,
                encryptedMetadata,
                expectedVersion,
                proof ?? undefined,
            ),
            onServer: async () => await apiSocket.emitWithAck('machine-update-metadata', {
                machineId,
                metadata: encryptedMetadata,
                expectedVersion,
            }) as LanMachineMetadataUpdateResult,
        });
        if (outcome.kind === 'done') {
            return outcome.value;
        }
        if (outcome.kind === 'refused') {
            throw new Error(outcome.body
                ? `The machine refused this action (${outcome.status ?? 'refused'}): ${outcome.body}`
                : 'The machine refused this action. It needs the account to authorise it.');
        }
        if (outcome.kind === 'bad-request') {
            throw new Error(outcome.body
                ? `The machine rejected this request (${outcome.status}): ${outcome.body}`
                : 'The machine rejected this request.');
        }
        if (outcome.kind === 'unreachable') {
            const detail = outcome.error instanceof Error ? outcome.error.message : undefined;
            throw new Error(detail ? `Machine metadata update failed: ${detail}` : 'The machine did not answer the request');
        }
        throw new Error('Failed to update machine metadata');
    }

    /**
     * Starts a session on a machine, over whichever channel carries it.
     *
     * Every channel is a peer here: the machine's own routes and the server's RPC both name the
     * same daemon action, are offered in the device's channel order, and are asked through the
     * same carry as restart/control/delete. The server is not a separate fallback branch; it is
     * the channel whose attempt forwards `spawn-happy-session` through the server socket, while
     * a daemon channel posts the same fields to `/lan/spawn`. A refusal or malformed request ends
     * the carry with the machine's answer; silence or an older daemon without the route moves on.
     */
    async spawnSessionOnMachine(options: SpawnSessionOptions): Promise<SpawnSessionResult> {
        // One id for this create action, repeated on every channel this call tries. The daemon
        // answers a repeated id with the result it already has, so an answer lost after the process
        // started cannot become a second session on the fallback.
        const spawnRequestId = options.spawnRequestId ?? randomUUID();
        const clientRequestId = options.clientRequestId ?? spawnRequestId;
        const requestedProfileId = options.profileId === null
            ? undefined
            : (options.profileId ?? options.environmentVariables?.HAPPY_INITIAL_PROFILE_ID?.trim()) || undefined;
        const profileId = requestedProfileId ?? (options.profileId === null ? null : undefined);
        const useVault = requestedProfileId !== undefined
            && this.canUseProfileVaultForMachine(options.machineId);
        const environmentVariables = useVault && requestedProfileId !== undefined
            ? this.withoutProfileEnvironment(options.environmentVariables, requestedProfileId)
            : options.environmentVariables;
        const profileEnvFallback = !useVault
            && requestedProfileId !== undefined
            && this.hasProfileEnvironmentFallback(environmentVariables, requestedProfileId);
        const body: LanSpawnRequest = {
            directory: options.directory,
            spawnRequestId,
            clientRequestId,
            ...(options.approvedNewDirectoryCreation !== undefined
                ? { approvedNewDirectoryCreation: options.approvedNewDirectoryCreation }
                : {}),
            ...(options.token ? { token: options.token } : {}),
            ...(options.agent ? { agent: options.agent } : {}),
            ...(profileId !== undefined ? { profileId } : {}),
            ...(options.smartProfileId !== undefined ? { smartProfileId: options.smartProfileId } : {}),
            ...(options.smartProfileTier !== undefined ? { smartProfileTier: options.smartProfileTier } : {}),
            ...(profileEnvFallback ? { profileEnvFallback: true } : {}),
            ...(environmentVariables ? { environmentVariables } : {}),
            ...(options.proxyViaRelay !== undefined ? { proxyViaRelay: options.proxyViaRelay } : {}),
            ...(options.sandboxConfig ? { sandboxConfig: options.sandboxConfig } : {}),
            ...(options.requiresDesktop ? { requiresDesktop: true } : {}),
            // A machine that can answer before the server names the session should do so:
            // without this the App waits its 30s for an id and the local-first start looks
            // like a failed spawn.
            expectAccepted: true,
        };
        const outcome = await this.carryChannelAction<LanSpawnVerdict>(null, {
            machineId: options.machineId,
            operation: 'spawn',
            proof: { operation: 'spawn', target: options.directory },
            run: (baseUrl, token, proof) => spawnSessionAt(baseUrl, token, body, proof ?? undefined),
            onServer: async () => {
                const result = await machineSpawnNewSession({
                    ...options,
                    spawnRequestId,
                    ...(profileId !== undefined ? { profileId } : {}),
                    ...(profileEnvFallback ? { profileEnvFallback: true } : {}),
                    environmentVariables,
                });
                switch (result.type) {
                    case 'success':
                        return { type: 'success', sessionId: result.sessionId };
                    case 'accepted':
                        return {
                            type: 'accepted',
                            ref: result.ref,
                            tag: result.tag,
                            ...(result.sessionUid ? { sessionUid: result.sessionUid } : {}),
                            generation: result.generation,
                            phase: result.phase,
                            ...(result.directory ? { directory: result.directory } : {}),
                            ...(result.agent ? { agent: result.agent } : {}),
                            ...(result.machineId ? { machineId: result.machineId } : {}),
                            ...(result.createdAt !== undefined ? { createdAt: result.createdAt } : {}),
                            ...(result.homeDir ? { homeDir: result.homeDir } : {}),
                            ...(result.projectPath ? { projectPath: result.projectPath } : {}),
                            ...(result.branchName ? { branchName: result.branchName } : {}),
                            ...(result.isWorktree !== undefined ? { isWorktree: result.isWorktree } : {}),
                            ...(result.profileId ? { profileId: result.profileId } : {}),
                            ...(result.dataEncryptionKey ? { dataEncryptionKey: result.dataEncryptionKey } : {}),
                        };
                    case 'requestToApproveDirectoryCreation':
                        return { type: 'requestToApproveDirectoryCreation', directory: result.directory };
                    case 'pending':
                        return {
                            type: 'pending',
                            clientRequestId: result.clientRequestId,
                            retryAfterMs: result.retryAfterMs,
                        };
                    case 'error':
                        return { type: 'error', errorMessage: result.errorMessage };
                }
            },
        });
        log.log(`🔄 spawn ${options.directory}: ${outcome.kind}${outcome.kind === 'done' ? ` via ${outcome.channel}` : ''}`);
        if (outcome.kind === 'done') {
            const verdict = outcome.value;
            switch (verdict.type) {
                case 'success':
                    return this.wakeSpawnedSessionSources({ type: 'success', sessionId: verdict.sessionId }, options.machineId);
                case 'requestToApproveDirectoryCreation':
                    return { type: 'requestToApproveDirectoryCreation', directory: verdict.directory };
                case 'pending':
                    return {
                        type: 'pending',
                        clientRequestId: verdict.clientRequestId,
                        retryAfterMs: verdict.retryAfterMs,
                    };
                case 'accepted': {
                    // Only produced for a caller that asks for it. The acceptance carries the
                    // row's basic facts and wrapped key, so the App creates it directly; the
                    // server id arrives later and is merged into the same row.
                    const accepted: SpawnSessionResult = {
                        type: 'accepted',
                        ref: verdict.ref,
                        tag: verdict.tag,
                        ...(verdict.sessionUid ? { sessionUid: verdict.sessionUid } : {}),
                        generation: verdict.generation,
                        phase: verdict.phase,
                        ...(verdict.directory ? { directory: verdict.directory } : {}),
                        ...(verdict.agent ? { agent: verdict.agent } : {}),
                        ...(verdict.machineId ? { machineId: verdict.machineId } : {}),
                        ...(verdict.createdAt !== undefined ? { createdAt: verdict.createdAt } : {}),
                        ...(verdict.homeDir ? { homeDir: verdict.homeDir } : {}),
                        ...(verdict.projectPath ? { projectPath: verdict.projectPath } : {}),
                        ...(verdict.branchName ? { branchName: verdict.branchName } : {}),
                        ...(verdict.isWorktree !== undefined ? { isWorktree: verdict.isWorktree } : {}),
                        ...(verdict.profileId ? { profileId: verdict.profileId } : {}),
                        ...(verdict.dataEncryptionKey ? { dataEncryptionKey: verdict.dataEncryptionKey } : {}),
                    };
                    await this.seedSpawnedSessionRow(options, accepted);
                    return this.wakeSpawnedSessionSources(accepted, options.machineId);
                }
                case 'error':
                    return {
                        type: 'error',
                        errorMessage: verdict.errorMessage,
                        ...(verdict.capabilityError !== undefined ? { capabilityError: verdict.capabilityError } : {}),
                    };
            }
        }
        if (outcome.kind === 'bad-request') {
            return {
                type: 'error',
                errorMessage: `the machine rejected the request: ${outcome.body ?? `HTTP ${outcome.status}`}`,
            };
        }
        if (outcome.kind === 'refused') {
            return {
                type: 'error',
                errorMessage: outcome.reason === 'no-endpoint'
                    ? 'the machine refused to start the session'
                    : 'no enabled channel can start a session on this machine',
            };
        }
        if (outcome.kind === 'unreachable') {
            return {
                type: 'error',
                errorMessage: `Session spawning failed - could not reach ${options.machineId} on any channel`,
            };
        }
        return {
            type: 'error',
            errorMessage: 'Session spawning failed - the machine does not support starting sessions',
        };
    }

    /**
     * The addresses one read may try, asked of the channels themselves.
     *
     * The channels answer where they would send — ordered, health-filtered, and skipping an address a
     * read cannot afford to wait on — so the read path holds no address logic of its own any more.
     */
    private readCandidates(machineId: string | undefined, routes: readonly DaemonRoute[]): { baseUrl: string; route: 'lan' | 'relay' }[] {
        if (!machineId) {
            return [];
        }
        const now = Date.now();
        return this.channelDrivers()
            .filter((driver) => driver.channel !== 'server' && routes.includes(driver.channel as DaemonRoute))
            .flatMap((driver) => driver.endpoints(machineId, now, { forRead: true }))
            .flatMap((endpoint) => (endpoint.kind === 'address' ? [{ baseUrl: endpoint.baseUrl, route: endpoint.route }] : []));
    }

    /**
     * Which routes one read may use, asked of the channels rather than worked out here.
     *
     * `forceRoute` is the caller saying so outright. Otherwise a session on a channel reads on that
     * channel and only that one — a session on the relay does not browse for a machine known to be
     * elsewhere — and a session the server is carrying has no channel of its own, so every daemon
     * channel that would accept a read is offered, in the device's priority order.
     *
     * That order is the point of asking: the list used to be the literal `['lan', 'relay']` here,
     * so this was the one place a priority change did not reach.
     */
    private readRoutes(sessionId: string, machineId: string | undefined, forceRoute?: DaemonRoute): DaemonRoute[] {
        const drivers = this.channelDrivers().filter((driver) => driver.channel !== 'server');
        const now = Date.now();
        const pinned = storage.getState().channelOverride[sessionId];
        return readRoutes({
            forced: forceRoute,
            pinned: pinned && pinned !== 'server' ? (pinned as DaemonRoute) : pinned === 'server' ? 'server' : undefined,
            chosen: this.preferredChannel(sessionId),
            accepts: (route) => !machineId
                ? false
                : drivers.some((driver) => driver.channel === route && driver.accepts('read', machineId, now)),
        });
    }

    /** Where an attempt's outcome is written, so the next caller starts from what this one learned. */
    private healthRecorder(): HealthRecorder {
        return {
            succeeded: (machineId, route, baseUrl) => storage.getState().candidateSucceeded(machineId, route, baseUrl),
            failed: (machineId, route, baseUrl) => storage.getState().candidateFailed(machineId, route, baseUrl),
        };
    }

    /**
     * The LAN addresses this App is holding a live socket at, per machine.
     *
     * One address per machine — the socket's own — and it is verified continuously by its
     * heartbeat, so it cannot go quietly stale the way "something answered here once" can: when the
     * address stops answering, the socket drops and takes this entry with it. That is the whole of
     * what makes these worth asking for a roster where a published address is not, and why a
     * device on another network holds none and pays nothing here.
     */
    private heldLanAddresses(): { machineId: string; baseUrls: string[] }[] {
        const held = new Map<string, string[]>();
        for (const socket of Object.values(storage.getState().daemonSockets)) {
            if (socket.route !== 'lan' || socket.phase !== 'live' || !socket.baseUrl) {
                continue;
            }
            const addresses = held.get(socket.machineId);
            if (addresses) {
                if (!addresses.includes(socket.baseUrl)) {
                    addresses.push(socket.baseUrl);
                }
            } else {
                held.set(socket.machineId, [socket.baseUrl]);
            }
        }
        return [...held].map(([machineId, baseUrls]) => ({ machineId, baseUrls }));
    }

    /**
     * Wait briefly for the relay hub's first directory during a cold-start roster.
     *
     * The hub usually delivers each daemon's published session summaries long before the
     * challenge-response and full `/lan/sessions` body for every machine have finished over the
     * relay. Resolving on the first non-empty directory lets those rows be applied immediately,
     * while the direct reads continue in the background for revision and tombstone confirmation.
     */
    private waitForRelayDirectory(timeoutMs = 5_000): {
        promise: Promise<Record<string, RelayDirectoryEntry>>;
        cancel: () => void;
    } {
        const initial = storage.getState().relayDirectory;
        if (Object.keys(initial).length > 0) {
            return { promise: Promise.resolve(initial), cancel: () => {} };
        }
        let resolveDirectory!: (entries: Record<string, RelayDirectoryEntry>) => void;
        let timer: ReturnType<typeof setTimeout> | null = null;
        let unsubscribe = () => {};
        let done = false;
        const finish = (entries: Record<string, RelayDirectoryEntry>) => {
            if (done) return;
            done = true;
            if (timer !== null) clearTimeout(timer);
            unsubscribe();
            resolveDirectory(entries);
        };
        const promise = new Promise<Record<string, RelayDirectoryEntry>>((resolve) => {
            resolveDirectory = resolve;
            unsubscribe = storage.subscribe((state, previous) => {
                if (state.relayDirectory !== previous.relayDirectory
                    && Object.keys(state.relayDirectory).length > 0) {
                    finish(state.relayDirectory);
                }
            });
            timer = setTimeout(() => finish(storage.getState().relayDirectory), timeoutMs);
            (timer as unknown as { unref?: () => void }).unref?.();
            const current = storage.getState().relayDirectory;
            if (Object.keys(current).length > 0) finish(current);
        });
        return { promise, cancel: () => finish({}) };
    }

    /**
     * Wait briefly for a LAN socket to come alive during a cold-start roster read.
     *
     * The first roster starts before relay discovery has opened any machine sockets. If a live
     * LAN socket appears while relay requests are still in flight, its address is raced against
     * those relays so the local machine's roster arrives at LAN speed instead of waiting for its
     * full roster to travel back through the relay.
     */
    private waitForHeldLanAddresses(timeoutMs = 3_000): Promise<{ machineId: string; baseUrls: string[] }[]> {
        const initial = this.heldLanAddresses();
        if (initial.length > 0) return Promise.resolve(initial);
        return new Promise((resolve) => {
            let done = false;
            let timer: ReturnType<typeof setTimeout> | null = null;
            let unsubscribe = () => {};
            const finish = () => {
                if (done) return;
                done = true;
                if (timer !== null) clearTimeout(timer);
                unsubscribe();
                resolve(this.heldLanAddresses());
            };
            unsubscribe = storage.subscribe((state, previous) => {
                if (state.daemonSockets !== previous.daemonSockets && this.heldLanAddresses().length > 0) {
                    finish();
                }
            });
            timer = setTimeout(finish, timeoutMs);
            (timer as unknown as { unref?: () => void }).unref?.();
            if (this.heldLanAddresses().length > 0) finish();
        });
    }

    /**
     * Asks a machine to replace a session's process, over whichever channel carries it.
     *
     * The ask can say more than "restart". A generation makes a repeat land on the restart that
     * has already happened instead of killing a second process, and `expectAccepted` narrows the
     * wait from the finished outcome to the machine taking responsibility — a restart outlives any
     * request, and the row's phase carries the rest. Both travel on the LAN route and on the
     * server's RPC to the same daemon handler, because the machine is the one that decides.
     *
     * A channel that was asked and did not answer is reported as success: the work may well be
     * under way, and the next listing is what says so. `null` is kept for "no channel offered it".
     */
    async restartSession(sessionId: string, machineId: string, options?: RestartAsk): Promise<LanRestartVerdict | null> {
        // No early machine-key guard: the machine's own channels need it, the server channel does
        // not, and `carryChannelAction` filters channels by what each can carry. The server is a
        // peer route for this action, not a fallback outside the channel layer.
        // The profile as it is *now*, not as the last user message left it. A restart is asked for
        // after an edit (a new route, a new login) and before any message exists to carry it; the
        // daemon can only recover the older copy. Sending the current one is what makes a restart
        // an injection point rather than a replay of the previous message.
        const session = getSession(sessionId);
        const profiles = storage.getState().settings.profiles ?? [];
        const profileId = session?.profileId ?? undefined;
        const useVault = profileId !== undefined
            && this.canUseProfileVaultForMachine(machineId);
        const environmentVariables = session && !useVault
            ? resolveRestartProfileEnv(session, profiles)
            : undefined;
        const proxyViaRelay = session ? resolveMessageProxyViaRelay(session, profiles) : undefined;
        const smartProfileId = session?.smartProfileId !== undefined
            ? session.smartProfileId
            : (session?.metadata?.currentSmartProfileId ?? undefined);
        const smartProfileTier = smartProfileId && session
            ? (session.modelMode ?? session.metadata?.currentModelCode ?? undefined)
            : undefined;
        const ask: RestartAsk = {
            ...options,
            ...(profileId !== undefined ? { profileId } : {}),
            ...(smartProfileId !== undefined ? { smartProfileId } : {}),
            ...(smartProfileTier !== undefined ? { smartProfileTier } : {}),
            ...(environmentVariables !== undefined ? { environmentVariables, profileEnvFallback: true } : {}),
            ...(proxyViaRelay !== undefined ? { proxyViaRelay } : {}),
        };
        // The same ordering that governs where this session's messages are read from: a session
        // pinned to one channel is restarted on it, and one the App is reading over the LAN is
        // restarted there. The server carries it too, when no machine channel answered first — an
        // answer from the machine ends the carry and is reported, not routed around.
        const daemonSessionId = this.daemonSessionIdForRow(sessionId);
        const serverSessionId = this.serverIdForRow(sessionId);
        const outcome = await this.carryChannelAction<LanRestartVerdict>(sessionId, {
            operation: 'restart',
            path: `/lan/sessions/${encodeURIComponent(daemonSessionId)}/restart`,
            proof: { operation: 'restart', target: daemonSessionId },
            run: (baseUrl, token, proof) => restartSessionAt(baseUrl, token, daemonSessionId, proof ?? undefined, ask),
            // The server carries the same action by asking the daemon on this App's behalf. It is a
            // channel like the others: tried when its turn comes, and skipped when it cannot. The
            // daemon reads the same fields from this path as from its own route, so the ask is
            // built once rather than described twice and allowed to drift.
            onServer: () => apiSocket.machineRPC<
                LanRestartVerdict,
                {
                    sessionId: string;
                    generation?: number;
                    expect?: 'accepted';
                    profileId?: string | null;
                    smartProfileId?: string | null;
                    smartProfileTier?: string | null;
                    environmentVariables?: Record<string, string>;
                    profileEnvFallback?: boolean;
                    proxyViaRelay?: boolean;
                }
            >(
                machineId, 'restartSession', { sessionId: serverSessionId, ...(restartAskBody(ask) ?? {}) },
            ),
        });
        if (outcome.kind === 'done') {
            const verdict = outcome.value;
            log.log(
                `🔄 restart ${sessionId}: ${verdict.success ? 'accepted' : verdict.error ?? 'refused'}`
                + `${verdict.stage ? ` stage=${verdict.stage}` : ''}`
                + `${verdict.generation !== undefined ? ` generation=${verdict.generation}` : ''}`
                + `${verdict.reason ? ` reason=${verdict.reason}` : ''}`,
            );
            return verdict;
        }
        if (outcome.kind === 'bad-request') {
            log.log(`🔄 restart ${sessionId}: the machine rejected the request (${outcome.status})`);
            return { success: false, error: `the machine rejected this request (${outcome.status}): ${outcome.body ?? 'no explanation'}` };
        }
        if (outcome.kind === 'refused' && outcome.reason === 'no-endpoint') {
            log.log(`🔄 restart ${sessionId}: the machine refused (${outcome.status ?? '-'})`);
            return { success: false, error: `the machine refused this action (${outcome.status ?? 'refused'}): ${outcome.body ?? 'it needs the account to authorise it'}` };
        }
        if (outcome.kind === 'unreachable' || outcome.kind === 'absent') {
            // Somebody was asked and did not answer. The restart may well be under way — a machine
            // restarting a session takes longer than a request waits — so this is not a failure and
            // must not be reported as one.
            log.log(`🔄 restart ${sessionId}: asked, and the verdict did not come back`);
            return { success: true };
        }
        log.log(`🔄 restart ${sessionId}: no channel could carry it`);
        return null;
    }

    /**
     * The links a machine's daemon currently holds.
     *
     * Read-only, over the same channel ladder as every other machine question. A machine that is
     * offline or predates the route answers with null; the UI says "unknown", not "no links".
     */
    async federationStatus(machineId: string): Promise<LanFederationStatus | null> {
        const outcome = await this.carryChannelAction<LanFederationStatus>(null, {
            machineId,
            operation: 'federation',
            run: (baseUrl, token) => fetchFederationStatus(baseUrl, token),
        });
        return outcome.kind === 'done' ? outcome.value : null;
    }

    /**
     * Links two daemons, as one user action.
     *
     * Both directions are installed by the App, because the trust record lives on the daemon that
     * has to verify the other's signature. If the second install fails the first is removed again:
     * a half-link would show as "linked" in one machine's status and refuse every message it tries
     * to send. The account proof is the consent; the machine token is the channel.
     */
    async linkFederation(machineA: string, machineB: string): Promise<{ ok: boolean; error?: string }> {
        if (machineA === machineB) {
            return { ok: false, error: 'Choose two different machines.' };
        }
        const keyA = this.getMachineKey(machineA);
        const keyB = this.getMachineKey(machineB);
        if (!keyA || !keyB) {
            return { ok: false, error: 'Both machines must be paired with this account.' };
        }
        const crypto = this.federationCrypto();
        const [keysA, keysB] = await Promise.all([
            federationKeysFor(keyA, crypto),
            federationKeysFor(keyB, crypto),
        ]);
        const relayUrl = relayOriginFrom(storage.getState().relayEndpoints);
        const nameOf = (id: string): string => {
            const machine = storage.getState().machines[id];
            return machine?.metadata?.displayName || machine?.metadata?.host || id;
        };
        const linkId = randomUUID();
        const bodyFor = (
            peer: { machineId: string; tag: string; signPublicKey: string; boxPublicKey: string },
            name: string,
        ): LanFederationLinkBody => ({
            linkId,
            relayUrl,
            name,
            peer,
        });
        const installedA = await this.carryChannelAction<{ ok: boolean }>(null, {
            machineId: machineA,
            operation: 'federation',
            proof: { operation: 'federation-link', target: keysB.tag },
            run: (baseUrl, token, proof) => linkFederationAt(
                baseUrl,
                token,
                bodyFor({ machineId: machineB, ...keysB }, nameOf(machineB)),
                proof ?? undefined,
            ),
        });
        if (installedA.kind !== 'done' || installedA.value.ok !== true) {
            return { ok: false, error: federationFailure(installedA) };
        }

        const installedB = await this.carryChannelAction<{ ok: boolean }>(null, {
            machineId: machineB,
            operation: 'federation',
            proof: { operation: 'federation-link', target: keysA.tag },
            run: (baseUrl, token, proof) => linkFederationAt(
                baseUrl,
                token,
                bodyFor({ machineId: machineA, ...keysA }, nameOf(machineA)),
                proof ?? undefined,
            ),
        });
        if (installedB.kind !== 'done' || installedB.value.ok !== true) {
            // Leave neither side half-linked. Best effort: the failure that caused this is the one
            // worth reporting, and the user can retry either way.
            await this.carryChannelAction<{ ok: boolean }>(null, {
                machineId: machineA,
                operation: 'federation',
                proof: { operation: 'federation-unlink', target: keysB.tag },
                run: (baseUrl, token, proof) => unlinkFederationAt(baseUrl, token, keysB.tag, proof ?? undefined),
            }).catch(() => undefined);
            return { ok: false, error: federationFailure(installedB) };
        }
        log.log(`🔗 federation linked ${machineA} ↔ ${machineB} (${linkId})`);
        return { ok: true };
    }

    /** Removes both directions; a machine that is offline simply has nothing to remove. */
    async unlinkFederation(machineA: string, machineB: string): Promise<{ ok: boolean; error?: string }> {
        const keyA = this.getMachineKey(machineA);
        const keyB = this.getMachineKey(machineB);
        if (!keyA || !keyB) {
            return { ok: false, error: 'Both machines must be paired with this account.' };
        }
        const crypto = this.federationCrypto();
        const [keysA, keysB] = await Promise.all([
            federationKeysFor(keyA, crypto),
            federationKeysFor(keyB, crypto),
        ]);
        const results = await Promise.all([
            this.carryChannelAction<{ ok: boolean }>(null, {
                machineId: machineA,
                operation: 'federation',
                proof: { operation: 'federation-unlink', target: keysB.tag },
                run: (baseUrl, token, proof) => unlinkFederationAt(baseUrl, token, keysB.tag, proof ?? undefined),
            }),
            this.carryChannelAction<{ ok: boolean }>(null, {
                machineId: machineB,
                operation: 'federation',
                proof: { operation: 'federation-unlink', target: keysA.tag },
                run: (baseUrl, token, proof) => unlinkFederationAt(baseUrl, token, keysA.tag, proof ?? undefined),
            }),
        ]);
        const failed = results.find((result) => result.kind !== 'done');
        if (failed) return { ok: false, error: federationFailure(failed) };
        const refused = results.find((result) => result.kind === 'done' && result.value.ok !== true);
        return refused
            ? { ok: false, error: 'The machine did not confirm the unlink.' }
            : { ok: true };
    }

    /** The derivation inputs the App already holds for the relay tag. */
    private federationCrypto() {
        return {
            hmacSha256: hmac_sha256,
            sha256: async (data: Uint8Array) => new Uint8Array(await Crypto.digest(Crypto.CryptoDigestAlgorithm.SHA256, new Uint8Array(data))),
            signKeyPairFromSeed: (seed: Uint8Array) => sodium.crypto_sign_seed_keypair(seed),
            boxKeyPairFromSeed: (seed: Uint8Array) => sodium.crypto_box_seed_keypair(seed),
        };
    }

    /**
     * Queues one roster read for a machine's "the log moved" hint.
     *
     * Not the entry: the daemon owns that transaction. This is only the signal that the state it
     * projects is different now — a session created or deleted — and the App's answer is to read
     * that state, which is the same read every other path uses.
     */
    private refreshRosterSoon(delayMs: number = Sync.ROSTER_REFRESH_DEBOUNCE_MS): void {
        if (this.rosterRefreshTimer) {
            return;
        }
        this.rosterRefreshTimer = setTimeout(() => {
            this.rosterRefreshTimer = null;
            void this.fetchSessionListFromDaemons().catch((error) => {
                log.log(`📡 fetchSessions: roster after a machine's log move failed: ${String(error)}`);
            });
        }, delayMs);
    }

    /**
     * Tells the channel layer that a spawn has just happened.
     *
     * A screen that has a session id should not have to know which channel will list the row.
     * The machine's own roster is the fast source and needs no server; the server list is only
     * invalidated as a backstop for an older daemon that answered with a server id after creating
     * the session itself.
     */
    private refreshMachineRosterSoon(machineId: string, delayMs: number): void {
        const timer = setTimeout(() => {
            void this.refreshMachineSessionList(machineId).catch((error) => {
                log.log(`📡 fetchSessions: targeted roster for ${machineId.slice(0, 8)} failed: ${String(error)}`);
            });
        }, delayMs);
        (timer as unknown as { unref?: () => void }).unref?.();
    }

    /**
     * Seeds the App's row from the machine's accepted answer: id, checkout, agent, and the
     * wrapped session key when the machine minted it. The channel's later `update-session`
     * mirror upgrades metadata/agentState in place; no roster poll is needed to make the chat
     * exist.
     */
    private async seedSpawnedSessionRow(
        options: SpawnSessionOptions,
        verdict: Extract<SpawnSessionResult, { type: 'accepted' }>,
    ): Promise<void> {
        const id = verdict.sessionUid ?? verdict.tag;
        if (!id) return;
        // Register the key before the row becomes readable: a daemon push that lands in between
        // would otherwise find the row with no session encryption and ask for a full server list.
        if (verdict.dataEncryptionKey && !this.encryption.getSessionEncryption(id)) {
            try {
                const key = await this.encryption.decryptEncryptionKey(verdict.dataEncryptionKey);
                if (key) {
                    await this.encryption.initializeSessions(new Map([[id, key]]));
                    this.sessionEncryptionKeySources.set(id, verdict.dataEncryptionKey);
                }
            } catch {
                // A key this build cannot open leaves the channel's roster/update to fill it in.
            }
        }
        const existing = getSession(id)
            ?? ((verdict.sessionUid || verdict.tag)
                ? Object.values(getSessions()).find((session) =>
                    (verdict.sessionUid !== undefined && session.sessionUid === verdict.sessionUid)
                    || (verdict.tag !== undefined && session.daemonTag === verdict.tag))
                : undefined);
        if (existing) return;
        const machine = storage.getState().machines[options.machineId];
        const agent = verdict.agent ?? options.agent ?? 'claude';
        const now = verdict.createdAt ?? Date.now();
        const seed = options.seed;
        storage.getState().applySessions([{
            id,
            ...(verdict.sessionUid ? { sessionUid: verdict.sessionUid } : {}),
            ...(verdict.tag ? { daemonTag: verdict.tag } : {}),
            seq: 0,
            createdAt: now,
            updatedAt: now,
            active: true,
            activeAt: now,
            metadata: {
                path: verdict.directory ?? options.directory,
                host: machine?.metadata?.host ?? '',
                machineId: options.machineId,
                flavor: agent,
                ...(verdict.sessionUid ? { sessionUid: verdict.sessionUid } : {}),
                ...(verdict.homeDir ? { homeDir: verdict.homeDir } : {}),
                ...(verdict.projectPath ? { projectPath: verdict.projectPath } : {}),
                ...(verdict.branchName ? { branchName: verdict.branchName } : {}),
                ...(verdict.isWorktree !== undefined ? { isWorktree: verdict.isWorktree } : {}),
                ...(verdict.profileId ? { profileId: verdict.profileId } : {}),
                ...(options.smartProfileId ? { currentSmartProfileId: options.smartProfileId } : {}),
                ...(seed?.metadata ?? {}),
            } as unknown as Metadata,
            metadataVersion: 0,
            agentState: null,
            agentStateVersion: 0,
            thinking: false,
            thinkingAt: 0,
            ...(seed?.permissionMode !== undefined ? { permissionMode: seed.permissionMode } : {}),
            ...(seed?.modelMode !== undefined ? { modelMode: seed.modelMode } : {}),
            ...(seed?.maxMode !== undefined ? { maxMode: seed.maxMode } : {}),
            ...(seed?.thinkingLevel !== undefined ? { thinkingLevel: seed.thinkingLevel ?? undefined } : {}),
            ...(seed?.serviceTier !== undefined ? { serviceTier: seed.serviceTier } : {}),
            ...(seed?.profileId !== undefined ? { profileId: seed.profileId ?? undefined } : {}),
            ...(options.smartProfileId !== undefined
                ? { smartProfileId: options.smartProfileId }
                : seed?.smartProfileId !== undefined
                    ? { smartProfileId: seed.smartProfileId }
                    : {}),
            ...(seed?.sandboxIsolation !== undefined ? { sandboxIsolation: seed.sandboxIsolation } : {}),
            origin: 'daemon',
        }], false);
        // Keep the uid-keyed row in the list cache across a reload; otherwise the next cold
        // start can only learn the session from the server's list and key it by the server id,
        // losing the alias and the local config stored under it.
        const accumulatedKeys: Record<string, string> = {};
        for (const [sid, key] of this.sessionEncryptionKeySources) {
            accumulatedKeys[sid] = key;
        }
        void saveSessionsListCache(
            Object.values(getSessions()).map(({ presence: _presence, ...session }) => session),
            accumulatedKeys,
        );
    }

    private wakeSpawnedSessionSources(result: SpawnSessionResult, machineId: string): SpawnSessionResult {
        if (result.type === 'success') {
            // Older daemons still create the server row first; ask both sources in the background.
            this.refreshMachineRosterSoon(machineId, 0);
            this.sessionsSync.invalidate();
        }
        return result;
    }

    /**
     * Waits until a freshly spawned session is usable: its row is in the store and its session
     * key is known. Channel choice stays in the drivers — the spawn call already woke them, and
     * readiness is read from the same local store every screen reads. A row that arrived without
     * its key asks the session's own daemon channel; the server list is only a delayed backstop.
     */
    async waitForSessionReady(sessionId: string, timeoutMs: number = 15_000): Promise<boolean> {
        const startedAt = Date.now();
        const deadline = startedAt + timeoutMs;
        let askedDaemon = false;
        let askedRoster = false;
        const ready = () => getSession(sessionId) !== undefined
            && this.encryption.getSessionEncryption(sessionId) != null;
        while (Date.now() < deadline) {
            if (ready()) return true;
            const elapsed = Date.now() - startedAt;
            if (!askedDaemon && getSession(sessionId) !== undefined && elapsed >= 250) {
                askedDaemon = true;
                await this.fetchSessionFromDaemon(sessionId).catch(() => null);
                if (ready()) return true;
            }
            // The machine's log is the source for a session it created; its LAN/relay roster is
            // fast. Only if that has still not produced a row do we ask that machine once more —
            // the server list and a full LAN discovery are never part of this wait.
            if (!askedRoster && elapsed >= 1_500) {
                askedRoster = true;
                const machineId = getSession(sessionId)?.metadata?.machineId;
                if (machineId) {
                    void this.refreshMachineSessionList(machineId).catch(() => 0);
                } else {
                    this.refreshRosterSoon(0);
                }
            }
            await new Promise((resolve) => setTimeout(resolve, 100));
        }
        return ready();
    }

    /**
     * Asks the daemons what sessions they have, over the LAN and the relay, and records it.
     *
     * Called when the server cannot answer. The LAN summary carries no metadata — that is
     * encrypted and only travels inside a message payload — so this cannot populate the session
     * list on its own. What it buys is knowing which sessions exist and are alive on a machine we
     * can still reach, including one this app has never seen.
     */
    /**
     * Opens the part of a session's record its machine already holds.
     *
     * The daemon mirrors the session's metadata and agentState and carries the wrapped session key
     * (see `LanSessionSummary`). Consuming them here is what makes the session the machine just
     * started usable without waiting for the server's session list: the key opens encryption, the
     * metadata names the machine, and agentState carries `lanSocket` — the channel resolver's
     * evidence. A session this App has never seen is created here with `origin: 'daemon'`, which
     * the server's full refresh merges over rather than replaces.
     */
    /**
     * The row key for a server id.
     *
     * A local-first session is stored under its uid; the server id arrives later as an attribute.
     * Server frames and RPCs carry the server's name, so every server-facing handler resolves it
     * back to the one row/live store the App already holds. A normal server-created session is
     * its own row, so the lookup falls through unchanged.
     */
    private rowIdForServerId(serverId: string): string {
        if (getSession(serverId)) return serverId;
        for (const session of Object.values(getSessions())) {
            if (session.serverSessionId === serverId) return session.id;
            // A local-first session's own channel names it by the public uid, and that uid may be
            // the address in the frame even when this App's row ended up keyed by the server id
            // (the server's list answered before any daemon row existed to fold into). Resolving
            // it here is what keeps a log entry or an update from landing on a store key no row
            // is read by — the shape where replies exist and the screen stays empty.
            if (session.metadata?.sessionUid === serverId || session.sessionUid === serverId) {
                return session.id;
            }
        }
        return serverId;
    }

    /** The server's name for a row, for server-channel calls only. */
    private serverIdForRow(rowId: string): string {
        return getSession(rowId)?.serverSessionId ?? rowId;
    }

    /**
     * The name a daemon's own routes resolve for a row, for daemon-channel calls only.
     *
     * A normal row's id is already a daemon name; a local-first row is named by its uid, with the
     * server id only an attribute. A row that survived a server delete/recreate can keep an older
     * id while the daemon roster has moved on to the new server id — the daemon resolves the new
     * id, the uid and the tag, never the retired id. App stores, route params and message keys
     * stay on the row id; only the bytes sent to a daemon use this name.
     */
    private daemonSessionIdForRow(rowId: string): string {
        return daemonSessionIdForRow(rowId, getSession(rowId));
    }

    private async applyDaemonSessionRecords(
        summaries: ReadonlyArray<LanSessionSummary & { machineId: string }>,
    ): Promise<void> {
        const now = Date.now();
        const updates: Array<{
            id: string;
            metadata?: Metadata;
            metadataVersion?: number;
            agentState?: AgentState;
            agentStateVersion?: number;
            serverSessionId?: string;
            daemonTag?: string;
            lastMessageAt?: number;
        }> = [];
        const created: Array<Omit<Session, 'presence'>> = [];

        for (const summary of summaries) {
            // The stable address is the uid when the session was created locally-first; the
            // server id is then only an attribute. An adopted row already held under its uid must
            // be updated, not duplicated under the server's name.
            const serverId = summary.happySessionId;
            const uid = summary.sessionUid;
            const heldByUid = uid
                ? Object.values(getSessions()).find((session) => session.sessionUid === uid)
                : undefined;
            const id = heldByUid?.id ?? serverId ?? uid ?? summary.tag;
            if (!id) continue;

            // What the roster says is only worth opening when it is newer than the row. A machine
            // lists every session on every poll, and decrypting metadata/agentState for all of
            // them each time is a recurring stay on the JS thread — the list starves behind it and
            // a tap does nothing. The same version is the same plaintext, so only the first sight
            // of a row (or a genuine version bump) pays for a decrypt.
            const existing = getSession(id);
            // A machine's roster includes every server session it imported. Those are names in
            // its copy of the server list, not sessions the machine owns: creating an
            // origin:'daemon' row from one made the row outlive every server refresh. The server
            // list (or the catalog pass below, keyed by server id) creates that row instead.
            if (existing === undefined && summary.origin === 'server') {
                continue;
            }
            const metadataIsNewer = summary.metadata !== undefined
                && summary.metadataVersion !== undefined
                && (existing === undefined
                    || existing.metadataVersion < summary.metadataVersion
                    // A row first drawn from the machine alone has a placeholder `host`; the real
                    // metadata can carry the same version, so it must still be allowed through.
                    || existing.metadata === null
                    || existing.metadata.host === '');
            const agentStateIsNewer = summary.agentStateVersion !== undefined
                && (existing === undefined
                    || existing.agentStateVersion < summary.agentStateVersion
                    || existing.agentState === null);
            const learnedServerId = existing !== undefined
                && serverId !== undefined && serverId !== id && existing.serverSessionId !== serverId;
            const learnedTag = existing !== undefined
                && summary.tag !== undefined && existing.daemonTag === undefined;
            // Activity is a plain fact from the machine's own log, independent of the versioned
            // state above: it can move while nothing else about the row does.
            const learnedLastMessageAt = summary.lastMessageAt !== undefined
                && (existing === undefined || summary.lastMessageAt > (existing.lastMessageAt ?? 0));

            // The key first: the metadata and agentState are sealed with it. A row adopted from a
            // local-first start may have the key registered under either name.
            const keyIds = serverId && serverId !== id ? [id, serverId] : [id];
            let sessionEncryption = keyIds
                .map((keyId) => this.encryption.getSessionEncryption(keyId))
                .find((encryption) => encryption != null) ?? null;
            if (existing !== undefined
                && !metadataIsNewer && !agentStateIsNewer && !learnedServerId && !learnedTag
                && !learnedLastMessageAt
                && (sessionEncryption || summary.dataEncryptionKey === undefined)) {
                continue;
            }
            if (summary.dataEncryptionKey && !sessionEncryption) {
                try {
                    const key = await this.encryption.decryptEncryptionKey(summary.dataEncryptionKey);
                    if (key) {
                        await this.encryption.initializeSessions(new Map(keyIds.map((keyId) => [keyId, key])));
                        for (const keyId of keyIds) {
                            this.sessionEncryptionKeySources.set(keyId, summary.dataEncryptionKey);
                        }
                        sessionEncryption = this.encryption.getSessionEncryption(id);
                    }
                } catch {
                    // A key this build cannot open leaves the server's copy as the only route.
                }
            }

            const metadata = metadataIsNewer && sessionEncryption
                && summary.metadata !== undefined && summary.metadataVersion !== undefined
                ? await sessionEncryption.decryptMetadata(summary.metadataVersion, summary.metadata).catch(() => null)
                : null;
            const agentState = agentStateIsNewer && sessionEncryption && summary.agentStateVersion !== undefined
                ? await sessionEncryption.decryptAgentState(summary.agentStateVersion, summary.agentState ?? null).catch(() => null)
                : null;

            if (existing) {
                if (metadata || agentState || learnedServerId || learnedTag || learnedLastMessageAt) {
                    updates.push({
                        id,
                        ...(metadata ? { metadata, metadataVersion: summary.metadataVersion } : {}),
                        ...(agentState ? { agentState, agentStateVersion: summary.agentStateVersion } : {}),
                        ...(learnedServerId ? { serverSessionId: serverId } : {}),
                        ...(learnedTag ? { daemonTag: summary.tag } : {}),
                        ...(learnedLastMessageAt ? { lastMessageAt: summary.lastMessageAt } : {}),
                    });
                }
                continue;
            }
            // A row this App has never held. Its `seq` is unknown here and 0 means exactly that;
            // the server's answer (or a daemon log read) replaces it with the real counter. A
            // local-first row may not have its metadata/key yet — the directory/machine pair is
            // still enough to show it and route LAN reads, and a later roster fills the rest.
            const displayMetadata = metadata
                ?? ({ path: summary.directory ?? '', host: '', machineId: summary.machineId } as unknown as Metadata);
            created.push({
                id,
                ...(uid ? { sessionUid: uid } : {}),
                ...(serverId && serverId !== id ? { serverSessionId: serverId } : {}),
                ...(summary.tag ? { daemonTag: summary.tag } : {}),
                seq: 0,
                createdAt: summary.createdAt ?? now,
                updatedAt: summary.updatedAt ?? now,
                ...(summary.lastMessageAt !== undefined ? { lastMessageAt: summary.lastMessageAt } : {}),
                active: summary.isAlive,
                activeAt: summary.lastHeartbeat ?? now,
                metadata: displayMetadata,
                metadataVersion: summary.metadataVersion ?? 0,
                agentState: agentState ?? null,
                agentStateVersion: summary.agentStateVersion ?? 0,
                thinking: false,
                thinkingAt: 0,
                origin: 'daemon',
            });
        }

        if (created.length > 0) {
            storage.getState().applySessions(created, false);
        }
        if (updates.length > 0) {
            storage.getState().applyDaemonSessionState(updates);
        }
    }

    /**
     * Applies one or more daemon roster answers and returns how many session summaries they named.
     *
     * Extracted from the discovery path so a targeted single-machine read (after a spawn the
     * daemon just accepted) and the full roaming roster share the same freshness, alias, runtime,
     * catalog and deletion rules.
     */
    private async applyDaemonRosterAnswers(
        answers: Awaited<ReturnType<typeof listSessionsOverLan>>,
        options: { refreshVersions?: boolean } = {},
    ): Promise<number> {
        // An answer is a snapshot at the daemon's revision. The same machine can be asked over
        // two channels at once, and the slower answer may have been captured before the faster
        // one; the counter is what tells them apart. Only answers at or above what this App has
        // already seen are applied, and anything older is a reason to ask again — the daemon has
        // already moved past the state it sent.
        const fresh: typeof answers = [];
        let staleAnswer = false;
        for (const answer of answers) {
            if (typeof answer.revision === 'number') {
                const previous = this.lastRosterRevision.get(answer.machineId);
                if (previous !== undefined && answer.revision < previous) {
                    const strikes = (this.staleRosterAnswers.get(answer.machineId) ?? 0) + 1;
                    if (strikes < Sync.ROSTER_STALE_ANSWER_LIMIT) {
                        this.staleRosterAnswers.set(answer.machineId, strikes);
                        staleAnswer = true;
                        log.log(`📡 fetchSessions: ${answer.machineId} via ${answer.via} answered revision ${answer.revision}, older than ${previous}; skipping`);
                        continue;
                    }
                    // The machine keeps answering below what this App heard: its log was recreated,
                    // and holding the old counter would mean never reading it again. The lower
                    // number becomes the new baseline.
                    log.log(`📡 fetchSessions: ${answer.machineId} answered revision ${answer.revision} ${strikes} times below ${previous}; accepting it as a reset`);
                    this.staleRosterAnswers.delete(answer.machineId);
                    this.lastRosterRevision.set(answer.machineId, answer.revision);
                } else {
                    this.staleRosterAnswers.delete(answer.machineId);
                    this.lastRosterRevision.set(answer.machineId, answer.revision);
                }
            }
            fresh.push(answer);
        }
        if (fresh.length === 0) {
            // Every answer was captured before a state this App already holds. Applying none of
            // them is the point; the daemon already has the newer state, so one more read gets it.
            if (staleAnswer) this.refreshRosterSoon();
            return 0;
        }
        if (staleAnswer) this.refreshRosterSoon();
        // One answer per session, from the machine that owns it. Every daemon imports every server
        // session, so the same id arrives from many machines — and an importer's copy says
        // `origin: 'server'` and `isAlive: false`, because it is not running there. Letting that
        // overwrite the owner's answer would flip a live session to offline depending on the order
        // the machines happened to answer in. The owner is the one whose summary matters; an
        // importer's copy is only a name in a list.
        // Keyed by server id, or by the CLI's tag for a row the daemon listed before the server
        // named it. The tag is what makes a scheduled spawn visible at all: it is the one name the
        // machine can mint itself, and the same tag is what the row keeps when it registers.
        const byKey = new Map<string, { summary: LanSessionSummary; machineId: string; via: DaemonRoute }>();
        for (const answer of fresh) {
            for (const summary of answer.sessions) {
                // The uid is the public name a scheduled row has before the server issues an id;
                // the tag is the fallback for a machine that predates publishing one.
                const key = summary.happySessionId ?? summary.sessionUid ?? summary.tag;
                if (!key) continue;
                byKey.set(key, preferDaemonSessionAnswer(byKey.get(key), {
                    summary,
                    machineId: answer.machineId,
                    via: answer.via,
                }));
            }
        }
        for (const answer of fresh) {
            if (answer.capabilities) {
                storage.getState().applyMachineCapabilities(answer.machineId, answer.capabilities);
            }
        }
        const sessions = [...byKey.values()].map(({ summary, machineId, via }) => ({ ...summary, via, machineId }));
        // Daemon-numbered from here until a server answer replaces it: a session's `seq` in this
        // list is the daemon's own counter, and comparisons against the server's axis must not
        // read it (see `serverAxisSeq`).
        this.sessionsListAxis = 'daemon';
        storage.getState().applyDaemonSessionList(sessions);
        // The roster also carries each session's own metadata/agentState and its wrapped key.
        // Opening them here is what lets a session this machine just started be read, listed and
        // sent to over the machine's own channel without the server's session list — the slowest
        // and, on a bad network, least reliable source of the same facts.
        await this.applyDaemonSessionRecords(sessions).catch((error) => {
            log.log(`📡 fetchSessions: daemon session state failed: ${String(error)}`);
        });
        // The projection from the listing goes to the runtime store, not the session rows: what a
        // machine says now must not be frozen into the list cache. A row that says nothing about
        // it (an older daemon) contributes nothing and leaves the stored answer alone.
        const runtime = dropDeletedDaemonSessionRows(
            [...byKey.values()].map(({ summary }) => summary),
            storage.getState().deletedSessions,
            storage.getState().deletedSessionUids,
        ).flatMap((summary) => {
            // The runtime projection follows the same stable address as the row: uid for a
            // local-first session, the server id otherwise.
            const sessionId = summary.localFirst && summary.sessionUid
                ? summary.sessionUid
                : summary.happySessionId;
            if (!sessionId) return [];
            if (summary.phase === undefined && summary.generation === undefined
                && summary.observedGeneration === undefined && summary.observedAt === undefined
                && summary.reason === undefined && summary.desiredLifecycle === undefined
                && summary.divergence === undefined) {
                return [];
            }
            return [{
                sessionId,
                phase: summary.phase,
                generation: summary.generation,
                observedGeneration: summary.observedGeneration,
                observedAt: summary.observedAt,
                reason: summary.reason,
                desiredLifecycle: summary.desiredLifecycle,
                // A listing is a complete statement about the row: the want is either outstanding
                // in it or it is not, so a divergence it does not carry is one the facts caught up
                // with — the explicit `null` is what clears it.
                divergence: summary.divergence ?? null,
            }];
        });
        if (runtime.length > 0) {
            storage.getState().applySessionRuntime(runtime);
        }

        // The daemon's state is the complete list, including sessions imported from the server:
        // rows it names are created here, and rows it says it archived are deleted. The server's
        // list remains one more source (and the bootstrap when no machine answers), but it is no
        // longer the only thing that can put a session on screen.
        const knownSessions = getSessions();
        const catalogIds = new Set<string>();
        const catalogRows: Session[] = [];
        const now = Date.now();
        for (const [, { summary, machineId }] of byKey) {
            // A tag-only row has no server id, so there is no catalog entry to create for it. It is
            // still in `daemonSessionList`, which is where a pending row is drawn from until the
            // webhook names it and a later listing carries the id.
            const id = summary.happySessionId;
            if (!id) continue;
            // A local-first row already exists under its uid; the server's name is an attribute of
            // that row, not a second session. `applyDaemonSessionRecords` has already folded this
            // summary into it, so only the catalog bookkeeping remains.
            const alias = summary.sessionUid
                ? Object.values(knownSessions).find((session) =>
                    session.sessionUid === summary.sessionUid && session.id !== id)
                : undefined;
            if (alias) {
                catalogIds.add(alias.id);
                continue;
            }
            const existing = knownSessions[id];
            const uid = summary.sessionUid ?? existing?.sessionUid;
            // A deletion of the lineage is a deletion of this row, whatever id it arrives under.
            if (uid !== undefined && storage.getState().deletedSessionUids[uid] !== undefined) continue;
            catalogIds.add(id);
            let metadata = existing?.metadata ?? null;
            let metadataVersion = existing?.metadataVersion ?? 0;
            let agentState = existing?.agentState ?? null;
            let agentStateVersion = existing?.agentStateVersion ?? 0;
            if (summary.metadata !== undefined && summary.metadataVersion !== undefined && summary.dataEncryptionKey) {
                try {
                    let sessionKey = this.lanSessionKeys.get(id) ?? null;
                    if (!sessionKey) {
                        sessionKey = await this.encryption.decryptEncryptionKey(summary.dataEncryptionKey);
                        if (sessionKey) this.lanSessionKeys.set(id, sessionKey);
                    }
                    if (sessionKey) {
                        await this.encryption.initializeSessions(new Map([[id, sessionKey]]));
                        const sessionEncryption = this.encryption.getSessionEncryption(id);
                        if (sessionEncryption) {
                            if (summary.metadataVersion >= metadataVersion) {
                                const decrypted = await sessionEncryption.decryptMetadata(summary.metadataVersion, summary.metadata);
                                if (decrypted) {
                                    metadata = decrypted;
                                    metadataVersion = summary.metadataVersion;
                                }
                            }
                            if (summary.agentStateVersion !== undefined && summary.agentStateVersion >= agentStateVersion) {
                                agentState = summary.agentState === null
                                    ? null
                                    : await sessionEncryption.decryptAgentState(summary.agentStateVersion, summary.agentState);
                                agentStateVersion = summary.agentStateVersion;
                            }
                        }
                    }
                } catch {
                    // Keep the row: a key that will not open is not a reason to hide a session.
                }
            }
            // Only the machine that owns the session can answer for its process. An imported
            // server-only row says `isAlive: false` because it is not here, not because the
            // session is down; its liveness comes from the server's list instead.
            const owner = summary.origin !== 'server';
            if (!existing && !metadata) {
                // An imported row this App cannot open has nothing to draw: its directory is the
                // server's record, not a place this machine runs anything. The server's own list
                // can still name it, and the row appears once that arrives.
                if (!owner) continue;
                metadata = { path: summary.directory ?? '', host: '', machineId } as any;
            }
            const at = summary.lastHeartbeat ?? now;
            const active = owner ? summary.isAlive : (existing?.active ?? summary.isAlive);
            const activeAt = owner ? at : (existing?.activeAt ?? at);
            const lastMessageAt = summary.lastMessageAt !== undefined
                ? Math.max(summary.lastMessageAt, existing?.lastMessageAt ?? 0)
                : existing?.lastMessageAt;
            if (existing
                && existing.metadataVersion === metadataVersion
                && existing.agentStateVersion === agentStateVersion
                && existing.active === active
                && existing.activeAt === activeAt
                && existing.lastMessageAt === lastMessageAt) {
                continue;
            }
            catalogRows.push({
                ...(existing ?? {}),
                id,
                seq: existing?.seq ?? 0,
                createdAt: summary.createdAt ?? existing?.createdAt ?? at,
                updatedAt: summary.updatedAt ?? existing?.updatedAt ?? at,
                ...(lastMessageAt !== undefined ? { lastMessageAt } : {}),
                active,
                activeAt,
                metadata,
                metadataVersion,
                agentState,
                agentStateVersion,
                thinking: existing?.thinking ?? false,
                thinkingAt: existing?.thinkingAt ?? 0,
                presence: active ? 'online' : at,
                origin: owner ? 'daemon' : 'server',
                // The machine's name for the lineage, when it publishes one. Absent from an older
                // daemon, and from a spawn that has not minted it yet; keeping the held value on
                // absence is the same rule the metadata lift follows.
                ...(uid !== undefined ? { sessionUid: uid } : {}),
                ...(summary.restartingSince !== undefined ? { restartingAt: summary.restartingSince } : {}),
            } as Session);
        }
        if (catalogRows.length > 0) {
            storage.getState().applySessions(catalogRows);
        }

        // The deletion log, applied as state: the server's copy may lag until the daemon's replay
        // reaches it, so a tombstone is the local reason the row is gone now.
        const tombstoned = new Set<string>();
        // A tombstone names the server id it was recorded under, but the row can be back under a
        // different one — a conversation resumed after the id changed. The uid is what says the two
        // ids are the same deletion, so rows are also looked up by it. Built once per poll: the
        // machine's archived set only grows, and one pass over the sessions is cheaper than one
        // pass per tombstone.
        let byUid: Map<string, { id: string }> | null = null;
        const sessionsByUid = () => {
            if (byUid === null) {
                byUid = new Map();
                for (const session of Object.values(getSessions())) {
                    const uid = session.sessionUid ?? session.metadata?.sessionUid;
                    if (uid !== undefined && !byUid.has(uid)) {
                        byUid.set(uid, session);
                    }
                }
            }
            return byUid;
        };
        for (const answer of answers) {
            for (const tombstone of answer.tombstones ?? []) {
                // Recorded even when no row is held right now: the point is that a later listing
                // cannot bring the lineage back, not only that today's copy goes away.
                if (tombstone.sessionUid !== undefined) {
                    storage.getState().rememberDeletedSessionUid(tombstone.sessionUid, tombstone.at);
                }
                const matches = new Set<string>();
                if (getSession(tombstone.sessionId)) {
                    matches.add(tombstone.sessionId);
                }
                if (tombstone.sessionUid !== undefined) {
                    const byName = sessionsByUid().get(tombstone.sessionUid);
                    if (byName !== undefined) {
                        matches.add(byName.id);
                    }
                }
                for (const id of matches) {
                    storage.getState().deleteSession(id);
                    tombstoned.add(id);
                }
            }
        }

        // A daemon's roster is a complete statement for the sessions it owns. When a machine
        // answered this round, an old daemon-origin row that machine no longer names is stale:
        // a deleted session, or a server row an importer had wrongly stamped as machine-owned.
        // Machines that did not answer are left alone — their rows may simply be offline.
        const rosterNamesByMachine = daemonRosterNamesByMachine(fresh);
        const staleDaemonRows = staleDaemonSessionIds(
            Object.values(getSessions()),
            rosterNamesByMachine,
            now,
        );
        for (const id of staleDaemonRows) {
            storage.getState().deleteSession(id);
        }

        // Rows the old lifecycle/roster paths left behind and no catalog names: drop them once.
        const stalePlaceholders = Object.values(getSessions()).filter((session) =>
            !catalogIds.has(session.id)
            && session.origin === undefined
            && session.metadataVersion === 0
            && session.agentState === null
            && session.seq === 0
            && !session.active
        );
        for (const session of stalePlaceholders) {
            storage.getState().deleteSession(session.id);
        }
        if (catalogRows.length > 0 || tombstoned.size > 0 || staleDaemonRows.length > 0 || stalePlaceholders.length > 0) {
            log.log(`📡 roster state: ${catalogRows.length} row(s) applied, ${tombstoned.size} tombstone(s), ${staleDaemonRows.length} stale daemon row(s), ${stalePlaceholders.length} stale placeholder(s) dropped`);
        }

        for (const answer of answers) {
            log.log(`📡 roster: daemon ${answer.machineId.slice(0, 8)} reports ${answer.sessions.length} session(s) via ${answer.via}`);
        }
        // The same handshake that just read this machine's sessions can tell us what it is running —
        // the one fact about a machine that the server's copy of it cannot keep current, because a
        // version is a build id that changes whenever anything is rebuilt. The address is the one
        // that answered, so a machine reached over its relay is asked there too rather than being
        // looked for on a network it is not on.
        if (options.refreshVersions !== false) {
            void this.refreshDaemonVersions(answers.map((answer) => answer.machineId));
        }
        return sessions.length;
    }

    private isStartupSettling(): boolean {
        return Date.now() - this.syncStartedAt < Sync.STARTUP_SETTLE_MS;
    }

    /**
     * Runs the direct relay roster (revision and tombstone confirmation) after startup settles.
     *
     * The directory already put the rows on screen; this second read is the same one the startup
     * path used to run immediately, and with it the challenge-response tokens and full roster
     * bodies stay off the startup network. It is coalesced with any other roster triggers inside
     * the settle window and reads the live relay endpoints at the moment it runs.
     */
    private scheduleRelayRosterConfirm(): void {
        if (this.relayRosterConfirmTimer) return;
        const elapsed = Date.now() - this.syncStartedAt;
        const delay = Math.max(1_000, Sync.RELAY_ROSTER_CONFIRM_DELAY_MS - elapsed);
        this.relayRosterConfirmTimer = setTimeout(() => {
            this.relayRosterConfirmTimer = null;
            void this.confirmRelayRoster().catch((error) => {
                log.log(`📡 fetchSessions: delayed relay roster failed: ${String(error)}`);
            });
        }, delay);
        (this.relayRosterConfirmTimer as unknown as { unref?: () => void }).unref?.();
    }

    /**
     * Opens the per-machine relay sockets after startup settles.
     *
     * During startup the relay hub's directory, the server channel and the LAN socket already
     * carry the state first paint draws. Opening a stream per machine at the same time adds a
     * challenge each, an `open` frame each and a full daemon snapshot per stream — hundreds of
     * kilobytes through the hub — before the user has chosen a conversation. The LAN and any
     * visible session's machine stay immediate; the rest open here.
     */
    private scheduleRelaySocketsAfterSettle(): void {
        if (this.relaySocketsSettleTimer) return;
        const elapsed = Date.now() - this.syncStartedAt;
        const delay = Math.max(1_000, Sync.STARTUP_SETTLE_MS - elapsed);
        this.relaySocketsSettleTimer = setTimeout(() => {
            this.relaySocketsSettleTimer = null;
            this.reconcileDaemonSockets();
        }, delay);
        (this.relaySocketsSettleTimer as unknown as { unref?: () => void }).unref?.();
    }

    private async confirmRelayRoster(): Promise<void> {
        const accountPublicKey = this.encryption?.contentDataKey;
        if (!accountPublicKey || !this.daemonRoutesEnabled().relay) {
            return;
        }
        const state = storage.getState();
        const currentLive = Object.keys(state.relayDirectory);
        const liveMachineIds = new Set(currentLive.length > 0 ? currentLive : this.relayDirectoryKnownIds);
        const relays = selectRelayRosterEndpoints(Object.values(state.relayEndpoints), liveMachineIds);
        if (relays.length === 0) {
            if (currentLive.length > 0) {
                void this.refreshDaemonVersions(currentLive);
            }
            return;
        }
        const answers = await listSessionsOverLan({
            accountPublicKey,
            machineKeyFor: (machineId) => this.getMachineKey(machineId),
            relays,
            browseLan: false,
            recorder: this.healthRecorder(),
            knownFor: () => this.knownSessionStateVersionsFor(),
        });
        if (answers.length > 0) {
            await this.applyDaemonRosterAnswers(answers);
        } else if (currentLive.length > 0) {
            void this.refreshDaemonVersions(currentLive);
        }
    }

    async fetchSessionListFromDaemons(): Promise<number> {
        const accountPublicKey = this.encryption?.contentDataKey;
        if (!accountPublicKey) {
            return 0;
        }
        const routes = this.daemonRoutesEnabled();
        const state = storage.getState();
        // Every stored relay route starts a two-request challenge/session handshake on the same
        // host. Narrow the roster fan-out to machines the relay actually holds (or held at the
        // last cold start) so stale routes cannot queue the session token behind them.
        const currentLive = Object.keys(state.relayDirectory);
        const liveMachineIds = new Set(currentLive.length > 0 ? currentLive : this.relayDirectoryKnownIds);
        const relays = routes.relay
            ? selectRelayRosterEndpoints(Object.values(state.relayEndpoints), liveMachineIds)
            : [];
        const lanAddresses = routes.lan ? this.heldLanAddresses() : [];

        // Local discovery and its LAN roster are cheap and do not touch the relay; start them
        // immediately so a relay hub that is still connecting (or absent) cannot delay them.
        const lanAnswersPromise: Promise<Awaited<ReturnType<typeof listSessionsOverLan>>> = routes.lan
            ? listSessionsOverLan({
                accountPublicKey,
                machineKeyFor: (machineId) => this.getMachineKey(machineId),
                relays: [],
                browseLan: true,
                lanAddresses,
                recorder: this.healthRecorder(),
                knownFor: () => this.knownSessionStateVersionsFor(),
            })
            : Promise.resolve([]);

        // During startup, wait for the directory before starting any direct relay query. The hub
        // publishes each daemon's session summaries there; applying them is the fast roster, and
        // the direct read is only needed for revision/tombstone confirmation, which can settle
        // after startup instead of competing with first paint over the relay.
        let directory: Record<string, RelayDirectoryEntry> | null = currentLive.length > 0
            ? state.relayDirectory
            : null;
        if (routes.relay && directory === null && relays.length > 0) {
            const watch = this.waitForRelayDirectory(2_500);
            try {
                const entries = await watch.promise;
                if (Object.keys(entries).length > 0) {
                    directory = entries;
                }
            } finally {
                watch.cancel();
            }
        }

        let directoryApply: Promise<number> = Promise.resolve(0);
        let coveredIds = new Set<string>();
        if (routes.relay && directory !== null) {
            const snapshot = storage.getState();
            const directoryAnswers = rosterAnswersFromRelayDirectory(
                directory,
                snapshot.relayEndpoints,
                snapshot.deletedSessions,
                snapshot.deletedSessionUids,
            );
            if (directoryAnswers.length > 0) {
                coveredIds = new Set(directoryAnswers.map((answer) => answer.machineId));
                directoryApply = this.applyDaemonRosterAnswers(directoryAnswers, { refreshVersions: false })
                    .catch((error) => {
                        log.log(`📡 fetchSessions: relay directory roster failed: ${String(error)}`);
                        return 0;
                    });
            }
        }

        const settling = this.isStartupSettling();
        const immediateRelays = settling
            ? relays.filter((relay) => !coveredIds.has(relay.machineId))
            : relays;
        if (settling && relays.some((relay) => coveredIds.has(relay.machineId))) {
            this.scheduleRelayRosterConfirm();
        }

        const heldNow = routes.lan ? this.heldLanAddresses() : [];
        const lateLanAddresses = routes.lan && heldNow.length === 0 && immediateRelays.length > 0
            ? this.waitForHeldLanAddresses()
            : undefined;
        const relayAnswersPromise: Promise<Awaited<ReturnType<typeof listSessionsOverLan>>> = immediateRelays.length > 0
            ? listSessionsOverLan({
                accountPublicKey,
                machineKeyFor: (machineId) => this.getMachineKey(machineId),
                relays: immediateRelays,
                browseLan: false,
                ...(lateLanAddresses ? { lateLanAddresses } : {}),
                recorder: this.healthRecorder(),
                knownFor: () => this.knownSessionStateVersionsFor(),
            })
            : Promise.resolve([]);

        const [directoryApplied, lanAnswers, relayAnswers] = await Promise.all([
            directoryApply,
            lanAnswersPromise,
            relayAnswersPromise,
        ]);
        const answers = [...lanAnswers, ...relayAnswers];
        if (answers.length === 0) {
            if (directoryApplied === 0) {
                log.log('📡 fetchSessions: server unreachable, and no daemon answered on the LAN or the relay');
            }
            return directoryApplied;
        }
        const applied = await this.applyDaemonRosterAnswers(answers);
        return directoryApplied + applied;
    }

    /**
     * Reads one specific machine's roster over its own channel endpoints.
     *
     * No LAN discovery and no fan-out to unrelated machines/relays: the caller has just heard from
     * this machine (e.g. it accepted a spawn), and waiting for a browse timeout or a dead relay
     * from somebody else would hide that row for seconds. The same driver `accepts`/`endpoints`
     * answers where to ask, and the same roster merge applies the result.
     */
    async refreshMachineSessionList(machineId: string): Promise<number> {
        const machineKey = this.getMachineKey(machineId);
        if (!machineKey) {
            return 0;
        }
        const now = Date.now();
        const drivers = this.channelDrivers().filter((driver) =>
            driver.channel !== 'server'
            && driver.accepts('listSessions', machineId, now));
        if (drivers.length === 0) {
            return 0;
        }
        const answers = (await Promise.all(drivers.flatMap((driver) =>
            driver.endpoints(machineId, now).map(async (endpoint) => {
                if (endpoint.kind !== 'address') {
                    return null;
                }
                try {
                    const { token } = await getLanCredential(endpoint.baseUrl, machineKey);
                    const list = await fetchSessions(
                        endpoint.baseUrl,
                        token,
                        this.knownSessionStateVersionsFor(),
                    );
                    return {
                        machineId,
                        via: driver.channel as DaemonRoute,
                        baseUrl: endpoint.baseUrl,
                        ...list,
                    };
                } catch {
                    return null;
                }
            }),
        ))).filter((answer): answer is NonNullable<typeof answer> => answer !== null);
        if (answers.length === 0) {
            return 0;
        }
        return this.applyDaemonRosterAnswers(answers);
    }

    /** Reads the daemon-managed CLI proxy machine service status. */
    async cliProxyStatus(machineId: string): Promise<CliProxyServiceSnapshot | null> {
        const outcome = await this.carryChannelAction<{ service: CliProxyServiceSnapshot }>(null, {
            machineId,
            operation: 'service',
            proof: { operation: 'cli-proxy', target: 'cli-proxy' },
            run: async (baseUrl, token, proof) => {
                const service = await fetchCliProxyServiceAt(baseUrl, token, proof ?? undefined);
                return service ? { service } : null;
            },
            onServer: async () => {
                try {
                    const answer = await apiSocket.machineRPC<{ service: CliProxyServiceSnapshot }, Record<string, never>>(
                        machineId, 'cliProxyStatus', {},
                    );
                    return answer ?? null;
                } catch (error) {
                    if (error instanceof Error && /not found/i.test(error.message)) return null;
                    throw error;
                }
            },
        });
        return outcome.kind === 'done' ? outcome.value.service : null;
    }

    /**
     * Declares or withdraws a session's capability requirements without restarting it.
     *
     * The machine owns the requirement; the App carries the update over the same channel that
     * serves the session. The server path asks the daemon through its machine RPC, so this works
     * even when the LAN/relay channel is not the one carrying the conversation.
     */
    async updateSessionRequirements(
        sessionId: string,
        machineId: string,
        requirements: LanSessionRequirement[],
    ): Promise<LanRequirementsVerdict> {
        const daemonSessionId = this.daemonSessionIdForRow(sessionId);
        const serverSessionId = this.serverIdForRow(sessionId);
        const outcome = await this.carryChannelAction<LanRequirementsVerdict>(sessionId, {
            operation: 'requirements',
            machineId,
            path: `/lan/sessions/${encodeURIComponent(daemonSessionId)}/requirements`,
            proof: { operation: 'requirements', target: daemonSessionId },
            run: (baseUrl, token, proof) => updateSessionRequirementsAt(
                baseUrl,
                token,
                daemonSessionId,
                requirements,
                proof ?? undefined,
            ),
            onServer: () => apiSocket.machineRPC<
                LanRequirementsVerdict,
                { sessionId: string; requirements: LanSessionRequirement[] }
            >(machineId, 'updateSessionRequirements', { sessionId: serverSessionId, requirements }),
        });
        let verdict: LanRequirementsVerdict;
        if (outcome.kind === 'done') {
            verdict = outcome.value;
        } else if (outcome.kind === 'bad-request') {
            verdict = { success: false, error: `the machine rejected this request (${outcome.status}): ${outcome.body ?? 'no explanation'}`, reason: 'rejected' };
        } else if (outcome.kind === 'refused' && outcome.reason === 'no-endpoint') {
            verdict = { success: false, error: `the machine refused this action (${outcome.status ?? 'refused'}): ${outcome.body ?? 'it needs the account to authorise it'}`, reason: 'refused' };
        } else {
            verdict = { success: false, error: 'No channel could update this session\'s requirements', reason: 'unavailable' };
        }
        log.log(
            `🧭 requirements ${sessionId}: ${verdict.success ? 'updated' : verdict.error ?? 'refused'}`
            + `${verdict.reason ? ` reason=${verdict.reason}` : ''}`,
        );
        if (verdict.success) {
            await this.refreshMachineSessionList(machineId).catch(() => { /* the next roster read will catch up */ });
        }
        return verdict;
    }

    /**
     * Pin a session to one channel, or return it to automatic with null.
     *
     * Invalidates the message sync so the choice takes effect now rather than at the next
     * scheduled fetch — a control that appears to do nothing for several seconds is worse than
     * no control.
     */
    setSessionChannel(sessionId: string, channel: SessionChannel | null): void {
        storage.getState().setSessionChannelOverride(sessionId, channel);
        if (channel === 'server') {
            // Leaving the daemon channels: a poll started by an earlier fallback must not outlive the choice.
            this.stopDaemonPolling(sessionId);
        }
        log.log(`📡 channel for ${sessionId}: ${channel ?? 'auto'}`);
        this.getMessagesSync(sessionId).invalidate();
    }

    /**
     * Which channel a session should read and write on.
     *
     * A manual pin wins outright — that is what makes it a useful debug control, and a pin to
     * `server` is how you prove the LAN is staying out of the way.
     *
     * Otherwise the LAN wins whenever its machine is advertising on this network. It is the same
     * daemon on the local link with a live push instead of a poll and no round trip through the
     * server, so when it is there it is simply the better channel. A sighting is only present
     * while it is fresh, so a machine that leaves the network drops back to the server on the next
     * tick without anything having to notice the departure.
     *
     * Requires the machine key: without it the LAN cannot authenticate, so advertising is not
     * enough.
     */
    private preferredChannel(sessionId: string): SessionChannel {
        const [channel, reason] = this.resolveChannel(sessionId);
        if (this.channelReasons.get(sessionId) !== reason) {
            this.channelReasons.set(sessionId, reason);
            log.log(`📡 channel for ${sessionId}: ${channel} (${reason})`);
        }
        return channel;
    }

    /**
     * The channel drivers for the state and priority in hand.
     *
     * Rebuilt only when something a driver reads has moved: `resolveChannel` runs on paths that can
     * be hit per frame — the fast-ack path asks which channel a session is on — and building three
     * drivers per call would scan the socket map on every one of them.
     */
    private channelDrivers(): ChannelDriver[] {
        const state = storage.getState();
        const priority = state.localSettings.channelPriority;
        // The keyed store's snapshot identity changes on every write, so it belongs in the cache
        // key exactly like the whole-map field it replaced.
        const sessions = getSessions();
        const key = [
            state.socketStatus,
            state.daemonSockets,
            state.lanSightings,
            // Read by the LAN driver, and the health is what decides whether it says yes: leaving
            // either out of the key is a cache that answers with a stale driver every time an
            // address is proven or demoted, which is the common case this work creates.
            state.lanEndpoints,
            state.candidateHealth,
            state.relayEndpoints,
            state.relayDirectory,
            state.relayHubConnected,
            sessions,
            state.machines,
            state.daemonSessionList,
            priority,
        ];
        const cached = this.channelDriversCache;
        if (cached && cached.key.length === key.length && cached.key.every((part, index) => part === key[index])) {
            return cached.drivers;
        }
        const drivers = buildChannelDrivers({ ...state, sessions }, priority);
        this.channelDriversCache = { key, drivers };
        return drivers;
    }

    private channelDriversCache: { key: unknown[]; drivers: ChannelDriver[] } | null = null;

    private channelReasons = new Map<string, string>();

    /**
     * Legacy history reads that should skip the daemon for a while because it answered "no local
     * history for this session". This is a read-source fallback only: the channel stays the
     * transport this device can actually use, and Agent API targets/SSE/sends are unaffected.
     * The verdict expires so a daemon that grows a log is asked again.
     */
    private daemonHistoryAbsentUntil = new Map<string, number>();
    private static readonly DAEMON_HISTORY_ABSENT_TTL_MS = 30_000;

    /**
     * Why the daemon's last read for a session returned nothing.
     *
     * "Absent" is an answer: the machine is up and has no log for this session, so retrying that
     * channel cannot produce one. "Unreachable" is not an answer about the session at all — the
     * address failed — and must not send the read to the server, which may be the one that is
     * down. The read layer already distinguishes the two; this keeps the distinction until the
     * caller decides what to do with it.
     */
    private daemonReadOutcome = new Map<string, 'absent' | 'unreachable'>();

    /** Which channel a session is on right now, and why. The single source for logic and UI alike. */
    describeChannel(sessionId: string): { channel: SessionChannel; reason: ChannelReason } {
        const [channel, reason] = this.resolveChannel(sessionId);
        return { channel, reason };
    }

    private resolveChannel(sessionId: string): [SessionChannel, ChannelReason] {
        const override = storage.getState().channelOverride[sessionId];
        if (override) {
            return [override, 'pinned'];
        }
        const priority = this.channelPriority();
        // The server is a peer channel: these structural answers only fall back to it while it is
        // enabled and in the device's order. With the server switched off, the first enabled
        // channel is the one that gets to answer (or fail).
        const fallback: SessionChannel = enabledChannels(priority).server ? 'server' : priority[0];
        const session = getSession(sessionId);
        // A session that never declared the capability is running a build that cannot serve the LAN
        // at all: it keeps no message log for the LAN to read, and it cannot take a message
        // delivered back over it. Preferring the LAN for one would show an empty session and
        // swallow sends, so an undeclared session stays on the server until it restarts.
        if (!session) {
            return [fallback, 'session-not-loaded'];
        }
        if (!session.agentState?.lanSocket) {
            return [fallback, 'not-declared'];
        }
        const machineId = session.metadata?.machineId;
        if (!machineId) {
            return [fallback, 'no-machine-id'];
        }
        if (!this.getMachineKey(machineId)) {
            return [fallback, 'no-machine-key'];
        }
        // The three channels are peers, ordered by the (debug-configurable) priority list; a
        // channel that is switched off is simply not in it.
        //
        // What a channel may be chosen on is *this device's own measurements*, never the session's
        // claim that it supports one. A session declares the capability when it registers, which
        // says what its daemon can do in principle — not that this device can reach it, and not
        // that the daemon has anything to serve. So a daemon route is available only when the
        // device has seen the machine on it, holds a live socket to it, or has read this session
        // over it; and a route that has just failed to serve this session is not chosen again
        // until that failure ages out. Anything else puts a WiFi icon on a device that never
        // found a daemon on its network.
        const state = storage.getState();
        const serverDown = state.socketStatus === 'disconnected' || state.socketStatus === 'error';
        // Which channels could serve this session, from the same rule the header and the badges are
        // drawn from — they used to be worked out separately, and disagreed about the same session.
        const available = channelAvailability({
            drivers: this.channelDrivers(),
            machineId,
        });
        const { channel, reachable } = pickChannel(priority, available);
        if (!reachable) {
            // Nothing on this device has reached the machine. The session is not readable over any
            // daemon route, so it stays on the server path — which is where the content on screen
            // came from — rather than being labelled with a channel that was never established.
            // Unless the server is switched off, in which case that path is not this App's to
            // take either: the session is simply unreachable, and says so.
            return [fallback, 'not-on-network'];
        }
        if (channel === 'lan') {
            return ['lan', 'reachable'];
        }
        if (channel === 'relay') {
            // "Server unreachable" only describes a server that is meant to be there. One switched
            // off in the setting was not unreachable, it was not used.
            const serverOff = !enabledChannels(priority).server;
            return ['relay', serverDown && !serverOff ? 'server-down-relay' : 'by-priority'];
        }
        return ['server', priority.length === 1 || available.lan || available.relay ? 'by-priority' : 'not-on-network'];
    }

    /** Which routes a server-channel read may fall back to: only those switched on. */
    private fallbackVia(): 'lan' | 'relay' | 'any' {
        const routes = this.daemonRoutesEnabled();
        return routes.lan && routes.relay ? 'any' : routes.relay ? 'relay' : 'lan';
    }

    /** The enabled channels in preference order, from the device-local debug setting. */
    private channelPriority() {
        return normalizeChannelPriority(storage.getState().localSettings.channelPriority);
    }

    /** Whether any daemon route (LAN or relay) is switched on; with neither, the server is the only path. */
    private daemonRoutesEnabled(): { lan: boolean; relay: boolean } {
        const enabled = enabledChannels(this.channelPriority());
        return { lan: enabled.lan, relay: enabled.relay };
    }

    private daemonSocketWatch: (() => void) | null = null;
    /** Watches the visible session's identity facts for AgentWire eligibility. */
    private agentWireSessionWatch: (() => void) | null = null;

    /**
     * The one relay connection, when the relay is switched on.
     *
     * It replaces a per-machine socket, a per-machine address and a 30-second probe of each machine:
     * the relay holds every daemon that dialled in and publishes what sessions each has, so being
     * reachable is something the App is told rather than something it works out. `./lan/relayHub`
     * has the protocol; this owns the lifetime.
     */
    private relayHub: RelayHub | null = null;
    /**
     * The last directory the relay pushed, before this App has named its machines.
     *
     * The two halves arrive independently — the relay says which tags it holds, and the machine
     * keys say which tag belongs to which machine — and either can be first: a cold start has no
     * keys until the server answers, and no directory until the hub connects. Keeping the raw answer
     * is what lets a tag learned later be matched against a directory that has already arrived,
     * instead of leaving the hub connected and every machine in it unnamed.
     */
    private relayDirectoryRaw: HubMachine[] = [];
    /** Signature of the last directory applied, so an unchanged push is not re-applied. */
    private relayDirectorySignature: string | null = null;
    /** Whether this hub has delivered an authoritative directory (possibly an empty one). */
    private relayDirectoryReceived = false;
    private relayHubWatch: (() => void) | null = null;
    /** The relay address the current hub was opened for, so a new one is a new connection. */
    private relayHubEndpoint: string | null = null;
    /** One route-list read at a time; the triggers below are bursty (endpoints, hub, editor). */
    private relayRoutesRefreshInFlight: Promise<void> | null = null;
    /** Each machine's relay tag — the relay's name for it — derived from its key. */
    private machineTags = new Map<string, string>();
    /** Profile-vault publication: debounced so settings/machine bursts produce one snapshot. */
    private profileVaultPublishTimer: ReturnType<typeof setTimeout> | null = null;
    private profileVaultPublishInFlight = false;
    private profileVaultPublishAgain = false;
    private profileVaultSignature: string | null = null;
    /** The vault content that the last successful publish (or relay-covering check) matches. */
    private profileVaultPublishedContent: string | null = null;
    /** Machine tags whose vault key was covered by that snapshot. */
    private profileVaultPublishedTags = new Set<string>();
    /**
     * Last verified vault public key per machine. A relay directory only lists daemons connected
     * right now; keeping the last value lets a reconnect/partial directory pass without removing
     * wraps and bumping the snapshot version. A daemon that rotates its vault key replaces its
     * entry as soon as it announces the new one.
     */
    private profileVaultRecipients = new Map<string, {
        machineId: string;
        tag: string;
        vaultPublicKey: string;
        proof: string;
    }>();
    /**
     * A machine vanished from an authoritative machine list, so the next publish must shrink the
     * relay snapshot instead of treating the leftover wraps as something another device knows.
     * Persisted with the recipients so a restart between removal and publish still drops them.
     */
    private profileVaultRemovalPending = false;
    /**
     * Machines whose daemon does not answer heartbeats, so a live socket to them is not proof that
     * anything is arriving.
     *
     * This is what keeps the polling fallback on: `stopDaemonPolling` is a claim that pushes are
     * arriving, and it can only be made about a connection that has been proven alive since it came
     * up. An old daemon — one whose CLI predates the heartbeat — is the case that is otherwise
     * indistinguishable from a dead socket, and it would leave every session on that machine with
     * neither a push nor a poll.
     */
    private unverifiedMachines = new Set<string>();

    /**
     * Names the machines the relay holds, now that both halves are known.
     *
     * Called from both directions — the directory arriving, and a machine key being learned — so a
     * hub that connected before the keys did is not left with a directory it cannot read.
     */
    private mapRelayDirectory(): void {
        const entries: RelayDirectoryEntry[] = [];
        const unknownTags: string[] = [];
        const at = Date.now();
        for (const machine of this.relayDirectoryRaw) {
            // The relay names machines by tag — a hash it cannot invert — and this App is the one
            // that knows which machine a tag belongs to, because it derives the tag from the
            // machine's own key. A tag nothing matches is reported rather than dropped: it is a
            // machine that is up and that this device cannot name.
            const machineId = this.machineIdForTag(machine.tag);
            if (machineId) {
                entries.push({
                    machineId,
                    tag: machine.tag,
                    sessions: Array.isArray(machine.sessions) ? (machine.sessions as RelayDirectoryEntry['sessions']) : [],
                    ...(machine.reachable ? { reachable: machine.reachable } : {}),
                    ...(machine.vaultKey && typeof machine.vaultKey.publicKey === 'string' && typeof machine.vaultKey.proof === 'string'
                        ? { vaultKey: machine.vaultKey }
                        : {}),
                    at,
                });
            } else {
                unknownTags.push(machine.tag);
            }
        }
        // A relay that is watching session state pushes the directory when its version moves,
        // which is not always a change to the machine list this App consumes: the same machines
        // with the same tags arrived several times in the first seconds of a cold start, and each
        // one re-applied storage, reconciled every daemon socket and logged a line. Compare the
        // named answer and the facts the App reads, ignoring heartbeats and receive times, and
        // skip an identical push.
        const signature = JSON.stringify({
            entries: entries
                .map((entry) => ({
                    machineId: entry.machineId,
                    tag: entry.tag,
                    // The directory's session summaries carry heartbeat/observed timestamps that
                    // move every push without changing a channel answer. Compare the facts the
                    // App reads from them: which row it is and whether its owner reports it up.
                    sessions: entry.sessions
                        .map((session) => ({
                            happySessionId: session.happySessionId,
                            serverSessionId: session.serverSessionId,
                            sessionUid: session.sessionUid,
                            tag: session.tag,
                            origin: session.origin,
                            isAlive: session.isAlive,
                            restartingSince: session.restartingSince,
                        }))
                        .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
                    ...(entry.reachable !== undefined ? { reachable: entry.reachable } : {}),
                    ...(entry.vaultKey ? { vaultKey: entry.vaultKey } : {}),
                }))
                .sort((a, b) => a.machineId.localeCompare(b.machineId)),
            unknownTags: [...unknownTags].sort(),
        });
        if (signature === this.relayDirectorySignature) {
            return;
        }
        this.relayDirectorySignature = signature;

        // Remember each daemon's announced vault key independently of whether the directory keeps
        // listing it. A transient disconnect must not cause a republish with fewer wraps.
        for (const entry of entries) {
            if (entry.vaultKey?.publicKey && entry.vaultKey.proof) {
                this.rememberProfileVaultRecipient({
                    machineId: entry.machineId,
                    tag: entry.tag,
                    vaultPublicKey: entry.vaultKey.publicKey,
                    proof: entry.vaultKey.proof,
                });
            }
        }
        // Where each machine says it can be reached, merged exactly as the server's copy of the same
        // claim is. This is the relay doing the job the server would otherwise do, and it matters
        // most when the server is the thing that is gone: without it, a machine on this very network
        // has no address the App can try.
        for (const entry of entries) {
            if (entry.reachable) {
                const blob = { p2p: entry.reachable };
                storage.getState().applyLanEndpoint(entry.machineId, parseLanEndpoints(entry.machineId, blob));
                storage.getState().applyRelayEndpoint(entry.machineId, parseRelayEndpoint(entry.machineId, blob));
            }
        }
        // Worth a line of its own: a machine the relay is holding but this App cannot name has no
        // relay icon and no relay route, and it looks exactly like a machine that is not on the
        // relay at all. The count of unnamed tags is the difference, and the reason is always the
        // same one — the tag is a hash, and only the machine's key turns it back into a machine.
        const named = entries.map((entry) => entry.machineId.slice(0, 8)).join(' ');
        log.log(`📡 relay directory: ${this.relayDirectoryRaw.length} machine(s) held by the relay, ${entries.length} named, ${unknownTags.length} unnamed${named ? ` — ${named}` : ''}`);
        const machineIds = entries.map((entry) => entry.machineId);
        // A raw directory whose tags cannot be named yet is not an empty directory — wait for the
        // key derivation to map it rather than clearing the hint the next cold start uses.
        const authoritative = this.relayDirectoryRaw.length === 0 || entries.length > 0;
        if (authoritative) {
            const known = this.relayDirectoryKnownIds;
            const hasNewlyLive = known.size > 0 && machineIds.some((machineId) => !known.has(machineId));
            const changed = machineIds.length !== known.size
                || machineIds.some((machineId) => !known.has(machineId));
            if (changed) {
                saveRelayDirectoryMachineIds(machineIds);
                this.relayDirectoryKnownIds = new Set(machineIds);
            }
            if (hasNewlyLive) {
                // A machine that was not in the last directory just came up; its stored route was
                // skipped by the startup roster, so ask again for what it owns.
                this.refreshRosterSoon();
            }
        }
        storage.getState().applyRelayDirectory(entries, unknownTags);
        this.reconcileDaemonSockets();
        this.scheduleProfileVaultPublish();
    }

    /** Which machine a relay tag belongs to, or null when this device holds no key for it. */
    private machineIdForTag(tag: string): string | null {
        for (const [machineId, known] of this.machineTags) {
            if (known === tag) {
                return machineId;
            }
        }
        return null;
    }
    /**
     * Fill in each machine's relay route from its machine key.
     *
     * A route's usual source is the machine's published `daemonState`, which arrives through the
     * server — so with the server switched off, which is the one case the relay exists for, the App
     * has no address to try. It does not need one: the tag is a function of the machine key it has
     * held since pairing, and the relay's own address is a setting. What the server publishes still
     * wins where it exists, so this only fills a gap.
     */
    /** Write the verified-recipient cache so a cold start can publish before the relay answers. */
    private persistProfileVaultRecipients(): void {
        saveProfileVaultRecipients({
            recipients: Object.fromEntries(this.profileVaultRecipients),
            removalPending: this.profileVaultRemovalPending,
        });
    }

    /** Cache one daemon's advertised vault key, replacing a rotated key. */
    private rememberProfileVaultRecipient(recipient: ProfileVaultRecipient): boolean {
        if (!rememberProfileVaultRecipient(this.profileVaultRecipients, recipient)) {
            return false;
        }
        this.persistProfileVaultRecipients();
        return true;
    }

    /**
     * Drop vault recipients and machine identities that an authoritative machine list no longer
     * contains. Only identities known before the request are considered, so a machine learned
     * while the request was in flight is not discarded by a stale response.
     */
    private forgetMachinesMissingFrom(
        validMachineIds: ReadonlySet<string>,
        candidateMachineIds: ReadonlySet<string>,
    ): boolean {
        const removedRecipients = pruneProfileVaultRecipients(
            this.profileVaultRecipients,
            validMachineIds,
            candidateMachineIds,
        );
        let removedIdentity = false;
        for (const machineId of candidateMachineIds) {
            if (validMachineIds.has(machineId)) continue;
            if (this.machineTags.delete(machineId)) removedIdentity = true;
            if (this.machineDataKeys.delete(machineId)) removedIdentity = true;
        }
        if (removedIdentity) {
            const wrapped = loadWrappedMachineKeys();
            let changed = false;
            for (const machineId of candidateMachineIds) {
                if (!validMachineIds.has(machineId) && machineId in wrapped) {
                    delete wrapped[machineId];
                    changed = true;
                }
            }
            if (changed) saveWrappedMachineKeys(wrapped);
        }
        if (removedRecipients.length > 0) {
            this.profileVaultRemovalPending = true;
            this.persistProfileVaultRecipients();
        }
        return removedRecipients.length > 0;
    }

    /** Verified machine vault recipients used for profile vault and Codex login wraps. */
    private collectVaultMachineRecipients(): CodexAuthMachineRecipient[] {
        return [...this.profileVaultRecipients.values()]
            .map((entry) => ({
                tag: entry.tag,
                machineKey: this.getMachineKey(entry.machineId),
                vaultPublicKey: entry.vaultPublicKey,
                proof: entry.proof,
            }))
            .filter((entry): entry is CodexAuthMachineRecipient => entry.machineKey !== null)
            .sort((a, b) => a.tag.localeCompare(b.tag));
    }

    private profileVaultContentSignature(
        profiles: readonly AIBackendProfile[],
        smartProfiles: readonly VaultSmartProfileGroup[],
        machines: readonly CodexAuthMachineRecipient[],
    ): string {
        return JSON.stringify({
            profiles: profileSnapshot(profiles),
            smartProfiles,
            machines: machines.map((machine) => [machine.tag, machine.vaultPublicKey]),
        });
    }

    private currentProfileVaultContentSignature(): string {
        const state = storage.getState();
        const profiles = state.settings.profiles ?? [];
        return this.profileVaultContentSignature(
            profiles,
            [],
            this.collectVaultMachineRecipients(),
        );
    }

    /** Remember the content a successful/covering relay snapshot corresponds to. */
    private rememberProfileVaultPublishedContent(
        profiles: readonly AIBackendProfile[],
        smartProfiles: readonly VaultSmartProfileGroup[],
        machines: readonly CodexAuthMachineRecipient[],
    ): void {
        this.profileVaultPublishedContent = this.profileVaultContentSignature(profiles, smartProfiles, machines);
        this.profileVaultPublishedTags = new Set(machines.map((machine) => machine.tag));
    }

    /**
     * Whether this machine's daemon can resolve the current profile from `profileId` alone.
     *
     * Requires both a daemon that announced profileId resolution and a vault snapshot covering the
     * local profiles and this machine's key. Until both hold, callers send the old full-env
     * fallback so old daemons and unpublished edits keep working.
     */
    private canUseProfileVaultForMachine(machineId: string): boolean {
        if (!machineId || this.profileVaultRemovalPending) {
            return false;
        }
        const machine = storage.getState().machines[machineId] as {
            daemonState?: { profileIdResolution?: boolean } | null;
        } | undefined;
        if (machine?.daemonState?.profileIdResolution !== true) {
            return false;
        }
        const recipient = this.profileVaultRecipients.get(machineId);
        if (!recipient || !this.profileVaultPublishedTags.has(recipient.tag)) {
            return false;
        }
        return this.profileVaultPublishedContent !== null
            && this.profileVaultPublishedContent === this.currentProfileVaultContentSignature();
    }

    /**
     * Message profile metadata: profileId is always sent; the env is only the fallback when the
     * daemon cannot resolve it from its vault (old daemon or unpublished profile edit).
     */
    private messageProfileFields(session: Session): {
        profileId: string | null;
        smartProfileId: string | null;
        environmentVariables?: Record<string, string>;
        profileEnvFallback?: boolean;
        proxyViaRelay?: boolean;
    } {
        const profiles = storage.getState().settings.profiles ?? [];
        const profileId = session.profileId ?? null;
        const smartProfileId = resolveMessageSmartProfileId(session, profiles);
        const machineId = session.metadata?.machineId;
        const useVault = profileId !== null
            && machineId !== undefined
            && this.canUseProfileVaultForMachine(machineId);
        const environmentVariables = useVault ? undefined : resolveMessageProfileEnv(session, profiles);
        const proxyViaRelay = resolveMessageProxyViaRelay(session, profiles);
        return {
            profileId,
            smartProfileId,
            ...(environmentVariables !== undefined ? { environmentVariables, profileEnvFallback: true } : {}),
            ...(proxyViaRelay !== undefined ? { proxyViaRelay } : {}),
        };
    }

    /** Remove the selected profile's own environment keys, leaving non-profile spawn keys intact. */
    private withoutProfileEnvironment(
        environmentVariables: Record<string, string> | undefined,
        profileId: string,
    ): Record<string, string> | undefined {
        if (!environmentVariables) {
            return undefined;
        }
        const profiles = storage.getState().settings.profiles ?? [];
        const profile = resolveProfileById(profileId, profiles);
        const profileKeys = new Set<string>(profile ? Object.keys(getProfileEnvironmentVariables(profile)) : []);
        profileKeys.add('HAPPY_INITIAL_PROFILE_ID');
        profileKeys.add('HAPPY_PROXY_ROUTE');
        profileKeys.add('HAPPY_PROXY_VIA_RELAY');
        const remaining: Record<string, string> = {};
        for (const [key, value] of Object.entries(environmentVariables)) {
            if (!profileKeys.has(key)) {
                remaining[key] = value;
            }
        }
        return Object.keys(remaining).length > 0 ? remaining : undefined;
    }

    /** Whether an env map actually carries the selected profile, rather than unrelated spawn flags. */
    private hasProfileEnvironmentFallback(
        environmentVariables: Record<string, string> | undefined,
        profileId: string,
    ): boolean {
        if (!environmentVariables) {
            return false;
        }
        if (environmentVariables.HAPPY_INITIAL_PROFILE_ID === profileId) {
            return true;
        }
        const profiles = storage.getState().settings.profiles ?? [];
        const profile = resolveProfileById(profileId, profiles);
        if (!profile) {
            return false;
        }
        return Object.keys(getProfileEnvironmentVariables(profile)).some((key) =>
            Object.prototype.hasOwnProperty.call(environmentVariables, key));
    }

    /**
     * Publish a fresh Codex login as an account document and return the non-secret profile
     * reference that belongs in settings. The token never enters profiles, the vault or messages.
     */
    publishCodexLogin = async (authJson: string, savedAt: number): Promise<CodexAuthReference> => {
        if (!this.credentials?.secret || !this.encryption) {
            throw new Error('Not signed in');
        }
        const claims = codexAuthClaimsFromJson(authJson);
        if (!claims.parsed || !claims.accountId) {
            throw new Error('The Codex sign-in did not contain an account id');
        }
        const state = storage.getState();
        const relayUrl = relayOriginFrom(state.relayEndpoints);
        const accountSigningSecret = decodeBase64(this.credentials.secret, 'base64url');
        const accountSign = sodium.crypto_sign_seed_keypair(accountSigningSecret);
        const vaultId = await vaultIdForPublicKey(accountSign.publicKey);
        for (const entry of Object.values(state.relayDirectory)) {
            if (entry.vaultKey?.publicKey && entry.vaultKey.proof) {
                this.rememberProfileVaultRecipient({
                    machineId: entry.machineId,
                    tag: entry.tag,
                    vaultPublicKey: entry.vaultKey.publicKey,
                    proof: entry.vaultKey.proof,
                });
            }
        }
        const machines = this.collectVaultMachineRecipients();
        const docId = await codexAuthDocIdOf(claims.accountId);
        for (let attempt = 0; attempt < 3; attempt += 1) {
            const current = await fetchCodexAuthDocument({
                relayUrl,
                vaultId,
                docId,
                accountSigningSecret,
            });
            const expectedVersion = current?.version ?? 0;
            const built = await buildCodexAuthDocumentForLogin({
                authJson,
                savedAt,
                vaultId,
                expectedVersion,
                accountSigningSecret,
                accountBoxPublicKey: this.encryption.accountBoxPublicKey,
                machines,
            });
            const result = await publishCodexAuthDocument({
                relayUrl,
                accountSigningSecret,
                expectedVersion,
                envelope: built.document.envelope,
            });
            if (result.kind === 'published') {
                log.log(`🔐 codex login published v${result.version} account=${claims.accountId.slice(0, 8)} machines=${machines.length}`);
                return built.reference;
            }
            if (result.kind === 'conflict') continue;
            throw new Error(`Codex login publish failed (${result.status}${result.error ? ` ${result.error}` : ''})`);
        }
        throw new Error('Codex login publish could not be completed');
    };

    /**
     * Migrate profiles that still carry an inline authJson snapshot into account document
     * references. Returns the updated profile list when any profile changed, or null when there
     * is nothing to migrate (or publishing was not possible for a profile).
     */
    private async migrateLegacyCodexAuthProfiles(
        profiles: readonly AIBackendProfile[],
        machines: readonly CodexAuthMachineRecipient[],
        relayUrl: string,
        accountSigningSecret: Uint8Array,
        vaultId: string,
    ): Promise<AIBackendProfile[] | null> {
        if (!this.encryption) return null;
        let changed = false;
        const updated: AIBackendProfile[] = [];
        for (const profile of profiles) {
            const legacy = profile.codexConfig?.auth;
            if (!legacy?.authJson || isCodexAuthReferencePlaceholder(legacy.authJson)) {
                updated.push(profile);
                continue;
            }
            try {
                const claims = codexAuthClaimsFromJson(legacy.authJson);
                if (!claims.parsed || !claims.accountId) {
                    updated.push(profile);
                    continue;
                }
                const docId = await codexAuthDocIdOf(claims.accountId);
                let reference: CodexAuthReference | null = null;
                for (let attempt = 0; attempt < 3 && !reference; attempt += 1) {
                    const current = await fetchCodexAuthDocument({
                        relayUrl,
                        vaultId,
                        docId,
                        accountSigningSecret,
                    });
                    if (current) {
                        const payload = await decryptCodexAuthPayload({
                            document: current,
                            openAccountBox: (bundle) => this.encryption!.decryptAccountBox(bundle),
                        });
                        if (payload && payload.accountId === claims.accountId && payload.savedAt >= legacy.savedAt) {
                            reference = {
                                accountId: claims.accountId,
                                savedAt: payload.savedAt,
                                ...(payload.email ?? claims.email ? { email: payload.email ?? claims.email } : {}),
                                ...(payload.planType ?? claims.planType ? { planType: payload.planType ?? claims.planType } : {}),
                                authJson: codexAuthReferencePlaceholder(claims.accountId),
                            };
                            break;
                        }
                    }
                    const expectedVersion = current?.version ?? 0;
                    const built = await buildCodexAuthDocumentForLogin({
                        authJson: legacy.authJson,
                        savedAt: legacy.savedAt,
                        vaultId,
                        expectedVersion,
                        accountSigningSecret,
                        accountBoxPublicKey: this.encryption.accountBoxPublicKey,
                        machines,
                    });
                    const result = await publishCodexAuthDocument({
                        relayUrl,
                        accountSigningSecret,
                        expectedVersion,
                        envelope: built.document.envelope,
                    });
                    if (result.kind === 'published') {
                        reference = built.reference;
                        break;
                    }
                    if (result.kind === 'conflict') continue;
                    throw new Error(`status ${result.status}${result.error ? ` ${result.error}` : ''}`);
                }
                if (!reference) throw new Error('conflict retries exhausted');
                updated.push({
                    ...profile,
                    codexConfig: {
                        ...profile.codexConfig,
                        auth: reference,
                    },
                });
                changed = true;
                log.log(`🔐 codex login migrated profile=${profile.id} account=${reference.accountId.slice(0, 8)}`);
            } catch (error) {
                log.log(`🔐 codex login migration skipped profile=${profile.id}: ${String(error)}`);
                updated.push(profile);
            }
        }
        return changed ? updated : null;
    }

    /**
     * Publish a fresh Antigravity login as an account document and return the non-secret profile
     * reference that belongs in settings. The token never enters profiles, the vault or messages.
     */
    publishAgyLogin = async (
        tokenJson: string,
        savedAt: number,
        fallback?: { email?: string; tier?: string },
    ): Promise<AgyAuthReference> => {
        if (!this.credentials?.secret || !this.encryption) {
            throw new Error('Not signed in');
        }
        const claims = agyAuthClaimsFromJson(tokenJson, fallback);
        if (!claims.parsed || !claims.accountId) {
            throw new Error('The Antigravity sign-in did not contain an account email');
        }
        const state = storage.getState();
        const relayUrl = relayOriginFrom(state.relayEndpoints);
        const accountSigningSecret = decodeBase64(this.credentials.secret, 'base64url');
        const accountSign = sodium.crypto_sign_seed_keypair(accountSigningSecret);
        const vaultId = await vaultIdForPublicKey(accountSign.publicKey);
        for (const entry of Object.values(state.relayDirectory)) {
            if (entry.vaultKey?.publicKey && entry.vaultKey.proof) {
                this.rememberProfileVaultRecipient({
                    machineId: entry.machineId,
                    tag: entry.tag,
                    vaultPublicKey: entry.vaultKey.publicKey,
                    proof: entry.vaultKey.proof,
                });
            }
        }
        const machines = this.collectVaultMachineRecipients();
        const docId = await agyAuthDocIdOf(claims.accountId);
        for (let attempt = 0; attempt < 3; attempt += 1) {
            const current = await fetchAgyAuthDocument({
                relayUrl,
                vaultId,
                docId,
                accountSigningSecret,
            });
            const expectedVersion = current?.version ?? 0;
            const built = await buildAgyAuthDocumentForLogin({
                tokenJson,
                savedAt,
                ...(claims.email ? { email: claims.email } : {}),
                ...(claims.tier ? { tier: claims.tier } : {}),
                vaultId,
                expectedVersion,
                accountSigningSecret,
                accountBoxPublicKey: this.encryption.accountBoxPublicKey,
                machines,
            });
            const result = await publishAgyAuthDocument({
                relayUrl,
                accountSigningSecret,
                expectedVersion,
                envelope: built.document.envelope,
            });
            if (result.kind === 'published') {
                log.log(`🔐 agy login published v${result.version} account=${claims.accountId.slice(0, 8)} machines=${machines.length}`);
                return built.reference;
            }
            if (result.kind === 'conflict') continue;
            throw new Error(`Antigravity login publish failed (${result.status}${result.error ? ` ${result.error}` : ''})`);
        }
        throw new Error('Antigravity login publish could not be completed');
    };

    /**
     * Migrate profiles that still carry an inline Agy token snapshot into account document
     * references. Returns the updated profile list when any profile changed, or null otherwise.
     */
    private async migrateLegacyAgyAuthProfiles(
        profiles: readonly AIBackendProfile[],
        machines: readonly CodexAuthMachineRecipient[],
        relayUrl: string,
        accountSigningSecret: Uint8Array,
        vaultId: string,
    ): Promise<AIBackendProfile[] | null> {
        if (!this.encryption) return null;
        let changed = false;
        const updated: AIBackendProfile[] = [];
        for (const profile of profiles) {
            const legacy = profile.agyConfig?.auth;
            if (!legacy?.tokenJson || legacy.accountId || isAgyAuthReferencePlaceholder(legacy.tokenJson)) {
                updated.push(profile);
                continue;
            }
            try {
                const claims = agyAuthClaimsFromJson(legacy.tokenJson, {
                    email: legacy.email,
                    tier: legacy.tier,
                });
                if (!claims.parsed || !claims.accountId) {
                    updated.push(profile);
                    continue;
                }
                const docId = await agyAuthDocIdOf(claims.accountId);
                let reference: AgyAuthReference | null = null;
                for (let attempt = 0; attempt < 3 && !reference; attempt += 1) {
                    const current = await fetchAgyAuthDocument({
                        relayUrl,
                        vaultId,
                        docId,
                        accountSigningSecret,
                    });
                    if (current) {
                        const payload = await decryptAgyAuthPayload({
                            document: current,
                            openAccountBox: (bundle) => this.encryption!.decryptAccountBox(bundle),
                        });
                        if (payload && payload.accountId === claims.accountId && payload.savedAt >= legacy.savedAt) {
                            reference = {
                                accountId: claims.accountId,
                                savedAt: payload.savedAt,
                                ...(payload.email ?? legacy.email ? { email: payload.email ?? legacy.email } : {}),
                                ...(payload.tier ?? legacy.tier ? { tier: payload.tier ?? legacy.tier } : {}),
                                tokenJson: agyAuthReferencePlaceholder(claims.accountId),
                            };
                            break;
                        }
                    }
                    const expectedVersion = current?.version ?? 0;
                    const built = await buildAgyAuthDocumentForLogin({
                        tokenJson: legacy.tokenJson,
                        savedAt: legacy.savedAt,
                        ...(legacy.email ? { email: legacy.email } : {}),
                        ...(legacy.tier ? { tier: legacy.tier } : {}),
                        vaultId,
                        expectedVersion,
                        accountSigningSecret,
                        accountBoxPublicKey: this.encryption.accountBoxPublicKey,
                        machines,
                    });
                    const result = await publishAgyAuthDocument({
                        relayUrl,
                        accountSigningSecret,
                        expectedVersion,
                        envelope: built.document.envelope,
                    });
                    if (result.kind === 'published') {
                        reference = built.reference;
                        break;
                    }
                    if (result.kind === 'conflict') continue;
                    throw new Error(`status ${result.status}${result.error ? ` ${result.error}` : ''}`);
                }
                if (!reference) throw new Error('conflict retries exhausted');
                updated.push({
                    ...profile,
                    agyConfig: {
                        ...profile.agyConfig,
                        auth: reference,
                    },
                });
                changed = true;
                log.log(`🔐 agy login migrated profile=${profile.id} account=${reference.accountId.slice(0, 8)}`);
            } catch (error) {
                log.log(`🔐 agy login migration skipped profile=${profile.id}: ${String(error)}`);
                updated.push(profile);
            }
        }
        return changed ? updated : null;
    }

    /**
     * Publish a fresh Grok device-code login as an account document and return the non-secret
     * profile reference. The token never enters profiles, the vault or messages.
     */
    publishGrokLogin = async (
        authJson: string,
        savedAt: number,
        fallback?: { email?: string },
    ): Promise<GrokAuthReference> => {
        if (!this.credentials?.secret || !this.encryption) {
            throw new Error('Not signed in');
        }
        const claims = grokAuthClaimsFromJson(authJson);
        if (!claims.parsed || !claims.record || !claims.accountId) {
            throw new Error('The Grok sign-in did not contain an xAI OAuth account');
        }
        const state = storage.getState();
        const relayUrl = relayOriginFrom(state.relayEndpoints);
        const accountSigningSecret = decodeBase64(this.credentials.secret, 'base64url');
        const accountSign = sodium.crypto_sign_seed_keypair(accountSigningSecret);
        const vaultId = await vaultIdForPublicKey(accountSign.publicKey);
        for (const entry of Object.values(state.relayDirectory)) {
            if (entry.vaultKey?.publicKey && entry.vaultKey.proof) {
                this.rememberProfileVaultRecipient({
                    machineId: entry.machineId,
                    tag: entry.tag,
                    vaultPublicKey: entry.vaultKey.publicKey,
                    proof: entry.vaultKey.proof,
                });
            }
        }
        const machines = this.collectVaultMachineRecipients();
        const docId = await grokAuthDocIdOf(claims.accountId);
        for (let attempt = 0; attempt < 3; attempt += 1) {
            const current = await fetchGrokAuthDocument({
                relayUrl,
                vaultId,
                docId,
                accountSigningSecret,
            });
            const expectedVersion = current?.version ?? 0;
            const built = await buildGrokAuthDocumentForLogin({
                authJson,
                savedAt,
                vaultId,
                expectedVersion,
                accountSigningSecret,
                accountBoxPublicKey: this.encryption.accountBoxPublicKey,
                machines,
            });
            const result = await publishGrokAuthDocument({
                relayUrl,
                accountSigningSecret,
                expectedVersion,
                envelope: built.document.envelope,
            });
            if (result.kind === 'published') {
                log.log(`🔐 grok login published v${result.version} account=${claims.accountId.slice(0, 8)} machines=${machines.length}`);
                return {
                    ...built.reference,
                    ...(fallback?.email && !built.reference.email ? { email: fallback.email } : {}),
                };
            }
            if (result.kind === 'conflict') continue;
            throw new Error(`Grok login publish failed (${result.status}${result.error ? ` ${result.error}` : ''})`);
        }
        throw new Error('Grok login publish could not be completed');
    };

    /** Migrate legacy inline Grok auth snapshots into account document references. */
    private async migrateLegacyGrokAuthProfiles(
        profiles: readonly AIBackendProfile[],
        machines: readonly GrokAuthMachineRecipient[],
        relayUrl: string,
        accountSigningSecret: Uint8Array,
        vaultId: string,
    ): Promise<AIBackendProfile[] | null> {
        if (!this.encryption) return null;
        let changed = false;
        const updated: AIBackendProfile[] = [];
        for (const profile of profiles) {
            const legacy = profile.grokConfig?.auth;
            if (!legacy?.authJson || isGrokAuthReferencePlaceholder(legacy.authJson)) {
                updated.push(profile);
                continue;
            }
            try {
                const claims = grokAuthClaimsFromJson(legacy.authJson);
                if (!claims.parsed || !claims.accountId) {
                    updated.push(profile);
                    continue;
                }
                const docId = await grokAuthDocIdOf(claims.accountId);
                let reference: GrokAuthReference | null = null;
                for (let attempt = 0; attempt < 3 && !reference; attempt += 1) {
                    const current = await fetchGrokAuthDocument({
                        relayUrl,
                        vaultId,
                        docId,
                        accountSigningSecret,
                    });
                    if (current) {
                        const payload = await decryptGrokAuthPayload({
                            document: current,
                            openAccountBox: (bundle) => this.encryption!.decryptAccountBox(bundle),
                        });
                        if (payload && payload.accountId === claims.accountId && payload.savedAt >= legacy.savedAt) {
                            const userId = typeof payload.record.user_id === 'string' && payload.record.user_id
                                ? payload.record.user_id
                                : claims.accountId;
                            reference = {
                                accountId: claims.accountId,
                                savedAt: payload.savedAt,
                                userId,
                                ...(payload.email ?? claims.email ? { email: payload.email ?? claims.email } : {}),
                                authJson: grokAuthReferencePlaceholder(claims.accountId),
                            };
                            break;
                        }
                    }
                    const expectedVersion = current?.version ?? 0;
                    const built = await buildGrokAuthDocumentForLogin({
                        authJson: legacy.authJson,
                        savedAt: legacy.savedAt,
                        vaultId,
                        expectedVersion,
                        accountSigningSecret,
                        accountBoxPublicKey: this.encryption.accountBoxPublicKey,
                        machines,
                    });
                    const result = await publishGrokAuthDocument({
                        relayUrl,
                        accountSigningSecret,
                        expectedVersion,
                        envelope: built.document.envelope,
                    });
                    if (result.kind === 'published') {
                        reference = built.reference;
                        break;
                    }
                    if (result.kind === 'conflict') continue;
                    throw new Error(`status ${result.status}${result.error ? ` ${result.error}` : ''}`);
                }
                if (!reference) throw new Error('conflict retries exhausted');
                updated.push({
                    ...profile,
                    grokConfig: {
                        ...profile.grokConfig,
                        auth: reference,
                    },
                });
                changed = true;
                log.log(`🔐 grok login migrated profile=${profile.id} account=${reference.accountId.slice(0, 8)}`);
            } catch (error) {
                log.log(`🔐 grok login migration skipped profile=${profile.id}: ${String(error)}`);
                updated.push(profile);
            }
        }
        return changed ? updated : null;
    }

    /** Keep the Grok login document's daemon wraps in step with the verified machines. */
    private async ensureGrokAuthWrapsForProfiles(
        profiles: readonly AIBackendProfile[],
        machines: readonly GrokAuthMachineRecipient[],
        relayUrl: string,
        accountSigningSecret: Uint8Array,
        vaultId: string,
    ): Promise<void> {
        if (!this.encryption) return;
        const accountIds = new Set<string>();
        for (const profile of profiles) {
            const auth = profile.grokConfig?.auth;
            if (isGrokAuthReference(auth)) accountIds.add(auth.accountId);
        }
        for (const accountId of accountIds) {
            try {
                const docId = await grokAuthDocIdOf(accountId);
                const result = await ensureGrokAuthDocumentWraps({
                    relayUrl,
                    vaultId,
                    docId,
                    accountSigningSecret,
                    accountBoxPublicKey: this.encryption.accountBoxPublicKey,
                    machines,
                    openAccountBox: (bundle) => this.encryption!.decryptAccountBox(bundle),
                });
                if (result === 'updated') {
                    log.log(`🔐 grok login wraps updated account=${accountId.slice(0, 8)} machines=${machines.length}`);
                }
            } catch (error) {
                log.log(`🔐 grok login wrap sync failed account=${accountId.slice(0, 8)}: ${String(error)}`);
            }
        }
    }

    /** Keep the Agy login document's daemon wraps in step with the verified machines. */
    private async ensureAgyAuthWrapsForProfiles(
        profiles: readonly AIBackendProfile[],
        machines: readonly CodexAuthMachineRecipient[],
        relayUrl: string,
        accountSigningSecret: Uint8Array,
        vaultId: string,
    ): Promise<void> {
        if (!this.encryption) return;
        const accountIds = new Set<string>();
        for (const profile of profiles) {
            const auth = profile.agyConfig?.auth;
            if (isAgyAuthReference(auth)) accountIds.add(auth.accountId);
        }
        for (const accountId of accountIds) {
            try {
                const docId = await agyAuthDocIdOf(accountId);
                const result = await ensureAgyAuthDocumentWraps({
                    relayUrl,
                    vaultId,
                    docId,
                    accountSigningSecret,
                    accountBoxPublicKey: this.encryption.accountBoxPublicKey,
                    machines,
                    openAccountBox: (bundle) => this.encryption!.decryptAccountBox(bundle),
                });
                if (result === 'updated') {
                    log.log(`🔐 agy login wraps updated account=${accountId.slice(0, 8)} machines=${machines.length}`);
                }
            } catch (error) {
                log.log(`🔐 agy login wrap sync failed account=${accountId.slice(0, 8)}: ${String(error)}`);
            }
        }
    }

    /** Keep the Codex login document's daemon wraps in step with the verified machines. */
    private async ensureCodexAuthWrapsForProfiles(
        profiles: readonly AIBackendProfile[],
        machines: readonly CodexAuthMachineRecipient[],
        relayUrl: string,
        accountSigningSecret: Uint8Array,
        vaultId: string,
    ): Promise<void> {
        if (!this.encryption) return;
        const accountIds = new Set<string>();
        for (const profile of profiles) {
            const auth = profile.codexConfig?.auth;
            if (isCodexAuthReference(auth)) accountIds.add(auth.accountId);
        }
        for (const accountId of accountIds) {
            try {
                const docId = await codexAuthDocIdOf(accountId);
                const result = await ensureCodexAuthDocumentWraps({
                    relayUrl,
                    vaultId,
                    docId,
                    accountSigningSecret,
                    accountBoxPublicKey: this.encryption.accountBoxPublicKey,
                    machines,
                    openAccountBox: (bundle) => this.encryption!.decryptAccountBox(bundle),
                });
                if (result === 'updated') {
                    log.log(`🔐 codex login wraps updated account=${accountId.slice(0, 8)} machines=${machines.length}`);
                }
            } catch (error) {
                log.log(`🔐 codex login wrap sync failed account=${accountId.slice(0, 8)}: ${String(error)}`);
            }
        }
    }

    /**
     * Debounce a vault publication after settings, machines, or relay keys move.
     *
     * The existing per-message profile env send is untouched; this is only the daemon-side vault
     * that lets sub-agents choose another profile.
     */
    private scheduleProfileVaultPublish(delay = 750): void {
        if (this.profileVaultPublishTimer) return;
        this.profileVaultPublishTimer = setTimeout(() => {
            this.profileVaultPublishTimer = null;
            void this.publishProfileVault();
        }, delay);
        (this.profileVaultPublishTimer as unknown as { unref?: () => void }).unref?.();
    }

    private async publishProfileVault(): Promise<void> {
        if (!this.credentials?.secret || !this.encryption) return;
        if (this.profileVaultPublishInFlight) {
            this.profileVaultPublishAgain = true;
            return;
        }
        this.profileVaultPublishInFlight = true;
        try {
            const state = storage.getState();
            let profiles = state.settings.profiles ?? [];
            const memoryGitRemote = normalizeMemoryGitRemote(state.settings.memoryGitRemote);
            const accountSigningSecret = decodeBase64(this.credentials.secret, 'base64url');
            const accountSign = sodium.crypto_sign_seed_keypair(accountSigningSecret);
            const vaultId = await vaultIdForPublicKey(accountSign.publicKey);
            const relayUrl = relayOriginFrom(state.relayEndpoints);
            for (const entry of Object.values(state.relayDirectory)) {
                if (entry.vaultKey?.publicKey && entry.vaultKey.proof) {
                    this.rememberProfileVaultRecipient({
                        machineId: entry.machineId,
                        tag: entry.tag,
                        vaultPublicKey: entry.vaultKey.publicKey,
                        proof: entry.vaultKey.proof,
                    });
                }
            }
            const machines = this.collectVaultMachineRecipients();
            if (relayUrl) {
                const migrated = await this.migrateLegacyCodexAuthProfiles(
                    profiles,
                    machines,
                    relayUrl,
                    accountSigningSecret,
                    vaultId,
                );
                if (migrated) {
                    this.applySettings({ profiles: migrated });
                    return;
                }
                const migratedAgy = await this.migrateLegacyAgyAuthProfiles(
                    profiles,
                    machines,
                    relayUrl,
                    accountSigningSecret,
                    vaultId,
                );
                if (migratedAgy) {
                    this.applySettings({ profiles: migratedAgy });
                    return;
                }
                const migratedGrok = await this.migrateLegacyGrokAuthProfiles(
                    profiles,
                    machines,
                    relayUrl,
                    accountSigningSecret,
                    vaultId,
                );
                if (migratedGrok) {
                    this.applySettings({ profiles: migratedGrok });
                    return;
                }
                await this.ensureCodexAuthWrapsForProfiles(
                    profiles,
                    machines,
                    relayUrl,
                    accountSigningSecret,
                    vaultId,
                );
                await this.ensureAgyAuthWrapsForProfiles(
                    profiles,
                    machines,
                    relayUrl,
                    accountSigningSecret,
                    vaultId,
                );
                await this.ensureGrokAuthWrapsForProfiles(
                    profiles,
                    machines,
                    relayUrl,
                    accountSigningSecret,
                    vaultId,
                );
            }
            const localProfiles = profileSnapshot(profiles);
            const smartProfiles: VaultSmartProfileGroup[] = [];
            const signature = JSON.stringify({
                relayUrl,
                vaultId,
                profiles: localProfiles,
                smartProfiles,
                memoryGitRemote,
                machines: machines.map((machine) => [machine.tag, machine.vaultPublicKey]),
            });
            if (this.profileVaultSignature === signature && !this.profileVaultRemovalPending) {
                this.rememberProfileVaultPublishedContent(profiles, smartProfiles, machines);
                setProfileVaultConflict(null);
                return;
            }
            const settingsVersion = state.settingsVersion ?? 0;
            for (let attempt = 0; attempt < 3; attempt += 1) {
                const current = await fetchVaultSnapshot({ relayUrl, vaultId, accountSigningSecret });
                if (!current) {
                    setProfileVaultConflict(null);
                }
                if (current) {
                    try {
                        if (!(await verifyVaultSnapshotProof(current, accountSign.publicKey))) {
                            throw new Error('vault snapshot proof is not signed by this account');
                        }
                        const decrypted = await decryptVaultSnapshotWithOpenBox(
                            current,
                            (bundle) => this.encryption.decryptAccountBox(bundle),
                        );
                        const localMachineKeys = Object.fromEntries(
                            machines.map((machine) => [machine.tag, machine.vaultPublicKey]),
                        );
                        const coversLocal = {
                            payload: decrypted.payload,
                            envelope: current.envelope,
                            profiles: localProfiles,
                            smartProfiles,
                            machineKeys: localMachineKeys,
                            memoryGitRemote,
                        };
                        const exactMatch = vaultSnapshotMatchesLocal(coversLocal);
                        const needsAuthEnvCanonicalization = vaultProfilesNeedAuthEnvCanonicalization(
                            decrypted.payload.profiles,
                            localProfiles,
                        );
                        // A pending removal must shrink the snapshot; a plain coverage match is only
                        // safe to skip when no daemon was dropped locally. A matching snapshot that
                        // still carries a legacy auth-placeholder env form is republished once.
                        if (!needsAuthEnvCanonicalization
                            && (exactMatch
                                || (!this.profileVaultRemovalPending && vaultSnapshotCoversLocal(coversLocal)))) {
                            if (exactMatch && this.profileVaultRemovalPending) {
                                this.profileVaultRemovalPending = false;
                                this.persistProfileVaultRecipients();
                            }
                            log.log(`🔐 profile vault: relay already covers local snapshot v${current.version}; skipping publish`);
                            this.profileVaultSignature = signature;
                            this.rememberProfileVaultPublishedContent(profiles, smartProfiles, machines);
                            setProfileVaultConflict(null);
                            return;
                        }
                        const decision = decideVaultConflict({
                            remoteSettingsVersion: decrypted.payload.sourceSettingsVersion,
                            localSettingsVersion: settingsVersion,
                            remoteProfiles: decrypted.payload.profiles,
                            localProfiles,
                            remoteSmartProfiles: decrypted.payload.smartProfiles ?? [],
                            localSmartProfiles: smartProfiles,
                            hasPendingProfileEdit: this.pendingSettings.profiles !== undefined
                                || this.pendingSettings.memoryGitRemote !== undefined,
                        });
                        if (decision === 'wait') {
                            log.log(
                                `🔐 profile vault: relay settings ${decrypted.payload.sourceSettingsVersion} / local ${settingsVersion}`
                                + ' need settings sync before publishing; waiting',
                            );
                            setProfileVaultConflict({
                                reason: decrypted.payload.sourceSettingsVersion > settingsVersion
                                    ? 'remote-newer'
                                    : 'profiles-differ',
                                remoteSettingsVersion: decrypted.payload.sourceSettingsVersion,
                                localSettingsVersion: settingsVersion,
                                at: Date.now(),
                            });
                            // Do not sit on a conflict forever: ask settings to sync now; the
                            // resulting applySettings will schedule another vault publish.
                            this.settingsSync.invalidate();
                            return;
                        }
                        setProfileVaultConflict(null);
                    } catch (error) {
                        setProfileVaultConflict(null);
                        log.log(`🔐 profile vault: current snapshot could not be opened (${String(error)}); republishing`);
                    }
                }
                const expectedVersion = current?.version ?? 0;
                const built = await buildVaultSnapshot({
                    profiles,
                    smartProfiles,
                    memoryGitRemote,
                    settingsVersion,
                    accountSigningSecret,
                    accountBoxPublicKey: this.encryption.accountBoxPublicKey,
                    machines,
                    expectedVersion,
                });
                const result = await publishVaultSnapshot({
                    relayUrl,
                    accountPublicKey: accountSign.publicKey,
                    expectedVersion,
                    snapshot: built.snapshot,
                });
                if (result.kind === 'published') {
                    this.profileVaultSignature = signature;
                    this.rememberProfileVaultPublishedContent(profiles, smartProfiles, machines);
                    if (this.profileVaultRemovalPending) {
                        this.profileVaultRemovalPending = false;
                        this.persistProfileVaultRecipients();
                    }
                    setProfileVaultConflict(null);
                    log.log(`🔐 profile vault published v${result.version} profiles=${profiles.length} smartProfiles=${smartProfiles.length} machines=${machines.length}`);
                    return;
                }
                if (result.kind === 'conflict') continue;
                log.log(`🔐 profile vault publish failed status=${result.status}${result.error ? ` error=${result.error}` : ''}`);
                return;
            }
        } catch (error) {
            log.log(`🔐 profile vault publish failed: ${String(error)}`);
        } finally {
            this.profileVaultPublishInFlight = false;
            if (this.profileVaultPublishAgain) {
                this.profileVaultPublishAgain = false;
                this.scheduleProfileVaultPublish(250);
            }
        }
    }

    retryProfileVaultPublish = (): void => {
        this.settingsSync.invalidate();
        if (this.profileVaultPublishTimer) {
            clearTimeout(this.profileVaultPublishTimer);
            this.profileVaultPublishTimer = null;
        }
        this.scheduleProfileVaultPublish(0);
    };

    /**
     * Read the relay's named egress routes for this account.
     *
     * Global across accounts, authenticated with the account signing key. Cached in storage so a
     * cold start with the relay unreachable still offers the routes it learned before.
     */
    refreshRelayRoutes = async (): Promise<void> => {
        if (!this.credentials?.secret) {
            return;
        }
        if (this.relayRoutesRefreshInFlight) {
            return this.relayRoutesRefreshInFlight;
        }
        const task = (async () => {
            try {
                const relayUrl = relayOriginFrom(storage.getState().relayEndpoints);
                const accountSigningSecret = decodeBase64(this.credentials.secret, 'base64url');
                const routes = await fetchRelayRoutes({ relayUrl, accountSigningSecret });
                storage.getState().setRelayRoutes(routes);
                log.log(`🧭 relay routes: ${routes.join(', ') || '(none)'}`);
            } catch (error) {
                log.log(`🧭 relay routes fetch failed: ${String(error)}`);
            }
        })();
        this.relayRoutesRefreshInFlight = task;
        try {
            await task;
        } finally {
            if (this.relayRoutesRefreshInFlight === task) {
                this.relayRoutesRefreshInFlight = null;
            }
        }
    };

    async deriveRelayRoutes(): Promise<void> {
        // Derived regardless of whether the channel is switched on: the routes are what the daemons
        // published, and switching a channel on later must not need a new read to build them.
        const relayUrl = relayOriginFrom(storage.getState().relayEndpoints);
        void this.refreshRelayRoutes();
        // The hub is the relay *connection*: it comes up whether or not this device can name a
        // machine yet, because the relay naming them is the point — and a cold start learns both
        // halves independently.
        this.ensureRelayHub();
        if (this.machineDataKeys.size === 0) {
            return;
        }
        for (const [machineId, machineKey] of this.machineDataKeys) {
            try {
                const tag = await relayTagFor(machineKey, {
                    hmacSha256: hmac_sha256,
                    sha256: async (data) => new Uint8Array(await Crypto.digest(Crypto.CryptoDigestAlgorithm.SHA256, new Uint8Array(data))),
                    signKeyPairFromSeed: (seed) => sodium.crypto_sign_seed_keypair(seed),
                });
                this.machineTags.set(machineId, tag);
                // The address is kept for reads, which are plain HTTPS requests to the relay and
                // need one; the hub does not, since it addresses machines by tag. Marked `derived`
                // because that is all it is: a route we computed, not one the machine published —
                // it is worth trying, and it is not evidence the machine runs a relay client.
                const derivedBaseUrl = relayBaseUrlFor(relayUrl, tag);
                const existingEndpoint = storage.getState().relayEndpoints[machineId];
                if (existingEndpoint?.source !== 'published'
                    && (existingEndpoint?.source !== 'derived' || existingEndpoint.baseUrl !== derivedBaseUrl)) {
                    storage.getState().applyRelayEndpoint(machineId, {
                        machineId,
                        baseUrl: derivedBaseUrl,
                        source: 'derived',
                        at: Date.now(),
                    });
                    log.log(`🔁 derived the relay route for ${machineId.slice(0, 8)} from its key`);
                }
            } catch (error) {
                log.log(`🔁 could not derive a relay route for ${machineId.slice(0, 8)}: ${String(error)}`);
            }
        }
        this.ensureRelayHub();
        // A directory that arrived before these machine keys were named had to leave every tag
        // unknown; now that the tags exist it is the same directory, named again.
        if (this.relayDirectoryRaw.length > 0) {
            this.mapRelayDirectory();
        }
        this.scheduleProfileVaultPublish();
    }

    /**
     * Opens or closes the one relay connection, to match whether the relay is switched on.
     *
     * The hub is the relay channel's whole transport: with it up, a machine the relay is holding is
     * reachable, and a machine it is not holding is not — no probe, no sighting, no per-machine
     * address. With it down, the relay channel says so rather than being guessed at.
     */
    private ensureRelayHub(): void {
        // Asked of the channel, not worked out here: the relay driver is in the list only while the
        // channel is switched on, and its hub target is the same origin every other relay address is
        // derived from. "Off in the priority" and "no hub target" are therefore one answer, not two
        // rules that could disagree.
        const relay = this.channelDrivers().find((driver) => driver.channel === 'relay');
        const relayUrl = relay?.hubTarget?.() ?? null;
        const priority = this.channelPriority();
        // Said out loud at startup, because "the relay is off in the priority" and "the relay cannot
        // be reached" look identical everywhere else — a section with nothing connected either way.
        log.log(
            relayUrl
                ? `🔁 relay hub: enabled, ${relayUrl} (priority ${priority.join('›')})`
                : `🔁 relay hub: the relay channel is off in the priority (${priority.join('›')})`,
        );
        if (!relayUrl) {
            this.relayHubWatch?.();
            this.relayHubWatch = null;
            if (this.relayHub) clearActiveRelayTransport(this.relayHub);
            this.relayHub?.close();
            this.relayHub = null;
            this.relayHubEndpoint = null;
            // The hub no longer clears the directory when its socket closes (a disconnect is our
            // interface, not the relay's answer), so switching the relay off has to say so here —
            // otherwise the last directory keeps machines looking relay-capable with no relay.
            this.relayDirectoryReceived = false;
            this.relayDirectoryRaw = [];
            this.mapRelayDirectory();
            this.reconcileDaemonSockets();
            return;
        }
        const endpoint = relayHubUrl(relayUrl);
        if (this.relayHub && this.relayHubEndpoint === endpoint) {
            return;
        }
        // A different relay is a different connection: keeping the old one would leave the App
        // talking to the relay it was told to stop using.
        if (this.relayHub) {
            this.relayHubWatch?.();
            this.relayHubWatch = null;
            clearActiveRelayTransport(this.relayHub);
            this.relayHub.close();
            this.relayHub = null;
            // A different relay is a different directory: what the old one held is not a claim
            // about this one. Same reason as the switched-off branch above.
            this.relayDirectoryReceived = false;
            this.relayDirectoryRaw = [];
            this.mapRelayDirectory();
        }
        this.relayHubEndpoint = endpoint;
        const hub = new RelayHub(endpoint, (message) => {
            log.log(message);
            recordNetworkEvent('relay-hub', message);
        });
        this.relayHub = hub;
        setActiveRelayTransport(hub);
        this.relayHubWatch = hub.onMachines((machines) => {
            this.relayDirectoryReceived = true;
            this.relayDirectoryRaw = machines;
            this.mapRelayDirectory();
        });
        let relayWasConnected = hub.isConnected();
        const statusWatch = hub.onStatus((connected) => {
            const recovered = connected && !relayWasConnected;
            relayWasConnected = connected;
            storage.getState().setRelayHubConnected(connected);
            if (recovered) {
                // The hub is the primary relay link. A fresh reset or reconnect can leave the
                // independent Agent SSE fetch connections pointing at a dead mobile socket; treat
                // hub recovery as the generation boundary for them as well and reconcile pending
                // sends from a snapshot instead of waiting for an event that will not arrive.
                recordNetworkEvent('relay-hub', 'connected; resetting agent streams and snapshots');
                this.agentWire.reconnectNow();
                this.agentApi.reconnectNow();
                this.agentApi.reconcilePending();
                this.readScheduler.markStale();
            }
            if (connected) {
                void this.refreshRelayRoutes();
            }
        });
        const vaultWatch = hub.onVaultUpdated(() => {
            // Any publisher can move a snapshot — including an older App that omitted daemon
            // wraps it could not see. Forget the memoized local signature so the next publish
            // fetches the relay copy and restores whatever is missing from this device's cache.
            this.profileVaultSignature = null;
            this.scheduleProfileVaultPublish(250);
        });
        const kvWatch = hub.onKvUpdated(() => {
            // The relay nudge names no account or key; documents the App holds decide whether
            // anything needs revalidating.
            notifyRelayKvNudge();
        });
        const machinesWatch = this.relayHubWatch;
        this.relayHubWatch = () => { machinesWatch(); statusWatch(); vaultWatch(); kvWatch(); };
        hub.connect();
        log.log(`🔁 relay hub connecting to ${endpoint}`);
    }

    /**
     * Say which daemon connections should exist: one per machine this App can reach, per route.
     *
     * The App talks to every machine it has, the way it talks to the server — a machine is a daemon
     * with sessions on it, and a route is only how the bytes get there. So both routes are wanted
     * for as long as they are switched on and the machine is reachable over them, and neither
     * depends on how the server is doing this second. The relay socket used to exist only while the
     * server was down or a session was pinned to it, and there was only ever *one* socket per route,
     * whose machine was chosen by whichever sighting came first in a map — so the App could talk to
     * one of its machines at a time, replaced the connection whenever a different machine's session
     * was read, and any message written in between went to a daemon that had no such session.
     *
     * A read is itself evidence that a machine is reachable, so the machines being read are wanted
     * even between probes and scans: the connection a read established must not be torn down by the
     * next scan failing to mention it.
     */
    private reconcileDaemonSockets(): void {
        const state = storage.getState();
        const routes = this.daemonRoutesEnabled();
        // A machine sighted on this network but missing its key can bootstrap it from the daemon's
        // own record. This runs before anything asks for a socket: until the key exists, none of
        // the daemon channels can even open their handshake.
        for (const [machineId, sighting] of Object.entries(state.lanSightings)) {
            if (state.lanNetworkAvailable && !this.getMachineKey(machineId) && sighting.baseUrl) {
                void this.ensureMachineIdentityFromLan(machineId);
            }
        }
        // Keep the per-machine relay sockets off the startup relay load when the server channel
        // is there to carry pushes. A visible conversation, a pending outbox write, a disabled
        // server channel or an already-open stream keeps its relay socket immediate; the rest
        // open after the startup settle window.
        const serverEnabled = channelEnabled(this.channelPriority(), 'server');
        const visibleMachineId = this.currentVisibleSessionId
            ? getSession(this.currentVisibleSessionId)?.metadata?.machineId
            : undefined;
        const pendingOutboxMachines = new Set<string>();
        for (const entry of Object.values(state.outbox)) {
            if (entry.status !== 'sending') continue;
            const machineId = getSession(entry.sessionId)?.metadata?.machineId;
            if (machineId) pendingOutboxMachines.add(machineId);
        }
        const serverPresenceUsable = serverEnabled
            && (state.socketStatus === 'connecting' || state.socketStatus === 'connected');
        const deferRelaySockets = this.isStartupSettling() && serverPresenceUsable;
        const targets = new Map<string, DaemonTarget>();
        const add = (machineId: string, route: DaemonRoute, baseUrl: string) => {
            // The relay directory is the relay's own answer about what it holds. A machine with a
            // published relay address that is not in the directory cannot be carried by it, and
            // opening a stream for each such stale machine put four failing relay streams in a
            // reconnect loop during a cold start. Before the first directory of this run arrives,
            // use the last known directory if there is one; with none, try published routes.
            if (route === 'relay') {
                const allowed = this.relayDirectoryReceived
                    ? machineId in state.relayDirectory
                    : this.relayDirectoryKnownIds.size === 0 || this.relayDirectoryKnownIds.has(machineId);
                if (!allowed) {
                    return;
                }
                if (deferRelaySockets
                    && machineId !== visibleMachineId
                    && !pendingOutboxMachines.has(machineId)
                    && !state.daemonSockets[`${machineId}:relay`]) {
                    this.scheduleRelaySocketsAfterSettle();
                    return;
                }
            }
            const machineKey = this.getMachineKey(machineId);
            if (machineKey) {
                targets.set(`${machineId}:${route}`, { machineId, route, baseUrl, machineKey });
            }
        };

        // What each channel wants a socket at, asked of the channels. This was four sources assembled
        // here — sightings, the best published address, the relay's directory, and the sessions being
        // read — each with its own idea of which address wins, and the loop order decided the answer:
        // a published address overwrote a mDNS sighting for the same machine simply by being added
        // second.
        //
        // Now the ranking is the one the channels already use for a read, so a socket sits where a
        // read would go. The relay is the case that needed its own guard: every machine with a key
        // has a derived relay address, and holding a stream open for each of those would be a
        // connection to a machine that never dialled in.
        const now = Date.now();
        for (const driver of this.channelDrivers()) {
            if (driver.channel === 'server' || routes[driver.channel as DaemonRoute] !== true) {
                continue;
            }
            if (driver.channel === 'lan' && !state.lanNetworkAvailable) {
                continue;
            }
            for (const machineId of this.knownMachineIds()) {
                const target = driver.socketTarget(machineId, now);
                const baseUrl = target ? endpointBaseUrl(target) : null;
                if (!baseUrl) continue;
                // A machine the server reports offline should not wake its old published LAN
                // address every startup: it answers nothing and only adds 10s challenges and
                // error logs. It is still tried when the user opens one of its sessions, when the
                // server sees it come online, when mDNS sights it, or without a server to say.
                if (driver.channel === 'lan' && target?.kind === 'address' && target.source === 'published'
                    && serverPresenceUsable) {
                    const machine = state.machines[machineId];
                    const active = machine === undefined || machine.active === true;
                    const immediate = machineId === visibleMachineId
                        || pendingOutboxMachines.has(machineId)
                        || state.lanSightings[machineId] !== undefined;
                    if (!active && !immediate) {
                        continue;
                    }
                }
                add(machineId, driver.channel as DaemonRoute, baseUrl);
            }
        }

        // And the sessions being read — but only where a channel named nothing. A read's address is
        // proof that it answers, and for a machine no sighting or published endpoint covers it is
        // the only address there is. It is not a better answer than the channel's, though: the
        // same machine is usually reachable under two equally good addresses (its mDNS name and
        // its IP), a read may hold either one, and letting it overwrite the ranking moved the live
        // socket from one to the other every time a scan or a read reconciled. Each move closes a
        // working socket and reopens it, which is the "connecting" the user watches.
        for (const link of this.daemonLinks.values()) {
            if (targets.has(`${link.machineId}:${link.connection.route}`)) {
                continue;
            }
            if (link.connection.route === 'lan' && !state.lanNetworkAvailable) {
                continue;
            }
            add(link.machineId, link.connection.route, link.connection.baseUrl);
        }

        this.connections.wantOnly([...targets.values()]);
        this.reconcileAgentWireStreams();
    }

    /**
     * What a route's connection pushes at us: the daemon's two hints, and everything else straight
     * to `handleUpdate`, which is the same handler the server socket feeds.
     *
     * A session with a live per-session AgentWire SSE stream ignores the legacy socket's copy of
     * its frames. The legacy socket stays open for writing and for every other session, so this
     * is only duplicate suppression on the read path; when the AgentWire stream loses liveness its
     * session leaves `agentWireLive` and the legacy socket delivers again on the very next frame.
     */
    private onDaemonUpdate(route: DaemonRoute, payload: unknown): void {
        if (this.agentWireOwnsDaemonPayload(payload)) {
            return;
        }
        this.handleDaemonPayload(route, payload);
    }

    /** Apply one daemon payload from whichever live read transport carried it. */
    private handleDaemonPayload(route: DaemonRoute, payload: unknown): void {
        const body = (payload as {
            body?: { t?: string; id?: string; entry?: LanSessionLogEntry; anchor?: string; head?: string };
        } | null)?.body;
        // The machine's lifecycle log is its own transaction, replayed by the daemon and the
        // channels that replicate it. The App reads state (the session list and the machine's
        // roster) and does not replay the log — but a log that moved means the state projected
        // from it changed, so the roster is read again rather than the entry applied.
        if (body?.t === 'lifecycle') {
            this.refreshRosterSoon();
            return;
        }
        // The daemon's hint that a session's local log grew. It is not a server update, so it never
        // reaches handleUpdate: it only means "read now" instead of waiting for the next poll tick.
        // It stays even though entries are pushed as well — it is what recovers a frame the socket
        // missed while it was down.
        if (body?.t === 'log-grew' && body.id) {
            // The session's own channel names it by whatever address it holds (its uid, for a
            // local-first lineage); the row this App reads may be keyed by the server id. Resolve
            // once, so the hint, the head it carries and the read it schedules are all about the
            // row the screen actually reads.
            const id = this.rowIdForServerId(body.id);
            if (this.preferredChannel(id) !== route) {
                return;
            }
            // The hint carries where the log now ends, so a reader that is already there has
            // nothing to do. Without this the App read the log every time anything was appended —
            // a round trip, a decrypt and a store write to learn that the entry had already arrived
            // over this very socket, which is a radio waking up every couple of seconds on a phone.
            this.lastHintHeads.set(id, body.head ?? '(none)');
            if (this.isAtLogHead(id, body.head)) {
                return;
            }
            this.scheduleLogGrewRead(id);
            return;
        }
        // An entry the session wrote to its log, pushed as it was appended. Applying it here is what
        // makes the LAN channel deliver a message rather than announce one: no round trip, and dedup
        // on `localId` means the overlapping read cannot double it. Only for sessions that resolve
        // to this route — a session pinned to the server reads the same bytes from there, and
        // applying both would be the one path the dedup is not set up to cover.
        if (body?.t === 'log-entry' && body.id && body.entry) {
            const id = this.rowIdForServerId(body.id);
            if (this.preferredChannel(id) === route) {
                // An agent streaming output appends entries in bursts; applying and rendering each
                // one separately re-rendered the whole visible list per entry, which is the
                // "message page takes seconds to update" shape. Entries are batched into one
                // store update instead.
                this.queuePushedEntry(id, body.entry, body.anchor);
            }
            return;
        }
        void this.handleUpdate(payload);
    }

    /**
     * Whether a legacy daemon frame should be ignored because the same session is being delivered
     * by its live AgentWire stream. Unknown or session-less frames (lifecycle, memory.changed) are
     * never suppressed: they are machine-wide and still belong to the legacy socket.
     */
    private agentWireOwnsDaemonPayload(payload: unknown): boolean {
        if (this.agentWireLive.size === 0) {
            return false;
        }
        const sessionId = daemonPayloadSessionId(payload);
        if (!sessionId) {
            return false;
        }
        const rowId = this.rowIdForServerId(sessionId);
        if (this.agentWireLive.has(rowId)) {
            return true;
        }
        for (const liveId of this.agentWireLive.keys()) {
            const session = getSession(liveId);
            if (!session) {
                continue;
            }
            if (session.id === sessionId
                || session.serverSessionId === sessionId
                || session.sessionUid === sessionId
                || session.daemonTag === sessionId
                || session.metadata?.sessionUid === sessionId) {
                return true;
            }
        }
        return false;
    }

    private onAgentWireUpdate(target: AgentWireTarget, payload: unknown): void {
        this.handleDaemonPayload(target.route, payload);
    }

    private onAgentWireEphemeral(_target: AgentWireTarget, payload: unknown): void {
        // Match the legacy socket's own rule: while the server socket is delivering activity, a
        // second copy would only rebuild the session list twice.
        if (storage.getState().socketStatus === 'connected') {
            return;
        }
        this.handleEphemeralUpdate(payload);
    }

    private onAgentWireReady(target: AgentWireTarget, ready: AgentWireReady, reconnected: boolean): void {
        log.log(
            `[agentwire] ready session=${target.sessionId} route=${target.route} `
            + `resumed=${ready.resumed}${ready.reason ? ` reason=${ready.reason}` : ''}`
            + `${reconnected ? ' (reconnected)' : ''}`,
        );
        // The stream only carries live/snapshot session state; the message log itself is still
        // read over the selected channel. If a reconnect could not replay its gap (cursor expired
        // or a fresh snapshot), one read recovers the messages that were missed.
        if (reconnected && (!ready.resumed || ready.reason === 'cursor_expired')) {
            log.log(`[agentwire] resyncing session=${target.sessionId} after a non-resumed reconnect`);
            this.readScheduler.wake(target.sessionId, 'agentwire resync');
        }
    }

    private onAgentWireLiveChange(sessionId: string, live: boolean, target: AgentWireTarget): void {
        if (live) {
            this.agentWireLive.set(sessionId, target.route);
            log.log(`[agentwire] live session=${sessionId} route=${target.route}; legacy socket frames ignored for this session`);
            return;
        }
        const wasLive = this.agentWireLive.delete(sessionId);
        if (wasLive) {
            log.log(`[agentwire] fallback session=${sessionId}; the legacy socket is delivering again`);
        }
    }

    private onAgentWireUnsupported(target: AgentWireTarget, reason: string): void {
        // An older daemon or relay is not an error the person needs to see: the legacy socket is
        // still open and carries the same frames. The manager cools this target down instead of
        // retrying every tick.
        log.log(`[agentwire] session=${target.sessionId} not available on ${target.route} (${reason}); staying on the legacy socket`);
    }

    /**
     * Sessions to follow over AgentWire: the conversation on screen plus any parent session
     * pinned by a related view present on screen (the sub-agent transcript).
     *
     * AgentWire is a per-session stream on the Happy Agent side. Other hidden sessions keep the
     * machine-wide legacy socket and their ordinary reads.
     */
    private agentWireTargets(): AgentWireTarget[] {
        const sessionIds = new Set<string>();
        if (this.currentVisibleSessionId) {
            sessionIds.add(this.currentVisibleSessionId);
        }
        for (const retained of this.agentWireRetainedSessions) {
            sessionIds.add(retained);
        }
        const targets: AgentWireTarget[] = [];
        for (const sessionId of sessionIds) {
            const target = this.agentWireTargetFor(sessionId);
            if (target) {
                targets.push(target);
            }
        }
        return targets;
    }

    /**
     * The daemon addresses the Happy Harness Agent API can be used at for a session, best first.
     *
     * One source for the live stream target, the controller target and the send walk. The
     * channel layer's own endpoint candidates decide where, so the Agent API follows the same
     * address health and priority order the reads do; it never asks the server, which serves no
     * `/v0`, and it is not gated on the single channel the session-reach resolver picked for
     * legacy reads (see `orderedAgentApiEndpoints`).
     *
     * Null says this session has no Agent API target at all: not a Happy Harness session, no
     * machine id or key, an agent that never declared its LAN socket, or no daemon channel with
     * an address to offer right now.
     */
    private agentApiEndpointsFor(sessionId: string): {
        sessionId: string;
        agentId: string;
        machineId: string;
        machineKey: Uint8Array;
        endpoints: AgentApiEndpoint[];
    } | null {
        const session = getSession(sessionId);
        if (!session || !this.isHappyAgentSession(session)) {
            return null;
        }
        // A session that never declared the LAN socket is running a build that cannot serve the
        // daemon's own channels at all; giving it an Agent API target would only produce failures.
        if (!session.agentState?.lanSocket) {
            return null;
        }
        const machineId = session.metadata?.machineId;
        if (!machineId) {
            return null;
        }
        const machineKey = this.getMachineKey(machineId);
        if (!machineKey) {
            return null;
        }
        // A manual channel pin is the person's explicit choice and is honoured here, not
        // overruled: pinning a daemon channel limits the Agent API to that channel's addresses,
        // and pinning the server leaves none (the server serves no `/v0`).
        const endpoints = orderedAgentApiEndpoints({
            drivers: this.channelDrivers(),
            machineId,
            now: Date.now(),
            pinnedChannel: storage.getState().channelOverride[sessionId] ?? null,
        });
        if (endpoints.length === 0) {
            return null;
        }
        return {
            sessionId,
            agentId: agentApiAgentIdForSession(session),
            machineId,
            machineKey,
            endpoints,
        };
    }

    /**
     * A send's address verdict recorded into the address health.
     *
     * A silent address is demoted like any other attempt that got nothing; an address that took
     * the message is proven. HTTP answers report nothing: the address answered, so it is not a
     * health fact (the same rule the legacy channel carry follows).
     */
    private recordAgentApiEndpointResult(machineId: string): (route: DaemonRoute, baseUrl: string, ok: boolean) => void {
        return (route, baseUrl, ok) => {
            const state = storage.getState();
            if (ok) {
                state.candidateSucceeded(machineId, route, baseUrl);
            } else {
                state.candidateFailed(machineId, route, baseUrl);
            }
        };
    }

    private agentWireTargetFor(sessionId: string): AgentWireTarget | null {
        const resolved = this.agentApiEndpointsFor(sessionId);
        if (!resolved) {
            return null;
        }
        const primary = resolved.endpoints[0]!;
        return {
            sessionId,
            machineId: resolved.machineId,
            route: primary.route,
            baseUrl: primary.baseUrl,
            machineKey: resolved.machineKey,
        };
    }

    private isHappyAgentSession(session: Session): boolean {
        if (session.metadata?.flavor === 'happy-agent') {
            return true;
        }
        const names = this.sessionAliases(session);
        const state = storage.getState();
        for (const [key, entry] of Object.entries(state.daemonSessionList)) {
            if (entry.agent !== 'happy-agent') {
                continue;
            }
            if (names.has(key)
                || (entry.happySessionId !== undefined && names.has(entry.happySessionId))
                || (entry.sessionUid !== undefined && names.has(entry.sessionUid))
                || (entry.tag !== undefined && names.has(entry.tag))) {
                return true;
            }
        }
        const machineId = session.metadata?.machineId;
        const directory = machineId ? state.relayDirectory[machineId]?.sessions : undefined;
        if (directory) {
            for (const summary of directory) {
                if (summary.agent !== 'happy-agent') {
                    continue;
                }
                if ((summary.happySessionId !== undefined && names.has(summary.happySessionId))
                    || (summary.serverSessionId !== undefined && names.has(summary.serverSessionId))
                    || (summary.sessionUid !== undefined && names.has(summary.sessionUid))
                    || (summary.tag !== undefined && names.has(summary.tag))) {
                    return true;
                }
            }
        }
        return false;
    }

    private sessionAliases(session: Session): Set<string> {
        const names = new Set<string>([session.id]);
        if (session.serverSessionId) {
            names.add(session.serverSessionId);
        }
        if (session.sessionUid) {
            names.add(session.sessionUid);
        }
        if (session.daemonTag) {
            names.add(session.daemonTag);
        }
        if (session.metadata?.sessionUid) {
            names.add(session.metadata.sessionUid);
        }
        return names;
    }

    private reconcileAgentWireStreams(): void {
        if (activeSyncInstance !== this) {
            this.agentWire.closeAll('superseded sync instance');
            this.agentApi.closeAll('superseded sync instance');
            return;
        }
        this.agentWire.wantOnly(this.agentWireTargets());
        this.agentApi.wantOnly(this.agentApiTargets());
    }

    /**
     * The daemon's name for a session's Agent API. A row can keep an older id after a server
     * delete/recreate while the daemon's roster has moved to the new server id, tag and lineage uid;
     * those are the names its `/v0/agents/:id` routes resolve, not the stale App row key.
     */
    private agentApiTargetFor(sessionId: string): AgentApiTarget | null {
        const resolved = this.agentApiEndpointsFor(sessionId);
        if (!resolved) return null;
        return agentApiTargetsFromEndpoints({
            sessionId: resolved.sessionId,
            agentId: resolved.agentId,
            machineId: resolved.machineId,
            machineKey: resolved.machineKey,
            endpoints: resolved.endpoints,
            onResult: this.recordAgentApiEndpointResult(resolved.machineId),
        })?.target ?? null;
    }

    /**
     * Why a Happy Harness send has no Agent API target. Agent API exists only on the daemon
     * LAN/relay routes, so a session resolved to the server or missing a key/address must say
     * which condition failed instead of only reporting "No connection to the session".
     */
    private describeAgentApiNoTarget(sessionId: string): string {
        const { channel, reason } = this.describeChannel(sessionId);
        const session = getSession(sessionId);
        const machineId = session?.metadata?.machineId;
        const machineKey = machineId ? this.getMachineKey(machineId) : null;
        const pinned = storage.getState().channelOverride[sessionId];
        const endpoints = machineId
            ? orderedAgentApiEndpoints({
                drivers: this.channelDrivers(),
                machineId,
                now: Date.now(),
                pinnedChannel: pinned ?? null,
            })
            : [];
        return describeAgentApiNoTarget({
            channel,
            reason,
            ...(machineId ? { machineId } : {}),
            hasKey: machineKey !== null,
            lanSocket: session?.agentState?.lanSocket === true,
            endpointCount: endpoints.length,
            pinned: pinned ?? null,
        });
    }

    private agentApiTargets(): AgentApiTarget[] {
        const sessionIds = new Set<string>();
        if (this.currentVisibleSessionId) {
            sessionIds.add(this.currentVisibleSessionId);
        }
        for (const retained of this.agentWireRetainedSessions) {
            sessionIds.add(retained);
        }
        const targets: AgentApiTarget[] = [];
        for (const sessionId of sessionIds) {
            const target = this.agentApiTargetFor(sessionId);
            if (target) targets.push(target);
        }
        return targets;
    }

    /**
     * The Agent API controller for a visible happy-agent session, when its daemon answered `/v0`.
     * Phase 2's renderer reads its store; legacy sessions never have one.
     */
    getAgentApiSession(sessionId: string): AgentApiSessionController | undefined {
        return this.agentApi.get(sessionId);
    }

    /** Retry one failed Happy Harness local send from the bubble's retry affordance. */
    retryHappyHarnessSend = async (sessionId: string, messageId: string): Promise<boolean> => {
        try {
            const target = this.agentApiTargetFor(sessionId);
            await this.agentApi.retrySend(
                sessionId,
                messageId,
                target,
                target ? undefined : this.describeAgentApiNoTarget(sessionId),
                target?.sendEndpoints,
            );
            return true;
        } catch (error) {
            log.log(`📤 Happy Harness Agent API retry failed for ${sessionId.slice(-8)}: ${error instanceof Error ? error.message : String(error)}`);
            const state = this.getAgentApiSessionState(sessionId);
            return !!state?.pending.some((message) => message.id === messageId);
        }
    };

    /** Active or last-rendered Agent API state, so a returning session does not flash legacy UI. */
    getAgentApiSessionState(sessionId: string): AgentApiSessionState | undefined {
        return this.agentApi.getState(sessionId);
    }

    /** Whether this session currently has a daemon/relay target for the Agent API. */
    hasAgentApiTarget(sessionId: string): boolean {
        return this.agentWireTargetFor(sessionId) !== null;
    }

    /** Create a short-lived controller for one Happy Harness child agent transcript view. */
    createAgentApiSubagentController(
        sessionId: string,
        subagentId: string,
    ): AgentApiSessionController | null {
        const target = this.agentWireTargetFor(sessionId);
        if (!target) return null;
        return new AgentApiSessionController({
            sessionId: target.sessionId,
            agentId: agentApiAgentIdForSession(getSession(target.sessionId) ?? { id: target.sessionId }),
            subagentId,
            baseUrl: target.baseUrl,
            route: target.route,
            machineKey: target.machineKey,
            fetchImpl: agentWireStreamingFetch(),
            getToken: getLanCredential,
            invalidateToken: invalidateLanCredential,
            clientVersion: lanClientVersion(),
        });
    }

    /** Hook into Agent API controller/store changes for the Happy Harness transcript. */
    subscribeAgentApiSessions = (listener: () => void): (() => void) => {
        return this.agentApi.subscribe(listener);
    };

    getAgentApiSessionVersion = (): number => this.agentApi.getVersion();

    /**
     * Mark everything the session has taken in as delivered.
     *
     * The explicit verdict is one frame on a socket that may have been replaced since, so a lost
     * frame used to look like a lost message: the entry failed after its timeout while the session
     * had it all along, and the user was told to send it again. The session writes its own record of
     * what it received — `dir: 'in'` with the same `localId` — and that comes back on every read and
     * every push, so it is the proof.
     */
    private settleReceivedMessages(localIds: string[]): void {
        if (localIds.length === 0) {
            return;
        }
        const outbox = storage.getState().outbox;
        for (const localId of localIds) {
            const entry = outbox[localId];
            if (entry && entry.status === 'sending') {
                storage.getState().markOutboxMessageDelivered(localId);
                const timer = this.lanSendTimeouts.get(localId);
                if (timer) {
                    clearTimeout(timer);
                    this.lanSendTimeouts.delete(localId);
                }
            }
        }
    }

    /**
     * Where the App's reading of a session's log has got to, counting what has been pushed as well
     * as what has been read: an entry delivered over the socket is one the App holds, whether or not
     * a read was what brought it.
     */
    private pushedPositions = new Map<string, string>();

    /** Entries pushed but not yet applied, per session, and the timer that will apply them. */
    private pushedEntryBatches = new Map<string, { entries: LanSessionLogEntry[]; anchors: (string | undefined)[] }>();
    private pushedEntryTimers = new Map<string, ReturnType<typeof setTimeout>>();
    /** Long enough to merge a streaming burst, short enough to read as live. */
    private static readonly PUSH_BATCH_MS = 100;

    private queuePushedEntry(sessionId: string, entry: LanSessionLogEntry, anchor: string | undefined): void {
        let batch = this.pushedEntryBatches.get(sessionId);
        if (!batch) {
            batch = { entries: [], anchors: [] };
            this.pushedEntryBatches.set(sessionId, batch);
        }
        batch.entries.push(entry);
        batch.anchors.push(anchor);
        if (this.pushedEntryTimers.has(sessionId)) {
            return;
        }
        const timer = setTimeout(() => {
            this.pushedEntryTimers.delete(sessionId);
            const pending = this.pushedEntryBatches.get(sessionId);
            this.pushedEntryBatches.delete(sessionId);
            if (pending && pending.entries.length > 0) {
                void this.applyPushedEntries(sessionId, pending.entries, pending.anchors);
            }
        }, Sync.PUSH_BATCH_MS);
        (timer as unknown as { unref?: () => void }).unref?.();
        this.pushedEntryTimers.set(sessionId, timer);
    }

    /** One store update for a burst of pushed entries — see `queuePushedEntry`. */
    private async applyPushedEntries(sessionId: string, entries: LanSessionLogEntry[], anchors: (string | undefined)[]): Promise<void> {
        const sessionKey = this.lanSessionKeys.get(sessionId);
        if (!sessionKey) {
            // Same rule as a single pushed entry: without the key the position must not move.
            return;
        }
        try {
            const decrypted = await decryptLanEntries(this.encryption, sessionKey, entries);
            const messages = toNormalizedMessages(decrypted);
            if (messages.length > 0) {
                const fresh = this.ingestChannelRead(sessionId, { messages });
                log.log(`📡 LAN entries applied for ${sessionId}: ${fresh} new of ${messages.length} (batched)`);
            }
            const received: string[] = [];
            for (const entry of entries) {
                if (entry.dir === 'in' && entry.localId) {
                    received.push(entry.localId);
                }
            }
            this.settleReceivedMessages(received);
            let newest: string | undefined;
            for (const anchor of anchors) {
                if (anchor && (!newest || this.compareAnchors(anchor, newest) > 0)) {
                    newest = anchor;
                }
            }
            this.notePushedPosition(sessionId, newest);
        } catch (error) {
            log.log(`📡 LAN entries for ${sessionId} could not be applied: ${String(error)}`);
        }
    }

    /** The last head a hint reported, per session: what the positions above are compared against. */
    private lastHintHeads = new Map<string, string>();
    /** A pending read for a `log-grew` that may yet be answered by the socket itself. */
    private logGrewReadTimers = new Map<string, ReturnType<typeof setTimeout>>();
    /** When this session was last read because of a `log-grew`. */
    private lastLogGrewReadAt = new Map<string, number>();

    /**
     * How long a `log-grew` hint waits for the entry it is about to push.
     *
     * The hint and the entries travel the same socket, and the hint regularly arrives first. Reading
     * on the hint alone meant an active session was read — a hundred messages decrypted and applied
     * — every couple of seconds for messages that had already been pushed, which held the JS thread
     * and the cache queue and made the session the person was looking at the slowest one. Half a
     * second is longer than the gap between the two frames and far shorter than a person notices.
     */
    private static readonly LOG_GROW_GRACE_MS = 500;
    /**
     * The floor between two hint-driven reads of the same session.
     *
     * A hint that keeps finding the reader behind despite the socket delivering entries is a
     * genuine gap (a frame the socket missed), and one read closes it. Repeating the read every
     * time the daemon appends is not a gap — it is a reader chasing a writer, and the live socket
     * is what is carrying that traffic.
     */
    private static readonly LOG_GROW_READ_MIN_INTERVAL_MS = 5_000;

    private scheduleLogGrewRead(sessionId: string): void {
        if (this.logGrewReadTimers.has(sessionId)) {
            return;
        }
        const timer = setTimeout(() => {
            this.logGrewReadTimers.delete(sessionId);
            // By now the entry the hint was about has almost certainly been pushed and applied.
            const head = this.lastHintHeads.get(sessionId);
            if (head && head !== '(none)' && this.isAtLogHead(sessionId, head)) {
                return;
            }
            const last = this.lastLogGrewReadAt.get(sessionId) ?? 0;
            if (Date.now() - last < Sync.LOG_GROW_READ_MIN_INTERVAL_MS) {
                return;
            }
            this.lastLogGrewReadAt.set(sessionId, Date.now());
            this.messagesSync.get(sessionId)?.invalidate();
        }, Sync.LOG_GROW_GRACE_MS);
        (timer as unknown as { unref?: () => void }).unref?.();
        this.logGrewReadTimers.set(sessionId, timer);
    }

    private notePushedPosition(sessionId: string, anchor: string | undefined): void {
        if (!anchor || this.compareAnchors(anchor, this.pushedPositions.get(sessionId)) <= 0) {
            return;
        }
        this.pushedPositions.set(sessionId, anchor);
        // Follow forward from here rather than from wherever the last read stopped: the entries
        // between are already applied, and re-fetching them only to dedup them away is the round
        // trip this exists to avoid.
        const link = this.daemonLinks.get(sessionId);
        if (link && this.compareAnchors(anchor, link.cursor) > 0) {
            this.daemonLinks.set(sessionId, { ...link, cursor: anchor });
        }
    }

    /** `"<segment>:<byte>"`, compared as positions: the segment first, then the byte within it. */
    private compareAnchors(a: string, b: string | undefined): number {
        if (b === undefined) {
            return 1;
        }
        const parse = (value: string) => value.split(':').map((part) => Number.parseInt(part, 10));
        const [aSegment, aByte] = parse(a);
        const [bSegment, bByte] = parse(b);
        if (!Number.isFinite(aSegment) || !Number.isFinite(bSegment)) {
            return 0;
        }
        return aSegment === bSegment ? aByte - bByte : aSegment - bSegment;
    }

    /**
     * Whether this App already holds everything up to `head`.
     *
     * Only true with a window in place: without one there is nothing for a push to be a continuation
     * of, and the read that establishes it has to happen before "up to date" can mean anything.
     */
    private isAtLogHead(sessionId: string, head: string | undefined): boolean {
        if (!head || !this.daemonLinks.has(sessionId)) {
            return false;
        }
        const position = this.pushedPositions.get(sessionId) ?? this.daemonLinks.get(sessionId)?.cursor;
        const comparison = position ? this.compareAnchors(head, position) : 1;
        if (comparison <= 0) {
            log.log(`📡 log-grew for ${sessionId} is already covered; no read`);
            return true;
        }
        return false;
    }

    /** The session's verdict on a message sent over its connection. */
    private async onLanDelivered(result: { sessionId: string; localId: string; delivered: boolean }): Promise<void> {
        // The daemon may echo the alias it was addressed by (uid / current server id) while the
        // App's outbox and stores are keyed by the row id.
        const sessionId = this.rowIdForServerId(result.sessionId);
        const timer = this.lanSendTimeouts.get(result.localId);
        if (timer) {
            clearTimeout(timer);
            this.lanSendTimeouts.delete(result.localId);
        }
        // A write is not a delivery, and the App cannot see whether the session could read the
        // message — so this verdict is the only thing separating a dropped message from one that
        // looks sent forever.
        //
        // True is the session saying it decrypted the message and routed it, which is delivery.
        // This used to stop at `acked` and wait for the session's log entry to repeat the same
        // fact; when that read lagged or failed, a message the session had actually taken sat on
        // the orange clock with nothing left watching it.
        if (result.delivered) {
            // The session is up: the next time it dies, a wake must be allowed again, and this
            // message no longer needs its one retry.
            this.wakingUntil.delete(sessionId);
            this.deliveryWakeAttempts.delete(result.localId);
            storage.getState().markOutboxMessageDelivered(result.localId);
            this.pruneSettledOutbox(sessionId);
            this.afterOutboxSettlement();
            return;
        }
        // The process may simply not be registered yet. A wake was accepted moments ago; failing
        // the message here is how a healthy restart produced "could not read" on the second try.
        if (this.isWaking(sessionId)) {
            this.scheduleSendRetry(sessionId);
            return;
        }
        // "No process" is not a failed message. The daemon is up — it is who answered — and starting
        // the session is something it can do with no other session running. One retry: a process
        // that still is not there the second time is a refusal, and the message says so.
        const attempts = this.deliveryWakeAttempts.get(result.localId) ?? 0;
        if (attempts < 1) {
            this.deliveryWakeAttempts.set(result.localId, attempts + 1);
            const wake = await this.wakeSession(sessionId);
            if (wake !== 'failed') {
                this.getSendSync(sessionId).invalidate();
                return;
            }
        }
        storage.getState().failOutboxEntries(
            [result.localId],
            'The session could not read this message.',
        );
        this.deliveryWakeAttempts.delete(result.localId);
        this.pruneSettledOutbox(sessionId);
        this.afterOutboxSettlement();
    }

    /**
     * Whether the machine that owns this session has said its process is not running.
     *
     * Only an explicit "not alive" counts. No report is not a down session — it is a machine this
     * device has not heard a roster from, and waking on that would restart sessions that are fine.
     */
    private sessionReportedDown(sessionId: string): boolean {
        const state = storage.getState();
        const session = getSession(sessionId);
        const names = session ? this.sessionAliases(session) : new Set([sessionId]);
        const listed = state.daemonSessionList[sessionId]
            ?? Object.entries(state.daemonSessionList).find(([key]) => names.has(key))?.[1];
        if (listed) {
            // A roster row this App holds may come from a machine that merely catalogues the
            // session — every daemon folds the server's list in, and its copy says `origin:
            // 'server'` and not alive, because nothing is running there. That row exists for the
            // rounds the owner did not answer, and treating it as the owner's verdict is what
            // restarted live sessions whenever a message was sent into one of those gaps.
            return listed.origin !== 'server' && listed.isAlive === false;
        }
        const machineId = session?.metadata?.machineId;
        const published = machineId
            ? state.relayDirectory[machineId]?.sessions.find((entry) =>
                (entry.happySessionId !== undefined && names.has(entry.happySessionId))
                || (entry.sessionUid !== undefined && names.has(entry.sessionUid))
                || (entry.tag !== undefined && names.has(entry.tag)))
            : undefined;
        return published?.isAlive === false;
    }

    /**
     * Ask the owning machine to start this session's process.
     *
     * The daemon answers this with no session running at all: it is the process that LaunchDaemon
     * brings back, and the sessions are what it starts. A second ask inside the window is not a
     * second start — the first one is still the answer.
     */
    private async wakeSession(sessionId: string): Promise<'woken' | 'recent' | 'failed'> {
        const last = this.lastSessionWakeAt.get(sessionId) ?? 0;
        if (Date.now() - last < Sync.SESSION_WAKE_WINDOW_MS) {
            return 'recent';
        }
        const machineId = getSession(sessionId)?.metadata?.machineId;
        if (!machineId) {
            return 'failed';
        }
        this.lastSessionWakeAt.set(sessionId, Date.now());
        // Wait for the machine to take responsibility, not for the new process to finish booting:
        // the full spawn takes seconds, and a caller that waits for it is the caller that times
        // out and reports a restart that did happen as failed.
        const verdict = await this.restartSession(sessionId, machineId, { expectAccepted: true });
        if (verdict?.success) {
            // The first look after a wake should be soon, not at the tail of a backoff that was
            // already running when the session was found dead.
            this.clearSendRetry(sessionId);
            this.wakingUntil.set(sessionId, Date.now() + Sync.WAKE_SETTLE_MS);
            log.log(`🔄 wake ${sessionId}: the machine is starting its process`);
            return 'woken';
        }
        log.log(`🔄 wake ${sessionId}: ${verdict?.error ?? 'no channel could start it'}`);
        return 'failed';
    }

    /** Whether a wake the machine accepted is still within the window where its process may boot. */
    private isWaking(sessionId: string): boolean {
        const until = this.wakingUntil.get(sessionId) ?? 0;
        if (until <= Date.now()) {
            this.wakingUntil.delete(sessionId);
            return false;
        }
        return true;
    }

    /** A connection came up: the sessions on that machine no longer need their polling fallback. */
    /**
     * Whether a machine's connection change is one the session on screen is served by.
     *
     * Every socket flap used to re-read the visible session — and with several machines' relay
     * sockets cycling every few seconds, that was a re-read per flap, each one paying a full
     * channel round (LAN probe timeouts, relay, then the server) while holding the session's read
     * lock. A flap on a machine that does not own the visible session changes nothing for it.
     */
    private markVisibleStaleForMachine(machineId: string): void {
        const visible = this.readScheduler.visibleSessionId;
        if (!visible) {
            return;
        }
        if (getSession(visible)?.metadata?.machineId === machineId) {
            this.readScheduler.markStale();
        }
    }

    private onDaemonConnectionReady(target: DaemonTarget): void {
        // A socket that came up is proof about the address, and the same fact the read path
        // records: it keeps a working address at the front of the candidate list and clears a run
        // of failures the socket may have accumulated while the machine was restarting.
        storage.getState().candidateSucceeded(target.machineId, target.route, target.baseUrl);
        // A connection that is up is one worth asking again whether it can answer: a daemon that
        // has been updated since the last attempt will say so, and one that has not is written off
        // again after a single missed heartbeat.
        this.unverifiedMachines.delete(target.machineId);
        // A connection that came up may have missed pushes while it was down. The session on
        // screen is read once to close the gap; hidden sessions read when opened.
        this.markVisibleStaleForMachine(target.machineId);
        // Anything still waiting for a verdict may have been written into the socket this replaced.
        // The queue still holds it, so a connection coming up is the moment to try it again — this
        // is what turns "the message you sent while the channel was flapping" into a delay rather
        // than a loss, without the user having to send a second one to notice.
        const waiting = new Set<string>();
        for (const entry of Object.values(storage.getState().outbox)) {
            if (entry.status === 'sending') {
                waiting.add(entry.sessionId);
            }
        }
        for (const sessionId of waiting) {
            this.resendOutbox(sessionId);
        }
    }

    /**
     * The daemon behind a live connection never answered a heartbeat: it is connected, but nothing
     * proves it is still there, so the polling fallback stays on for its sessions.
     */
    private onDaemonHeartbeatUnsupported(target: DaemonTarget): void {
        this.unverifiedMachines.add(target.machineId);
        // The daemon cannot push; the visible session's scheduler poll is the fallback. Hidden
        // sessions on this machine read when opened — a timer each was a fetch storm.
        this.markVisibleStaleForMachine(target.machineId);
    }

    /** A connection went away: whatever it was carrying has just lost its push. */
    private onDaemonConnectionDropped(target: DaemonTarget): void {
        // Sessions that were being served at this address are told to read again, because the push
        // they were relying on is gone. The *token* is deliberately not touched: a socket dying
        // says nothing about a token the daemon still has on its books — the two are authenticated
        // separately, and the daemon refuses a token only when it no longer knows the nonce behind
        // it, which is a restart and not a dropped socket. Voiding on a drop made one socket's
        // death cost a handshake from every reader sharing the address, against a rate limit that
        // exists precisely to bound that. A token that really has gone stale is handled where it is
        // discovered: the read that gets a 401 replaces it and retries.
        // Named by the daemon, not by the address: a machine that dropped is the machine whose
        // sessions lost their push. The session on screen is re-read now; the others when they are
        // opened — invalidating every session on the machine was one transport's death becoming a
        // read of every conversation on it.
        this.markVisibleStaleForMachine(target.machineId);
        const known = this.lanMachineConnections.get(target.machineId);
        if (known && known.route === target.route) {
            this.lanMachineConnections.delete(target.machineId);
        }
    }

    /**
     * Applies one log entry the daemon pushed over the live socket.
     *
     * The frame carries the same entry a history read returns, so it goes through the same two
     * steps that read does — open it with the session key, normalize it — and then into
     * `ingestChannelRead`, which is where `localId` dedup lives. That overlap is the point: an
     * entry pushed while a read is in flight must not land twice.
     *
     * A key we do not hold yet is not an error: it arrives with the first read, and until then the
     * read is the only path that could have applied the entry anyway. A frame that will not open is
     * likewise a delay rather than a loss — the entry is still in the session's log, so the next
     * read delivers it.
     */
    private async applyPushedDaemonEntry(sessionId: string, entry: LanSessionLogEntry, anchor?: string): Promise<void> {
        if (entry.dir === 'in' && entry.localId) {
            this.settleReceivedMessages([entry.localId]);
        }
        const sessionKey = this.lanSessionKeys.get(sessionId);
        if (!sessionKey) {
            // The key arrives with the first read, and until then this entry cannot be opened — so
            // the position must not move either. Recording it here would say "I hold this entry"
            // about one that was dropped, and the hint that follows would then find the reader
            // already up to date and never fetch it: a message missing for good, which is what a
            // turn that stops at a tool call looks like from the outside.
            return;
        }
        try {
            const decrypted = await decryptLanEntries(this.encryption, sessionKey, [entry]);
            const messages = toNormalizedMessages(decrypted);
            if (messages.length > 0) {
                const fresh = this.ingestChannelRead(sessionId, { messages });
                log.log(`📡 LAN entry applied for ${sessionId}: ${fresh} new of ${messages.length} (over the socket)`);
            }
            // Consumed, whether or not it produced a message the reducer keeps: an entry that
            // normalises to nothing (an event, say) is still one the reader no longer needs.
            this.notePushedPosition(sessionId, anchor);
        } catch (error) {
            log.log(`📡 LAN entry for ${sessionId} could not be applied: ${String(error)}`);
        }
    }

    /**
     * Waits for the session to say whether it could read a message sent over the LAN.
     *
     * Bounded on purpose: a verdict that never comes — an older session that cannot read the
     * frame at all, or a socket that dies mid-flight — would otherwise leave the entry "sending"
     * indefinitely, which is a spinner the user cannot clear.
     */
    private awaitLanDelivery(localId: string): void {
        if (this.lanSendTimeouts.has(localId)) {
            return;
        }
        this.checkLanDelivery(localId, Sync.LAN_DELIVERY_TIMEOUT_MS, true);
    }

    /**
     * The daemon socket this session's messages may be written on — its own machine's, or none.
     *
     * A route holds one socket, and that socket belongs to one machine. Writing a session's message
     * to another machine's daemon is a message handed to a session that does not exist there: the
     * daemon looks the id up, finds nothing, answers `delivered: false`, and the message is gone
     * from every point of view except the outbox. That is exactly what the App did whenever its
     * relay socket was pointed at a different machine than the session's — with several machines
     * publishing routes, that was most of the time, and it read as "the first message is always
     * lost, the second one arrives".
     *
     * So the route's socket is used only when it is the session's own machine's, and otherwise this
     * says nothing is available: the caller falls back to the server, or leaves the message queued,
     * which are both outcomes where the message still exists.
     *
     * `trusted` rather than `current`, for the other half of the same problem: a socket that has
     * missed a heartbeat is one whose peer may be gone, and a write into it is accepted locally and
     * goes nowhere.
     */
    private daemonSendTarget(sessionId: string): { handle: LanSocketHandle; baseUrl: string; machineId: string } | null {
        // One channel, the one this device selected for the session. Sending and reading must
        // agree: a send that quietly walked to another route would put the message somewhere the
        // session on screen is not being read from. When this channel has no writable socket, that
        // is a fact for the channel layer to act on — the message stays queued until the selection
        // changes — not a reason for this method to answer with a different route.
        const channel = this.preferredChannel(sessionId);
        if (channel === 'server') {
            return null;
        }
        const machineId = getSession(sessionId)?.metadata?.machineId;
        if (!machineId) {
            return null;
        }
        return this.connections.trusted(machineId, channel);
    }

    /**
     * Look again at a send the selected channel could not take.
     *
     * Short at first, then backing off: what makes it possible again is usually a socket coming
     * back or an address being demoted, and both take seconds. The send path itself never changes
     * the channel — this only asks the same question again, so a new resolution is what answers.
     */
    private scheduleSendRetry(sessionId: string): void {
        if (this.sendRetryTimers.has(sessionId)) {
            return;
        }
        const attempt = (this.sendRetryAttempts.get(sessionId) ?? 0) + 1;
        this.sendRetryAttempts.set(sessionId, attempt);
        const delay = Math.min(15_000, 1_000 * 2 ** Math.min(attempt - 1, 4));
        const timer = setTimeout(() => {
            this.sendRetryTimers.delete(sessionId);
            this.getSendSync(sessionId).invalidate();
        }, delay);
        (timer as unknown as { unref?: () => void }).unref?.();
        this.sendRetryTimers.set(sessionId, timer);
    }

    /** The channel took the batch: the next time it is unavailable, start the backoff over. */
    private clearSendRetry(sessionId: string): void {
        const timer = this.sendRetryTimers.get(sessionId);
        if (timer) {
            clearTimeout(timer);
            this.sendRetryTimers.delete(sessionId);
        }
        this.sendRetryAttempts.delete(sessionId);
    }

    /**
     * Writes the session's unconfirmed messages again over the daemon channel, if one is usable.
     *
     * Kept apart from `flushOutbox` on purpose. A flush is a claim about the whole queue — it
     * records waits, falls back to the server, and can fail the entries — while this is the narrow
     * repair for one possibility: the earlier write was accepted by a socket whose peer was already
     * gone. Nothing here may start a wait cycle, or a message that never confirms would keep
     * extending its own deadline instead of failing at it. Doing nothing when no daemon connection
     * is usable is correct: the ordinary flush, on its next tick, is what reaches the other
     * channels.
     */
    private resendOutbox(sessionId: string): void {
        const pending = this.pendingOutbox.get(sessionId);
        if (!pending || pending.length === 0) {
            return;
        }
        const daemon = this.daemonSendTarget(sessionId);
        if (!daemon) {
            return;
        }
        const daemonSessionId = this.daemonSessionIdForRow(sessionId);
        for (const msg of pending) {
            daemon.handle.send({ sessionId: daemonSessionId, localId: msg.localId, content: msg.content });
        }
    }

    /**
     * Give the message a verdict, then proof, then let it fail.
     *
     * `settleReceivedMessages` settles an entry the moment the session's own log or a pushed entry
     * shows it was received — which is what the echo and the verdict also do. So this timer only has
     * to decide what to do when nothing has said anything: ask once more (a read brings back the
     * session's record even when the verdict frame was lost), and only then admit it did not arrive.
     * Failing on the verdict alone told the user to resend messages the session already had.
     */
    private checkLanDelivery(localId: string, waitMs: number, askAgain: boolean): void {
        const timer = setTimeout(() => {
            this.lanSendTimeouts.delete(localId);
            const entry = storage.getState().outbox[localId];
            if (!entry || entry.status !== 'sending') {
                return; // settled elsewhere: the verdict, the echo, or a read
            }
            if (askAgain) {
                // Send it again *and* look again. The look is what settles it when the message did
                // arrive and only the confirmation was lost; the send is what covers the other
                // case — a write into a socket whose peer was already gone, which reported success
                // and went nowhere. A repeat is free: the session dedups on `localId`.
                //
                // The resend deliberately bypasses the ordinary flush, so it cannot register a wait
                // cycle of its own: one message has one deadline, and this branch is its middle.
                this.resendOutbox(entry.sessionId);
                this.getMessagesSync(entry.sessionId).invalidate();
                this.checkLanDelivery(localId, Sync.LAN_DELIVERY_PROOF_MS, false);
                return;
            }
            storage.getState().failOutboxEntries(
                [localId],
                'No confirmation that the session received this message.',
            );
            log.log(`📡 LAN send ${localId} was never confirmed, and the session's log does not show it`);
        }, waitMs);
        (timer as unknown as { unref?: () => void }).unref?.();
        this.lanSendTimeouts.set(localId, timer);
    }

    /**
     * One tick of the LAN channel, run inside the same session lock and fetch slot the server path
     * takes — which polling used to bypass by calling the LAN read directly, so two ticks could
     * overlap and race each other into the store.
     *
     * A session on the LAN bypasses the server entirely — whether the preference put it there or a
     * pin did. The pin exists so the path can be exercised deliberately: without it the only other
     * way to reach the LAN is to break the server, so a broken channel stays invisible until the
     * day it is needed.
     */
    /**
     * Returns whether the daemon served this session — a page came back. False is the caller's
     * signal that the daemon has nothing for it, which is a different thing from "the conversation
     * is empty" and is answered by asking the server.
     */
    private fetchMessagesViaDaemon = async (sessionId: string): Promise<boolean> => {
        // Only while this session has nothing to show: the flag is what the view reads to tell
        // "nothing yet, still loading" from "this session has nothing", and setting it on every tick
        // made the indicator at the bottom of the list flicker on a two-second poll — a loader that
        // is on most of the time reads as one that never stops.
        if (getSessionMessages(sessionId)?.messages.length === 0) {
            storage.getState().setFetching(sessionId, true);
        }
        const read = await this.fetchSessionFromDaemon(sessionId);
        log.log(
            read
                ? `📡 fetchMessages: on LAN — read ${read.messages.length} message(s), ${read.decryptedCount}/${read.total} decrypted`
                : '📡 fetchMessages: on LAN — no page from the daemon this tick'
        );
        const session = getSession(sessionId);
        if (read && daemonReadNeedsServerFallback({
            flavor: session?.metadata?.flavor,
            page: read.messages,
            held: getSessionMessages(sessionId)?.messages ?? [],
            serverSeq: this.serverAxisSeq(sessionId, session?.seq ?? 0),
        })) {
            // A Happy Harness daemon tail can be only sub-agent sidechain entries. The main
            // transcript filters those out, so treat the page as absent for this read and let
            // fetchMessages fall through to the server's durable history in the same tick.
            this.stopDaemonPolling(sessionId);
            this.daemonReadOutcome.set(sessionId, 'absent');
            log.log(`📡 fetchMessages: daemon page for ${sessionId} has no main transcript; switching this read to the server`);
            return false;
        }
        // Polling is the fallback, not the mechanism. A socket that is up pushes `log-grew` the
        // moment anything is written to the log, so a tick would only re-ask a question already
        // answered — that is what made this run a full read twice a second forever.
        //
        // It still has to run when there is no socket, which is also the case the read just
        // reported: "no local history yet" is a 404 the daemon documents as retryable, and
        // treating it as final would strand the channel, since for a pinned session nothing else
        // would ever invalidate the sync.
        if (
            read
            && !this.unverifiedMachines.has(read.machineId)
            && this.connections.current(read.machineId, read.connection.route)?.baseUrl === read.connection.baseUrl
        ) {
            this.stopDaemonPolling(sessionId);
            return true;
        }
        if (!read && this.describeChannel(sessionId).reason !== 'pinned') {
            // The daemon has no log for this session; a two-second poll cannot create one, it
            // appears when the session writes. With the server down, *every* session the daemon
            // did not own was polled this way — a fetch storm that held the JS thread and the
            // cache, measured as repeated `fetchMessages starting` for six or more sessions a
            // second. A pinned session is the exception: it chose this channel deliberately and
            // nothing else would retry it.
            this.stopDaemonPolling(sessionId);
            return false;
        }
        this.startDaemonPolling(sessionId);
        return read !== null;
    };

    /**
     * Whether the visible session's push channel is missing, so its fallback poll is needed.
     *
     * This is not "the server is unreachable" — that was the old condition, and it made one
     * transport's state a reason to read every session. It is a fact about this session: the route
     * it is on cannot push right now, and its screen is waiting to look current. A live socket, or
     * a connected server for a server-routed session, means the push exists and no poll is needed.
     */
    private visibleNeedsPolling(sessionId: string): boolean {
        const channel = this.preferredChannel(sessionId);
        if (channel === 'server') {
            // There is no second route to poll here: the server socket reconnects on its own, and
            // repeating an HTTP read every two seconds while it is down only adds timeouts. The
            // session refreshes when the socket returns, or when the person opens it again.
            return false;
        }
        const machineId = getSession(sessionId)?.metadata?.machineId;
        if (!machineId) {
            return false;
        }
        // A daemon that cannot answer heartbeats cannot push either; reads are the only source.
        if (this.unverifiedMachines.has(machineId)) {
            return true;
        }
        // A live socket pushes; nothing to poll.
        if (this.connections.current(machineId, channel) !== null) {
            return false;
        }
        // No socket: the only useful poll is of a daemon that has served this session before.
        // A session the daemon has no log for is answered by the server, which is covered above —
        // polling the daemon every two seconds cannot create a log that is not there.
        return this.daemonLinks.get(sessionId)?.connection.route === channel;
    }

    /**
     * Kept for the call sites: a channel fallback no longer owns a timer. The scheduler polls the
     * visible session and nothing else; hidden sessions are read when they are opened.
     *
     * Deliberately does not wake the scheduler: a "start polling" requested from the end of a read
     * would schedule the next read as a microtask, and the next read ends by asking to poll again
     * — an unbroken microtask chain that starves every timer in the App (send retries, socket
     * reconnects, heartbeats). The scheduler's interval timer is already running for the visible
     * session and asks `visibleNeedsPolling` on each tick, which is the poll this names.
     */
    private startDaemonPolling(_sessionId: string): void {
    }

    private stopDaemonPolling(_sessionId: string): void {
        // The scheduler's timer follows visibility, not per-session bookkeeping.
    }

    //
    // Apply store
    //

    /**
     * Everything that has to happen to messages a channel just delivered, whichever channel it was.
     *
     * A channel moves bytes: discover, authenticate, read. Deciding what those bytes *mean* — that
     * they are decryptable, that they are not already held, that they belong in the store — is
     * infrastructure, and it lives here so that a channel cannot forget a step. It could before:
     * session-key registration and cache persistence sat inside the server path, so the LAN could
     * deliver messages the App had no key on record for and would never persist, and both showed
     * up only as "the LAN channel is broken".
     *
     * Returns how many messages were actually new, for logging and for deciding whether anything
     * downstream needs to happen.
     *
     * Deliberately not here: persisting to the cache. A channel that only appends can persist
     * straight away, but a paged server fetch knows the cache window better once its page has
     * settled, so each channel calls `saveSessionCache` when its own read is complete.
     */
    private ingestChannelRead(
        sessionId: string,
        read: {
            messages: NormalizedMessage[];
            /**
             * The session key the read unwrapped, when the channel carried one. Registering it is
             * what lets the rest of the App treat the session as ready to read and write — the
             * server path does the same with the same key material.
             */
            sessionKey?: Uint8Array;
        },
    ): number {
        if (read.sessionKey) {
            // Kept as well as registered: the encryption object holds a decryptor, not the key, and
            // the live socket has to open an entry that arrived on its own with no read around it.
            this.lanSessionKeys.set(sessionId, read.sessionKey);
            void this.encryption.initializeSessions(new Map([[sessionId, read.sessionKey]]));
        }
        // A page is a contiguous run of the writer's records, not of the display window: the
        // window is bounded and routes sub-agent messages to their own streams, so holes in it are
        // expected. A hole *inside one page* is a record that did not arrive, and it is checked
        // here on what the channel actually sent.
        if (read.messages.length > 1) {
            const gaps = findMessageGaps(read.messages);
            if (gaps.length > 0) {
                this.backfillMessageGaps(sessionId, gaps);
            }
        }
        // The producer mints the localId and every channel carries it; an echo that arrives without
        // one is the same message sent earlier from this device, and must not become a second
        // identity. The server path already re-attaches it — this is the same rule here.
        const identified = read.messages.map((message) => {
            if (message.role !== 'user' || message.localId) {
                return message;
            }
            const text = message.content.type === 'text' ? message.content.text : '';
            const claimed = this.resolveLocalIdForIncoming(sessionId, message.id, text, null);
            return claimed ? { ...message, localId: claimed } : message;
        });
        const fresh = this.withoutStoredDuplicates(sessionId, identified);
        if (fresh.length === 0) {
            return 0;
        }
        // The daemon channel delivers messages, not presence. Its turn-start/ready entries are
        // the same durable boundaries the server path applies, so thinking must follow them
        // here too — otherwise a slow server activity frame decides the status, and a live turn
        // goes Quiet and then Completed while its tools are still running.
        this.applyThinkingBoundaryFromMessages(sessionId, fresh);
        const applyStartedAt = Date.now();
        this.applyMessages(sessionId, fresh);
        const applyMs = Date.now() - applyStartedAt;
        if (applyMs > 30) {
            log.log(`⏱️ store apply for ${sessionId}: ${applyMs}ms for ${fresh.length} message(s)`);
        }
        // Persist because the store changed, not because a request succeeded — see
        // `scheduleCacheSave`. This is what makes the cache independent of which channel
        // delivered the messages, and of whether that channel's fetch also went through.
        this.scheduleCacheSave(sessionId);
        return fresh.length;
    }

    /**
     * Drops messages the store already holds.
     *
     * Neither channel can rely on the reducer for this across a switch. The reducer dedups on
     * `msg.id`, but the same message carries *different* ids on the two channels — the CLI logs
     * its own outbound messages under its local id, while the server hands them back under a
     * server-assigned id. `localId` is the one field both routes agree on, so it is the key here.
     * Without this, reading a session over the LAN and then switching back would duplicate every
     * message the CLI itself sent — and symmetrically, the LAN read would duplicate everything
     * the server had already delivered.
     */
    private withoutStoredDuplicates(sessionId: string, messages: NormalizedMessage[]): NormalizedMessage[] {
        const knownIds = new Set<string>();
        const byLocalId = new Map<string, Message>();
        for (const message of getSessionMessages(sessionId)?.messages ?? []) {
            knownIds.add(message.id);
            // Not every variant carries a localId (mode-switch messages do not), so narrow first.
            const localId = 'localId' in message ? message.localId : null;
            if (localId) {
                byLocalId.set(localId, message);
            }
        }
        return messages.filter((message) => {
            if (knownIds.has(message.id)) return false;
            if (!message.localId) return true;
            const existing = byLocalId.get(message.localId);
            if (!existing) return true;
            // A server/daemon echo of an optimistic bubble is not a duplicate to drop: applying it
            // settles the bubble with the server id/seq/writer without drawing a second row.
            return isPendingMessage(existing) && !isPendingMessage(message);
        });
    }

    private applyMessages = (sessionId: string, messages: NormalizedMessage[]) => {
        const startedAt = performance.now();
        if (this.currentVisibleSessionId === sessionId) {
            storage.getState().markSessionRead(sessionId);
        }
        this.notifySubagentMessages(sessionId, messages);
        const result = storage.getState().applyMessages(sessionId, messages);
        let m: Message[] = [];
        for (let messageId of result.changed) {
            const message = getSessionMessages(sessionId)?.messagesMap[messageId];
            if (message) {
                m.push(message);
            }
        }
        if (m.length > 0) {
            voiceHooks.onMessages(sessionId, m);
        }
        if (result.hasReadyEvent) {
            voiceHooks.onReady(sessionId);
            // Thinking is closed by applySessionThinkingFromRawContent, which ignores a ready
            // older than the live turn so a reconnect replay cannot abort it.
        }
        const elapsed = Math.round(performance.now() - startedAt);
        if (__DEV__ && elapsed >= 16) {
            log.log(`🧮 applyMessages ${sessionId}: ${messages.length} msgs in ${elapsed}ms (changed ${result.changed.length})`);
        }
    }

    /**
     * Apply durable lifecycle thinking patch and track turn-start for ephemeral grace window.
     */
    /**
     * Apply the newest turn boundary a daemon page carries.
     *
     * Newest by the envelope's own clock, not by position in the page: a backlog flush can append
     * an old turn-end after a newer turn-start, and position would give it the last word. One
     * boundary per batch is enough — an older one in the same batch is already history.
     */
    private applyThinkingBoundaryFromMessages(
        sessionId: string,
        messages: readonly Parameters<typeof thinkingBoundaryFromMessage>[0][],
    ): void {
        let latest: NormalizedThinkingBoundary | null = null;
        for (const message of messages) {
            const boundary = thinkingBoundaryFromMessage(message);
            if (boundary && (latest === null || boundary.at >= latest.at)) {
                latest = boundary;
            }
        }
        if (!latest) {
            return;
        }
        const raw = latest.thinking
            ? { role: 'session', content: { ev: { t: 'turn-start' } } }
            : { role: 'agent', content: { type: 'event', data: { type: 'ready' } } };
        this.applySessionThinkingFromRawContent(sessionId, raw, latest.at);
    }

    private applySessionThinkingFromRawContent(
        sessionId: string,
        rawContent: unknown,
        thinkingAt?: number,
    ): { thinking: boolean } | null {
        const thinkingPatch = getSessionThinkingPatchFromMessageContent(rawContent);
        if (!thinkingPatch) {
            return null;
        }
        const session = getSession(sessionId);
        const next = nextThinkingBoundaryState({
            thinking: session?.thinking ?? false,
            thinkingAt: session?.thinkingAt ?? 0,
            ...(this.lastThinkingBoundaryAt.has(sessionId)
                ? { lastBoundaryAt: this.lastThinkingBoundaryAt.get(sessionId) }
                : {}),
            ...(this.lastTurnEndAt.has(sessionId)
                ? { lastEndAt: this.lastTurnEndAt.get(sessionId) }
                : {}),
        }, thinkingPatch, thinkingAt);
        if (!next) {
            return null;
        }
        if (next.lastBoundaryAt !== undefined) {
            this.lastThinkingBoundaryAt.set(sessionId, next.lastBoundaryAt);
        }
        if (next.lastEndAt !== undefined) {
            this.lastTurnEndAt.set(sessionId, next.lastEndAt);
        }
        if (isSessionTurnStartMessageContent(rawContent)) {
            // The boundary's own time, not arrival: a replayed start must not open the ephemeral
            // grace window that suppresses a current thinking=false heartbeat.
            this.sessionTurnStartAt.set(sessionId, thinkingAt ?? Date.now());
        }

        if (!next.thinking) {
            this.sessionTurnStartAt.delete(sessionId);
            // Keep local model/maxMode until this turn finishes (not on send), so UI does not
            // snap back to stale metadata mid-turn. Only release on active thinking -> idle transition.
            if (session?.thinking) {
                storage.getState().clearSessionModelMode(sessionId);
                storage.getState().clearSessionMaxMode(sessionId);
                // Release local profile override so remote metadata wins next turn,
                // consistent with model/maxMode. CLI now syncs profileId to metadata
                // via updateMetadata on every message, so the remote value is current.
                storage.getState().releaseSessionProfileId(sessionId);
                storage.getState().releaseSessionSmartProfileId(sessionId);
                // Release local sandbox isolation so remote metadata wins next turn.
                storage.getState().releaseSessionSandboxIsolation(sessionId);
            }
        }

        if (session && (session.thinking !== next.thinking || session.thinkingAt !== next.thinkingAt)) {
            this.applySessions([{
                ...session,
                thinking: next.thinking,
                thinkingAt: next.thinkingAt,
            }]);
            if (!next.thinking) {
                storage.getState().finalizeRunningTools(sessionId);
            }
        }

        return thinkingPatch;
    }

    private applySessions = (sessions: (Omit<Session, "presence"> & {
        presence?: "online" | number;
    })[], fullRefresh?: boolean) => {
        const active = storage.getState().getActiveSessions();
        // The server's list names an adopted local-first row by its own id. The row, its channel
        // and its seq all live under the uid, so resolve before using the id for any of them; the
        // raw list is still what storage merges, so the alias keeps its daemon origin.
        const rowIdOf = (session: { id: string }) => this.rowIdForServerId(session.id);
        const channelBefore = new Map(sessions.map((s) => {
            const id = rowIdOf(s);
            return [id, this.preferredChannel(id)];
        }));
        // The server's own list: its seqs are the server axis, the freshest such numbers this App
        // can hold, and the axis flag retires whatever the daemon fallback last wrote.
        this.sessionsListAxis = 'server';
        for (const applied of sessions) {
            const rowId = rowIdOf(applied);
            const hadSeq = this.serverSessionSeq.get(rowId) ?? 0;
            this.serverSessionSeq.set(rowId, applied.seq);
            // A session read before the server list answered had no server-axis position and
            // deliberately did not ask for an oldest page. Now that the position exists, let
            // the open session fill from the real end.
            if (hadSeq <= 0 && applied.seq > 0) {
                this.messagesSync.get(rowId)?.invalidate();
            }
        }
        storage.getState().applySessions(sessions, fullRefresh);
        this.applyPublishedGitStatus(sessions);
        const newActive = storage.getState().getActiveSessions();
        this.applySessionDiff(active, newActive);

        // The channel is only chosen when a read starts, so a session already open on the server
        // would stay there after its CLI restarts and declares the LAN. Re-read it on the new one.
        for (const [sessionId, before] of channelBefore) {
            if (before === 'server' && this.preferredChannel(sessionId) !== 'server') {
                this.messagesSync.get(sessionId)?.invalidate();
            }
        }
    }

    private applySessionDiff = (active: Session[], newActive: Session[]) => {
        let wasActive = new Set(active.map(s => s.id));
        let isActive = new Set(newActive.map(s => s.id));
        for (let s of active) {
            if (!isActive.has(s.id)) {
                voiceHooks.onSessionOffline(s.id, s.metadata ?? undefined);
            }
        }
        for (let s of newActive) {
            if (!wasActive.has(s.id)) {
                voiceHooks.onSessionOnline(s.id, s.metadata ?? undefined);
            }
        }
    }

}

// Global singleton instance. A reload evaluates this module again; the previous instance is
// stopped first so its timers and listeners do not keep working beside the new one.
const previousSync = (globalThis as unknown as { __happyActiveSync?: { stop?: () => void } }).__happyActiveSync;
previousSync?.stop?.();
export const sync = new Sync();
(globalThis as unknown as { __happyActiveSync?: { stop?: () => void } }).__happyActiveSync = {
    stop: () => sync.stopBackgroundWork(),
};

//
// Init sequence
//

let isInitialized = false;
export async function syncCreate(credentials: AuthCredentials) {
    if (isInitialized) {
        console.warn('Sync already initialized: ignoring');
        return;
    }
    isInitialized = true;
    await syncInit(credentials, false);
}

export async function syncRestore(credentials: AuthCredentials) {
    if (isInitialized) {
        console.warn('Sync already initialized: ignoring');
        return;
    }
    isInitialized = true;
    await syncInit(credentials, true);
}

async function syncInit(credentials: AuthCredentials, restore: boolean) {

    // Initialize sync engine
    const secretKey = decodeBase64(credentials.secret, 'base64url');
    if (secretKey.length !== 32) {
        throw new Error(`Invalid secret key length: ${secretKey.length}, expected 32`);
    }
    const encryption = await Encryption.create(secretKey);

    // Initialize tracking
    initializeTracking(encryption.anonID);

    // Initialize sessions engine FIRST — loads cache, applies cached data,
    // registers socket message handlers (subscribeToUpdates). Only AFTER the
    // cache is loaded and handlers are registered do we start the socket.
    // Otherwise the socket connects before handlers exist, early messages are
    // dropped, and cached data is invisible until the socket connects.
    if (restore) {
        await sync.restore(credentials, encryption);
    } else {
        await sync.create(credentials, encryption);
    }

    // Wire socket status to storage
    apiSocket.onStatusChange((status) => {
        storage.getState().setSocketStatus(status);
    });

    // Start socket connection — handlers are already registered, cache is loaded.
    const API_ENDPOINT = getServerUrl();
    // Set before initialising: a server the setting has switched off must not be connected to even
    // for the instant it takes the first connect to come back.
    apiSocket.setServerEnabled(channelEnabled(storage.getState().localSettings.channelPriority, 'server'));
    apiSocket.initialize({ endpoint: API_ENDPOINT, token: credentials.token }, encryption);
}
