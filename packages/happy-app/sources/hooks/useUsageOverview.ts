/**
 * Settings › Usage data: provider plan windows and daily token activity, while the screen is
 * mounted.
 *
 * Channel ownership: the server owns Activity data and each daemon owns harness plan readings.
 * The App asks reachable machines over the existing machine RPC (LAN/relay first, server as one
 * channel among them, never the only road); `getUsageActivity` lets a daemon read the server data
 * on the App's behalf, with a direct server query kept only as a fallback when no machine can
 * carry it. The daemon coalesces/caches probes per profile, so this hook is only a visible-screen
 * trigger and machine heartbeat/store churn cannot restart polling.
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
    mergeProviderUsageEntries,
    providerProfileSignature,
    type ProviderUsageEntry,
    type ProviderUsageRequest,
    type ProviderUsageResponse,
} from '@/sync/providerUsage';
import { buildUsageOverview, type UsageOverviewModel } from '@/components/usage/usageModel';

const REFRESH_INTERVAL_MS = 60_000;
const NOW_TICK_MS = 30_000;
const HISTORY_DAYS = 365;
const PROVIDER_RPC_TIMEOUT_MS = 45_000;
const ACTIVITY_RPC_TIMEOUT_MS = 25_000;
const UNSUPPORTED_MACHINE_COOLDOWN_MS = 10 * 60_000;
const FAILED_MACHINE_COOLDOWN_MS = 30_000;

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

function presenceRank(presence: string | undefined): number {
    if (presence === 'lan') return 0;
    if (presence === 'relay') return 1;
    if (presence === 'server') return 2;
    return 3;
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
        () => machines
            .filter((machine) => (presence[machine.id] ?? 'offline') !== 'offline')
            .map((machine) => machine.id)
            .sort()
            .join(','),
        [machines, presence],
    );

    const [providerEntries, setProviderEntries] = React.useState<ProviderUsageEntry[]>([]);
    const [providerLoading, setProviderLoading] = React.useState(true);
    const [usagePoints, setUsagePoints] = React.useState<UsageDataPoint[]>([]);
    const [activityLoading, setActivityLoading] = React.useState(true);
    const [now, setNow] = React.useState(() => Date.now());

    const mountedRef = React.useRef(true);
    const providerProfilesRef = React.useRef(providerProfiles);
    const machinesRef = React.useRef(machines);
    const presenceRef = React.useRef(presence);
    const providerInFlightRef = React.useRef(false);
    const providerPendingRefreshRef = React.useRef(false);
    const providerCooldownRef = React.useRef<Map<string, number>>(new Map());
    const activityCooldownRef = React.useRef<Map<string, number>>(new Map());

    React.useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
        };
    }, []);

    React.useEffect(() => {
        providerProfilesRef.current = providerProfiles;
    }, [providerProfiles]);
    React.useEffect(() => {
        machinesRef.current = machines;
    }, [machines]);
    React.useEffect(() => {
        presenceRef.current = presence;
    }, [presence]);

    React.useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), NOW_TICK_MS);
        return () => clearInterval(timer);
    }, []);

    const loadProviders = React.useCallback(async () => {
        if (providerInFlightRef.current) {
            providerPendingRefreshRef.current = true;
            return;
        }
        const profiles = providerProfilesRef.current;
        if (profiles.length === 0) {
            if (mountedRef.current) {
                setProviderEntries([]);
                setProviderLoading(false);
            }
            return;
        }

        providerInFlightRef.current = true;
        try {
            const startedAt = Date.now();
            const candidates = machinesRef.current.filter((machine) => {
                if ((presenceRef.current[machine.id] ?? 'offline') === 'offline') return false;
                const cooldownUntil = providerCooldownRef.current.get(machine.id) ?? 0;
                return cooldownUntil <= startedAt;
            });

            let incoming: ProviderUsageEntry[] = [];
            await Promise.all(candidates.map(async (machine) => {
                try {
                    const value = await sync.machineRpc<ProviderUsageResponse | { error?: unknown }, ProviderUsageRequest>(
                        machine.id,
                        'getProviderUsage',
                        { profiles },
                        { timeoutMs: PROVIDER_RPC_TIMEOUT_MS },
                    );
                    if (isProviderUsageResponse(value)) {
                        providerCooldownRef.current.delete(machine.id);
                        incoming = incoming.concat(value.providers);
                        return;
                    }
                    const message = rpcErrorText(value);
                    providerCooldownRef.current.set(
                        machine.id,
                        Date.now() + (isUnsupportedMachine(message)
                            ? UNSUPPORTED_MACHINE_COOLDOWN_MS
                            : FAILED_MACHINE_COOLDOWN_MS),
                    );
                } catch (error) {
                    const message = error instanceof Error ? error.message : String(error);
                    providerCooldownRef.current.set(
                        machine.id,
                        Date.now() + (isUnsupportedMachine(message)
                            ? UNSUPPORTED_MACHINE_COOLDOWN_MS
                            : FAILED_MACHINE_COOLDOWN_MS),
                    );
                }
            }));

            if (!mountedRef.current) return;
            if (incoming.length > 0) {
                // The daemon omits failed accounts; merge successful machines so two machines
                // sharing one profile never produce two rows. A newer complete reading replaces
                // the same provider id while older machines remain available as a fallback.
                setProviderEntries((previous) => mergeProviderUsageEntries(previous, incoming));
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
    }, [loadProviders, profileKey, reachableMachineKey]);

    React.useEffect(() => {
        const credentials = auth.credentials;
        if (!credentials) {
            setUsagePoints([]);
            setActivityLoading(false);
            return;
        }
        let cancelled = false;
        let inFlight = false;

        const load = async () => {
            if (inFlight) return;
            inFlight = true;
            try {
                const { startTime, endTime } = historyWindow(Date.now());
                const request: UsageActivityRequest = { startTime, endTime, groupBy: 'day' };
                let points: UsageDataPoint[] | null = null;

                const candidates = machinesRef.current
                    .filter((machine) => (presenceRef.current[machine.id] ?? 'offline') !== 'offline')
                    .sort((left, right) => {
                        const byPresence = presenceRank(presenceRef.current[left.id])
                            - presenceRank(presenceRef.current[right.id]);
                        return byPresence !== 0 ? byPresence : left.id.localeCompare(right.id);
                    });

                // Prefer a daemon over LAN/relay (machineRpc itself carries across its channels);
                // only one machine has to answer because Activity is account-wide.
                for (const machine of candidates) {
                    const cooldownUntil = activityCooldownRef.current.get(machine.id) ?? 0;
                    if (cooldownUntil > Date.now()) continue;
                    try {
                        const value = await sync.machineRpc<UsageActivityResponse | { error?: unknown }, UsageActivityRequest>(
                            machine.id,
                            'getUsageActivity',
                            request,
                            { timeoutMs: ACTIVITY_RPC_TIMEOUT_MS },
                        );
                        if (isUsageActivityResponse(value)) {
                            activityCooldownRef.current.delete(machine.id);
                            points = value.usage;
                            break;
                        }
                        const message = rpcErrorText(value);
                        activityCooldownRef.current.set(
                            machine.id,
                            Date.now() + (isUnsupportedMachine(message)
                                ? UNSUPPORTED_MACHINE_COOLDOWN_MS
                                : FAILED_MACHINE_COOLDOWN_MS),
                        );
                    } catch (error) {
                        const message = error instanceof Error ? error.message : String(error);
                        activityCooldownRef.current.set(
                            machine.id,
                            Date.now() + (isUnsupportedMachine(message)
                                ? UNSUPPORTED_MACHINE_COOLDOWN_MS
                                : FAILED_MACHINE_COOLDOWN_MS),
                        );
                    }
                }

                // Direct server query only when no daemon carried the request (for example a
                // device with no daemon at all). Server remains the data source, not the only road.
                if (points === null) {
                    try {
                        const response = await queryUsage(credentials, request);
                        if (Array.isArray(response.usage)) points = response.usage;
                    } catch {
                        // Keep the last points on the screen.
                    }
                }

                if (cancelled) return;
                if (points !== null) setUsagePoints(points);
                setActivityLoading(false);
            } finally {
                inFlight = false;
            }
        };

        void load();
        const timer = setInterval(() => void load(), REFRESH_INTERVAL_MS);
        const subscription = AppState.addEventListener('change', (state) => {
            if (state === 'active') void load();
        });
        return () => {
            cancelled = true;
            clearInterval(timer);
            subscription.remove();
        };
    }, [auth.credentials]);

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
