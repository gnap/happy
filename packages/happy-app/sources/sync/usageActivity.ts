/**
 * Account usage activity shared with the daemon's `getUsageActivity` machine RPC.
 *
 * The server still stores the usage database, but the App fetches it through a reachable daemon
 * (LAN/relay first, server-carried machine RPC last) and uses the direct server API only as a
 * fallback when no machine can carry the request.
 */
import type { UsageDataPoint } from './apiUsage';

export type UsageActivityRequest = {
    sessionId?: string;
    startTime?: number;
    endTime?: number;
    groupBy?: 'hour' | 'day';
};

export type UsageActivityResponse = {
    usage: UsageDataPoint[];
};
