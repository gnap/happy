import { describe, expect, it } from 'vitest';
import { parseAcpUsageUpdate, sessionUsageFromAcpSnapshot } from './acpUsage';

describe('parseAcpUsageUpdate', () => {
  it('reads Antigravity turn usage and context gauge', () => {
    const snapshot = parseAcpUsageUpdate({
      sessionUpdate: 'usage_update',
      size: 1048576,
      used: 14692,
      _meta: {
        antigravity: {
          turnUsage: {
            inputTokens: 30385,
            outputTokens: 600,
            cachedReadTokens: 11740,
            cachedWriteTokens: 0,
            thoughtTokens: 290,
            totalTokens: 42725,
          },
        },
      },
    });

    expect(snapshot).toEqual({
      used: 14692,
      size: 1048576,
      inputTokens: 30385,
      outputTokens: 600,
      cacheReadTokens: 11740,
      cacheWriteTokens: 0,
      thoughtTokens: 290,
      totalTokens: 42725,
    });
  });

  it('reads the base ACP context fields without turn counters', () => {
    expect(parseAcpUsageUpdate({ used: 1234, size: 200000 })).toEqual({ used: 1234, size: 200000 });
  });

  it('accepts snake_case turn counters', () => {
    const snapshot = parseAcpUsageUpdate({
      used: 10,
      size: 100,
      _meta: {
        antigravity: {
          turn_usage: {
            input_tokens: 8,
            output_tokens: 2,
            cached_read_tokens: 1,
            cached_write_tokens: 3,
          },
        },
      },
    });
    expect(snapshot).toMatchObject({
      inputTokens: 8,
      outputTokens: 2,
      cacheReadTokens: 1,
      cacheWriteTokens: 3,
    });
  });

  it('rejects malformed or empty payloads', () => {
    expect(parseAcpUsageUpdate(null)).toBeUndefined();
    expect(parseAcpUsageUpdate({ sessionUpdate: 'usage_update' })).toBeUndefined();
    expect(parseAcpUsageUpdate({ used: -1, size: 'nope' })).toBeUndefined();
  });
});

describe('sessionUsageFromAcpSnapshot', () => {
  it('maps Antigravity counters and the context gauge into the envelope contract', () => {
    const usage = sessionUsageFromAcpSnapshot({
      used: 12993,
      size: 1048576,
      inputTokens: 14896,
      outputTokens: 488,
      cacheReadTokens: 10227,
      cacheWriteTokens: 0,
      thoughtTokens: 319,
      totalTokens: 25611,
    });

    expect(usage).toEqual({
      input_tokens: 14896,
      output_tokens: 488,
      cache_read_input_tokens: 10227,
      cache_creation_input_tokens: 0,
      context_size: 12993,
      context_window_tokens: 1048576,
    });
  });

  it('keeps a context-only snapshot usable', () => {
    expect(sessionUsageFromAcpSnapshot({ used: 42, size: 1000 })).toEqual({
      context_size: 42,
      context_window_tokens: 1000,
    });
  });

  it('returns undefined when no usage field is present', () => {
    expect(sessionUsageFromAcpSnapshot({})).toBeUndefined();
    expect(sessionUsageFromAcpSnapshot({ size: 0, used: -1 })).toBeUndefined();
  });
});
