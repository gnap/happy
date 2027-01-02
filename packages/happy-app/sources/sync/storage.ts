import { create } from "zustand";
import { useShallow } from 'zustand/react/shallow'
import { Session, Machine, GitStatus, type AgentState, type Metadata } from "./storageTypes";
import { computeBitmap } from "./cacheSegment";
import { carryReducerState, createReducer, reducer, ReducerState } from "./reducer/reducer";
import { bump } from './metrics';
import { Message } from "./typesMessage";
import { collapseDuplicateMessages, mergePageIntoWindow } from "./messageIdentity";
import { visibleWindow } from "./reducer/standIns";
import { sessionActivityAt } from './sessionActivity';
import { isSessionArchived } from './sessionArchive';
import { getExpectedSessionStatus, getExpectedStatusSince } from './sessionExpectedStatus';
import { NormalizedMessage } from "./typesRaw";
import { withoutSubagentSidechains } from './subagentStream';
import type { DaemonRoute, LanSighting, MachineCapabilitySnapshot, RelayEndpoint, SessionChannel, SessionDivergence } from './lan/types';
import { daemonSessionListSignature, daemonSessionRows, dropDeletedDaemonSessionRows, isStaleSessionRuntimeStatement, keepPendingDaemonSessionRows, mergeSessionRuntime, resolveSessionDesktopState, type DaemonSessionEntry, type DaemonSessionReport, type SessionDesktopState, type SessionRuntimeEntry, type SessionRuntimeReport } from './daemonSessionList';
import { retainDaemonSessionOnFullRefresh } from './daemonRosterReconcile';

export type { DaemonSessionEntry } from './daemonSessionList';

import type { RelayDirectoryEntry } from './lan/relayDirectory';
import { advanceLanEndpoint, advanceRelayEndpoint, parseLanEndpoints, parseRelayEndpoint } from './lan/relay';
import type { DaemonConnectionState } from './lan/daemonConnections';
import { machineBadgeInputs, resolveMachinePresence, type MachineCapability, type MachineLink, type MachinePresence, type MachineReach } from './machinePresence';
import { channelLinks } from './channelLinks';
import { enabledChannels } from '@/utils/enabledChannels';
import { sessionIsRestarting } from '@/utils/sessionRestart';
import { channelDrivers, type ChannelState } from './channels/measure';
import { candidateFailed as candidateFailedAt, candidateKey, candidateRearmed, candidateSucceeded, rearmAll, type CandidateHealth } from './channels/health';
import type { ChannelDriver, ChannelLinkState, SessionReach } from './channels/types';
import { resolveSessionReach } from './channels/resolve';
import { initialLocalNetworkAvailable } from './networkAvailability';
import { KeyedStore, shallowEqual, useAllKeyedValues, useKeyedSelector, useKeyedValue, ValueStore, useValueStore } from './live';

export { channelLinks, type ChannelLink } from './channelLinks';
export type { ChannelLinkState } from './channels/types';

/** Whether two runtime divergences say the same thing. A repeated push must not redraw the row. */
/**
 * Keep the writer stamp a newly reduced message no longer carries.
 *
 * The reducer can re-emit a message from a later batch that does not repeat the record's stamp —
 * a tool result updating its call, for instance. That is the same message with a newer field, not
 * a different record, so losing `(site, n)` here would make a gap appear or disappear depending on
 * which batch happened to arrive last.
 */
function keepMessageIdentity(next: Message, previous: Message | undefined): Message {
    if (previous === undefined || next.writer !== undefined || previous.writer === undefined) {
        return next;
    }
    return { ...next, writer: previous.writer };
}

function sameDivergence(a: SessionDivergence | undefined, b: SessionDivergence | undefined): boolean {
    if (a === b) return true;
    if (a === undefined || b === undefined) return false;
    return a.desired === b.desired
        && a.generation === b.generation
        && a.reason === b.reason
        && a.since === b.since
        && a.attempts === b.attempts
        && a.blocked === b.blocked;
}

import { applySettings, Settings } from "./settings";
import { LocalSettings, applyLocalSettings } from "./localSettings";
import { Purchases, customerInfoToPurchases } from "./purchases";
import { Profile } from "./profile";
import { UserProfile, RelationshipUpdatedEvent } from "./friendTypes";
import { loadSettings, loadLocalSettings, saveLocalSettings, saveSettings, loadPurchases, savePurchases, loadProfile, saveProfile, loadSessionDrafts, saveSessionDrafts, loadSessionPermissionModes, saveSessionPermissionModes, loadSessionModelModes, saveSessionModelModes, loadSessionMaxModes, saveSessionMaxModes, loadSessionServiceTiers, saveSessionServiceTiers, loadSessionProfileIds, saveSessionProfileIds, loadSessionSmartProfileIds, saveSessionSmartProfileIds, loadSessionSandboxIsolations, saveSessionSandboxIsolations, loadRelayEndpoints, saveRelayEndpoints, loadMachineCapabilities, saveMachineCapabilities, loadRelayRoutes, saveRelayRoutes, loadDeletedSessions, saveDeletedSessions, loadDeletedSessionUids, saveDeletedSessionUids, loadUnreadSessions, saveUnreadSessions } from "./persistence";
import type { PermissionModeKey } from '@/components/PermissionModeSelector';
import type { CustomerInfo } from './revenueCat/types';
import React from "react";
import { sync } from "./sync";
import { getCurrentRealtimeSessionId, getVoiceSession } from '@/realtime/RealtimeSession';
import { isMutableTool } from "@/components/tools/knownTools";
import { projectManager } from "./projectManager";
import { DecryptedArtifact } from "./artifactTypes";
import { FeedItem } from "./feedTypes";

// Debounce timer for realtimeMode changes
let realtimeModeDebounceTimer: ReturnType<typeof setTimeout> | null = null;
const REALTIME_MODE_DEBOUNCE_MS = 150;

/**
 * Centralized session online state resolver
 * Returns either "online" (string) or a timestamp (number) for last seen
 */
function resolveSessionOnlineState(session: {
    active: boolean;
    activeAt: number;
    metadata?: { expectedStatus?: string; expectedStatusSince?: number } | null;
}): "online" | number {
    const expected = getExpectedSessionStatus(session.metadata);
    if (expected === 'online') return "online";
    if (expected === 'offline') return getExpectedStatusSince(session.metadata) ?? session.activeAt;
    // Session is online if the active flag is true
    return session.active ? "online" : session.activeAt;
}

function isSandboxEnabled(metadata: Session['metadata'] | null | undefined): boolean {
    const sandbox = metadata?.sandbox;
    return !!sandbox && typeof sandbox === 'object' && (sandbox as { enabled?: unknown }).enabled === true;
}

// Known entitlement IDs
export type KnownEntitlements = 'pro';

export interface OutboxEntry {
    localId: string;
    sessionId: string;
    text: string;
    displayText?: string;
    status: 'sending' | 'acked' | 'delivered' | 'failed';
    failReason?: string;
    createdAt: number;
}

export interface SessionMessages {
    messages: Message[];
    /** Highest seq actually loaded into memory; 0 means unknown */
    newestSeq: number;
    /**
     * Bitmap tracking which 100-message segments are fully cached in memory.
     * Bit i is set when [segmentStart(i), segmentEnd(i)] ⊆ [oldestSeq, newestSeq].
     * Recomputed whenever oldestSeq or newestSeq changes.
     */
    cachedBitmap: number;
    messagesMap: Record<string, Message>;
    reducerState: ReducerState;
    isLoaded: boolean;
    /** Lowest seq currently loaded; 0 means unknown / full history loaded */
    oldestSeq: number;
    /** True if there are messages on the server with seq < oldestSeq */
    hasOlderMessages: boolean;
    /** True while an older-messages fetch is in flight */
    isLoadingOlder: boolean;
    /** Last older-page failure, if the reader can retry it. */
    olderError?: string | null;
    /** Stopped auto-paging after repeated pages with no visible rows. */
    olderPaused?: boolean;
    /** Consecutive older pages that added no visible row. */
    olderEmptyPages?: number;
    /** True while a fetchMessages (incremental/cold-start) call is in flight */
    isFetching: boolean;
}

// Machine type is now imported from storageTypes - represents persisted machine data

// Unified list item type for SessionsList component
export type SessionListViewItem =
    | { type: 'header'; title: string }
    | { type: 'active-sessions'; sessions: Session[] }
    | { type: 'project-group'; displayPath: string; machine: Machine }
    | { type: 'worktree-group'; projectPath: string; homeDir?: string; branch?: string }
    | { type: 'host-group'; projectPath: string; host: string; machineId?: string; onlineCount: number; totalCount: number }
    /**
     * The archived section at the end of the list. Archived rows always stay visible below it,
     * muted and labelled, so they never mix into live or offline date groups and never vanish on
     * one client while another still shows them.
     */
    | { type: 'archive-header' }
    | {
        type: 'session';
        session: Session;
        variant?: 'default' | 'no-path';
        /**
         * Whether anything is reaching this session, decided when the list was built.
         *
         * Carried on the item rather than asked again by whoever draws or filters it, because the
         * answer depends on the channels and not on the session alone — and a filter that reads
         * `session.active` instead puts a session the LAN is serving below the "offline" divider.
         */
        online?: boolean;
    };

/**
 * How long a LAN sighting stays valid after the scan that produced it. Long enough to ride out a
 * missed mDNS announcement (and the gap between periodic scans), short enough that a machine which
 * genuinely left the network stops looking reachable.
 */
export const LAN_SIGHTING_TTL_MS = 90_000;

interface StorageState {
    settings: Settings;
    settingsVersion: number | null;
    localSettings: LocalSettings;
    purchases: Purchases;
    profile: Profile;
    outbox: Record<string, OutboxEntry>;
    machines: Record<string, Machine>;
    /**
     * Machines the LAN scanner can currently see, keyed by machineId. Purely a local observation —
     * deliberately NOT folded into `machines`, whose `active` flag is the server's answer and gets
     * overwritten wholesale by `fetchMachines`. See `sync/machinePresence.ts`.
     */
    lanSightings: Record<string, LanSighting>;
    /**
     * Public relay routes per machine, learned from `daemonState.p2p` and persisted so they are
     * still known when the server is down at the next cold start.
     */
    relayEndpoints: Record<string, RelayEndpoint>;
    /**
     * Named egress routes the relay offers to any recognized account. Global, not per account:
     * the profile route picker unions these with what the known machines publish.
     */
    relayRoutes: string[];
    setRelayRoutes: (routes: string[]) => void;
    /**
     * Where each machine said it can be reached on the local network, from the metadata it publishes.
     *
     * A second source of LAN addresses beside the mDNS sightings, and not a replacement: discovery
     * needs multicast, which a VLAN or an isolating access point takes away, while this arrives over
     * whatever channel that machine's metadata does. Kept apart from the sightings because a browse
     * owns that set and replaces it — an address a machine published would be swept away by the next
     * scan, and it is exactly the one that survives when scans find nothing.
     */
    lanEndpoints: Record<string, { baseUrls: string[]; at: number }>;
    /**
     * What each address has done lately, keyed by machine + route + address.
     *
     * Deliberately not persisted: it is a record of what *this run* has observed, and a `live`
     * carried over from a previous run is exactly the unevidenced claim this replaced.
     */
    candidateHealth: Record<string, CandidateHealth>;
    /** Something answered at this address, which is the only thing that makes it usable. */
    candidateSucceeded: (machineId: string, route: SessionChannel, baseUrl: string) => void;
    /** Nothing answered at this address. A refusal or a 404 is not this. */
    candidateFailed: (machineId: string, route: SessionChannel, baseUrl: string) => void;
    /** Everything is worth retrying: the device changed network, or came back from suspension. */
    rearmCandidateHealth: () => void;
    applyRelayEndpoint: (machineId: string, endpoint: RelayEndpoint | null) => void;
    /**
     * What the relay says it is holding, keyed by machineId.
     *
     * This is the relay's own directory, not a local observation: the relay knows which daemons
     * dialled in and what sessions each published, and it says so — including pushing an update
     * when one comes or goes. So "the relay can reach this machine" is a fact the App is told,
     * where it used to be a probe the App ran and had to interpret.
     */
    relayDirectory: Record<string, RelayDirectoryEntry>;
    /**
     * Tags the relay is holding that no key on this device matches.
     *
     * Worth keeping apart rather than dropping: a machine that is up and whose tag this App cannot
     * name is a real thing to see — a machine paired on another device, or a key this one has lost.
     */
    relayUnknownTags: string[];
    /** Whether the App's one relay connection is up. */
    relayHubConnected: boolean;
    /**
     * Whether this device is on a network where LAN daemons can be reached (Wi-Fi or Ethernet).
     *
     * A cellular device can reach the server and relay, but no address on the user's local network;
     * treating published or stale LAN addresses as candidates there left the LAN channel retrying
     * forever while the phone was working fine over cellular.
     */
    lanNetworkAvailable: boolean;
    applyRelayDirectory: (entries: RelayDirectoryEntry[], unknownTags: string[]) => void;
    setRelayHubConnected: (connected: boolean) => void;
    setLanNetworkAvailable: (available: boolean) => void;
    /**
     * Forget what was seen on the network we were on.
     *
     * `applyLanSightings([])` deliberately carries recent sightings over, because mDNS is lossy and
     * one missed scan should not flicker a machine. A network change is the opposite case: what was
     * seen belongs to the old network, and keeping it would have the App reach for an address that
     * the device is no longer on.
     */
    clearLanSightings: () => void;
    /**
     * What each daemon connection is doing, keyed by `machineId:route` — a machine is a daemon with
     * sessions on it, and a route is only how the bytes get there, so this is one entry per daemon
     * per transport rather than one per transport.
     *
     * Each entry says live, opening, retrying after a drop, or idle because nothing wants it. The
     * phase is always present because "nothing is connected" and "nothing is wanted" are different
     * facts and the second is not a fault — showing both as one grey state is what made a channel
     * stuck retrying look like a quiet one.
     */
    daemonSockets: Record<string, DaemonConnectionState>;
    /**
     * A per-session, manually forced channel. Absent means automatic: the server, falling back to
     * the LAN when it cannot answer.
     *
     * This exists so the LAN path can be exercised on demand. Without it the only way to reach
     * that path is to break the server, which makes it untestable in normal use — and an
     * untestable fallback is one nobody finds out is broken until they need it.
     */
    /**
     * What a LAN daemon reported about its sessions, by sessionId.
     *
     * Only useful when the server cannot answer. Note what it cannot do: the LAN summary carries
     * no `metadata` — that is encrypted and only ever travels inside a message payload — so this
     * can confirm which sessions exist and which are alive, but it cannot build a session row.
     */
    daemonSessionList: Record<string, DaemonSessionEntry>;
    /**
     * What each machine says its registered sessions are doing, by server id.
     *
     * Deliberately separate from the persisted `Session` and never written to the list cache: a
     * phase is what a machine says *now*, and a cached one would outlive the answer. It is
     * rebuilt from the next listing or push after a cold start.
     */
    sessionRuntime: Record<string, SessionRuntimeEntry>;
    /** Merge what machines said; null forgets everything (sign-out, or a machine being removed). */
    applySessionRuntime: (entries: SessionRuntimeReport[] | null) => void;
    /**
     * Sessions this device has deleted, by id.
     *
     * The device's own memory that a person asked for the row to be gone, kept across restarts
     * because the deletion reaches the parties that still hold the session — a machine's catalog,
     * then the server through its replay — at their own pace. It is what keeps a list refresh from
     * putting back a row that has only been *offered* to deletion so far.
     */
    deletedSessions: Record<string, number>;
    /**
     * The same deletions, by lineage uid.
     *
     * A server id is not the only name a deleted row can return under: a resumed conversation can
     * be issued a new one, and the person's deletion is of the conversation. A row carrying a
     * tombstoned uid is dropped wherever it appears, whatever id it arrives with. Empty on every
     * install that has never seen a uid from a machine.
     */
    deletedSessionUids: Record<string, number>;
    /** Records that a lineage was deleted, so a row with that uid cannot come back under a new id. */
    rememberDeletedSessionUid: (uid: string, at: number) => void;
    /** What each machine last said it was running, asked over a channel it answered on. */
    daemonVersions: Record<string, { running: string; onDisk: string | null; restartRequired: boolean; at: number }>;
    /** Machine capability snapshots reported with the roster; absent until a daemon publishes one. */
    machineCapabilities: Record<string, { snapshot: MachineCapabilitySnapshot; at: number }>;
    applyMachineCapabilities: (machineId: string, snapshot: MachineCapabilitySnapshot | null) => void;
    /** Replace the daemons' view. Pass null to clear it (the server answered). */
    /** Records what a machine said it is running. Null forgets it, for a machine that moved. */
    applyDaemonVersion: (machineId: string, versions: { running: string; onDisk: string | null; restartRequired: boolean } | null) => void;
    applyDaemonSessionList: (sessions: (Omit<DaemonSessionEntry, 'at'> & { happySessionId?: string })[] | null) => void;
    /**
     * Merges session state a machine reported in its roster — its own copy of the session's
     * metadata and agentState. Version-guarded per field, so a slower server answer cannot undo a
     * newer one the machine already had.
     */
    applyDaemonSessionState: (updates: Array<{
        id: string;
        metadata?: Metadata;
        metadataVersion?: number;
        agentState?: AgentState;
        agentStateVersion?: number;
        /** The server's name for a local-first row, when the machine learned it. */
        serverSessionId?: string;
        /** The machine's private tag, kept for tag-addressed routes. */
        daemonTag?: string;
        /** When the machine's message log last grew. */
        lastMessageAt?: number;
    }>) => void;
    channelOverride: Record<string, SessionChannel>;
    /** Pass null to return the session to automatic. */
    setSessionChannelOverride: (sessionId: string, channel: SessionChannel | null) => void;
    artifacts: Record<string, DecryptedArtifact>;  // New artifacts storage
    friends: Record<string, UserProfile>;  // All relationships (friends, pending, requested, etc.)
    users: Record<string, UserProfile | null>;  // Global user cache, null = 404/failed fetch
    feedItems: FeedItem[];  // Simple list of feed items
    feedHead: string | null;  // Newest cursor
    feedTail: string | null;  // Oldest cursor
    feedHasMore: boolean;
    feedLoaded: boolean;  // True after initial feed fetch
    friendsLoaded: boolean;  // True after initial friends fetch
    realtimeStatus: 'disconnected' | 'connecting' | 'connected' | 'error';
    realtimeMode: 'idle' | 'speaking';
    socketStatus: 'disconnected' | 'connecting' | 'connected' | 'error' | 'auth_error';
    socketLastConnectedAt: number | null;
    socketLastDisconnectedAt: number | null;
    isDataReady: boolean;
    nativeUpdateStatus: { available: boolean; updateUrl?: string } | null;
    /** Session ids whose latest completed turn has not been opened yet; drives the blue history dot. */
    unreadSessionIds: Record<string, true>;
    /** The session currently on screen, so it is never marked unread by its own turn finishing. */
    visibleSessionId: string | null;
    applySessions: (sessions: (Omit<Session, 'presence'> & { presence?: "online" | number })[], fullRefresh?: boolean) => void;
    applyMachines: (machines: Machine[], replace?: boolean) => void;
    /** Replace the LAN sighting set with the result of one scan. */
    applyLanSightings: (sightings: LanSighting[]) => void;
    /** Records where a machine publishes itself on the LAN, or forgets it when it stops saying. */
    applyLanEndpoint: (machineId: string, endpoint: { baseUrls: string[]; at: number } | null) => void;
    /** Record the live LAN socket, or null once it is gone. */
    setDaemonSocketStatus: (id: string, status: DaemonConnectionState) => void;
    applyReady: () => void;
    setVisibleSession: (sessionId: string | null) => void;
    markSessionRead: (sessionId: string) => void;
    applyMessages: (sessionId: string, messages: NormalizedMessage[]) => { changed: string[], hasReadyEvent: boolean };
    applyMessagesLoaded: (sessionId: string) => void;
    setFetching: (sessionId: string, fetching: boolean) => void;
    applyHydratedCache: (sessionId: string, messages: Message[], reducerState: ReducerState, oldestSeq: number, hasOlderMessages: boolean, lastSeq: number) => void;
    setNewestSeq: (sessionId: string, newestSeq: number) => void;
    applyOlderMessages: (sessionId: string, olderMessages: NormalizedMessage[], newOldestSeq: number, hasOlderMessages: boolean) => void;
    /** Prepends messages that are already reduced — the cache-first page, not a wire page. */
    applyCachedOlderMessages: (sessionId: string, olderMessages: Message[], newOldestSeq: number, hasOlderMessages: boolean) => void;
    /**
     * Replace a session's loaded window with a page that does not abut it.
     *
     * `applyMessages` merges by id and sorts by time, so handing it two ranges of a session that
     * are not adjacent silently joins them: the messages in between never arrive, and nothing
     * downstream can tell, because the window fields still describe one contiguous span. A channel
     * whose reads can land anywhere in a log (the daemon's) therefore has to say when it is
     * starting over, and this is that statement — the page becomes the whole window.
     */
    applyWindow: (sessionId: string, messages: NormalizedMessage[], oldestSeq: number, newestSeq: number, hasOlderMessages: boolean) => void;
    /**
     * Makes a page the whole window. Used when a source says its cursor was not honoured
     * (a reset) or when a replacement page is strictly newer than what is held: the page is a
     * new range, and merging it with the old one would join two ranges across a hole.
     */
    replaceWindow: (
        sessionId: string,
        messages: NormalizedMessage[],
        oldestSeq: number,
        newestSeq: number,
        hasOlderMessages: boolean,
        carry?: { messages: Message[]; reducerState?: ReducerState },
    ) => void;
    setLoadingOlder: (sessionId: string, loading: boolean) => void;
    setOlderError: (sessionId: string, error: string | null) => void;
    /** Records whether an older page added a visible row; pauses after five empty pages. */
    noteOlderPage: (sessionId: string, addedVisible: boolean) => void;
    /** Clears the pause/error before a reader-requested Load more. */
    resumeOlder: (sessionId: string) => void;
    applySettings: (settings: Settings, version: number) => void;
    applySettingsLocal: (settings: Partial<Settings>) => void;
    applyLocalSettings: (settings: Partial<LocalSettings>) => void;
    applyPurchases: (customerInfo: CustomerInfo) => void;
    applyProfile: (profile: Profile) => void;
    applyGitStatus: (sessionId: string, status: GitStatus | null) => void;
    applyNativeUpdateStatus: (status: { available: boolean; updateUrl?: string } | null) => void;
    isMutableToolCall: (sessionId: string, callId: string) => boolean;
    finalizeRunningTools: (sessionId: string) => void;
    resolveToolCallLazyContent: (sessionId: string, messageId: string, fullInput: Record<string, unknown>) => boolean;
    resolveToolCallLazyResult: (sessionId: string, messageId: string, fullResult: unknown) => boolean;
    setRealtimeStatus: (status: 'disconnected' | 'connecting' | 'connected' | 'error') => void;
    setRealtimeMode: (mode: 'idle' | 'speaking', immediate?: boolean) => void;
    clearRealtimeModeDebounce: () => void;
    setSocketStatus: (status: 'disconnected' | 'connecting' | 'connected' | 'error' | 'auth_error') => void;
    getActiveSessions: () => Session[];
    updateSessionDraft: (sessionId: string, draft: string | null) => void;
    updateSessionPermissionMode: (sessionId: string, mode: string) => void;
    updateSessionModelMode: (sessionId: string, mode: string) => void;
    clearSessionModelMode: (sessionId: string) => void;
    updateSessionMaxMode: (sessionId: string, maxMode: boolean) => void;
    clearSessionMaxMode: (sessionId: string) => void;
    updateSessionThinkingLevel: (sessionId: string, level: string | null) => void;
    clearSessionThinkingLevel: (sessionId: string) => void;
    updateSessionServiceTier: (sessionId: string, tier: string | null) => void;
    clearSessionServiceTier: (sessionId: string) => void;
    updateSessionProfileId: (sessionId: string, profileId: string | null) => void;
    clearSessionProfileId: (sessionId: string) => void;
    /** Clear in-memory profileId override at turn end so remote metadata wins next resolution. MMKV is preserved for cold-start fallback. */
    releaseSessionProfileId: (sessionId: string) => void;
    updateSessionSmartProfileId: (sessionId: string, smartProfileId: string | null) => void;
    clearSessionSmartProfileId: (sessionId: string) => void;
    /** Clear in-memory smartProfileId override at turn end so remote metadata wins next resolution. MMKV is preserved. */
    releaseSessionSmartProfileId: (sessionId: string) => void;
    updateSessionSandboxIsolation: (sessionId: string, isolation: string) => void;
    clearSessionSandboxIsolation: (sessionId: string) => void;
    /** Clear in-memory sandboxIsolation at turn end so remote metadata wins next resolution. MMKV is preserved for cold-start fallback. */
    releaseSessionSandboxIsolation: (sessionId: string) => void;
    // Artifact methods
    applyArtifacts: (artifacts: DecryptedArtifact[]) => void;
    addArtifact: (artifact: DecryptedArtifact) => void;
    updateArtifact: (artifact: DecryptedArtifact) => void;
    deleteArtifact: (artifactId: string) => void;
    deleteSession: (sessionId: string) => void;
    // Outbox (send status tracking)
    addOutboxEntry: (entry: Omit<OutboxEntry, 'status'>) => void;
    removeOutboxEntry: (localId: string) => void;
    markOutboxMessageAcked: (localId: string) => void;
    markOutboxMessageDelivered: (localId: string) => void;
    removeOutboxEntriesForSession: (sessionId: string) => void;
    failOutboxEntries: (localIds: string[], reason: string) => void;
    deleteSessionMessages: (sessionId: string) => void;
    // Project management methods
    getProjects: () => import('./projectManager').Project[];
    getProject: (projectId: string) => import('./projectManager').Project | null;
    getProjectForSession: (sessionId: string) => import('./projectManager').Project | null;
    getProjectSessions: (projectId: string) => string[];
    // Project git status methods
    getProjectGitStatus: (projectId: string) => import('./storageTypes').GitStatus | null;
    getSessionProjectGitStatus: (sessionId: string) => import('./storageTypes').GitStatus | null;
    updateSessionProjectGitStatus: (sessionId: string, status: import('./storageTypes').GitStatus | null) => void;
    // Friend management methods
    applyFriends: (friends: UserProfile[]) => void;
    applyRelationshipUpdate: (event: RelationshipUpdatedEvent) => void;
    getFriend: (userId: string) => UserProfile | undefined;
    getAcceptedFriends: () => UserProfile[];
    // User cache methods
    applyUsers: (users: Record<string, UserProfile | null>) => void;
    getUser: (userId: string) => UserProfile | null | undefined;
    assumeUsers: (userIds: string[]) => Promise<void>;
    // Feed methods
    applyFeedItems: (items: FeedItem[]) => void;
    clearFeed: () => void;
}

/**
 * The machine a host group belongs to.
 *
 * A host group is keyed by the session's display `host` string, not by machine — two machines
 * could in principle report the same hostname. Take the most common `machineId` among the group's
 * sessions so the group reflects the machine most of its sessions actually belong to, rather than
 * whichever session happened to sort first.
 */
function dominantMachineId(sessions: Session[]): string | undefined {
    const counts = new Map<string, number>();
    for (const session of sessions) {
        const id = session.metadata?.machineId;
        if (id) {
            counts.set(id, (counts.get(id) ?? 0) + 1);
        }
    }
    let dominant: string | undefined;
    let best = 0;
    for (const [id, count] of counts) {
        if (count > best) {
            best = count;
            dominant = id;
        }
    }
    return dominant;
}

// Helper function to build unified list view data from sessions and machines
/** The last mark logged per session, so the line appears when it changes rather than per render. */
const restartMarkLogged = new Map<string, string>();

/** A session row as it lives in `sessionListViewData`. */
type SessionListRow = Extract<SessionListViewItem, { type: 'session' }>;

/**
 * The rows the list was built from last time, so an unchanged row keeps its object.
 *
 * A new array or a new row wakes every reader of `sessionListViewData`, and the list is a snapshot
 * read through `useSyncExternalStore`: a message arriving several times a second used to rebuild
 * every row and redraw the whole screen for a change no row shows. Identity is what stops that at
 * the source; the comparison below is what makes keeping it honest.
 */
let lastSessionRows = new Map<string, SessionListRow>();
let lastGroupItems = new Map<string, SessionListViewItem>();
/** Archived sessions get a synthetic metadata object; keep it stable across list rebuilds. */
const archivedSessionCache = new WeakMap<Session, Session>();
let lastListViewData: SessionListViewItem[] | null = null;

/** Whether two copies of one latest-usage figure say the same thing. */
function sameUsage(previous: Session['latestUsage'], next: Session['latestUsage']): boolean {
    if (previous === next) return true;
    if (!previous || !next) return false;
    return previous.inputTokens === next.inputTokens
        && previous.outputTokens === next.outputTokens
        && previous.cacheCreation === next.cacheCreation
        && previous.cacheRead === next.cacheRead
        && previous.contextSize === next.contextSize
        && previous.contextWindowTokens === next.contextWindowTokens
        && previous.model === next.model
        && previous.modelKey === next.modelKey
        && previous.timestamp === next.timestamp
        && previous.cacheCreationBreakdown === next.cacheCreationBreakdown;
}

/**
 * Whether two versions of one session draw the same list row.
 *
 * `updatedAt` and `seq` are deliberately left out: they advance with every message, and no row
 * draws either — the name, subtitle, status dot and position come from the fields compared here.
 * They are not ignored for ordering: the list still sorts and date-groups from the newest object;
 * only the emitted row keeps the older one, because the two are equal in everything it shows.
 *
 * Objects are compared by reference on purpose: `metadata` and `agentState` are replaced only when
 * their version moves, and the versions are compared too, so a reference that survived means the
 * decrypted content is the same one.
 */
function sameListRowSession(previous: Session, next: Session): boolean {
    if (previous === next) return true;
    return previous.id === next.id
        && previous.createdAt === next.createdAt
        && previous.active === next.active
        && previous.activeAt === next.activeAt
        && previous.thinking === next.thinking
        && previous.thinkingAt === next.thinkingAt
        && previous.metadataVersion === next.metadataVersion
        && previous.agentStateVersion === next.agentStateVersion
        && previous.lastMessageAt === next.lastMessageAt
        && previous.presence === next.presence
        && (previous.restartingAt ?? null) === (next.restartingAt ?? null)
        && previous.metadata === next.metadata
        && previous.agentState === next.agentState
        && previous.origin === next.origin
        && previous.draft === next.draft
        && previous.permissionMode === next.permissionMode
        && previous.modelMode === next.modelMode
        && previous.maxMode === next.maxMode
        && previous.thinkingLevel === next.thinkingLevel
        && previous.serviceTier === next.serviceTier
        && previous.profileId === next.profileId
        && previous.smartProfileId === next.smartProfileId
        && previous.sandboxIsolation === next.sandboxIsolation
        && previous.todos === next.todos
        && previous.tasks === next.tasks
        && sameUsage(previous.latestUsage, next.latestUsage);
}

/** Whether two copies of one machine say the same thing. */
function sameMachine(previous: Machine, next: Machine): boolean {
    if (previous === next) return true;
    return previous.id === next.id
        && previous.seq === next.seq
        && previous.createdAt === next.createdAt
        && previous.updatedAt === next.updatedAt
        && previous.active === next.active
        && previous.activeAt === next.activeAt
        && previous.metadataVersion === next.metadataVersion
        && previous.daemonStateVersion === next.daemonStateVersion
        && previous.metadata === next.metadata
        && previous.daemonState === next.daemonState;
}

/** Whether two machine maps say the same thing — same rows, same values, nothing removed. */
function sameMachines(previous: Record<string, Machine>, next: Record<string, Machine>): boolean {
    const previousIds = Object.keys(previous);
    if (previousIds.length !== Object.keys(next).length) return false;
    for (const id of previousIds) {
        const nextMachine = next[id];
        if (!nextMachine || !sameMachine(previous[id], nextMachine)) return false;
    }
    return true;
}

/** Re-arm every LAN address recorded for one machine, when fresh evidence that it is present arrives. */
function rearmMachineLanCandidates(
    health: Record<string, CandidateHealth>,
    machineId: string,
    now: number,
): Record<string, CandidateHealth> | null {
    const prefix = `${machineId}|lan|`;
    let changed = false;
    const next = { ...health };
    for (const [key, value] of Object.entries(health)) {
        if (!key.startsWith(prefix)) continue;
        const rearmed = candidateRearmed(value, now);
        if (rearmed !== value) {
            next[key] = rearmed;
            changed = true;
        }
    }
    return changed ? next : null;
}

/**
 * Whether restarting this session would change its build — the one rule for every list.
 *
 * The baseline is the machine's own report, in this order: the build on disk (what a restart would
 * spawn), the build the daemon is running, the fields written by the daemon, and only last the
 * server's copy of the machine — which is the one that goes stale on its own, and the one this rule
 * used to be built on. A copy that is missing or old makes "the versions differ" false, so sessions
 * older than their machine read as up to date.
 *
 * A restart in flight hides the mark, and that is not a special case bolted on: the mark is about
 * the *build*, and the build only changes when the new process says so — which is after the restart,
 * not at the tap. Without this the row would say "needs a restart" for the whole of the restart it
 * is already doing, which is the contradiction this mark was fixed for once before.
 *
 * Exported because two lists draw this mark and each had its own idea of when: one had the rule and
 * the other had none, so the same session showed a restart in one list and nothing in the other.
 */
export function sessionNeedsRestart(
    session: Session,
    machines: Record<string, {
        metadata?: { happyCliVersion?: string } | null;
        daemonState?: { startedWithCliVersion?: string } | null;
    }>,
    daemonVersions: Record<string, { running: string; onDisk: string | null; restartRequired: boolean; at: number }> = {},
): boolean {
    const machineId = session.metadata?.machineId;
    if (!machineId) return false;
    if (sessionIsRestarting(session)) return false;
    const machine = machines[machineId];
    const sessionVersion = session.metadata?.version;
    const live = daemonVersions[machineId];
    const machineVersion = live?.onDisk
        ?? live?.running
        ?? machine?.daemonState?.startedWithCliVersion
        ?? machine?.metadata?.happyCliVersion;
    return !!(sessionVersion && machineVersion && sessionVersion !== machineVersion);
}

function buildSessionListViewData(
    sessions: Record<string, Session>,
    machines: Record<string, { metadata?: { happyCliVersion?: string } | null; daemonState?: { startedWithCliVersion?: string } | null }>,
    /**
     * The channels this device has, in the order it prefers them.
     *
     * Passed in rather than read here, because this function is given the pieces of the store it
     * builds from and not the store itself. What it is for is the one question this list asks about
     * a session and used to answer wrongly: whether anything is reaching it. It read the server's
     * `active` flag, so a session being served over the LAN while the server had not heard from it
     * was counted offline — in the same row that showed it online, and in the count directly above.
     */
    drivers: readonly ChannelDriver[] = [],
    /** What each machine says it wants a session to be; an archived want hides the row even
     *  before the session's own metadata says archived. */
    runtime: Readonly<Record<string, { desiredLifecycle?: string } | undefined>> = {},
): SessionListViewItem[] {
    /** Whether anything is reaching this session, from any channel, the way the rest of the App asks. */
    const reached = (session: Session) => resolveSessionReach(session.id, session.metadata?.machineId, drivers).online;

    // What this build produces, and what the last one produced, side by side.
    const previousRows = lastSessionRows;
    const previousGroups = lastGroupItems;
    const nextRows = new Map<string, SessionListRow>();
    const nextGroups = new Map<string, SessionListViewItem>();

    /**
     * The row for a session, which is the previous row whenever the session still draws the same.
     *
     * `online` is asked fresh rather than compared from the previous row: it is not a property of
     * the session alone — it reads the channels — and it can move without the session object
     * changing. The restart mark is not on the row at all: it depends on what the machine last
     * reported, which changes on its own schedule, and the row that draws it asks for it.
     */
    const sessionRow = (session: Session): SessionListRow => {
        const online = reached(session);
        const previous = previousRows.get(session.id);
        if (previous
            && sameListRowSession(previous.session, session)
            && previous.online === online) {
            nextRows.set(session.id, previous);
            return previous;
        }
        const row: SessionListRow = { type: 'session', session, online };
        nextRows.set(session.id, row);
        return row;
    };

    /**
     * A group header or divider, which is the previous one whenever it says the same thing.
     *
     * The key carries what the header draws, not just which project it is: the same project appears
     * once under the online sessions and again under each date it has sessions in, and those groups
     * can name different branches. Keyed by project alone, two such groups would keep handing each
     * other's object back and forth, and the list would be rebuilt on every call for no change.
     */
    const groupItem = <T extends SessionListViewItem>(key: string, item: T, same: (previous: T, next: T) => boolean = () => true): T => {
        const previous = previousGroups.get(key);
        if (previous && previous.type === item.type && same(previous as T, item)) {
            nextGroups.set(key, previous);
            return previous as T;
        }
        nextGroups.set(key, item);
        return item;
    };

    // Separate active, inactive and archived sessions. Archived rows leave the live list
    // entirely and are emitted at the end behind the archive divider; a stopped-but-live session
    // must never sort next to an archived one.
    const activeSessions: Session[] = [];
    const inactiveSessions: Session[] = [];
    const archivedSessions: Session[] = [];

    Object.values(sessions).forEach(original => {
        const runtimeEntry = runtime[original.id]
            ?? (original.sessionUid ? runtime[original.sessionUid] : undefined)
            ?? (original.serverSessionId ? runtime[original.serverSessionId] : undefined);
        const archived = isSessionArchived(original, runtimeEntry);
        // The row and everything downstream (menus, row styling, project grouping) read
        // `metadata.lifecycleState`; give them the archived fact the machine stated when the
        // session's own metadata predates the archive.
        let session = original;
        if (archived && original.metadata?.lifecycleState !== 'archived') {
            const cached = archivedSessionCache.get(original);
            if (cached) {
                session = cached;
            } else {
                session = { ...original, metadata: { ...(original.metadata ?? {}), lifecycleState: 'archived' } as Session['metadata'] };
                archivedSessionCache.set(original, session);
            }
        }
        if (archived) {
            archivedSessions.push(session);
        } else if (reached(session)) {
            activeSessions.push(session);
        } else {
            inactiveSessions.push(session);
        }
    });

    // Sort sessions by creation date (newest first).  Using createdAt instead of
    // updatedAt keeps relative ordering stable — project groups won't jump when a
    // session inside gets an update (e.g. draft, metadata sync).
    activeSessions.sort((a, b) => b.createdAt - a.createdAt);
    // Inactive sessions sort by last activity so the date headers make sense.
    inactiveSessions.sort((a, b) => sessionActivityAt(b) - sessionActivityAt(a));

    // Helper: emit a date group, inserting project-group headers with host sub-groups.
    const emitSessionGroup = (group: Session[]) => {
        const byProject = new Map<string, Session[]>();
        const standard: Session[] = [];

        for (const s of group) {
            let pp = s.metadata?.projectPath;
            if (pp) {
                // Normalize path: replace home dir with ~ so same projects
                // on different machines group together.
                const hd = s.metadata?.homeDir;
                if (hd && pp.startsWith(hd)) {
                    pp = '~' + pp.slice(hd.length);
                }
                const arr = byProject.get(pp) || [];
                arr.push(s);
                byProject.set(pp, arr);
            } else {
                standard.push(s);
            }
        }

        // Standard sessions sort by last activity for the date headers.
        standard.sort((a, b) => sessionActivityAt(b) - sessionActivityAt(a));
        for (const s of standard) {
            listData.push(sessionRow(s));
        }
        // Sort project groups by newest createdAt in each group (stable)
        const sortedProjects = [...byProject.entries()].sort(([, a], [, b]) => {
            const aOnline = a.some(reached);
            const bOnline = b.some(reached);
            if (aOnline !== bOnline) return aOnline ? -1 : 1;
            const aMax = Math.max(...a.map(s => s.createdAt));
            const bMax = Math.max(...b.map(s => s.createdAt));
            return bMax - aMax;
        });
        for (const [projectPath, sessions] of sortedProjects) {
            // Sub-group by host within this project
            const byHost = new Map<string, Session[]>();
            for (const s of sessions) {
                const host = s.metadata?.host ?? '';
                const arr = byHost.get(host) || [];
                arr.push(s);
                byHost.set(host, arr);
            }
            const homeDir = sessions[0]?.metadata?.homeDir;
            const branch = sessions.find(s => !!s.metadata?.branchName)?.metadata?.branchName
                        ?? sessions.find(s => !!s.metadata?.worktreeBranch)?.metadata?.worktreeBranch;
            listData.push(groupItem(
                `worktree:${projectPath}\u0000${homeDir ?? ''}\u0000${branch ?? ''}`,
                { type: 'worktree-group', projectPath, homeDir, branch },
            ));
            // Emit host sub-groups (sorted by newest session in each host)
            const sortedHosts = [...byHost.entries()].sort(([, a], [, b]) => {
                const aMax = Math.max(...a.map(s => s.createdAt));
                const bMax = Math.max(...b.map(s => s.createdAt));
                return bMax - aMax;
            });
            for (const [host, hostSessions] of sortedHosts) {
                // Main repo first, then worktrees
                hostSessions.sort((a, b) => {
                    const aWt = a.metadata?.isWorktree ?? true;
                    const bWt = b.metadata?.isWorktree ?? true;
                    if (aWt !== bWt) return aWt ? 1 : -1;
                    return b.createdAt - a.createdAt;
                });
                const onlineCount = hostSessions.filter(reached).length;
                const machineId = dominantMachineId(hostSessions);
                listData.push(groupItem(
                    `host:${projectPath}\u0000${host}\u0000${machineId ?? ''}\u0000${onlineCount}\u0000${hostSessions.length}`,
                    { type: 'host-group', projectPath, host, machineId, onlineCount, totalCount: hostSessions.length },
                ));
                for (const s of hostSessions) {
                    listData.push(sessionRow(s));
                }
            }
        }
    };

    // Build unified list view data
    const listData: SessionListViewItem[] = [];

    // Emit active sessions grouped by projectPath. Main repo first, then worktrees.
    // Sessions without projectPath stay in the active-sessions carousel.
    const emitProjectGroups = (sessions: Session[], toList: SessionListViewItem[]) => {
        const byProject = new Map<string, Session[]>();
        const noProject: Session[] = [];
        for (const s of sessions) {
            let pp = s.metadata?.projectPath;
            if (pp) {
                const hd = s.metadata?.homeDir;
                if (hd && pp.startsWith(hd)) {
                    pp = '~' + pp.slice(hd.length);
                }
                const arr = byProject.get(pp) || [];
                arr.push(s);
                byProject.set(pp, arr);
            } else {
                noProject.push(s);
            }
        }
        // Sort project groups by newest createdAt in each group (stable)
        const sortedProjects = [...byProject.entries()].sort(([, a], [, b]) => {
            const aOnline = a.some(reached);
            const bOnline = b.some(reached);
            if (aOnline !== bOnline) return aOnline ? -1 : 1;
            const aMax = Math.max(...a.map(s => s.createdAt));
            const bMax = Math.max(...b.map(s => s.createdAt));
            return bMax - aMax;
        });
        for (const [projectPath, projectSessions] of sortedProjects) {
            const homeDir = projectSessions[0]?.metadata?.homeDir;
            const branch = projectSessions.find(s => !!s.metadata?.branchName)?.metadata?.branchName
                        ?? projectSessions.find(s => !!s.metadata?.worktreeBranch)?.metadata?.worktreeBranch;
            toList.push(groupItem(
                `worktree:${projectPath}\u0000${homeDir ?? ''}\u0000${branch ?? ''}`,
                { type: 'worktree-group', projectPath, homeDir, branch },
            ));
            // Sub-group by host
            const byHost = new Map<string, Session[]>();
            for (const s of projectSessions) {
                const host = s.metadata?.host ?? '';
                const arr = byHost.get(host) || [];
                arr.push(s);
                byHost.set(host, arr);
            }
            const sortedHosts = [...byHost.entries()].sort(([, a], [, b]) => {
                const aMax = Math.max(...a.map(s => s.createdAt));
                const bMax = Math.max(...b.map(s => s.createdAt));
                return bMax - aMax;
            });
            for (const [host, hostSessions] of sortedHosts) {
                hostSessions.sort((a, b) => {
                    const aWt = a.metadata?.isWorktree ?? true;
                    const bWt = b.metadata?.isWorktree ?? true;
                    if (aWt !== bWt) return aWt ? 1 : -1;
                    return b.createdAt - a.createdAt;
                });
                const onlineCount = hostSessions.filter(reached).length;
                const machineId = dominantMachineId(hostSessions);
                toList.push(groupItem(
                    `host:${projectPath}\u0000${host}\u0000${machineId ?? ''}\u0000${onlineCount}\u0000${hostSessions.length}`,
                    { type: 'host-group', projectPath, host, machineId, onlineCount, totalCount: hostSessions.length },
                ));
                for (const s of hostSessions) {
                    toList.push(sessionRow(s));
                }
            }
        }
        return noProject;
    };
    const activeNoProject = emitProjectGroups(activeSessions, listData);
    if (activeNoProject.length > 0) {
        listData.push(groupItem(
            'active-sessions',
            { type: 'active-sessions', sessions: activeNoProject },
            (previous, next) => previous.sessions.length === next.sessions.length
                && previous.sessions.every((session, index) => sameListRowSession(session, next.sessions[index])),
        ));
    }

    // Group inactive sessions by date
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const yesterday = new Date(today.getTime() - 24 * 60 * 60 * 1000);

    /** "Today", "Yesterday" or "N days ago" above a date's rows. */
    const dateHeaderTitle = (date: Date): string => {
        const day = new Date(date.getFullYear(), date.getMonth(), date.getDate());
        if (day.getTime() === today.getTime()) {
            return 'Today';
        }
        if (day.getTime() === yesterday.getTime()) {
            return 'Yesterday';
        }
        const diffDays = Math.floor((today.getTime() - day.getTime()) / (1000 * 60 * 60 * 24));
        return `${diffDays} days ago`;
    };

    let currentDateGroup: Session[] = [];
    let currentDateString: string | null = null;

    for (const session of inactiveSessions) {
        const sessionDate = new Date(sessionActivityAt(session));
        const dateString = sessionDate.toDateString();

        if (currentDateString !== dateString) {
            // Process previous group
            if (currentDateGroup.length > 0 && currentDateString) {
                const headerTitle = dateHeaderTitle(new Date(currentDateString));
                listData.push(groupItem(`header:${headerTitle}`, { type: 'header', title: headerTitle }));
                emitSessionGroup(currentDateGroup);
            }

            // Start new group
            currentDateString = dateString;
            currentDateGroup = [session];
        } else {
            currentDateGroup.push(session);
        }
    }

    // Process final group
    if (currentDateGroup.length > 0 && currentDateString) {
        const headerTitle = dateHeaderTitle(new Date(currentDateString));
        listData.push(groupItem(`header:${headerTitle}`, { type: 'header', title: headerTitle }));
        emitSessionGroup(currentDateGroup);
    }

    // The archived section sits below every live and offline group, newest activity first, so it
    // has one consistent place on every client. The rows stay in the data whether or not the App
    // that archived the session is the one looking at it.
    if (archivedSessions.length > 0) {
        listData.push(groupItem('archive-header', { type: 'archive-header' }));
        archivedSessions.sort((a, b) => sessionActivityAt(b) - sessionActivityAt(a));
        for (const session of archivedSessions) {
            listData.push(sessionRow(session));
        }
    }

    // Every row above was taken from the last build when it still says the same thing. If that
    // holds for all of them, this build says nothing new either, and the last array is returned as
    // it was: a snapshot reader compares by identity, so an identical array stops the redraw
    // before it starts.
    const previous = lastListViewData;
    const unchanged = previous !== null
        && previous.length === listData.length
        && listData.every((item, index) => item === previous[index]);

    const result = unchanged && previous !== null ? previous : listData;
    lastSessionRows = nextRows;
    lastGroupItems = nextGroups;
    lastListViewData = result;
    return result;
}

/**
 * The two slices a machine's published addresses live in.
 *
 * Narrower than the whole store on purpose: these reducers are used both by the actions that take a
 * single parsed endpoint and by the log replay, which applies a blob of them as it walks a machine's
 * entries — and it must be the *same* rule in both, or the same claim would mean two things
 * depending on which channel carried it.
 */
type EndpointSlices = Pick<StorageState, 'lanEndpoints' | 'relayEndpoints'>;

/** The change to make, or null when the endpoint says nothing new. */
function reduceLanEndpoint(
    state: EndpointSlices,
    machineId: string,
    endpoint: { baseUrls: string[]; at: number } | null,
): Partial<EndpointSlices> | null {
    const change = advanceLanEndpoint(state.lanEndpoints[machineId], endpoint);
    if (change.kind === 'none') return null;
    if (change.kind === 'clear') {
        const { [machineId]: _gone, ...rest } = state.lanEndpoints;
        return { lanEndpoints: rest };
    }
    return { lanEndpoints: { ...state.lanEndpoints, [machineId]: change.endpoint } };
}

function reduceRelayEndpoint(
    state: EndpointSlices,
    machineId: string,
    endpoint: RelayEndpoint | null,
): Partial<EndpointSlices> | null {
    const change = advanceRelayEndpoint(state.relayEndpoints[machineId], endpoint);
    if (change.kind !== 'set') return null;
    const next = { ...state.relayEndpoints, [machineId]: change.endpoint };
    saveRelayEndpoints(next);
    return { relayEndpoints: next };
}

/**
 * The facts a channel can change about a session.
 *
 * If two answers agree on all of them, the session did not move: its presence is derived from
 * `active`/`activeAt` alone, and every other field of the stored object is a merge of this answer
 * with local choices that did not change either. That is the test used both to skip a whole
 * refresh and to keep the per-session object when only one session in the batch changed.
 */
type WireSession = Omit<Session, 'presence'> & { presence?: "online" | number };

function sameWireSession(a: WireSession, b: WireSession): boolean {
    return a.active === b.active
        && a.activeAt === b.activeAt
        && a.thinking === b.thinking
        && a.thinkingAt === b.thinkingAt
        && a.metadataVersion === b.metadataVersion
        && a.agentStateVersion === b.agentStateVersion
        && a.updatedAt === b.updatedAt
        && a.lastMessageAt === b.lastMessageAt
        && a.seq === b.seq
        // The lineage name is lifted out of the metadata ciphertext, so it can arrive while every
        // versioned field stays put — a machine that only learned the uid, or a metadata payload
        // that decrypted later. Without this the row keeps the old value and a deletion recorded
        // against the uid would have nothing to match.
        && (a.sessionUid ?? null) === (b.sessionUid ?? null)
        && (a.restartingAt ?? null) === (b.restartingAt ?? null);
}

/**
 * Per-key projections of the two hot maps.
 *
 * `sessionMessages` lives only here, not in the zustand state: the message actions below read and
 * write these keys directly, so appending a message no longer replaces a whole map (and no longer
 * runs every selector in the App) — it wakes the chat of that session and nothing else.
 *
 * `sessions` lives here too. The actions write those keys directly, the list is recomputed once
 * per flush from `snapshot()`, and a row subscribes to its own session — so an update to one
 * session no longer runs every selector in the App.
 */
export const sessionLive = new KeyedStore<Session>();
export const sessionMessagesLive = new KeyedStore<SessionMessages>();
/**
 * The working tree of each session, as its CLI publishes it.
 *
 * Written whenever a machine reports a change, read by the badges on a few screens. A keyed store
 * because the map is not drawn as a whole: one session's tree changing must not wake the others,
 * and a git poll must not wake the chat.
 */
export const sessionGitStatusLive = new KeyedStore<GitStatus | null>();

/**
 * A store snapshot with the sessions map folded back in.
 *
 * The channel layer was written against one object holding both the channel facts and the
 * sessions they are resolved for, and that shape is still the clearest way to build it: the
 * drivers read `session()` out of the same snapshot as `socketStatus`. Sessions no longer live in
 * the zustand state, so this is where they are added back for those calls.
 */
function withSessions(state: StorageState): StorageState & { sessions: Record<string, Session> } {
    return { ...state, sessions: sessionLive.snapshot() };
}


export const storage = create<StorageState>()((set, get) => {
    let { settings, version } = loadSettings();
    let localSettings = loadLocalSettings();
    let purchases = loadPurchases();
    let profile = loadProfile();
    let sessionDrafts = loadSessionDrafts();
    const initialUnreadSessions = loadUnreadSessions();
    let sessionPermissionModes = loadSessionPermissionModes();
    let sessionModelModes = loadSessionModelModes();
    let sessionMaxModes = loadSessionMaxModes();
    return {
        settings,
        settingsVersion: version,
        localSettings,
        purchases,
        profile,
        machines: {},
        // (the derived session list lives in `sessionListViewDataLive`, not here)
        lanSightings: {},
        relayEndpoints: loadRelayEndpoints(),
        relayRoutes: loadRelayRoutes(),
        lanEndpoints: {},
        candidateHealth: {},
        relayDirectory: {},
        relayUnknownTags: [],
        relayHubConnected: false,
        lanNetworkAvailable: initialLocalNetworkAvailable(),
        daemonSockets: {},
        daemonSessionList: {},
        sessionRuntime: {},
        deletedSessions: loadDeletedSessions(),
        deletedSessionUids: loadDeletedSessionUids(),
        daemonVersions: {},
        machineCapabilities: loadMachineCapabilities(),
        channelOverride: {},
        artifacts: {},  // Initialize artifacts
        friends: {},  // Initialize relationships cache
        users: {},  // Initialize global user cache
        feedItems: [],  // Initialize feed items list
        feedHead: null,
        feedTail: null,
        feedHasMore: false,
        feedLoaded: false,  // Initialize as false
        friendsLoaded: false,  // Initialize as false
        outbox: {},
        realtimeStatus: 'disconnected',
        realtimeMode: 'idle',
        socketStatus: 'disconnected',
        socketLastConnectedAt: null,
        socketLastDisconnectedAt: null,
        isDataReady: false,
        unreadSessionIds: initialUnreadSessions,
        visibleSessionId: null,
        nativeUpdateStatus: null,
        isMutableToolCall: (sessionId: string, callId: string) => {
            const sessionMessages = sessionMessagesLive.get(sessionId);
            if (!sessionMessages) {
                return true;
            }
            const toolCall = sessionMessages.reducerState.toolIdToMessageId.get(callId);
            if (!toolCall) {
                return true;
            }
            const toolCallMessage = sessionMessages.messagesMap[toolCall];
            if (!toolCallMessage || toolCallMessage.kind !== 'tool-call') {
                return true;
            }
            return toolCallMessage.tool?.name ? isMutableTool(toolCallMessage.tool?.name) : true;
        },
        finalizeRunningTools: (sessionId: string) => {
            const sessionMessages = sessionMessagesLive.get(sessionId);
            if (!sessionMessages) return;

            const now = Date.now();
            let anyChanged = false;
            const newMessagesMap = { ...sessionMessages.messagesMap };

            for (const [id, msg] of Object.entries(newMessagesMap)) {
                if (msg.kind === 'tool-call' && msg.tool?.state === 'running') {
                    newMessagesMap[id] = {
                        ...msg,
                        tool: { ...msg.tool, state: 'completed', completedAt: now },
                    };
                    // Mirror into reducerState so incremental processing stays consistent
                    const reducerMsg = sessionMessages.reducerState.messages.get(id);
                    if (reducerMsg?.tool) {
                        reducerMsg.tool.state = 'completed';
                        reducerMsg.tool.completedAt = now;
                    }
                    anyChanged = true;
                }
            }

            if (!anyChanged) return;

            sessionMessagesLive.set(sessionId, { ...sessionMessages, messagesMap: newMessagesMap });
        },
        /**
         * After a successful lazy-content RPC fetch, replace the truncated tool input
         * with the full args and clear the lazyContent flag in both the message map
         * and the reducer state. Returns true when the message was found and updated.
         */
        resolveToolCallLazyContent: (sessionId: string, messageId: string, fullInput: Record<string, unknown>): boolean => {
            const sessionMessages = sessionMessagesLive.get(sessionId);
            if (!sessionMessages) return false;

            const msg = sessionMessages.messagesMap[messageId];
            if (!msg || msg.kind !== 'tool-call') return false;

            const updatedTool = { ...msg.tool, input: fullInput, lazyContent: false };
            const updatedMsg = { ...msg, tool: updatedTool };

            // Mirror into reducerState so the next cache save persists the full content
            const reducerMsg = sessionMessages.reducerState.messages.get(messageId);
            if (reducerMsg?.tool) {
                reducerMsg.tool.input = fullInput;
                reducerMsg.tool.lazyContent = false;
            }

            sessionMessagesLive.set(sessionId, {
                ...sessionMessages,
                messagesMap: { ...sessionMessages.messagesMap, [messageId]: updatedMsg },
                messages: sessionMessages.messages.map(m => m.id === messageId ? updatedMsg : m),
            });
            return true;
        },
        /**
         * After a successful lazy-content RPC fetch, replace the truncated tool result
         * with the full result and remove the _lazyResult marker. Returns true when updated.
         */
        resolveToolCallLazyResult: (sessionId: string, messageId: string, fullResult: unknown): boolean => {
            const sessionMessages = sessionMessagesLive.get(sessionId);
            if (!sessionMessages) return false;

            const msg = sessionMessages.messagesMap[messageId];
            if (!msg || msg.kind !== 'tool-call') return false;

            const updatedTool = { ...msg.tool, result: fullResult };
            const updatedMsg = { ...msg, tool: updatedTool };

            const reducerMsg = sessionMessages.reducerState.messages.get(messageId);
            if (reducerMsg?.tool) {
                reducerMsg.tool.result = fullResult;
            }

            sessionMessagesLive.set(sessionId, {
                ...sessionMessages,
                messagesMap: { ...sessionMessages.messagesMap, [messageId]: updatedMsg },
                messages: sessionMessages.messages.map(m => m.id === messageId ? updatedMsg : m),
            });
            return true;
        },
        getActiveSessions: () => {
            const state = get();
            const sessions = sessionLive.snapshot();
            // "Active" here feeds the voice hooks — a session that has gone away, and one that has
            // come back — so it has to mean what the rest of the App means by online, not what the
            // server last managed to hear.
            const drivers = channelDrivers({ ...state, sessions }, state.localSettings.channelPriority);
            return Object.values(sessions).filter(s => resolveSessionReach(s.id, s.metadata?.machineId, drivers).online);
        },
        applySessions: (offered: (Omit<Session, 'presence'> & { presence?: "online" | number })[], fullRefresh?: boolean) => set((state) => {
            // The sessions map lives in the keyed store; this action is one of its writers. The
            // list and the channel answers are recomputed once per flush by the subscription
            // below, so a list refresh does not have to wake the zustand store at all.
            const heldSessions = sessionLive.snapshot();
            // A session this device deleted is not offered again by any channel. Both sources lag
            // the deletion while it reaches them — a machine's catalog keeps listing a row until
            // its own delete is written, and the server keeps serving one until that deletion is
            // replayed to it — and re-adding the row here would undo what the person asked for.
            const heldByUid = new Map<string, Session>();
            for (const held of Object.values(heldSessions)) {
                if (held.sessionUid !== undefined) {
                    heldByUid.set(held.sessionUid, held);
                }
            }
            const sessions = offered
                .filter((session) => {
                    if (state.deletedSessions[session.id] !== undefined) return false;
                    // The same conversation under a name the server issued after the delete.
                    const uid = session.sessionUid ?? session.metadata?.sessionUid;
                    return uid === undefined || state.deletedSessionUids[uid] === undefined;
                })
                .map((session) => {
                    // A local-first row is keyed by uid. When the server's record for the same
                    // lineage arrives, fold it into that row instead of creating a second one
                    // under the server's name; the server id becomes an attribute used by the
                    // server channel alone.
                    const uid = session.sessionUid ?? session.metadata?.sessionUid;
                    const alias = uid !== undefined ? heldByUid.get(uid) : undefined;
                    if (!alias || alias.id === session.id || alias.origin !== 'daemon') {
                        return session;
                    }
                    return {
                        ...session,
                        id: alias.id,
                        serverSessionId: session.id,
                        // Keep the row machine-owned across full refreshes; the server's list is
                        // one source for it, not the only one that may have told us about it.
                        ...(alias.origin !== undefined ? { origin: alias.origin } : {}),
                        ...(alias.daemonTag !== undefined ? { daemonTag: alias.daemonTag } : {}),
                    };
                });
            // A delta that says nothing new must cost nothing: this runs for every list refresh
            // and used to be reached every two seconds by the activity heartbeat. Compare the
            // fields the merge below can change before touching MMKV, the list, or the store.
            if (!fullRefresh && sessions.every((session) => {
                const existing = heldSessions[session.id];
                return existing !== undefined && sameWireSession(existing, session);
            })) {
                return state;
            }

            // Drafts: only from MMKV on initial load. Permission/model: read MMKV every time so restart/refresh keeps selection (metadata first, then existing, then MMKV, then server).
            const savedDrafts = Object.keys(heldSessions).length === 0 ? sessionDrafts : {};
            const savedPermissionModes = loadSessionPermissionModes();
            const savedModelModes = loadSessionModelModes();
            const savedMaxModes = loadSessionMaxModes();
            const savedServiceTiers = loadSessionServiceTiers();
            const savedProfileIds = loadSessionProfileIds();
            const savedSmartProfileIds = loadSessionSmartProfileIds();
            const savedSandboxIsolations = loadSessionSandboxIsolations();

            // Full refresh replaces server-held rows, but keeps machine-owned local-first rows
            // (keyed by their public uid or still pending in the roster). A daemon-origin row
            // keyed by a server id is the server's record and must be replaced or dropped by the
            // server's answer — keeping every origin:'daemon' row forever let deleted sessions
            // linger. Delta refresh merges as before.
            const mergedSessions: Record<string, Session> = fullRefresh
                ? Object.fromEntries(Object.entries(heldSessions).filter(([, session]) => (
                    retainDaemonSessionOnFullRefresh(session, state.daemonSessionList)
                )))
                : { ...heldSessions };

            const nextUnread: Record<string, true> = { ...state.unreadSessionIds };
            let unreadChanged = false;
            // Update sessions with calculated presence using centralized resolver
            sessions.forEach(session => {
                // One changed session used to rebuild every offered session's object, because the
                // batch only gets here when *something* in it moved. Keeping the untouched ones
                // is what lets a write wake the row and the chat of the session it is about, and
                // nothing else: identity is what the per-key stores below watch.
                const current = fullRefresh ? undefined : heldSessions[session.id];
                if (current && sameWireSession(current, session)) {
                    return;
                }

                // New iOS's unread rule: a session that was working (or awaiting permission) and
                // is now idle while the reader is elsewhere has history they have not seen. A dot
                // on its row is the cue to open it. Never mark the session that is on screen.
                const previous = heldSessions[session.id];
                if (previous
                    && session.id !== state.visibleSessionId
                    && (previous.thinking || Object.keys(previous.agentState?.requests ?? {}).length > 0)
                    && !session.thinking
                    && session.active
                    && Object.keys(session.agentState?.requests ?? {}).length === 0
                    && nextUnread[session.id] === undefined) {
                    nextUnread[session.id] = true;
                    unreadChanged = true;
                }

                // Use centralized resolver for consistent state management
                const presence = resolveSessionOnlineState(session);

                // Draft: existing || saved || session. Permission: same as model — user's explicit local choice
                // (existing/saved) takes priority over server-pushed metadata so an ACP permission change in the UI
                // is not immediately overwritten by config_options_update / current_mode_update from the agent.
                const existingDraft = fullRefresh ? undefined : heldSessions[session.id]?.draft;
                const savedDraft = savedDrafts[session.id];
                const existingPermissionMode = fullRefresh ? undefined : heldSessions[session.id]?.permissionMode;
                const savedPermissionMode = savedPermissionModes[session.id];
                const defaultPermissionMode: PermissionModeKey = isSandboxEnabled(session.metadata) ? 'bypassPermissions' : 'default';
                const metadataPermission = session.metadata?.currentOperatingModeCode?.trim();
                const resolvedPermissionMode: PermissionModeKey =
                    (existingPermissionMode && existingPermissionMode !== 'default' ? existingPermissionMode : undefined) ??
                    (savedPermissionMode && savedPermissionMode !== 'default' ? savedPermissionMode : undefined) ??
                    (metadataPermission && metadataPermission !== 'default' ? metadataPermission : undefined) ??
                    (session.permissionMode && session.permissionMode !== 'default' ? session.permissionMode : undefined) ??
                    (metadataPermission ? metadataPermission : undefined) ??
                    defaultPermissionMode;
                const existing = fullRefresh ? undefined : heldSessions[session.id];
                const metadataModel = session.metadata?.currentModelCode?.trim();
                const existingModelMode = existing?.modelMode;
                const savedModelMode = savedModelModes[session.id];
                // User's explicit local choice (existingModelMode / savedModelMode) takes priority over
                // server-pushed metadata so a model change in the UI is not immediately overwritten.
                // metadataModel (what the agent is currently running) is used only as a fallback.
                //
                const resolvedModelMode =
                    existingModelMode ?? savedModelMode ?? (metadataModel && metadataModel !== '' ? metadataModel : undefined) ?? session.modelMode ?? undefined;
                const existingMaxMode = existing?.maxMode;
                const savedMaxMode = savedMaxModes[session.id];
                const metadataMaxMode = session.metadata?.currentMaxMode;
                const resolvedMaxMode =
                    existingMaxMode !== undefined && existingMaxMode !== null
                        ? existingMaxMode
                        : savedMaxMode !== undefined
                            ? savedMaxMode
                            : metadataMaxMode !== undefined
                                ? metadataMaxMode
                                : session.maxMode ?? undefined;
                const existingServiceTier = existing?.serviceTier;
                const savedServiceTier = savedServiceTiers[session.id];
                const resolvedServiceTier =
                    existingServiceTier !== undefined
                        ? existingServiceTier
                        : savedServiceTier !== undefined
                            ? savedServiceTier
                            : session.serviceTier;
                const existingProfileId = existing?.profileId;
                const savedProfileId = savedProfileIds[session.id];
                // '__none__' sentinel means user explicitly chose 'No Profile'.
                // A local choice (in memory or persisted) wins over the metadata the CLI published
                // for an older profile; on a full refresh `existing` is absent, so the persisted
                // map is the only local memory there is. Do NOT fall back to metadata after
                // '__none__': that would undo an explicit "No Profile" choice.
                const savedIsNone = savedProfileId === '__none__';
                const metadataProfileId = session.metadata?.profileId ?? undefined;
                const resolvedProfileId = existingProfileId !== undefined
                    ? existingProfileId
                    : savedIsNone
                        ? null
                        : savedProfileId ?? metadataProfileId ?? session.profileId ?? undefined;
                const existingSmartProfileId = existing?.smartProfileId;
                const savedSmartProfileId = savedSmartProfileIds[session.id];
                const savedSmartIsNone = savedSmartProfileId === '__none__';
                const metadataSmartProfileId = session.metadata?.currentSmartProfileId ?? undefined;
                const resolvedSmartProfileId = existingSmartProfileId !== undefined
                    ? existingSmartProfileId
                    : savedSmartIsNone
                        ? null
                        : savedSmartProfileId ?? metadataSmartProfileId ?? session.smartProfileId ?? undefined;
                const existingThinkingLevel = heldSessions[session.id]?.thinkingLevel;
                const resolvedThinkingLevel = existingThinkingLevel !== undefined
                    ? existingThinkingLevel
                    : session.thinkingLevel;
                // Sandbox isolation: local preference > metadata
                const existingSandboxIsolation = heldSessions[session.id]?.sandboxIsolation;
                const savedSandboxIsolation = savedSandboxIsolations[session.id];
                const metadataSandboxIsolation = session.metadata?.currentSandboxIsolation
                    ?? (isSandboxEnabled(session.metadata)
                        ? (session.metadata?.sandbox as Record<string, unknown> | null)?.sessionIsolation as string | undefined
                        : undefined);
                const resolvedSandboxIsolation = existingSandboxIsolation ?? savedSandboxIsolation ?? metadataSandboxIsolation ?? undefined;
                // todos: derived by replay (reducer) when messages load; not synced to server. Preserve here so
                // list fetches do not overwrite; replay will update session.todos when that session's messages load.
                const existingTodos = existing?.todos;
                const resolvedTodos = existingTodos ?? session.todos ?? undefined;
                // Not from the server at all: this is what the machine pushed over its own channel,
                // and a sessions fetch carries no opinion about it — so a fetch keeps what is held,
                // or the field would be wiped every time one ran, and a restart lasts longer than
                // the gap between fetches.
                //
                // The payload wins when it *does* have an opinion, which is how a push is carried
                // in: including an explicit null, which is the machine calling a restart off. Reading
                // it the other way round would make that clear arrive and be ignored.
                const resolvedRestartingAt = session.restartingAt !== undefined
                    ? session.restartingAt
                    : existing?.restartingAt ?? null;
                mergedSessions[session.id] = {
                    ...session,
                    presence,
                    // The uid lives in metadata, which is the only channel that can carry it: the
                    // server stores it encrypted and never sees it. Lift it onto the row so it is
                    // persisted with the list cache and available without decrypting again. A
                    // refresh that could not decrypt metadata must not erase an id already held —
                    // absence is "not said this time", not "there is none".
                    sessionUid: session.sessionUid ?? session.metadata?.sessionUid ?? heldSessions[session.id]?.sessionUid,
                    draft: existingDraft || savedDraft || session.draft || null,
                    permissionMode: resolvedPermissionMode,
                    modelMode: resolvedModelMode,
                    maxMode: resolvedMaxMode,
                    thinkingLevel: resolvedThinkingLevel,
                    serviceTier: resolvedServiceTier,
                    profileId: resolvedProfileId,
                    smartProfileId: resolvedSmartProfileId,
                    sandboxIsolation: resolvedSandboxIsolation,
                    todos: resolvedTodos,
                    restartingAt: resolvedRestartingAt
                };
            });

            // Process AgentState updates for sessions that already have messages loaded. Only the
            // session whose agent state moved is written; a plain list refresh writes nothing.
            sessions.forEach(session => {
                // On full refresh, old state doesn't exist; skip AgentState diff.
                const oldSession = fullRefresh ? undefined : heldSessions[session.id];
                const newSession = mergedSessions[session.id];

                // Check if sessionMessages exists AND agentStateVersion is newer
                const existingSessionMessages = sessionMessagesLive.get(session.id);
                if (existingSessionMessages && newSession.agentState &&
                    (!oldSession || newSession.agentStateVersion > (oldSession.agentStateVersion || 0))) {

                    // Check for NEW permission requests before processing
                    const currentRealtimeSessionId = getCurrentRealtimeSessionId();
                    const voiceSession = getVoiceSession();

                    // console.log('[REALTIME DEBUG] Permission check:', {
                    //     currentRealtimeSessionId,
                    //     sessionId: session.id,
                    //     match: currentRealtimeSessionId === session.id,
                    //     hasVoiceSession: !!voiceSession,
                    //     oldRequests: Object.keys(oldSession?.agentState?.requests || {}),
                    //     newRequests: Object.keys(newSession.agentState?.requests || {})
                    // });

                    if (currentRealtimeSessionId === session.id && voiceSession) {
                        const oldRequests = oldSession?.agentState?.requests || {};
                        const newRequests = newSession.agentState?.requests || {};

                        // Find NEW permission requests only
                        for (const [requestId, request] of Object.entries(newRequests)) {
                            if (!oldRequests[requestId]) {
                                // This is a NEW permission request
                                const toolName = request.tool;
                                // console.log('[REALTIME DEBUG] Sending permission notification for:', toolName);
                                voiceSession.sendTextMessage(
                                    `Claude is requesting permission to use the ${toolName} tool`
                                );
                            }
                        }
                    }

                    // If the agent state cleared all requests (turn end / mode switch),
                    // cancel any stale pending-permission messages. Only trigger on a
                    // real transition: previously had requests → now empty.
                    const oldRequestCnt = Object.keys(oldSession?.agentState?.requests ?? {}).length;
                    const newRequestCnt = Object.keys(newSession.agentState?.requests ?? {}).length;
                    if (oldRequestCnt > 0 && newRequestCnt === 0) {
                        for (const msg of Object.values(existingSessionMessages.messagesMap)) {
                            if (msg.kind === 'tool-call' && msg.tool?.permission?.status === 'pending') {
                                msg.tool.permission.status = 'canceled';
                            }
                        }
                    }

                    // Process new AgentState through reducer
                    const reducerResult = reducer(existingSessionMessages.reducerState, [], newSession.agentState);
                    const processedMessages = reducerResult.messages;

                    // Always update the session messages, even if no new messages were created
                    // This ensures the reducer state is updated with the new AgentState
                    const mergedMessagesMap = { ...existingSessionMessages.messagesMap };
                    processedMessages.forEach(message => {
                        mergedMessagesMap[message.id] = keepMessageIdentity(message, mergedMessagesMap[message.id]);
                    });

                    const visible = visibleWindow(
                        Object.values(mergedMessagesMap).sort((a, b) => b.createdAt - a.createdAt)
                    );

                    sessionMessagesLive.set(session.id, {
                        messages: visible.messages,
                        messagesMap: visible.messagesMap,
                        reducerState: existingSessionMessages.reducerState,
                        isLoaded: existingSessionMessages.isLoaded,
                        oldestSeq: existingSessionMessages.oldestSeq,
                        newestSeq: existingSessionMessages.newestSeq,
                        cachedBitmap: existingSessionMessages.cachedBitmap,
                        hasOlderMessages: existingSessionMessages.hasOlderMessages,
                        isLoadingOlder: existingSessionMessages.isLoadingOlder,
                        isFetching: existingSessionMessages.isFetching,
                    });

                    // IMPORTANT: Copy latestUsage from reducerState to Session for immediate availability
                    if (existingSessionMessages.reducerState.latestUsage) {
                        mergedSessions[session.id] = {
                            ...mergedSessions[session.id],
                            latestUsage: { ...existingSessionMessages.reducerState.latestUsage }
                        };
                    }
                }
            });

            // Update project manager with current sessions and machines
            const machineMetadataMap = new Map<string, any>();
            Object.values(state.machines).forEach(machine => {
                if (machine.metadata) {
                    machineMetadataMap.set(machine.id, machine.metadata);
                }
            });
            projectManager.updateSessions(Object.values(mergedSessions), machineMetadataMap);

            // Entries that did not move keep their identity, so this wakes only the keys that
            // changed. The list rebuild rides the flush, not this call.
            sessionLive.replaceAll(mergedSessions);
            if (unreadChanged) {
                saveUnreadSessions(nextUnread);
                return { ...state, unreadSessionIds: nextUnread };
            }
            return state;
        }),
        applyReady: () => set((state) => ({ ...state, isDataReady: true })),
        setVisibleSession: (sessionId: string | null) => set((state) => (
            state.visibleSessionId === sessionId ? state : { ...state, visibleSessionId: sessionId }
        )),
        markSessionRead: (sessionId: string) => {
            const current = get();
            if (current.unreadSessionIds[sessionId] === undefined) return;
            const next = { ...current.unreadSessionIds };
            delete next[sessionId];
            saveUnreadSessions(next);
            set((state) => ({ ...state, unreadSessionIds: next }));
        },
        applyMessages: (sessionId: string, messages: NormalizedMessage[]) => {
            bump('storeWrites');
            bump('messagesApplied', messages.length);
            let changed = new Set<string>();
            let hasReadyEvent = false;
            set((state) => {

                // Resolve session messages state
                const existingSession = sessionMessagesLive.get(sessionId) || {
                    messages: [],
                    messagesMap: {},
                    reducerState: createReducer(),
                    isLoaded: false,
                    oldestSeq: 0,
                    newestSeq: 0,
                    cachedBitmap: 0,
                    hasOlderMessages: false,
                    isLoadingOlder: false,
                    isFetching: false,
                };

                // Get the session's agentState if available
                const session = sessionLive.get(sessionId);
                const agentState = session?.agentState;

                // Messages are already normalized, no need to process them again
                const normalizedMessages = withoutSubagentSidechains(session, messages);

                // Run reducer with agentState
                const reducerResult = reducer(existingSession.reducerState, normalizedMessages, agentState);
                const processedMessages = reducerResult.messages;
                // Use reducer's own changed set (only newly created messages, not all messages)
                for (const id of reducerResult.changed) {
                    changed.add(id);
                }
                if (reducerResult.hasReadyEvent) {
                    hasReadyEvent = true;
                }

                // Merge messages
                const mergedMessagesMap = { ...existingSession.messagesMap };
                processedMessages.forEach(message => {
                    mergedMessagesMap[message.id] = keepMessageIdentity(message, mergedMessagesMap[message.id]);
                });

                // Convert to array and sort by createdAt, dropping stand-ins the window excludes
                const visible = visibleWindow(
                    Object.values(mergedMessagesMap).sort((a, b) => b.createdAt - a.createdAt)
                );

                // Update session with todos and latestUsage
                // IMPORTANT: We extract latestUsage from the mutable reducerState and copy it to the Session object
                // This ensures latestUsage is available immediately on load, even before messages are fully loaded
                const needsUpdate = (reducerResult.todos !== undefined || reducerResult.tasks !== undefined || existingSession.reducerState.latestUsage) && session;

                if (needsUpdate) {
                    sessionLive.set(sessionId, {
                        ...session,
                        ...(reducerResult.todos !== undefined && { todos: reducerResult.todos }),
                        ...(reducerResult.tasks !== undefined && { tasks: reducerResult.tasks }),
                        // Copy latestUsage from reducerState to make it immediately available
                        latestUsage: existingSession.reducerState.latestUsage ? {
                            ...existingSession.reducerState.latestUsage
                        } : session.latestUsage
                    });
                }

                sessionMessagesLive.set(sessionId, {
                    ...existingSession,
                    messages: visible.messages,
                    messagesMap: visible.messagesMap,
                    reducerState: existingSession.reducerState, // Explicitly include the mutated reducer state
                    // A live push for a session the reader has not opened creates a one-message
                    // window. It is not a loaded conversation: the cache save guard uses this flag
                    // to refuse overwriting the durable window with that slice. Fetch/hydrate paths
                    // mark the window loaded once it actually represents the conversation.
                });

                // A message append is not a list event: the two keyed stores carry everything it
                // changed, and the zustand state is left exactly as it was.
                return state;
            });

            return { changed: Array.from(changed), hasReadyEvent };
        },
        applyMessagesLoaded: (sessionId: string) => set((state) => {
            const existingSession = sessionMessagesLive.get(sessionId);

            if (!existingSession) {
                // First time loading - check for AgentState
                const session = sessionLive.get(sessionId);
                const agentState = session?.agentState;

                // Create new reducer state
                const reducerState = createReducer();

                // Process AgentState if it exists
                const messagesMap: Record<string, Message> = {};
                if (agentState) {
                    // Process AgentState through reducer to get initial permission messages
                    const reducerResult = reducer(reducerState, [], agentState);
                    for (const message of reducerResult.messages) {
                        messagesMap[message.id] = message;
                    }
                }

                const visible = visibleWindow(
                    Object.values(messagesMap).sort((a, b) => b.createdAt - a.createdAt)
                );

                sessionMessagesLive.set(sessionId, {
                    reducerState,
                    messages: visible.messages,
                    messagesMap: visible.messagesMap,
                    isLoaded: true,
                    oldestSeq: 0,
                    newestSeq: 0,
                    cachedBitmap: 0,
                    hasOlderMessages: false,
                    isLoadingOlder: false,
                    isFetching: false,
                });

                // Extract latestUsage from reducerState if available and update session
                if (session && reducerState.latestUsage) {
                    sessionLive.set(sessionId, {
                        ...session,
                        latestUsage: { ...reducerState.latestUsage }
                    });
                }
                return state;
            }

            sessionMessagesLive.set(sessionId, {
                ...existingSession,
                isLoaded: true,
                isFetching: false,
            });
            return state;
        }),
        setFetching: (sessionId: string, fetching: boolean) => {
            const existing = sessionMessagesLive.get(sessionId);
            if (!existing || existing.isFetching === fetching) return;
            sessionMessagesLive.set(sessionId, { ...existing, isFetching: fetching });
        },
        applyHydratedCache: (sessionId: string, messages: Message[], reducerState: ReducerState, oldestSeq: number, hasOlderMessages: boolean, lastSeq: number) => {
            // The stored window is a projection of the log, not of the wire: one message can be
            // two entries (the queued `out` copy and the server's `in` echo) and a window merged
            // from two sources can hold both. Collapsing here is what keeps the list showing one
            // bubble per message, whatever write order produced the window.
            const visible = visibleWindow(
                collapseDuplicateMessages([...messages].sort((a, b) => b.createdAt - a.createdAt))
            );
            const totalSeq = sessionLive.get(sessionId)?.seq ?? 0;
            const cachedBitmap = computeBitmap(oldestSeq, lastSeq, totalSeq);

            sessionMessagesLive.set(sessionId, {
                messages: visible.messages,
                messagesMap: visible.messagesMap,
                reducerState,
                isLoaded: true,
                oldestSeq,
                newestSeq: lastSeq,
                cachedBitmap,
                hasOlderMessages,
                isLoadingOlder: false,
                isFetching: false,
            });
        },
        applyWindow: (sessionId: string, messages: NormalizedMessage[], oldestSeq: number, newestSeq: number, hasOlderMessages: boolean) => {
            bump('storeWrites');
            bump('messagesApplied', messages.length);
            const session = sessionLive.get(sessionId);
            const held = sessionMessagesLive.get(sessionId);
            messages = withoutSubagentSidechains(session, messages);

            // The page MERGES into whatever is held rather than replacing it. A channel is a
            // source, and no source has the right to discard messages this App already showed —
            // the replace shape was what made a fresh daemon's short log shrink a long
            // server-sourced window ("switched channels and the conversation got shorter and
            // older"). Identity is `localId` where there is one (the field every delivery agrees
            // on) and the delivery id otherwise; a page carrying nothing new leaves the window
            // exactly as it was instead of rolling it back.
            // The merge result when it took the append-only fast path, for the reducer decision
            // below; `as unknown as` because `Message` and `NormalizedMessage` differ only in
            // which fields are optional, and the merge treats both as `Identified`.
            let appendOnlyMerge: ReturnType<typeof mergePageIntoWindow<{ id: string }>> | null = null;
            if (held && held.messages.length > 0) {
                const merged = mergePageIntoWindow(held.messages as unknown as Message[], messages as unknown as Message[]);
                const mergedOldest = held.oldestSeq > 0 && oldestSeq > 0
                    ? Math.min(held.oldestSeq, oldestSeq)
                    : Math.max(held.oldestSeq, oldestSeq);
                const mergedNewest = Math.max(held.newestSeq, newestSeq);
                const mergedHasOlder = held.hasOlderMessages || hasOlderMessages;
                if (!merged && mergedOldest === held.oldestSeq && mergedNewest === held.newestSeq && mergedHasOlder === held.hasOlderMessages) {
                    // Nothing this page carries is new, and the edges did not move.
                    return;
                }
                if (merged) {
                    // Append-only pages (everything the page added is at or after the window's
                    // newest) can run through the held reducer state; anything else falls back
                    // to the full rebuild below.
                    const heldNewestAt = held.messages.length > 0 ? held.messages[0].createdAt : Infinity;
                    if (merged.added.length > 0
                        && merged.replaced.length === 0
                        && merged.added.every((message) => (message.createdAt ?? 0) >= heldNewestAt)) {
                        appendOnlyMerge = merged;
                    }
                }
                oldestSeq = mergedOldest;
                newestSeq = mergedNewest;
                hasOlderMessages = mergedHasOlder;
            }
            // The state the reducer starts from, and the messages it is asked to process. The
            // common case — a follow read whose page is entirely newer than what is held — runs
            // only the added subset through the HELD reducer state: the same thing the append
            // path has always done, and what keeps an active session's read cycle from
            // re-reducing a hundred-and-fifty messages to learn about three new ones. A page
            // that interleaves with what is held keeps the full rebuild below: the reducer is a
            // sequence processor, and out-of-order entries against a state that never saw their
            // neighbours is how tool states go wrong.
            let reducerState: ReducerState = createReducer();
            let reduceInput = messages;
            if (appendOnlyMerge && held) {
                reducerState = held.reducerState;
                reduceInput = appendOnlyMerge.added as unknown as NormalizedMessage[];
            }
            const reducerResult = reducer(reducerState, reduceInput, session?.agentState ?? undefined);

            // Start the map from what is already held and overlay what the reducer produced for
            // this page. Building from the reducer output alone loses every held message the page
            // does not repeat — the reducer only ever sees wire entries, never the held Message
            // projection — so an interleaved page would shrink the window instead of extending it.
            const messagesMap: Record<string, Message> = { ...(held?.messagesMap ?? {}) };
            for (const msg of reducerResult.messages) {
                messagesMap[msg.id] = keepMessageIdentity(msg, messagesMap[msg.id]);
            }
            // One message per bubble, however many wire entries produced it (see above).
            const visible = visibleWindow(
                collapseDuplicateMessages(Object.values(messagesMap).sort((a, b) => b.createdAt - a.createdAt))
            );
            if (!appendOnlyMerge && held) {
                // The page rebuilt the reducer from its own wire entries; keep the held entries for
                // messages the page did not replace so their next update still targets the bubble.
                carryReducerState(
                    reducerState,
                    held.reducerState,
                    new Set(visible.messages.map((message) => message.id)),
                );
            }
            const totalSeq = session?.seq ?? 0;
            const cachedBitmap = computeBitmap(oldestSeq, newestSeq, totalSeq);

            sessionMessagesLive.set(sessionId, {
                messages: visible.messages,
                messagesMap: visible.messagesMap,
                reducerState,
                isLoaded: true,
                oldestSeq,
                newestSeq,
                cachedBitmap,
                hasOlderMessages,
                isLoadingOlder: false,
                isFetching: false,
            });
        },
        replaceWindow: (
            sessionId: string,
            messages: NormalizedMessage[],
            oldestSeq: number,
            newestSeq: number,
            hasOlderMessages: boolean,
            carry?: { messages: Message[]; reducerState?: ReducerState },
        ) => {
            bump('storeWrites');
            bump('messagesApplied', messages.length);
            const session = sessionLive.get(sessionId);
            const reducerState = createReducer();
            const reducerResult = reducer(reducerState, withoutSubagentSidechains(session, messages), session?.agentState ?? undefined);
            const carryMessages = carry?.messages ?? [];
            if (carryMessages.length > 0) {
                carryReducerState(
                    reducerState,
                    carry?.reducerState,
                    new Set(carryMessages.map((message) => message.id)),
                );
            }
            const messagesMap: Record<string, Message> = {};
            for (const msg of reducerResult.messages) {
                messagesMap[msg.id] = msg;
            }
            for (const msg of carryMessages) {
                if (!messagesMap[msg.id]) {
                    messagesMap[msg.id] = msg;
                }
            }
            const visible = visibleWindow(
                collapseDuplicateMessages(Object.values(messagesMap).sort((a, b) => b.createdAt - a.createdAt))
            );
            const totalSeq = session?.seq ?? 0;
            sessionMessagesLive.set(sessionId, {
                messages: visible.messages,
                messagesMap: visible.messagesMap,
                reducerState,
                isLoaded: true,
                oldestSeq,
                newestSeq,
                cachedBitmap: computeBitmap(oldestSeq, newestSeq, totalSeq),
                hasOlderMessages,
                isLoadingOlder: false,
                isFetching: false,
                olderError: null,
                olderPaused: false,
                olderEmptyPages: 0,
            });
        },
        setNewestSeq: (sessionId: string, newestSeq: number) => {
            const existing = sessionMessagesLive.get(sessionId);
            if (!existing) return;
            const newNewestSeq = Math.max(existing.newestSeq, newestSeq);
            // Unchanged means no state to write: notifying here re-rendered the message list to
            // show exactly what it already showed.
            if (newNewestSeq === existing.newestSeq) return;
            const totalSeq = sessionLive.get(sessionId)?.seq ?? 0;
            const cachedBitmap = computeBitmap(existing.oldestSeq, newNewestSeq, totalSeq);
            sessionMessagesLive.set(sessionId, { ...existing, newestSeq: newNewestSeq, cachedBitmap });
        },
        applyOlderMessages: (sessionId: string, olderMessages: NormalizedMessage[], newOldestSeq: number, hasOlderMessages: boolean) => {
            const existing = sessionMessagesLive.get(sessionId);
            if (!existing) return;
            // The window is often patched with an empty batch (a read that establishes the floor
            // without adding messages); when that changes nothing, the state does not change either.
            if (olderMessages.length === 0 && existing.oldestSeq === newOldestSeq && existing.hasOlderMessages === hasOlderMessages) {
                return;
            }

            // Run a fresh temporary reducer on just the older batch.
            // The main reducerState is left intact so incremental (new) messages keep working.
            const tempReducer = createReducer();
            const session = sessionLive.get(sessionId);
            const reducerResult = reducer(tempReducer, withoutSubagentSidechains(session, olderMessages), session?.agentState ?? undefined);

            const mergedMap = { ...existing.messagesMap };
            for (const msg of reducerResult.messages) {
                // Only add if not already present – never overwrite newer rendered versions
                if (!mergedMap[msg.id]) {
                    mergedMap[msg.id] = msg;
                }
            }

            // The older batch is reduced in a fresh state, so the reducer cannot see the
            // localIds already held by the window. The same prompt paged in from the other
            // channel (the daemon log and the server count it with different wire ids and
            // slightly different insert times) would otherwise become a second bubble. Collapse
            // on the cross-channel identity before projecting; applyWindow already does this.
            const visible = visibleWindow(
                collapseDuplicateMessages(Object.values(mergedMap).sort((a, b) => b.createdAt - a.createdAt))
            );

            const totalSeq = sessionLive.get(sessionId)?.seq ?? 0;
            const cachedBitmap = computeBitmap(newOldestSeq, existing.newestSeq, totalSeq);

            sessionMessagesLive.set(sessionId, {
                ...existing,
                messages: visible.messages,
                messagesMap: visible.messagesMap,
                oldestSeq: newOldestSeq,
                cachedBitmap,
                hasOlderMessages,
                isLoadingOlder: false,
                isFetching: false,
            });
        },
        applyCachedOlderMessages: (sessionId: string, olderMessages: Message[], newOldestSeq: number, hasOlderMessages: boolean) => {
            const existing = sessionMessagesLive.get(sessionId);
            if (!existing || olderMessages.length === 0) return;

            // These messages were reduced when they were cached. Running them through the reducer
            // again would allocate new display ids and can change tool state; merge them as the
            // projection they already are, exactly as a window load does. The merge is by the
            // cross-channel identity (`localId`), not by display id, so a page that reaches back
            // across a delivery boundary cannot add a second bubble for one message.
            const merged = mergePageIntoWindow(existing.messages, olderMessages);
            const visible = visibleWindow(
                [...(merged?.messages ?? existing.messages)].sort((a, b) => b.createdAt - a.createdAt)
            );
            const totalSeq = sessionLive.get(sessionId)?.seq ?? 0;
            const cachedBitmap = computeBitmap(newOldestSeq, existing.newestSeq, totalSeq);

            sessionMessagesLive.set(sessionId, {
                ...existing,
                messages: visible.messages,
                messagesMap: visible.messagesMap,
                oldestSeq: newOldestSeq,
                cachedBitmap,
                hasOlderMessages,
                isLoadingOlder: false,
                isFetching: false,
            });
        },
        setLoadingOlder: (sessionId: string, loading: boolean) => {
            const existing = sessionMessagesLive.get(sessionId);
            if (!existing || existing.isLoadingOlder === loading) return;
            sessionMessagesLive.set(sessionId, { ...existing, isLoadingOlder: loading });
        },
        setOlderError: (sessionId: string, error: string | null) => {
            const existing = sessionMessagesLive.get(sessionId);
            if (!existing || (existing.olderError ?? null) === error) return;
            sessionMessagesLive.set(sessionId, { ...existing, olderError: error });
        },
        noteOlderPage: (sessionId: string, addedVisible: boolean) => {
            const existing = sessionMessagesLive.get(sessionId);
            if (!existing) return;
            const emptyPages = addedVisible ? 0 : (existing.olderEmptyPages ?? 0) + 1;
            const paused = emptyPages >= 5;
            if (existing.olderEmptyPages === emptyPages && existing.olderPaused === paused) return;
            sessionMessagesLive.set(sessionId, {
                ...existing,
                olderEmptyPages: emptyPages,
                olderPaused: paused,
                olderError: null,
            });
        },
        resumeOlder: (sessionId: string) => {
            const existing = sessionMessagesLive.get(sessionId);
            if (!existing) return;
            if (!existing.olderPaused && (existing.olderError ?? null) === null) return;
            sessionMessagesLive.set(sessionId, {
                ...existing,
                olderPaused: false,
                olderEmptyPages: 0,
                olderError: null,
            });
        },
        applySettingsLocal: (settings: Partial<Settings>) => set((state) => {
            saveSettings(applySettings(state.settings, settings), state.settingsVersion ?? 0);
            return {
                ...state,
                settings: applySettings(state.settings, settings)
            };
        }),
        applySettings: (settings: Settings, version: number) => set((state) => {
            if (state.settingsVersion === null || state.settingsVersion < version) {
                saveSettings(settings, version);
                return {
                    ...state,
                    settings,
                    settingsVersion: version
                };
            } else {
                return state;
            }
        }),
        applyLocalSettings: (delta: Partial<LocalSettings>) => set((state) => {
            const updatedLocalSettings = applyLocalSettings(state.localSettings, delta);
            saveLocalSettings(updatedLocalSettings);
            return {
                ...state,
                localSettings: updatedLocalSettings
            };
        }),
        applyPurchases: (customerInfo: CustomerInfo) => set((state) => {
            // Transform CustomerInfo to our Purchases format
            const purchases = customerInfoToPurchases(customerInfo);

            // Always save and update - no need for version checks
            savePurchases(purchases);
            return {
                ...state,
                purchases
            };
        }),
        applyProfile: (profile: Profile) => set((state) => {
            // Always save and update profile
            saveProfile(profile);
            return {
                ...state,
                profile
            };
        }),
        applyGitStatus: (sessionId: string, status: GitStatus | null) => {
            // Update project git status as well
            projectManager.updateSessionProjectGitStatus(sessionId, status);
            sessionGitStatusLive.set(sessionId, status);
        },
        applyNativeUpdateStatus: (status: { available: boolean; updateUrl?: string } | null) => set((state) => ({
            ...state,
            nativeUpdateStatus: status
        })),
        setRealtimeStatus: (status: 'disconnected' | 'connecting' | 'connected' | 'error') => set((state) => ({
            ...state,
            realtimeStatus: status
        })),
        setRealtimeMode: (mode: 'idle' | 'speaking', immediate?: boolean) => {
            if (immediate) {
                // Clear any pending debounce and set immediately
                if (realtimeModeDebounceTimer) {
                    clearTimeout(realtimeModeDebounceTimer);
                    realtimeModeDebounceTimer = null;
                }
                set((state) => ({ ...state, realtimeMode: mode }));
            } else {
                // Debounce mode changes to avoid flickering
                if (realtimeModeDebounceTimer) {
                    clearTimeout(realtimeModeDebounceTimer);
                }
                realtimeModeDebounceTimer = setTimeout(() => {
                    realtimeModeDebounceTimer = null;
                    set((state) => ({ ...state, realtimeMode: mode }));
                }, REALTIME_MODE_DEBOUNCE_MS);
            }
        },
        clearRealtimeModeDebounce: () => {
            if (realtimeModeDebounceTimer) {
                clearTimeout(realtimeModeDebounceTimer);
                realtimeModeDebounceTimer = null;
            }
        },
        setSocketStatus: (status: 'disconnected' | 'connecting' | 'connected' | 'error' | 'auth_error') => set((state) => {
            const now = Date.now();
            const updates: Partial<StorageState> = {
                socketStatus: status
            };

            // Update timestamp based on status
            if (status === 'connected') {
                updates.socketLastConnectedAt = now;
            } else if (status === 'disconnected' || status === 'error') {
                updates.socketLastDisconnectedAt = now;
            }

            return {
                ...state,
                ...updates
            };
        }),
        updateSessionDraft: (sessionId: string, draft: string | null) => {
            const session = sessionLive.get(sessionId);
            if (!session) return;

            // Don't store empty strings, convert to null
            const normalizedDraft = draft?.trim() ? draft : null;

            // Collect all drafts for persistence
            const allDrafts: Record<string, string> = {};
            Object.entries(sessionLive.snapshot()).forEach(([id, sess]) => {
                if (id === sessionId) {
                    if (normalizedDraft) {
                        allDrafts[id] = normalizedDraft;
                    }
                } else if (sess.draft) {
                    allDrafts[id] = sess.draft;
                }
            });

            // Persist drafts
            saveSessionDrafts(allDrafts);

            sessionLive.set(sessionId, { ...session, draft: normalizedDraft });
        },
        updateSessionPermissionMode: (sessionId: string, mode: string) => {
            const session = sessionLive.get(sessionId);
            if (!session) return;

            sessionLive.set(sessionId, { ...session, permissionMode: mode });

            const allModes: Record<string, string> = {};
            Object.entries(sessionLive.snapshot()).forEach(([id, sess]) => {
                if (sess.permissionMode && sess.permissionMode !== 'default') {
                    allModes[id] = sess.permissionMode;
                }
            });
            saveSessionPermissionModes(allModes);
        },
        updateSessionModelMode: (sessionId: string, mode: string) => {
            const session = sessionLive.get(sessionId);
            if (!session) return;

            sessionLive.set(sessionId, { ...session, modelMode: mode });

            const allModelModes: Record<string, string> = {};
            Object.entries(sessionLive.snapshot()).forEach(([id, sess]) => {
                if (sess.modelMode != null && sess.modelMode !== '') {
                    allModelModes[id] = sess.modelMode;
                }
            });
            saveSessionModelModes(allModelModes);
        },
        clearSessionModelMode: (sessionId: string) => {
            const session = sessionLive.get(sessionId);
            if (!session) return;

            // Clear persisted override so the next applySessions uses CLI's metadata.currentModelCode
            const modelModes = loadSessionModelModes();
            delete modelModes[sessionId];
            saveSessionModelModes(modelModes);

            sessionLive.set(sessionId, { ...session, modelMode: undefined });
        },
        updateSessionMaxMode: (sessionId: string, maxMode: boolean) => {
            const session = sessionLive.get(sessionId);
            if (!session) return;

            sessionLive.set(sessionId, { ...session, maxMode });

            const allMaxModes: Record<string, boolean> = {};
            Object.entries(sessionLive.snapshot()).forEach(([id, sess]) => {
                if (sess.maxMode !== undefined && sess.maxMode !== null) {
                    allMaxModes[id] = sess.maxMode;
                }
            });
            saveSessionMaxModes(allMaxModes);
        },
        clearSessionMaxMode: (sessionId: string) => {
            const session = sessionLive.get(sessionId);
            if (!session) return;

            const maxModes = loadSessionMaxModes();
            delete maxModes[sessionId];
            saveSessionMaxModes(maxModes);

            sessionLive.set(sessionId, { ...session, maxMode: undefined });
        },
        updateSessionThinkingLevel: (sessionId: string, level: string | null) => {
            const session = sessionLive.get(sessionId);
            if (!session) return;

            sessionLive.set(sessionId, { ...session, thinkingLevel: level ?? undefined });
        },
        clearSessionThinkingLevel: (sessionId: string) => {
            const session = sessionLive.get(sessionId);
            if (!session) return;

            sessionLive.set(sessionId, { ...session, thinkingLevel: undefined });
        },
        updateSessionServiceTier: (sessionId: string, tier: string | null) => {
            const session = sessionLive.get(sessionId);
            if (!session) return;

            sessionLive.set(sessionId, { ...session, serviceTier: tier });

            const allTiers: Record<string, string | null> = {};
            Object.entries(sessionLive.snapshot()).forEach(([id, sess]) => {
                if (sess.serviceTier !== undefined) {
                    allTiers[id] = sess.serviceTier;
                }
            });
            saveSessionServiceTiers(allTiers);
        },
        clearSessionServiceTier: (sessionId: string) => {
            const tiers = loadSessionServiceTiers();
            delete tiers[sessionId];
            saveSessionServiceTiers(tiers);

            const session = sessionLive.get(sessionId);
            if (!session) return;

            sessionLive.set(sessionId, { ...session, serviceTier: undefined });
        },
        updateSessionProfileId: (sessionId: string, profileId: string | null) => {
            // Persist to MMKV. '__none__' sentinel for explicit "No Profile" choice.
            const profileIds = loadSessionProfileIds();
            if (profileId !== null) {
                profileIds[sessionId] = profileId;
            } else {
                profileIds[sessionId] = '__none__';
            }
            saveSessionProfileIds(profileIds);

            const session = sessionLive.get(sessionId);
            if (!session) return;

            sessionLive.set(sessionId, { ...session, profileId: profileId ?? undefined });
        },
        clearSessionProfileId: (sessionId: string) => {
            // Always clear MMKV so it doesn't leak a stale entry.
            const profileIds = loadSessionProfileIds();
            delete profileIds[sessionId];
            saveSessionProfileIds(profileIds);

            const session = sessionLive.get(sessionId);
            if (!session) return;

            sessionLive.set(sessionId, { ...session, profileId: undefined });
        },
        releaseSessionProfileId: (sessionId: string) => {
            const session = sessionLive.get(sessionId);
            if (!session) return;

            // Only clear in-memory state — keep MMKV for cold-start fallback.
            // remote (metadata.profileId) will win on next applySessions resolution.
            sessionLive.set(sessionId, { ...session, profileId: undefined });
        },
        updateSessionSmartProfileId: (sessionId: string, smartProfileId: string | null) => {
            const smartProfileIds = loadSessionSmartProfileIds();
            if (smartProfileId !== null) {
                smartProfileIds[sessionId] = smartProfileId;
            } else {
                smartProfileIds[sessionId] = '__none__';
            }
            saveSessionSmartProfileIds(smartProfileIds);

            const session = sessionLive.get(sessionId);
            if (!session) return;

            sessionLive.set(sessionId, { ...session, smartProfileId: smartProfileId ?? null });
        },
        clearSessionSmartProfileId: (sessionId: string) => {
            const smartProfileIds = loadSessionSmartProfileIds();
            delete smartProfileIds[sessionId];
            saveSessionSmartProfileIds(smartProfileIds);

            const session = sessionLive.get(sessionId);
            if (!session) return;

            sessionLive.set(sessionId, { ...session, smartProfileId: undefined });
        },
        releaseSessionSmartProfileId: (sessionId: string) => {
            const session = sessionLive.get(sessionId);
            if (!session) return;

            sessionLive.set(sessionId, { ...session, smartProfileId: undefined });
        },
        updateSessionSandboxIsolation: (sessionId: string, isolation: string) => {
            const session = sessionLive.get(sessionId);
            if (!session) return;

            sessionLive.set(sessionId, { ...session, sandboxIsolation: isolation });

            const allIsolations: Record<string, string> = {};
            Object.entries(sessionLive.snapshot()).forEach(([id, sess]) => {
                if (sess.sandboxIsolation && sess.sandboxIsolation !== 'off') {
                    allIsolations[id] = sess.sandboxIsolation;
                }
            });
            saveSessionSandboxIsolations(allIsolations);
        },
        clearSessionSandboxIsolation: (sessionId: string) => {
            const session = sessionLive.get(sessionId);
            if (!session) return;

            // Clear in-memory and MMKV
            sessionLive.set(sessionId, { ...session, sandboxIsolation: undefined });

            const allIsolations: Record<string, string> = {};
            Object.entries(sessionLive.snapshot()).forEach(([id, sess]) => {
                if (sess.sandboxIsolation && sess.sandboxIsolation !== 'off') {
                    allIsolations[id] = sess.sandboxIsolation;
                }
            });
            saveSessionSandboxIsolations(allIsolations);
        },
        releaseSessionSandboxIsolation: (sessionId: string) => {
            const session = sessionLive.get(sessionId);
            if (!session) return;

            // Only clear in-memory — keep MMKV for cold-start fallback.
            // remote (metadata.currentSandboxIsolation) will win on next applySessions resolution.
            sessionLive.set(sessionId, { ...session, sandboxIsolation: undefined });
        },
        // Project management methods
        getProjects: () => projectManager.getProjects(),
        getProject: (projectId: string) => projectManager.getProject(projectId),
        getProjectForSession: (sessionId: string) => projectManager.getProjectForSession(sessionId),
        getProjectSessions: (projectId: string) => projectManager.getProjectSessions(projectId),
        // Project git status methods
        getProjectGitStatus: (projectId: string) => projectManager.getProjectGitStatus(projectId),
        getSessionProjectGitStatus: (sessionId: string) => projectManager.getSessionProjectGitStatus(sessionId),
        updateSessionProjectGitStatus: (sessionId: string, status: GitStatus | null) => {
            projectManager.updateSessionProjectGitStatus(sessionId, status);
            // Trigger a state update to notify hooks
            set((state) => ({ ...state }));
        },
        applyMachines: (machines: Machine[], replace: boolean = false) => set((state) => {
            // Either replace all machines or merge updates
            let mergedMachines: Record<string, Machine>;

            if (replace) {
                // Replace entire machine state (used by fetchMachines)
                mergedMachines = {};
                machines.forEach(machine => {
                    mergedMachines[machine.id] = machine;
                });
            } else {
                // Merge individual updates (used by update-machine)
                mergedMachines = { ...state.machines };
                machines.forEach(machine => {
                    mergedMachines[machine.id] = machine;
                });
            }

            // A machine report that says nothing new costs nothing. `fetchMachines` decodes a fresh
            // object every poll, so identity alone would always look like a change; the rows are
            // compared instead, and an unchanged answer leaves the store (and the list) untouched.
            if (sameMachines(state.machines, mergedMachines)) {
                return state;
            }

            // A machine the server just saw come online is fresh evidence for its published LAN
            // address too: re-arm a previously demoted candidate so it gets one honest attempt.
            let candidateHealth = state.candidateHealth;
            let healthChanged = false;
            for (const [machineId, machine] of Object.entries(mergedMachines)) {
                if (machine.active !== true || state.machines[machineId]?.active === true) continue;
                const nextHealth = rearmMachineLanCandidates(candidateHealth, machineId, Date.now());
                if (nextHealth) {
                    candidateHealth = nextHealth;
                    healthChanged = true;
                }
            }

            // The derived subscription rebuilds sessionListViewData for this machines change.
            return {
                ...state,
                machines: mergedMachines,
                ...(healthChanged ? { candidateHealth } : {}),
            };
        }),
        setDaemonSocketStatus: (id, status) => set((state) => {
            const previous = state.daemonSockets[id];
            // A publish that says the same thing is not a change. `publish` builds a fresh object
            // on every call, and during a retrying connection it is called once per transition on
            // top of the ones that changed nothing — each one used to wake the list rebuild below.
            if (previous
                && previous.phase === status.phase
                && previous.baseUrl === status.baseUrl
                && previous.attempt === status.attempt
                && previous.retryAt === status.retryAt
                && previous.connectedAt === status.connectedAt) {
                return state;
            }
            return { daemonSockets: { ...state.daemonSockets, [id]: status } };
        }),
        clearLanSightings: () => set((state) => (Object.keys(state.lanSightings).length === 0 ? state : { ...state, lanSightings: {} })),
        setLanNetworkAvailable: (available) => set((state) => (
            state.lanNetworkAvailable === available
                ? state
                : { ...state, lanNetworkAvailable: available }
        )),
        // Replaced wholesale, unlike the LAN's sightings: the relay is answering a question rather
        // than reporting one observation, so what it leaves out is genuinely gone — a machine that
        // dropped is *not* still reachable, and carrying its entry over would keep offering a
        // connection that cannot be made.
        applyRelayDirectory: (entries, unknownTags) => set((state) => {
            const next: Record<string, RelayDirectoryEntry> = {};
            for (const entry of entries) {
                next[entry.machineId] = entry;
            }
            // The same fact the listing applies, arriving on the relay's carrier: a machine that
            // is restarting a session publishes it not alive, and the reader cannot tell that from
            // a crash unless the start time travels with the row. Only set, never cleared — the
            // directory lags the machine's own channels by up to one publish, so "this row no
            // longer says restarting" is not yet the machine saying it is over; the grace period
            // is what retires a marker nothing refreshed.
            for (const entry of entries) {
                for (const row of entry.sessions) {
                    if (row.restartingSince === undefined || !row.happySessionId) continue;
                    const known = sessionLive.get(row.happySessionId);
                    if (known && known.restartingAt !== row.restartingSince) {
                        sessionLive.set(row.happySessionId, { ...known, restartingAt: row.restartingSince });
                    }
                }
            }
            return { ...state, relayDirectory: next, relayUnknownTags: unknownTags };
        }),
        setRelayHubConnected: (connected) => set((state) => (
            state.relayHubConnected === connected ? state : { ...state, relayHubConnected: connected }
        )),
        setRelayRoutes: (routes) => set((state) => {
            const next = [...new Set(routes.map((name) => name.trim()).filter(Boolean))].sort();
            if (next.length === state.relayRoutes.length && next.every((name, index) => name === state.relayRoutes[index])) {
                return state;
            }
            saveRelayRoutes(next);
            return { ...state, relayRoutes: next };
        }),
        applyRelayEndpoint: (machineId, endpoint) => set((state) => reduceRelayEndpoint(state, machineId, endpoint) ?? state),
        applyLanEndpoint: (machineId, endpoint) => set((state) => reduceLanEndpoint(state, machineId, endpoint) ?? state),
        candidateSucceeded: (machineId, route, baseUrl) => set((state) => {
            const key = candidateKey(machineId, route, baseUrl);
            const held = state.candidateHealth[key];
            // Every read writes its outcome, and a read at an address that was already proven says
            // nothing new. Without this, every poll is a store update, and every store update that
            // touches what the list depends on is a full rebuild of it.
            if (held?.phase === 'live' && held.failures === 0) {
                return state;
            }
            return { candidateHealth: { ...state.candidateHealth, [key]: candidateSucceeded(held, Date.now()) } };
        }),
        candidateFailed: (machineId, route, baseUrl) => set((state) => {
            const key = candidateKey(machineId, route, baseUrl);
            const held = state.candidateHealth[key];
            const health = candidateFailedAt(held, Date.now());
            // The dwell swallows a failure inside it, and a swallowed failure must not be a write
            // either: the same reasoning as above, one layer down.
            if (held && health.phase === held.phase && health.failures === held.failures
                && health.since === held.since && health.retryAt === held.retryAt) {
                return state;
            }
            return { candidateHealth: { ...state.candidateHealth, [key]: health } };
        }),
        rearmCandidateHealth: () => set((state) => (
            Object.keys(state.candidateHealth).length === 0
                ? state
                : { candidateHealth: rearmAll(state.candidateHealth, Date.now()) }
        )),
        applyLanSightings: (sightings: LanSighting[]) => set((state) => {
            const now = Date.now();
            const next: Record<string, LanSighting> = {};
            // Carry over recent sightings a scan didn't report: mDNS is lossy, and dropping a
            // machine on a single missed scan would make the list flicker between lan and offline.
            for (const [id, sighting] of Object.entries(state.lanSightings)) {
                if (now - sighting.at < LAN_SIGHTING_TTL_MS) {
                    next[id] = sighting;
                }
            }
            let candidateHealth = state.candidateHealth;
            let healthChanged = false;
            for (const sighting of sightings) {
                const prior = state.lanSightings[sighting.machineId];
                const fresh = prior === undefined
                    || now - prior.at >= LAN_SIGHTING_TTL_MS
                    || prior.baseUrl !== sighting.baseUrl;
                next[sighting.machineId] = sighting;
                if (!fresh) continue;
                const nextHealth = rearmMachineLanCandidates(candidateHealth, sighting.machineId, now);
                if (nextHealth) {
                    candidateHealth = nextHealth;
                    healthChanged = true;
                }
            }
            return {
                ...state,
                lanSightings: next,
                ...(healthChanged ? { candidateHealth } : {}),
            };
        }),
        applyDaemonVersion: (machineId: string, versions: { running: string; onDisk: string | null; restartRequired: boolean } | null) => set((state) => {
            const at = Date.now();
            if (versions === null) {
                if (!(machineId in state.daemonVersions)) return state;
                const next = { ...state.daemonVersions };
                delete next[machineId];
                return { ...state, daemonVersions: next };
            }
            // The derived subscription rebuilds the list for this version change; the row's restart
            // mark is decided inside that build, now that the machine has answered.
            return {
                ...state,
                daemonVersions: { ...state.daemonVersions, [machineId]: { ...versions, at } },
            };
        }),
        applyMachineCapabilities: (machineId, snapshot) => set((state) => {
            const previous = state.machineCapabilities[machineId]?.snapshot;
            if (snapshot === null) {
                if (previous === undefined) return state;
                const next = { ...state.machineCapabilities };
                delete next[machineId];
                saveMachineCapabilities(next);
                return { ...state, machineCapabilities: next };
            }
            if (previous !== undefined && JSON.stringify(previous) === JSON.stringify(snapshot)) {
                return state;
            }
            // Persisted with the state: a daemon's declared capabilities (the Happy Harness Agent
            // API among them) are a durable fact about the machine, and the send path needs it at
            // a cold start before any roster answer can be read.
            const next = {
                ...state.machineCapabilities,
                [machineId]: { snapshot, at: Date.now() },
            };
            saveMachineCapabilities(next);
            return { ...state, machineCapabilities: next };
        }),
        applyDaemonSessionList: (sessions: DaemonSessionReport[] | null) => set((state) => {
            if (sessions === null) {
                // A server answer replaces the roster's *server-named* rows, but says nothing
                // about a session a machine has scheduled and not registered yet — clearing that
                // row would make a new session vanish on the next refresh and come back after it.
                const kept = keepPendingDaemonSessionRows(state.daemonSessionList, Date.now());
                if (daemonSessionListSignature(state.daemonSessionList) === daemonSessionListSignature(kept)) {
                    return state;
                }
                return { ...state, daemonSessionList: kept };
            }
            // A deleted session is in no channel's state. The deletion is a log entry, and once
            // this account holds it a listing that has not replayed it yet is stale; drawing that
            // row is what makes a delete look like it did nothing. Same rule as the session list
            // applies above, enforced where channel-derived rows enter the store.
            const listed = dropDeletedDaemonSessionRows(sessions, state.deletedSessions, state.deletedSessionUids);
            // The same fact the daemon pushes, arriving the other way: a device that reads a
            // listing instead of holding a socket has to be told, and a restarting session is
            // listed with no live process — which is why the field travels with the listing at all.
            const next = daemonSessionRows(listed, Date.now());
            for (const [key, row] of Object.entries(next)) {
                const known = sessionLive.get(key);
                if (known && row.restartingSince !== undefined && known.restartingAt !== row.restartingSince) {
                    sessionLive.set(key, { ...known, restartingAt: row.restartingSince });
                }
            }
            // A heartbeat moving is not a change the list draws; when the list the UI reads is the
            // same, the store does not change at all.
            if (daemonSessionListSignature(state.daemonSessionList) === daemonSessionListSignature(next)) {
                return state;
            }
            return { ...state, daemonSessionList: next };
        }),
        applyDaemonSessionState: (updates) => set((state) => {
            for (const update of updates) {
                const existing = sessionLive.get(update.id);
                if (!existing) continue;
                // Per field, by version: a machine's copy of the metadata and its copy of the
                // agentState are independent updates, and the server may still be behind either.
                const metadataWins = update.metadata !== undefined
                    && update.metadataVersion !== undefined
                    && update.metadataVersion >= existing.metadataVersion;
                const agentStateWins = update.agentState !== undefined
                    && update.agentStateVersion !== undefined
                    && update.agentStateVersion >= existing.agentStateVersion;
                const serverIdWins = update.serverSessionId !== undefined
                    && update.serverSessionId !== existing.serverSessionId;
                const daemonTagWins = update.daemonTag !== undefined
                    && existing.daemonTag === undefined;
                const activityWins = update.lastMessageAt !== undefined
                    && update.lastMessageAt !== existing.lastMessageAt;
                if (!metadataWins && !agentStateWins && !serverIdWins && !daemonTagWins && !activityWins) continue;
                sessionLive.set(update.id, {
                    ...existing,
                    ...(metadataWins ? { metadata: update.metadata!, metadataVersion: update.metadataVersion! } : {}),
                    ...(agentStateWins ? { agentState: update.agentState!, agentStateVersion: update.agentStateVersion! } : {}),
                    // Adoption changes an attribute of the row, not its key: the uid stays the
                    // address the channel resolver and every live store use.
                    ...(serverIdWins ? { serverSessionId: update.serverSessionId } : {}),
                    ...(daemonTagWins ? { daemonTag: update.daemonTag } : {}),
                    ...(activityWins ? { lastMessageAt: update.lastMessageAt } : {}),
                });
            }
            return state;
        }),
        applySessionRuntime: (entries) => set((state) => {
            if (entries === null) {
                if (Object.keys(state.sessionRuntime).length === 0) return state;
                return { ...state, sessionRuntime: {} };
            }
            // A deleted session has no status in any channel; a late projection for one is stale.
            const offered = entries.filter((entry) => state.deletedSessions[entry.sessionId] === undefined);
            const at = Date.now();
            const next = mergeSessionRuntime(state.sessionRuntime, offered, at);
            // A push that repeats what the row already says must not redraw it.
            const same = offered.every((entry) => {
                const before = state.sessionRuntime[entry.sessionId];
                const after = next[entry.sessionId];
                return before !== undefined
                    && before.phase === after.phase
                    && before.generation === after.generation
                    && before.observedGeneration === after.observedGeneration
                    && before.observedAt === after.observedAt
                    && before.reason === after.reason
                    && before.desiredLifecycle === after.desiredLifecycle
                    && sameDivergence(before.divergence, after.divergence);
            });
            if (same) {
                // The fields did not move, but a want still outstanding was just restated: its
                // arrival time is what lets a reader age the statement out, so it has to move
                // even when nothing a row draws has changed. Only rows still carrying a want are
                // touched — a settled projection has nothing to age, and refreshing it would
                // redraw every running session on every listing. A statement older than the
                // stored one is not a restatement: letting it move the age would keep a want the
                // machine has already moved past alive for as long as some stale channel repeats
                // it.
                const restated = offered.some((entry) => entry.divergence !== null
                    && !isStaleSessionRuntimeStatement(state.sessionRuntime[entry.sessionId], entry)
                    && next[entry.sessionId]?.divergence !== undefined);
                if (!restated) return state;
                const refreshed = { ...state.sessionRuntime };
                for (const entry of offered) {
                    if (isStaleSessionRuntimeStatement(state.sessionRuntime[entry.sessionId], entry)) continue;
                    const current = refreshed[entry.sessionId];
                    if (current?.divergence !== undefined) {
                        refreshed[entry.sessionId] = { ...current, at };
                    }
                }
                return { ...state, sessionRuntime: refreshed };
            }
            return { ...state, sessionRuntime: next };
        }),
        setSessionChannelOverride: (sessionId: string, channel: SessionChannel | null) => set((state) => {
            if (channel === null) {
                if (!(sessionId in state.channelOverride)) {
                    return state;
                }
                const { [sessionId]: _cleared, ...rest } = state.channelOverride;
                return { ...state, channelOverride: rest };
            }
            return { ...state, channelOverride: { ...state.channelOverride, [sessionId]: channel } };
        }),
        // Artifact methods
        applyArtifacts: (artifacts: DecryptedArtifact[]) => set((state) => {
            console.log(`🗂️ Storage.applyArtifacts: Applying ${artifacts.length} artifacts`);
            const mergedArtifacts = { ...state.artifacts };
            artifacts.forEach(artifact => {
                mergedArtifacts[artifact.id] = artifact;
            });
            console.log(`🗂️ Storage.applyArtifacts: Total artifacts after merge: ${Object.keys(mergedArtifacts).length}`);
            
            return {
                ...state,
                artifacts: mergedArtifacts
            };
        }),
        addArtifact: (artifact: DecryptedArtifact) => set((state) => {
            const updatedArtifacts = {
                ...state.artifacts,
                [artifact.id]: artifact
            };
            
            return {
                ...state,
                artifacts: updatedArtifacts
            };
        }),
        updateArtifact: (artifact: DecryptedArtifact) => set((state) => {
            const updatedArtifacts = {
                ...state.artifacts,
                [artifact.id]: artifact
            };
            
            return {
                ...state,
                artifacts: updatedArtifacts
            };
        }),
        deleteArtifact: (artifactId: string) => set((state) => {
            const { [artifactId]: _, ...remainingArtifacts } = state.artifacts;
            
            return {
                ...state,
                artifacts: remainingArtifacts
            };
        }),
        deleteSessionMessages: (sessionId: string) => {
            sessionMessagesLive.delete(sessionId);
        },
        rememberDeletedSessionUid: (uid: string, at: number) => set((state) => {
            if (state.deletedSessionUids[uid] !== undefined) {
                return state;
            }
            const deletedSessionUids = { ...state.deletedSessionUids, [uid]: at };
            saveDeletedSessionUids(deletedSessionUids);
            return { ...state, deletedSessionUids };
        }),
        deleteSession: (sessionId: string) => set((state) => {
            // The row is about to leave the store, so its lineage name is read first: a deletion
            // of a conversation must not depend on which server id it happened to be wearing.
            const removed = sessionLive.get(sessionId);
            // Remove session from the keyed store; the derived subscription rebuilds the list.
            sessionLive.delete(sessionId);

            // The deletion outlives this list. A machine's catalog and the server's sessions page
            // both keep offering a session until the deletion reaches them, and the row would come
            // back the next time the App asked one of them — which is what made deletes look like
            // they did nothing. Remembered by id: session ids are not reused.
            const deletedSessions = state.deletedSessions[sessionId] !== undefined
                ? state.deletedSessions
                : (() => {
                    const next = { ...state.deletedSessions, [sessionId]: Date.now() };
                    saveDeletedSessions(next);
                    return next;
                })();
            // And the lineage, when the row had said which one it is, so an id the server issues
            // later cannot bring the conversation back.
            const uid = removed?.sessionUid ?? removed?.metadata?.sessionUid;
            const deletedSessionUids = uid === undefined || state.deletedSessionUids[uid] !== undefined
                ? state.deletedSessionUids
                : (() => {
                    const next = { ...state.deletedSessionUids, [uid]: Date.now() };
                    saveDeletedSessionUids(next);
                    return next;
                })();

            // Remove session messages if they exist
            sessionMessagesLive.delete(sessionId);

            // Remove session git status if it exists
            sessionGitStatusLive.delete(sessionId);
            
            // Clear drafts and permission/model from MMKV
            const drafts = loadSessionDrafts();
            delete drafts[sessionId];
            saveSessionDrafts(drafts);
            const modes = loadSessionPermissionModes();
            delete modes[sessionId];
            saveSessionPermissionModes(modes);
            const modelModes = loadSessionModelModes();
            delete modelModes[sessionId];
            saveSessionModelModes(modelModes);
            const maxModes = loadSessionMaxModes();
            delete maxModes[sessionId];
            saveSessionMaxModes(maxModes);
            const serviceTiers = loadSessionServiceTiers();
            delete serviceTiers[sessionId];
            saveSessionServiceTiers(serviceTiers);
            const profileIds = loadSessionProfileIds();
            delete profileIds[sessionId];
            saveSessionProfileIds(profileIds);
            const smartProfileIds = loadSessionSmartProfileIds();
            delete smartProfileIds[sessionId];
            saveSessionSmartProfileIds(smartProfileIds);

            return {
                ...state,
                deletedSessions,
                deletedSessionUids,
            };
        }),
        // Outbox (send status tracking)
        addOutboxEntry: (entry: Omit<OutboxEntry, 'status'>) => set((state) => ({
            ...state,
            outbox: { ...state.outbox, [entry.localId]: { ...entry, status: 'sending' } },
        })),
        removeOutboxEntry: (localId: string) => set((state) => {
            const { [localId]: _, ...rest } = state.outbox;
            return { ...state, outbox: rest };
        }),
        markOutboxMessageAcked: (localId: string) => set((state) => {
            const entry = state.outbox[localId];
            if (!entry) return state;
            return { ...state, outbox: { ...state.outbox, [localId]: { ...entry, status: 'acked' as const } } };
        }),
        markOutboxMessageDelivered: (localId: string) => set((state) => {
            const entry = state.outbox[localId];
            if (!entry) return state;
            return { ...state, outbox: { ...state.outbox, [localId]: { ...entry, status: 'delivered' as const } } };
        }),
        removeOutboxEntriesForSession: (sessionId: string) => set((state) => {
            const updated = { ...state.outbox };
            let changed = false;
            for (const key of Object.keys(updated)) {
                if (updated[key].sessionId === sessionId && (updated[key].status === 'sending' || updated[key].status === 'acked')) {
                    delete updated[key];
                    changed = true;
                }
            }
            return changed ? { ...state, outbox: updated } : state;
        }),
        failOutboxEntries: (localIds: string[], reason: string) => set((state) => {
            const updated = { ...state.outbox };
            for (const localId of localIds) {
                if (updated[localId]) {
                    updated[localId] = { ...updated[localId], status: 'failed', failReason: reason };
                }
            }
            return { ...state, outbox: updated };
        }),
        // Friend management methods
        applyFriends: (friends: UserProfile[]) => set((state) => {
            const mergedFriends = { ...state.friends };
            friends.forEach(friend => {
                mergedFriends[friend.id] = friend;
            });
            return {
                ...state,
                friends: mergedFriends,
                friendsLoaded: true  // Mark as loaded after first fetch
            };
        }),
        applyRelationshipUpdate: (event: RelationshipUpdatedEvent) => set((state) => {
            const { fromUserId, toUserId, status, action, fromUser, toUser } = event;
            const currentUserId = state.profile.id;
            
            // Update friends cache
            const updatedFriends = { ...state.friends };
            
            // Determine which user profile to update based on perspective
            const otherUserId = fromUserId === currentUserId ? toUserId : fromUserId;
            const otherUser = fromUserId === currentUserId ? toUser : fromUser;
            
            if (action === 'deleted' || status === 'none') {
                // Remove from friends if deleted or status is none
                delete updatedFriends[otherUserId];
            } else if (otherUser) {
                // Update or add the user profile with current status
                updatedFriends[otherUserId] = otherUser;
            }
            
            return {
                ...state,
                friends: updatedFriends
            };
        }),
        getFriend: (userId: string) => {
            return get().friends[userId];
        },
        getAcceptedFriends: () => {
            const friends = get().friends;
            return Object.values(friends).filter(friend => friend.status === 'friend');
        },
        // User cache methods
        applyUsers: (users: Record<string, UserProfile | null>) => set((state) => ({
            ...state,
            users: { ...state.users, ...users }
        })),
        getUser: (userId: string) => {
            return get().users[userId];  // Returns UserProfile | null | undefined
        },
        assumeUsers: async (userIds: string[]) => {
            // This will be implemented in sync.ts as it needs access to credentials
            // Just a placeholder here for the interface
            const { sync } = await import('./sync');
            return sync.assumeUsers(userIds);
        },
        // Feed methods
        applyFeedItems: (items: FeedItem[]) => set((state) => {
            // Always mark feed as loaded even if empty
            if (items.length === 0) {
                return {
                    ...state,
                    feedLoaded: true  // Mark as loaded even when empty
                };
            }

            // Create a map of existing items for quick lookup
            const existingMap = new Map<string, FeedItem>();
            state.feedItems.forEach(item => {
                existingMap.set(item.id, item);
            });

            // Process new items
            const updatedItems = [...state.feedItems];
            let head = state.feedHead;
            let tail = state.feedTail;

            items.forEach(newItem => {
                // Remove items with same repeatKey if it exists
                if (newItem.repeatKey) {
                    const indexToRemove = updatedItems.findIndex(item =>
                        item.repeatKey === newItem.repeatKey
                    );
                    if (indexToRemove !== -1) {
                        updatedItems.splice(indexToRemove, 1);
                    }
                }

                // Add new item if it doesn't exist
                if (!existingMap.has(newItem.id)) {
                    updatedItems.push(newItem);
                }

                // Update head/tail cursors
                if (!head || newItem.counter > parseInt(head.substring(2), 10)) {
                    head = newItem.cursor;
                }
                if (!tail || newItem.counter < parseInt(tail.substring(2), 10)) {
                    tail = newItem.cursor;
                }
            });

            // Sort by counter (desc - newest first)
            updatedItems.sort((a, b) => b.counter - a.counter);

            return {
                ...state,
                feedItems: updatedItems,
                feedHead: head,
                feedTail: tail,
                feedLoaded: true  // Mark as loaded after first fetch
            };
        }),
        clearFeed: () => set((state) => ({
            ...state,
            feedItems: [],
            feedHead: null,
            feedTail: null,
            feedHasMore: false,
            feedLoaded: false,  // Reset loading flag
            friendsLoaded: false  // Reset loading flag
        })),
    }
});

/**
 * Keeps the list view data in step with what it is built from.
 *
 * The list is built by hand, inside whichever action remembered to build it, so a change that
 * arrived by a path nobody thought about — a session update delivered over the daemon channel, say
 * — left the rows showing whatever they were last built with. That is how a session that had just
 * been restarted kept its "restart needed" mark: the state was new, the list was old.
 *
 * Every writer is covered here instead of one at a time. The inputs are compared by
 * identity, so a rebuild that only writes the list does not trigger another one.
 *
 * The sessions are not in the zustand state any more, so this subscribes to the keyed store as
 * well: any session write reaches `recomputeDerived` through `subscribeAll` once per flush, and
 * the input it compares against is the store's own version. What a channel is reaching is not on
 * a session, so the channel state is compared here too — a LAN socket coming up is the
 * difference between a row that reads offline and the same row reading online.
 */
const builtFrom: {
    sessionsVersion: number;
    machines: unknown;
    daemonSockets: unknown;
    lanSightings: unknown;
    relayDirectory: unknown;
    socketStatus: unknown;
    daemonSessionList: unknown;
    /** Session ids whose machine wants them archived, sorted: the only runtime fact the list draws. */
    archivedWants: string;
    lanEndpoints: unknown;
    candidateHealth: unknown;
    relayEndpoints: unknown;
    relayHubConnected: unknown;
    lanNetworkAvailable: unknown;
    channelPriority: unknown;
    /**
     * What the list's channel-derived output is made of, for the last build.
     *
     * A channel write is not a list change unless an answer the list draws changed. `daemonSockets`
     * gets a new identity on every retry transition — opening, retrying, opening — and a
     * reconnecting channel can produce those several times a second. Rebuilding the whole list for
     * each one (and re-rendering every row with it) is what made the list unresponsive while a
     * channel was merely trying. This signature is the answers, so a transition nobody can see
     * costs nothing.
     */
    channelSignature: string | null;
} = {
    sessionsVersion: -1,
    machines: null,
    daemonSockets: null,
    lanSightings: null,
    relayDirectory: null,
    socketStatus: null,
    daemonSessionList: null,
    archivedWants: '',
    lanEndpoints: null,
    candidateHealth: null,
    relayEndpoints: null,
    relayHubConnected: null,
    lanNetworkAvailable: null,
    channelPriority: null,
    channelSignature: null,
};

/**
 * Whether anything is reaching each session, keyed by session id — what a list row draws.
 *
 * Filled by the same pass that decides whether the list needs rebuilding: the answer is computed
 * once per store write for every session, and a row subscribes to its own id instead of running
 * `resolveSessionReach` (and building the drivers it needs) on every write of the whole store.
 */
export const sessionOnlineLive = new KeyedStore<boolean>();

/**
 * The derived session list, outside the zustand store on purpose.
 *
 * This is rebuilt by `recomputeDerived`, never written by an action. Written through the store it
 * woke every selector in the App — the chat, the header, every row — whenever a presence tick
 * moved one row, all to answer a question only the list screen asks. Now it wakes only its own
 * readers.
 */
export const sessionListViewDataLive = new ValueStore<SessionListViewItem[]>([]);

/**
 * The part of the list that comes from channels, as one comparable string.
 *
 * Exactly the facts the list draws from them: for each session, whether anything is reaching it
 * and whether restarting it would change its build. Both are cheap reads — a few map lookups per
 * driver — which is what makes this cheaper than rebuilding the list to find out it is the same.
 * The online bits are returned as well, so the rows can be handed the same answers.
 */
function channelAnswers(
    sessions: Record<string, Session>,
    drivers: readonly ChannelDriver[],
): { signature: string; online: Record<string, boolean> } {
    const parts: string[] = [];
    const online: Record<string, boolean> = {};
    for (const session of Object.values(sessions)) {
        const reachable = resolveSessionReach(session.id, session.metadata?.machineId, drivers).online;
        online[session.id] = reachable;
        // The restart mark is not part of this anymore: it is asked by the row that draws it,
        // because it depends on the machine and not on the channels.
        parts.push(`${session.id}:${reachable ? '1' : '0'}`);
    }
    parts.sort();
    return { signature: parts.join('|'), online };
}

/**
 * Rebuild whatever the list derives from the sessions and the channel state.
 *
 * Called from two subscriptions: the zustand store (machines, daemon versions, every channel
 * fact) and the session keyed store (one call per flush, however many keys it wrote). Both land
 * here so the list has one build path and one place to compare inputs.
 */
function recomputeDerived(state: StorageState): void {
    const sessionsVersion = sessionLive.allVersion();
    const archivedWants = Object.keys(state.sessionRuntime)
        .filter((id) => state.sessionRuntime[id]?.desiredLifecycle === 'archived')
        .sort()
        .join(',');
    const contentChanged = builtFrom.sessionsVersion !== sessionsVersion
        || builtFrom.machines !== state.machines
        || builtFrom.archivedWants !== archivedWants;
    const channelChanged = builtFrom.daemonSockets !== state.daemonSockets
        || builtFrom.lanSightings !== state.lanSightings
        || builtFrom.relayDirectory !== state.relayDirectory
        || builtFrom.socketStatus !== state.socketStatus
        || builtFrom.daemonSessionList !== state.daemonSessionList
        || builtFrom.lanEndpoints !== state.lanEndpoints
        || builtFrom.candidateHealth !== state.candidateHealth
        || builtFrom.relayEndpoints !== state.relayEndpoints
        || builtFrom.relayHubConnected !== state.relayHubConnected
        || builtFrom.lanNetworkAvailable !== state.lanNetworkAvailable
        || builtFrom.channelPriority !== state.localSettings.channelPriority;
    if (!contentChanged && !channelChanged) {
        return;
    }
    const sessions = sessionLive.snapshot();
    const drivers = channelDrivers(withSessions(state), state.localSettings.channelPriority);
    const answers = channelAnswers(sessions, drivers);
    builtFrom.sessionsVersion = sessionsVersion;
    builtFrom.machines = state.machines;
    builtFrom.daemonSockets = state.daemonSockets;
    builtFrom.lanSightings = state.lanSightings;
    builtFrom.relayDirectory = state.relayDirectory;
    builtFrom.socketStatus = state.socketStatus;
    builtFrom.daemonSessionList = state.daemonSessionList;
    builtFrom.archivedWants = archivedWants;
    builtFrom.lanEndpoints = state.lanEndpoints;
    builtFrom.candidateHealth = state.candidateHealth;
    builtFrom.relayEndpoints = state.relayEndpoints;
    builtFrom.relayHubConnected = state.relayHubConnected;
    builtFrom.lanNetworkAvailable = state.lanNetworkAvailable;
    builtFrom.channelPriority = state.localSettings.channelPriority;
    // Rows subscribe to their own answer; unchanged bits do not wake them.
    sessionOnlineLive.replaceAll(answers.online);
    const signatureChanged = answers.signature !== builtFrom.channelSignature;
    builtFrom.channelSignature = answers.signature;
    if (!contentChanged && !signatureChanged) {
        return;
    }
    const sessionListViewData = buildSessionListViewData(
        sessions,
        state.machines,
        drivers,
        state.sessionRuntime,
    );
    // The list lives in its own store: writing it does not notify the zustand store, and an array
    // that did not move is not a write at all.
    sessionListViewDataLive.set(sessionListViewData);
}

storage.subscribe(recomputeDerived);
sessionLive.subscribeAll(() => recomputeDerived(storage.getState()));

/**
 * Imperative read of a session's message window, for the sync engine and other non-React callers.
 * React code uses `useSessionMessages` / `useMessage` / `useSessionIsFetching` instead.
 */
export function getSessionMessages(sessionId: string): SessionMessages | undefined {
    return sessionMessagesLive.get(sessionId);
}

/**
 * Imperative read of one session, for the sync engine and other non-React callers. React code
 * uses `useSession` or a keyed selector, so a write to another session does not reach it.
 */
export function getSession(sessionId: string): Session | undefined {
    return sessionLive.get(sessionId);
}

/**
 * The whole session map, for the few non-React callers that need every entry at once (the
 * session-list cache, channel resolution). Memoised until the next write.
 */
export function getSessions(): Record<string, Session> {
    return sessionLive.snapshot();
}

/** Imperative read of a session's published working tree. */
export function getSessionGitStatus(sessionId: string): GitStatus | null {
    return sessionGitStatusLive.get(sessionId) ?? null;
}

/**
 * Every session, as a flat list.
 *
 * This is the whole-map subscription, and it is deliberately the exception: the wizard and the
 * command palette genuinely need every session. A row or a chat screen uses `useSession` or
 * `useKeyedSelector` instead, so a write to one session does not re-render them.
 */
export function useSessions(): Session[] {
    return useAllKeyedValues(sessionLive);
}

export function useSession(id: string): Session | null {
    return useKeyedValue(sessionLive, id) ?? null;
}

/** Whether a session has unseen history since its last finished turn, for the row's blue dot. */
export function useSessionUnread(sessionId: string): boolean {
    return storage((state) => state.unreadSessionIds[sessionId] === true);
}

/** One field of a session, re-rendering only when that field changes. */
export function useSessionMachineId(sessionId: string): string | undefined {
    return useKeyedSelector(sessionLive, sessionId, (session) => session?.metadata?.machineId);
}

/**
 * What the machine last said about this session's runtime, if it said anything.
 *
 * Kept out of the session row on purpose: it arrives on the machine's own schedule, is not part
 * of the session's persisted state, and most rows never draw it. The statement is selected with
 * `useShallow` so a listing that replaces the entry object without changing what it says does not
 * wake the row — only a field a reader could act on (or the arrival time of an outstanding want)
 * does.
 */
export function useSessionRuntimeEntry(sessionId: string): SessionRuntimeEntry | undefined {
    return storage(useShallow((state) => state.sessionRuntime[sessionId]));
}

/**
 * Whether restarting this session would change its build.
 *
 * Asked by the row that draws the mark, not carried on the list row. The answer arrives on the
 * machine's own schedule, and it used to be folded into the list — so every machine status update
 * rebuilt the list and every row in it for a mark that one row shows. The two inputs are selected
 * per machine, so a write for another machine wakes nothing here.
 *
 * The baseline is the machine's own report, the same one the session page uses and in the same
 * order: the build on disk (what a restart would spawn), then the build the daemon is running,
 * then the fields written by the daemon, and only last the server's copy of the machine — which
 * is the one that goes stale on its own, and the one this rule used to be built on.
 */
export function useSessionNeedsRestart(session: Session): boolean {
    const machineId = session.metadata?.machineId;
    const machine = storage(useShallow((state) => machineId ? state.machines[machineId] : undefined));
    const live = storage(useShallow((state) => machineId ? state.daemonVersions[machineId] : undefined));
    const marked = sessionNeedsRestart(
        session,
        machineId && machine ? { [machineId]: machine } : {},
        machineId && live ? { [machineId]: live } : {},
    );
    logRestartMark(session, machine, live, marked);
    return marked;
}

/** The mark's inputs, once per change: a rule that decided wrongly and one handed nothing read alike. */
function logRestartMark(
    session: Session,
    machine: { daemonState?: { startedWithCliVersion?: string } | null; metadata?: { happyCliVersion?: string } | null } | undefined,
    live: { running: string; onDisk: string | null } | undefined,
    marked: boolean,
): void {
    const summary = `${session.id} session=${session.metadata?.version ?? '-'} onDisk=${live?.onDisk ?? '-'} running=${live?.running ?? '-'} record=${machine?.daemonState?.startedWithCliVersion ?? '-'} server=${machine?.metadata?.happyCliVersion ?? '-'} marked=${marked}`;
    if (restartMarkLogged.get(session.id) !== summary) {
        restartMarkLogged.set(session.id, summary);
        console.log(`🔄 list restart mark: ${summary}`);
    }
}

export function useOutboxEntry(localId: string | null | undefined): OutboxEntry | null {
    return storage((state) => (localId ? state.outbox[localId] ?? null : null));
}

export function useSessionMessages(sessionId: string): { messages: Message[], isLoaded: boolean, hasOlderMessages: boolean, isLoadingOlder: boolean, isFetching: boolean, oldestSeq: number, newestSeq: number, cachedBitmap: number, olderError: string | null, olderPaused: boolean } {
    return useKeyedSelector(sessionMessagesLive, sessionId, selectSessionMessages, shallowEqual);
}

const noMessages: Message[] = [];

/** Only what the chat screen draws; most writes replace `messages` and leave the rest alone. */
function selectSessionMessages(entry: SessionMessages | undefined) {
    return {
        messages: entry?.messages ?? noMessages,
        isLoaded: entry?.isLoaded ?? false,
        hasOlderMessages: entry?.hasOlderMessages ?? false,
        isLoadingOlder: entry?.isLoadingOlder ?? false,
        isFetching: entry?.isFetching ?? false,
        oldestSeq: entry?.oldestSeq ?? 0,
        newestSeq: entry?.newestSeq ?? 0,
        cachedBitmap: entry?.cachedBitmap ?? 0,
        olderError: entry?.olderError ?? null,
        olderPaused: entry?.olderPaused ?? false,
    };
}

/**
 * Whether a session needs a desktop session, and whether one is available right now.
 *
 * Reads both the machine roster and the session's own metadata: the roster carries live
 * availability and can be keyed by a different alias than the App row, while metadata preserves
 * the requirement even before a roster answer arrives (or over a channel that does not carry it).
 */
export function useSessionDesktop(sessionId: string): SessionDesktopState | null {
    const session = useKeyedValue(sessionLive, sessionId);
    return storage(useShallow((state) => resolveSessionDesktopState(sessionId, session, state.daemonSessionList)));
}

export function useSessionIsFetching(sessionId: string): boolean {
    return useKeyedSelector(sessionMessagesLive, sessionId, (entry) => entry?.isFetching ?? false);
}

export function useMessage(sessionId: string, messageId: string): Message | null {
    return useKeyedSelector(sessionMessagesLive, sessionId, (entry) => entry?.messagesMap[messageId] ?? null);
}

export function useSessionUsage(sessionId: string) {
    return useKeyedSelector(sessionMessagesLive, sessionId, (entry) => entry?.reducerState?.latestUsage ?? null);
}

const noResolvedPermissions: ReadonlySet<string> = new Set();

/**
 * Permission requests the message stream has already closed, by tool-call id.
 *
 * Answered requests leave `agentState.requests` only after the server acknowledges the state
 * update. While the server socket is down that acknowledgement waits — minutes, in one observed
 * session — so the session keeps reporting "permission required" after the user has answered.
 * The `permission-result` envelope, on the other hand, is written to the log as soon as the CLI
 * handles the answer and reaches every device over whichever channel is up. This is that answer,
 * readable by anything that currently asks `agentState.requests`.
 *
 * It is not a history: the reducer drops ids the server's list no longer holds, so the set only
 * covers requests the two reports currently disagree on.
 */
export function useResolvedPermissionIds(sessionId: string): ReadonlySet<string> {
    return useKeyedSelector(
        sessionMessagesLive,
        sessionId,
        (entry) => entry?.reducerState.resolvedPermissionIds ?? noResolvedPermissions,
    );
}

export function useSettings(): Settings {
    return storage(useShallow((state) => state.settings));
}

export function useSettingMutable<K extends keyof Settings>(name: K): [Settings[K], (value: Settings[K]) => void] {
    const setValue = React.useCallback((value: Settings[K]) => {
        sync.applySettings({ [name]: value });
    }, [name]);
    const value = useSetting(name);
    return [value, setValue];
}

export function useSetting<K extends keyof Settings>(name: K): Settings[K] {
    return storage(useShallow((state) => state.settings[name]));
}

export function useLocalSettings(): LocalSettings {
    return storage(useShallow((state) => state.localSettings));
}

export function useAllMachines(): Machine[] {
    return storage(useShallow((state) => {
        if (!state.isDataReady) return [];
        return (Object.values(state.machines).sort((a, b) => b.createdAt - a.createdAt)).filter((v) => v.active);
    }));
}

export function useMachine(machineId: string): Machine | null {
    return storage(useShallow((state) => state.machines[machineId] ?? null));
}

/** Every machine the server has told this App about, by id. */
export function useMachines(): Record<string, Machine> {
    return storage(useShallow((state) => state.machines));
}

/**
 * Presence for every machine the app currently knows about, by machineId — the server's view
 * (`Machine.active`) joined with the LAN scanner's (`lanSightings`).
 *
 * Deliberately one map rather than a `useMachinePresence(machineId)` hook: the session list
 * renders host groups inside a map/switch, where a per-item hook call would break the rules of
 * hooks. Callers read this once and index into it.
 *
 * Machines known only through a LAN sighting are included, so a daemon we have no server record
 * for still resolves to `lan` instead of disappearing.
 */
/** Machines the LAN scanner can currently see, by machineId. */
/** Where machines publish themselves on this network; a second source beside the mDNS sightings. */
export function useLanEndpoints(): Record<string, { baseUrls: string[]; at: number }> {
    return storage(useShallow((state) => state.lanEndpoints));
}

export function useLanSightings(): Record<string, LanSighting> {
    return storage(useShallow((state) => state.lanSightings));
}

/**
 * The live socket on one daemon route, or null when none is open. Distinct from a sighting: a
 * sighting means a daemon is reachable, this means a channel to one is actually established.
 */
/** Everything that is connected (or trying to be), by `machineId:route`. */
/**
 * How this App is reaching this session right now: whether anything is, and over which channel.
 *
 * One answer for the whole app. Everything that draws a session or counts it asks this, so a badge,
 * a status line, a group's "2/3 online" and the sort order cannot disagree about the same session —
 * which they did, because each of them worked it out from the raw channel state on its own.
 */
/**
 * Whether anything is reaching this session — the only part of the reach a list row draws.
 *
 * Subscribing to the whole `SessionReach` made every row re-render whenever any channel report
 * changed `seenAt` (a timestamp that moves on each daemon/relay answer), even though a row shows
 * only the online bit. Measured on a device: ~40 rows at ~1.1 renders/s each, continuously, with
 * the JS thread starved for tens of seconds. A boolean selector re-renders a row only when the
 * answer actually changes.
 */
export function useSessionOnline(sessionId: string, _machineId: string | undefined): boolean {
    // The answer is computed once per store write for every session (the same pass that decides
    // whether the list changed), keyed by session id. `machineId` is retained in the signature
    // because callers read it from the session; the projection uses that same field.
    return useKeyedValue(sessionOnlineLive, sessionId) ?? false;
}

export function useSessionReach(sessionId: string, machineId: string | undefined): SessionReach {
    // The server driver answers from the session itself (`active`/`activeAt`), which lives in the
    // keyed store now, so this key has to wake the hook as well as the channel facts in the store.
    useKeyedValue(sessionLive, sessionId);
    return storage(useShallow((state) => resolveSessionReach(
        sessionId,
        machineId,
        channelDrivers(withSessions(state), state.localSettings.channelPriority),
        Date.now(),
    )));
}

/** What each machine last said it is running. Empty until a machine has answered on a channel. */
export function useDaemonVersions(): Record<string, { running: string; onDisk: string | null; restartRequired: boolean; at: number }> {
    return storage(useShallow((state) => state.daemonVersions));
}


export function useDaemonSockets(): Record<string, DaemonConnectionState> {
    return storage(useShallow((state) => state.daemonSockets));
}

/**
 * The connections over one route, by machineId.
 *
 * A route is a transport, so "is the LAN up?" is a question about the machines it reaches: several
 * may be connected at once, and, since the unit is the daemon, none of them is *the* LAN connection.
 */
export function daemonConnectionsOn(
    sockets: Record<string, DaemonConnectionState>,
    route: DaemonRoute
): Record<string, DaemonConnectionState> {
    const on: Record<string, DaemonConnectionState> = {};
    for (const [id, state] of Object.entries(sockets)) {
        if (state.route === route) {
            on[id] = state;
        }
    }
    return on;
}

/** What the relay is holding, by machineId, with the sessions each machine published. */
export function useRelayDirectory(): Record<string, RelayDirectoryEntry> {
    return storage(useShallow((state) => state.relayDirectory));
}

/** Tags the relay holds that this device has no key for. */
export function useRelayUnknownTags(): string[] {
    return storage(useShallow((state) => state.relayUnknownTags));
}

/** Whether the App's one relay connection is up. */
export function useRelayHubConnected(): boolean {
    return storage((state) => state.relayHubConnected);
}

/** Named egress routes the relay offers to any recognized account. */
export function useRelayRoutes(): string[] {
    return storage(useShallow((state) => state.relayRoutes));
}

/** Public relay routes per machine id; presence means the machine published one. */
export function useRelayEndpoints(): Record<string, RelayEndpoint> {
    return storage(useShallow((state) => state.relayEndpoints));
}

/** The manually forced channel for a session, or null for automatic. */
export function useSessionChannelOverride(sessionId: string): SessionChannel | null {
    return storage(useShallow((state) => state.channelOverride[sessionId] ?? null));
}

/** What a LAN daemon reported about its sessions; empty unless the server could not answer. */
export function useLanSessionList(): Record<string, { isAlive: boolean; directory: string; agent: string; at: number }> {
    return storage(useShallow((state) => state.daemonSessionList));
}

/**
 * Every machine the app knows, by machineId, WITHOUT the `active` filter `useAllMachines` applies.
 * The session list groups by machine, and a machine that is currently server-inactive (but perhaps
 * LAN-reachable) still needs its real name rather than a bare machineId.
 */
export function useMachinesMap(): Record<string, Machine> {
    return storage(useShallow((state) => state.machines));
}

/** The last capability snapshot this machine published with its roster, if any. */
export function useMachineCapabilitySnapshot(machineId: string | undefined): MachineCapabilitySnapshot | null {
    return storage(useShallow((state) => (machineId ? state.machineCapabilities[machineId]?.snapshot ?? null : null)));
}

/** How a machine is being reached right now, from the channels. */
export function useMachinePresence(machineId: string | undefined): MachinePresence {
    const presence = useMachinePresenceMap();
    return machineId ? presence[machineId] ?? 'offline' : 'offline';
}

export function useMachinePresenceMap(): Record<string, MachinePresence> {
    const machines = storage(useShallow((state) => state.machines));
    const channelState = storage(useShallow(selectChannelState));
    const priority = storage(useShallow((state) => state.localSettings.channelPriority));
    const previous = React.useRef<Record<string, MachinePresence>>({});
    const next = React.useMemo(() => {
        // The channels that are switched on, in the order this device prefers them — decided in one
        // place now instead of here, in the header and in the resolver, each slightly differently.
        const drivers = channelDrivers(channelState, priority);
        // A machine is listed if anything knows about it, including one the server has never heard
        // of: a daemon advertising on this network is a machine, and dropping it would be a machine
        // that exists everywhere except the list.
        const ids = new Set([
            ...Object.keys(machines),
            ...Object.keys(channelState.lanSightings),
            ...Object.keys(channelState.relayDirectory),
        ]);
        const map: Record<string, MachinePresence> = {};
        for (const id of ids) {
            map[id] = resolveMachinePresence(drivers, id);
        }
        return map;
    }, [machines, channelState, priority]);
    // A channel transition rebuilds this map even when no machine's answer moved — a socket going
    // from retrying to opening is a new `daemonSockets` object and the same presence for every
    // machine. Handing that new object to the list re-renders it for nothing, so the previous map
    // is kept whenever the answers are equal.
    return React.useMemo(() => {
        const keys = Object.keys(next);
        const same = keys.length === Object.keys(previous.current).length
            && keys.every((id) => previous.current[id] === next[id]);
        if (!same) {
            previous.current = next;
        }
        return previous.current;
    }, [next]);
}

/**
 * A builder for a machine's per-channel glyphs, from the channels themselves.
 *
 * A builder rather than a hook per machine, because both callers draw badges *inside* a list of
 * machines, where a hook cannot be called per row. One question, asked of the same drivers, from
 * whatever row is being drawn.
 */
export function useMachineBadgeInputs(): (machineId: string) => { reach: MachineReach; capability: MachineCapability; link: MachineLink } {
    const channelState = storage(useShallow(selectChannelState));
    const priority = storage(useShallow((state) => state.localSettings.channelPriority));
    return React.useCallback(
        (machineId: string) => machineBadgeInputs(channelDrivers(channelState, priority), machineId),
        [channelState, priority],
    );
}

/**
 * One machine's glyph inputs, for a component that draws exactly one badge.
 *
 * The channel state gets a new object on every socket transition, so a builder has to be rebuilt
 * with it — and a component handed that builder re-renders with it even when its own machine's
 * glyphs did not move. This asks the drivers for one machine and keeps the previous answer while
 * it is the same, so the badge subscribes to its own machine rather than to every channel fact.
 */
export function useMachineBadgeInputsFor(machineId: string | undefined): { reach: MachineReach; capability: MachineCapability; link: MachineLink } {
    const channelState = storage(useShallow(selectChannelState));
    const priority = storage(useShallow((state) => state.localSettings.channelPriority));
    const previous = React.useRef<{ reach: MachineReach; capability: MachineCapability; link: MachineLink } | null>(null);
    const next = React.useMemo(
        () => machineBadgeInputs(channelDrivers(channelState, priority), machineId ?? ''),
        [channelState, priority, machineId],
    );
    return React.useMemo(() => {
        const last = previous.current;
        if (last
            && last.reach.server === next.reach.server
            && last.reach.lan === next.reach.lan
            && last.reach.relay === next.reach.relay
            && last.capability.lan === next.capability.lan
            && last.capability.relay === next.capability.relay
            && last.link.server === next.link.server
            && last.link.lan === next.link.lan
            && last.link.relay === next.link.relay) {
            return last;
        }
        previous.current = next;
        return next;
    }, [next]);
}

export function useSessionListViewData(): SessionListViewItem[] | null {
    const ready = storage((state) => state.isDataReady);
    const data = useValueStore(sessionListViewDataLive);
    return ready ? data : null;
}

export function useAllSessions(): Session[] {
    const ready = storage((state) => state.isDataReady);
    const sessions = useAllKeyedValues(sessionLive);
    return React.useMemo(
        () => ready ? [...sessions].sort((a, b) => sessionActivityAt(b) - sessionActivityAt(a)) : [],
        [ready, sessions],
    );
}

export function useLocalSettingMutable<K extends keyof LocalSettings>(name: K): [LocalSettings[K], (value: LocalSettings[K]) => void] {
    const setValue = React.useCallback((value: LocalSettings[K]) => {
        storage.getState().applyLocalSettings({ [name]: value });
    }, [name]);
    const value = useLocalSetting(name);
    return [value, setValue];
}

// Project management hooks
export function useProjects() {
    return storage(useShallow((state) => state.getProjects()));
}

export function useProject(projectId: string | null) {
    return storage(useShallow((state) => projectId ? state.getProject(projectId) : null));
}

export function useProjectForSession(sessionId: string | null) {
    return storage(useShallow((state) => sessionId ? state.getProjectForSession(sessionId) : null));
}

export function useProjectSessions(projectId: string | null) {
    return storage(useShallow((state) => projectId ? state.getProjectSessions(projectId) : []));
}

export function useProjectGitStatus(projectId: string | null) {
    return storage(useShallow((state) => projectId ? state.getProjectGitStatus(projectId) : null));
}

/**
 * The project's git status, read out of `projectManager` — a plain in-memory map that cannot
 * notify anyone. The status is written next to the session's own status, so that key is used as
 * the wake signal; the value itself is read live, because the project entry is shared by every
 * session in the same worktree and is updated from whichever of them fetched.
 */
export function useSessionProjectGitStatus(sessionId: string | null) {
    useKeyedValue(sessionGitStatusLive, sessionId ?? '');
    return sessionId ? projectManager.getSessionProjectGitStatus(sessionId) : null;
}

export function useLocalSetting<K extends keyof LocalSettings>(name: K): LocalSettings[K] {
    return storage(useShallow((state) => state.localSettings[name]));
}

// Artifact hooks
export function useArtifacts(): DecryptedArtifact[] {
    return storage(useShallow((state) => {
        if (!state.isDataReady) return [];
        // Filter out draft artifacts from the main list
        return Object.values(state.artifacts)
            .filter(artifact => !artifact.draft)
            .sort((a, b) => b.updatedAt - a.updatedAt);
    }));
}

export function useAllArtifacts(): DecryptedArtifact[] {
    return storage(useShallow((state) => {
        if (!state.isDataReady) return [];
        // Return all artifacts including drafts
        return Object.values(state.artifacts).sort((a, b) => b.updatedAt - a.updatedAt);
    }));
}

export function useDraftArtifacts(): DecryptedArtifact[] {
    return storage(useShallow((state) => {
        if (!state.isDataReady) return [];
        // Return only draft artifacts
        return Object.values(state.artifacts)
            .filter(artifact => artifact.draft === true)
            .sort((a, b) => b.updatedAt - a.updatedAt);
    }));
}

export function useArtifact(artifactId: string): DecryptedArtifact | null {
    return storage(useShallow((state) => state.artifacts[artifactId] ?? null));
}

export function useArtifactsCount(): number {
    return storage(useShallow((state) => {
        // Count only non-draft artifacts
        return Object.values(state.artifacts).filter(a => !a.draft).length;
    }));
}

export function useEntitlement(id: KnownEntitlements): boolean {
    return storage(useShallow((state) => state.purchases.entitlements[id] ?? false));
}

export function useRealtimeStatus(): 'disconnected' | 'connecting' | 'connected' | 'error' {
    return storage(useShallow((state) => state.realtimeStatus));
}

export function useRealtimeMode(): 'idle' | 'speaking' {
    return storage(useShallow((state) => state.realtimeMode));
}


/**
 * The slice of the store every channel answer is built from.
 *
 * One selector rather than the same nine fields listed at each call site: what the drivers read is
 * a fact about the channel layer, and a hook that named a different subset would be answering from
 * a different picture of the same store.
 */
export const selectChannelState = (state: StorageState): ChannelState => ({
    socketStatus: state.socketStatus,
    // Non-reactive on purpose: the callers of this selector ask machine-level questions (badges,
    // links, presence), where a session's own answer is never read. The snapshot is taken here
    // only because the drivers' input names sessions. The one place a session's answer matters —
    // the list build — reads the live store directly in `recomputeDerived`.
    sessions: sessionLive.snapshot(),
    machines: state.machines,
    daemonSockets: state.daemonSockets,
    daemonSessionList: state.daemonSessionList,
    lanSightings: state.lanSightings,
    lanEndpoints: state.lanEndpoints,
    candidateHealth: state.candidateHealth,
    relayEndpoints: state.relayEndpoints,
    relayDirectory: state.relayDirectory,
    relayHubConnected: state.relayHubConnected,
    lanNetworkAvailable: state.lanNetworkAvailable,
});

/**
 * Per enabled channel, in priority order, how its link is doing. LAN is hidden until a daemon has
 * been discovered, since it only exists on the local network; the server and the relay always
 * show, grey when down.
 */
export function useChannelLinks(): { channel: SessionChannel; state: ChannelLinkState }[] {
    const priority = storage(useShallow((state) => state.localSettings.channelPriority));
    // Built from the same state every other channel answer is built from, so the header cannot say a
    // channel is up that the rest of the App would not use — which is what happened while it read
    // the store's fields itself and the resolver read its own.
    const channelState = storage(useShallow(selectChannelState));
    return React.useMemo(() => channelLinks(channelDrivers(channelState, priority)), [channelState, priority]);
}


export function useSocketStatus() {
    return storage(useShallow((state) => ({
        status: state.socketStatus,
        lastConnectedAt: state.socketLastConnectedAt,
        lastDisconnectedAt: state.socketLastDisconnectedAt
    })));
}

export function useSessionGitStatus(sessionId: string): GitStatus | null {
    return useKeyedValue(sessionGitStatusLive, sessionId) ?? null;
}

export function useIsDataReady(): boolean {
    return storage(useShallow((state) => state.isDataReady));
}

export function useProfile() {
    return storage(useShallow((state) => state.profile));
}

export function useFriends() {
    return storage(useShallow((state) => state.friends));
}

export function useFriendRequests() {
    return storage(useShallow((state) => {
        // Filter friends to get pending requests (where status is 'pending')
        return Object.values(state.friends).filter(friend => friend.status === 'pending');
    }));
}

export function useAcceptedFriends() {
    return storage(useShallow((state) => {
        return Object.values(state.friends).filter(friend => friend.status === 'friend');
    }));
}

export function useFeedItems() {
    return storage(useShallow((state) => state.feedItems));
}
export function useFeedLoaded() {
    return storage((state) => state.feedLoaded);
}
export function useFriendsLoaded() {
    return storage((state) => state.friendsLoaded);
}

export function useFriend(userId: string | undefined) {
    return storage(useShallow((state) => userId ? state.friends[userId] : undefined));
}

export function useUser(userId: string | undefined) {
    return storage(useShallow((state) => userId ? state.users[userId] : undefined));
}

export function useRequestedFriends() {
    return storage(useShallow((state) => {
        // Filter friends to get sent requests (where status is 'requested')
        return Object.values(state.friends).filter(friend => friend.status === 'requested');
    }));
}
