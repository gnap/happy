/**
 * Settings › Usage data: provider plan windows and daily token activity, while the screen is
 * mounted.
 *
 * Channel ownership: the server owns Activity data and each daemon owns harness plan readings.
 * The shared snapshot lives in Relay KV account documents, coordinated with a single-writer lease
 * (the same pattern as rotating profile refresh tokens). The lease holder queries one preferred
 * daemon at a time — the profile's recorded owner first, then failover — writes the snapshot
 * through the KV CAS, and releases; other devices read KV and wait for its `kv-updated` nudge
 * instead of probing the same harnesses. Relay-disabled or old-relay devices fall back to the
 * local single-daemon path and keep the snapshot in their local account-document replica.
 */
import * as React from 'react';
import { AppState } from 'react-native';
import { useAuth } from '@/auth/AuthContext';
import { useAllMachines, useMachinePresenceMap, useSettings } from '@/sync/storage';
import { sync } from '@/sync/sync';
import { queryUsage, type UsageDataPoint } from '@/sync/apiUsage';
import type { UsageActivityRequest, UsageActivityResponse } from '@/sync/usageActivity';
import {
    authenticatedProviderProfiles,
    providerProfileSignature,
    type ProviderUsageEntry,
    type ProviderUsageRequest,
    type ProviderUsageResponse,
} from '@/sync/providerUsage';
import {
    USAGE_ACTIVITY_DOCUMENT_LOGICAL_KEY,
    PROVIDER_USAGE_DOCUMENT_LOGICAL_KEY,
    acquireUsageLease,
    activityNeedsRefresh,
    buildUsageActivityDocument,
    failedUsageActivityDocument,
    mergeProviderUsageDocuments,
    mergeUsageActivityDocuments,
    newUsageLeaseId,
    parseProviderUsageDocument,
    parseUsageActivityDocument,
    preferredActivityCandidates,
    providerEntriesFromDocument,
    providerUsageNeedsRefresh,
    queryProviderUsageByOwner,
    rebuildProviderUsageDocument,
    releaseUsageLease,
    usageMachineCandidates,
    usageRefreshLeaseId,
    type ProviderUsageFetchResult,
} from '@/sync/usageRefresh';
import { useAccountDocument } from '@/hooks/useAccountDocument';
import { buildUsageOverview, type UsageOverviewModel } from '@/components/usage/usageModel';

const REFRESH_INTERVAL_MS = 60_000;
const NOW_TICK_MS = 30_000;
const HISTORY_DAYS = 365;
const PROVIDER_RPC_TIMEOUT_MS = 65_000;
const ACTIVITY_RPC_TIMEOUT_MS = 25_000;
const UNSUPPORTED_MACHINE_COOLDOWN_MS = 10 * 60_000;
const FAILED_MACHINE_COOLDOWN_MS = 30_000;
/** Longer than the relay's 75s usage lease; a stale holder blocks waiting writers for one lease. */
const USAGE_LEASE_WAIT_DEADLINE_MS = 80_000;
const USAGE_LEASE_POLL_MS = 500;
const USAGE_LEASE_RENEW_MS = 25_000;
const USAGE_DOC_REFRESH_WAIT_MS = 5_000;

function historyWindow(nowMs: number): { startTime: number; endTime: number } {
    const start = new Date(nowMs);
    start.setHours(0, 0, 0, 0);
    start.setDate(start.getDate() - (HISTORY_DAYS - 1));
    const end = new Date(nowMs);
    end.setHours(23, 59, 59, 999);
    return {
        startTime: Math.floor(start.getTime() / 1000),
        endTime: Math.floor(end.getTime() / 1000),
    };
}

function isProviderUsageResponse(value: unknown): value is ProviderUsageResponse {
    return !!value && typeof value === 'object' && Array.isArray((value as ProviderUsageResponse).providers);
}

function isUsageActivityResponse(value: unknown): value is UsageActivityResponse {
    return !!value && typeof value === 'object' && Array.isArray((value as UsageActivityResponse).usage);
}

function rpcErrorText(value: unknown): string {
    if (!value || typeof value !== 'object') return '';
    const record = value as Record<string, unknown>;
    if (typeof record.error === 'string') return record.error;
    if (record.error && typeof record.error === 'object') {
        const message = (record.error as { message?: unknown }).message;
        if (typeof message === 'string') return message;
    }
    if (typeof record.message === 'string') return record.message;
    return '';
}

function isUnsupportedMachine(message: string): boolean {
    const lower = message.toLowerCase();
    return lower.includes('method not found')
        || lower.includes('unknown method')
        || lower.includes('(404)')
        || lower.includes('status=404');
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function setCooldown(
    cooldowns: React.MutableRefObject<Map<string, number>>,
    machineId: string,
    message: string,
): void {
    cooldowns.current.set(
        machineId,
        Date.now() + (isUnsupportedMachine(message)
            ? UNSUPPORTED_MACHINE_COOLDOWN_MS
            : FAILED_MACHINE_COOLDOWN_MS),
    );
}

export function useUsageOverview(): {
    overview: UsageOverviewModel;
    loading: boolean;
    now: number;
} {
    const auth = useAuth();
    const settings = useSettings();
    const machines = useAllMachines();
    const presence = useMachinePresenceMap();
    const providerProfiles = React.useMemo(
        () => authenticatedProviderProfiles(settings.profiles),
        [settings.profiles],
    );
    const profileKey = React.useMemo(
        () => providerProfileSignature(providerProfiles),
        [providerProfiles],
    );
    const reachableMachineKey = React.useMemo(
        () => usageMachineCandidates(machines, presence)
            .map((machine) => machine.id)
            .sort()
            .join(','),
        [machines, presence],
    );

    const providerDocument = useAccountDocument(PROVIDER_USAGE_DOCUMENT_LOGICAL_KEY, {
        merge: mergeProviderUsageDocuments,
    });
    const activityDocument = useAccountDocument(USAGE_ACTIVITY_DOCUMENT_LOGICAL_KEY, {
        merge: mergeUsageActivityDocuments,
    });

    const parsedProviderDocument = React.useMemo(
        () => parseProviderUsageDocument(providerDocument.entry.payload),
        [providerDocument.entry.payload],
    );
    const providerEntries = React.useMemo(
        () => providerEntriesFromDocument(parsedProviderDocument, providerProfiles),
        [parsedProviderDocument, providerProfiles],
    );
    const parsedActivityDocument = React.useMemo(
        () => parseUsageActivityDocument(activityDocument.entry.payload),
        [activityDocument.entry.payload],
    );
    const usagePoints = parsedActivityDocument?.points ?? [];

    const [providerLoading, setProviderLoading] = React.useState(true);
    const [activityLoading, setActivityLoading] = React.useState(true);
    const [now, setNow] = React.useState(() => Date.now());

    const mountedRef = React.useRef(true);
    const credentialsRef = React.useRef(auth.credentials);
    credentialsRef.current = auth.credentials;
    const providerProfilesRef = React.useRef(providerProfiles);
    providerProfilesRef.current = providerProfiles;
    const machinesRef = React.useRef(machines);
    machinesRef.current = machines;
    const presenceRef = React.useRef(presence);
    presenceRef.current = presence;
    const providerDocumentRef = React.useRef(providerDocument);
    providerDocumentRef.current = providerDocument;
    const activityDocumentRef = React.useRef(activityDocument);
    activityDocumentRef.current = activityDocument;
    const providerInFlightRef = React.useRef(false);
    const providerPendingRefreshRef = React.useRef(false);
    const activityInFlightRef = React.useRef(false);
    const activityPendingRefreshRef = React.useRef(false);
    const providerCooldownRef = React.useRef<Map<string, number>>(new Map());
    const activityCooldownRef = React.useRef<Map<string, number>>(new Map());
    const providerContextKey = providerDocument.context?.vaultId ?? '';
    const activityContextKey = activityDocument.context?.vaultId ?? '';

    React.useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
        };
    }, []);

    React.useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), NOW_TICK_MS);
        return () => clearInterval(timer);
    }, []);

    const loadProviders = React.useCallback(async () => {
        if (providerInFlightRef.current) {
            providerPendingRefreshRef.current = true;
            return;
        }
        if (!credentialsRef.current) {
            if (mountedRef.current) setProviderLoading(false);
            return;
        }
        const profiles = providerProfilesRef.current;
        if (profiles.length === 0) {
            if (mountedRef.current) setProviderLoading(false);
            return;
        }
        const doc = providerDocumentRef.current;
        if (!doc.entry.loaded || !doc.context) return;

        providerInFlightRef.current = true;
        try {
            const parsed = parseProviderUsageDocument(doc.getEntry().payload);
            let stale = providerUsageNeedsRefresh(parsed, profiles, Date.now());
            if (stale.length === 0) {
                if (mountedRef.current) setProviderLoading(false);
                return;
            }

            const candidates = usageMachineCandidates(machinesRef.current, presenceRef.current);
            const hasUsableCandidate = candidates.some((candidate) =>
                (providerCooldownRef.current.get(candidate.id) ?? 0) <= Date.now());
            if (!hasUsableCandidate) {
                if (mountedRef.current) setProviderLoading(false);
                return;
            }

            const context = doc.context;
            const relayUrl = doc.relayUrl;
            let activeLease: {
                id: string;
                refreshId: string;
                renew: ReturnType<typeof setInterval>;
            } | null = null;
            let fallback = !relayUrl;

            if (relayUrl) {
                const refreshId = await usageRefreshLeaseId({
                    accountSigningSecret: context.accountSigningSecret,
                    descriptor: `providers:${providerProfileSignature(profiles)}`,
                });
                const candidateLeaseId = newUsageLeaseId();
                const deadline = Date.now() + USAGE_LEASE_WAIT_DEADLINE_MS;
                let nextDocumentRefreshAt = 0;
                while (true) {
                    const lease = await acquireUsageLease({
                        relayUrl,
                        vaultId: context.vaultId,
                        accountSigningSecret: context.accountSigningSecret,
                        refreshId,
                        leaseId: candidateLeaseId,
                    });
                    if (lease.kind === 'granted') {
                        const leaseKeepalive = setInterval(() => {
                            void acquireUsageLease({
                                relayUrl,
                                vaultId: context.vaultId,
                                accountSigningSecret: context.accountSigningSecret,
                                refreshId,
                                leaseId: candidateLeaseId,
                            }).catch(() => undefined);
                        }, USAGE_LEASE_RENEW_MS);
                        activeLease = { id: candidateLeaseId, refreshId, renew: leaseKeepalive };
                        break;
                    }
                    if (lease.kind === 'held') {
                        const at = Date.now();
                        if (at >= deadline) break;
                        if (at >= nextDocumentRefreshAt) {
                            await doc.refresh();
                            nextDocumentRefreshAt = at + USAGE_DOC_REFRESH_WAIT_MS;
                            const fresh = parseProviderUsageDocument(doc.getEntry().payload);
                            if (providerUsageNeedsRefresh(fresh, providerProfilesRef.current, Date.now()).length === 0) {
                                if (mountedRef.current) setProviderLoading(false);
                                return;
                            }
                        }
                        await sleep(USAGE_LEASE_POLL_MS);
                        continue;
                    }
                    fallback = true;
                    break;
                }
                if (!activeLease && !fallback) {
                    // Another device holds the refresh lease for its full lifetime; wait for the
                    // next trigger rather than duplicating its probe.
                    if (mountedRef.current) setProviderLoading(false);
                    return;
                }
            }

            try {
                if (activeLease) {
                    await doc.refresh();
                    const latestParsed = parseProviderUsageDocument(doc.getEntry().payload);
                    stale = providerUsageNeedsRefresh(latestParsed, providerProfilesRef.current, Date.now());
                    if (stale.length === 0) {
                        if (mountedRef.current) setProviderLoading(false);
                        return;
                    }
                }

                const previous = parseProviderUsageDocument(doc.getEntry().payload);
                const ownerByProfileId: Record<string, string | undefined> = {};
                for (const profile of providerProfilesRef.current) {
                    ownerByProfileId[profile.profileId] = previous?.profiles[profile.profileId]?.ownerMachineId;
                }

                const result = await queryProviderUsageByOwner({
                    profiles: stale,
                    ownerByProfileId,
                    candidates,
                    isOnCooldown: (machineId, at) =>
                        (providerCooldownRef.current.get(machineId) ?? 0) > at,
                    call: async (machineId, requestProfiles): Promise<ProviderUsageFetchResult> => {
                        try {
                            const value = await sync.machineRpc<
                                ProviderUsageResponse | { error?: unknown },
                                ProviderUsageRequest
                            >(
                                machineId,
                                'getProviderUsage',
                                { profiles: requestProfiles },
                                { timeoutMs: PROVIDER_RPC_TIMEOUT_MS },
                            );
                            if (isProviderUsageResponse(value)) {
                                providerCooldownRef.current.delete(machineId);
                                return { kind: 'ok', providers: value.providers };
                            }
                            const message = rpcErrorText(value);
                            setCooldown(providerCooldownRef, machineId, message);
                            return { kind: 'error', message };
                        } catch (error) {
                            const message = error instanceof Error ? error.message : String(error);
                            setCooldown(providerCooldownRef, machineId, message);
                            return { kind: 'error', message };
                        }
                    },
                });

                const attemptedAt = Date.now();
                const nextDocument = rebuildProviderUsageDocument({
                    previous,
                    profiles: providerProfilesRef.current,
                    staleProfileIds: new Set(stale.map((profile) => profile.profileId)),
                    served: result.served,
                    attemptedAt,
                });
                await doc.save(nextDocument);
                if (mountedRef.current) setProviderLoading(false);
            } finally {
                if (activeLease) {
                    clearInterval(activeLease.renew);
                    await releaseUsageLease({
                        relayUrl: relayUrl!,
                        vaultId: context.vaultId,
                        accountSigningSecret: context.accountSigningSecret,
                        refreshId: activeLease.refreshId,
                        leaseId: activeLease.id,
                    }).catch(() => false);
                }
            }
        } finally {
            providerInFlightRef.current = false;
            if (mountedRef.current) setProviderLoading(false);
            if (providerPendingRefreshRef.current) {
                providerPendingRefreshRef.current = false;
                if (mountedRef.current) {
                    setTimeout(() => void loadProviders(), 0);
                }
            }
        }
    }, []);

    const loadActivity = React.useCallback(async () => {
        if (activityInFlightRef.current) {
            activityPendingRefreshRef.current = true;
            return;
        }
        if (!credentialsRef.current) {
            if (mountedRef.current) setActivityLoading(false);
            return;
        }
        const doc = activityDocumentRef.current;
        if (!doc.entry.loaded || !doc.context) return;

        activityInFlightRef.current = true;
        try {
            const requestWindow = historyWindow(Date.now());
            const request: UsageActivityRequest = { ...requestWindow, groupBy: 'day' };
            const windowKey = `${request.startTime}:${request.endTime}:${request.groupBy}`;
            const parsed = parseUsageActivityDocument(doc.getEntry().payload);
            if (!activityNeedsRefresh(parsed, windowKey, Date.now())) {
                if (mountedRef.current) setActivityLoading(false);
                return;
            }

            const context = doc.context;
            const relayUrl = doc.relayUrl;
            let activeLease: {
                id: string;
                refreshId: string;
                renew: ReturnType<typeof setInterval>;
            } | null = null;
            let fallback = !relayUrl;

            if (relayUrl) {
                const refreshId = await usageRefreshLeaseId({
                    accountSigningSecret: context.accountSigningSecret,
                    descriptor: `activity:${windowKey}`,
                });
                const candidateLeaseId = newUsageLeaseId();
                const deadline = Date.now() + USAGE_LEASE_WAIT_DEADLINE_MS;
                let nextDocumentRefreshAt = 0;
                while (true) {
                    const lease = await acquireUsageLease({
                        relayUrl,
                        vaultId: context.vaultId,
                        accountSigningSecret: context.accountSigningSecret,
                        refreshId,
                        leaseId: candidateLeaseId,
                    });
                    if (lease.kind === 'granted') {
                        const leaseKeepalive = setInterval(() => {
                            void acquireUsageLease({
                                relayUrl,
                                vaultId: context.vaultId,
                                accountSigningSecret: context.accountSigningSecret,
                                refreshId,
                                leaseId: candidateLeaseId,
                            }).catch(() => undefined);
                        }, USAGE_LEASE_RENEW_MS);
                        activeLease = { id: candidateLeaseId, refreshId, renew: leaseKeepalive };
                        break;
                    }
                    if (lease.kind === 'held') {
                        const at = Date.now();
                        if (at >= deadline) break;
                        if (at >= nextDocumentRefreshAt) {
                            await doc.refresh();
                            nextDocumentRefreshAt = at + USAGE_DOC_REFRESH_WAIT_MS;
                            const fresh = parseUsageActivityDocument(doc.getEntry().payload);
                            if (!activityNeedsRefresh(fresh, windowKey, Date.now())) {
                                if (mountedRef.current) setActivityLoading(false);
                                return;
                            }
                        }
                        await sleep(USAGE_LEASE_POLL_MS);
                        continue;
                    }
                    fallback = true;
                    break;
                }
                if (!activeLease && !fallback) {
                    if (mountedRef.current) setActivityLoading(false);
                    return;
                }
            }

            try {
                if (activeLease) {
                    await doc.refresh();
                    const fresh = parseUsageActivityDocument(doc.getEntry().payload);
                    if (!activityNeedsRefresh(fresh, windowKey, Date.now())) {
                        if (mountedRef.current) setActivityLoading(false);
                        return;
                    }
                }

                const previous = parseUsageActivityDocument(doc.getEntry().payload);
                const candidates = preferredActivityCandidates(
                    usageMachineCandidates(machinesRef.current, presenceRef.current),
                    previous?.ownerMachineId,
                );
                let points: UsageDataPoint[] | null = null;
                let ownerMachineId: string | undefined;
                let source: 'daemon' | 'server' | undefined;

                for (const machine of candidates) {
                    const cooldownUntil = activityCooldownRef.current.get(machine.id) ?? 0;
                    if (cooldownUntil > Date.now()) continue;
                    try {
                        const value = await sync.machineRpc<
                            UsageActivityResponse | { error?: unknown },
                            UsageActivityRequest
                        >(
                            machine.id,
                            'getUsageActivity',
                            request,
                            { timeoutMs: ACTIVITY_RPC_TIMEOUT_MS },
                        );
                        if (isUsageActivityResponse(value)) {
                            activityCooldownRef.current.delete(machine.id);
                            points = value.usage;
                            ownerMachineId = machine.id;
                            source = 'daemon';
                            break;
                        }
                        const message = rpcErrorText(value);
                        setCooldown(activityCooldownRef, machine.id, message);
                    } catch (error) {
                        const message = error instanceof Error ? error.message : String(error);
                        setCooldown(activityCooldownRef, machine.id, message);
                    }
                }

                if (points === null) {
                    const credentials = credentialsRef.current;
                    if (credentials) {
                        try {
                            const response = await queryUsage(credentials, request);
                            if (Array.isArray(response.usage)) {
                                points = response.usage;
                                source = 'server';
                                ownerMachineId = undefined;
                            }
                        } catch {
                            // Keep the previous snapshot on the screen.
                        }
                    }
                }

                const at = Date.now();
                const nextDocument = points !== null
                    ? buildUsageActivityDocument({
                        windowKey,
                        points,
                        refreshedAt: at,
                        ...(source ? { source } : {}),
                        ...(ownerMachineId ? { ownerMachineId } : {}),
                    })
                    : failedUsageActivityDocument({
                        previous,
                        windowKey,
                        attemptedAt: at,
                    });
                await doc.save(nextDocument);
                if (mountedRef.current) setActivityLoading(false);
            } finally {
                if (activeLease) {
                    clearInterval(activeLease.renew);
                    await releaseUsageLease({
                        relayUrl: relayUrl!,
                        vaultId: context.vaultId,
                        accountSigningSecret: context.accountSigningSecret,
                        refreshId: activeLease.refreshId,
                        leaseId: activeLease.id,
                    }).catch(() => false);
                }
            }
        } finally {
            activityInFlightRef.current = false;
            if (mountedRef.current) setActivityLoading(false);
            if (activityPendingRefreshRef.current) {
                activityPendingRefreshRef.current = false;
                if (mountedRef.current) {
                    setTimeout(() => void loadActivity(), 0);
                }
            }
        }
    }, []);

    React.useEffect(() => {
        void loadProviders();
        const timer = setInterval(() => void loadProviders(), REFRESH_INTERVAL_MS);
        const subscription = AppState.addEventListener('change', (state) => {
            if (state === 'active') void loadProviders();
        });
        return () => {
            clearInterval(timer);
            subscription.remove();
        };
    }, [
        loadProviders,
        profileKey,
        reachableMachineKey,
        providerDocument.entry.loaded,
        providerContextKey,
    ]);

    React.useEffect(() => {
        void loadActivity();
        const timer = setInterval(() => void loadActivity(), REFRESH_INTERVAL_MS);
        const subscription = AppState.addEventListener('change', (state) => {
            if (state === 'active') void loadActivity();
        });
        return () => {
            clearInterval(timer);
            subscription.remove();
        };
    }, [
        loadActivity,
        reachableMachineKey,
        activityDocument.entry.loaded,
        activityContextKey,
        auth.credentials,
    ]);

    const overview = React.useMemo(
        () => buildUsageOverview({
            providerEntries,
            profiles: settings.profiles,
            usagePoints,
            nowMs: now,
        }),
        [providerEntries, settings.profiles, usagePoints, now],
    );

    const loading = (providerLoading && providerProfiles.length > 0) || activityLoading;
    return { overview, loading, now };
}
