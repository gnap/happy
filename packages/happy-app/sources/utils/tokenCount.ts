import type { UsageData } from '@/sync/typesRaw';

/**
 * Sum a turn-end usage rollup the way the session info screen already does:
 * input, output, cache read and cache write. Returns 0 when the turn reported
 * no usable usage.
 */
export function usageTotalTokens(usage: UsageData | null | undefined): number {
    if (!usage) return 0;
    const total = (usage.input_tokens ?? 0)
        + (usage.output_tokens ?? 0)
        + (usage.cache_read_input_tokens ?? 0)
        + (usage.cache_creation_input_tokens ?? 0);
    return Number.isFinite(total) && total > 0 ? total : 0;
}

/**
 * Official Desktop `agentTraceTokenCountFormat`: 840, 3.4k, 12k, 1.2M.
 * Whole values never keep a trailing `.0`.
 */
export function formatCompactTokenCount(value: number): string {
    if (value >= 1_000_000) {
        const scaled = value / 1_000_000;
        return `${scaled >= 10 ? Math.round(scaled) : scaled.toFixed(1).replace(/\.0$/, '')}M`;
    }
    if (value >= 10_000) return `${Math.round(value / 1_000)}k`;
    if (value >= 1_000) {
        const scaled = value / 1_000;
        return `${scaled >= 10 ? Math.round(scaled) : scaled.toFixed(1).replace(/\.0$/, '')}k`;
    }
    return String(Math.max(0, Math.round(value)));
}
