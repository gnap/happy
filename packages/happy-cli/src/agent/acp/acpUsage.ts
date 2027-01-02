import type { SessionInferenceUsage } from '@slopus/happy-wire';

/**
 * ACP's `usage_update` notification.
 *
 * The base protocol defines `used` / `size` (the context gauge). Antigravity adds the turn's
 * token counters under `_meta.antigravity.turnUsage`; both shapes are carried here so the
 * session mapper can put them into the same usage contract Claude and Codex publish.
 */
export type AcpUsageSnapshot = {
  used?: number;
  size?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  thoughtTokens?: number;
  totalTokens?: number;
};

function nonNegativeNumber(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return Math.trunc(value);
}

function pickNumber(record: Record<string, unknown> | undefined, keys: string[]): number | undefined {
  if (!record) return undefined;
  for (const key of keys) {
    const value = nonNegativeNumber(record[key]);
    if (value !== undefined) return value;
  }
  return undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

/** Read the context and turn counters from an ACP `usage_update` payload. */
export function parseAcpUsageUpdate(update: unknown): AcpUsageSnapshot | undefined {
  const record = asRecord(update);
  if (!record) return undefined;

  const used = nonNegativeNumber(record['used']);
  const size = nonNegativeNumber(record['size']);
  const meta = asRecord(record['_meta']);
  const antigravity = asRecord(meta?.['antigravity']);
  const turnUsage = asRecord(antigravity?.['turnUsage']) ?? asRecord(antigravity?.['turn_usage']);

  const inputTokens = pickNumber(turnUsage, ['inputTokens', 'input_tokens']);
  const outputTokens = pickNumber(turnUsage, ['outputTokens', 'output_tokens']);
  const cacheReadTokens = pickNumber(turnUsage, [
    'cachedReadTokens',
    'cached_read_tokens',
    'cacheReadTokens',
    'cache_read_tokens',
    'cache_read_input_tokens',
  ]);
  const cacheWriteTokens = pickNumber(turnUsage, [
    'cachedWriteTokens',
    'cached_write_tokens',
    'cacheWriteTokens',
    'cache_write_tokens',
    'cache_creation_input_tokens',
  ]);
  const thoughtTokens = pickNumber(turnUsage, ['thoughtTokens', 'thought_tokens']);
  const totalTokens = pickNumber(turnUsage, ['totalTokens', 'total_tokens']);

  if (
    used === undefined
    && size === undefined
    && inputTokens === undefined
    && outputTokens === undefined
    && cacheReadTokens === undefined
    && cacheWriteTokens === undefined
    && thoughtTokens === undefined
    && totalTokens === undefined
  ) {
    return undefined;
  }

  return {
    ...(used !== undefined ? { used } : {}),
    ...(size !== undefined ? { size } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(thoughtTokens !== undefined ? { thoughtTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  };
}

/**
 * Project an ACP snapshot into the envelope usage contract.
 *
 * `used` is the live context occupancy, so it is passed as `context_size` directly instead of
 * letting the reader re-add input and cache counters (Antigravity reports those cumulatively
 * over the turn while `used` is the current window).
 */
export function sessionUsageFromAcpSnapshot(snapshot: unknown): SessionInferenceUsage | undefined {
  const record = asRecord(snapshot);
  if (!record) return undefined;

  const used = nonNegativeNumber(record['used']);
  const size = nonNegativeNumber(record['size']);
  const inputTokens = nonNegativeNumber(record['inputTokens']);
  const outputTokens = nonNegativeNumber(record['outputTokens']);
  const cacheReadTokens = nonNegativeNumber(record['cacheReadTokens']);
  const cacheWriteTokens = nonNegativeNumber(record['cacheWriteTokens']);

  const usage: SessionInferenceUsage = {
    ...(inputTokens !== undefined ? { input_tokens: inputTokens } : {}),
    ...(outputTokens !== undefined ? { output_tokens: outputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cache_read_input_tokens: cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cache_creation_input_tokens: cacheWriteTokens } : {}),
    ...(used !== undefined ? { context_size: used } : {}),
    ...(size !== undefined && size > 0 ? { context_window_tokens: size } : {}),
  };

  return Object.keys(usage).length > 0 ? usage : undefined;
}
