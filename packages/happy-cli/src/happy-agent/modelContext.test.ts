import { describe, expect, it } from 'vitest';

import {
    DEFAULT_CONTEXT_WINDOW_TOKENS,
    autoCompactWindowForModel,
    contextWindowForModel,
    contextWindowFromModelSuffix,
    knownModelFor,
} from './modelContext';

describe('Happy Harness model context resolution', () => {
    it('reads the Claude Code [1m] opt-in suffix without trusting the bare model name', () => {
        expect(contextWindowFromModelSuffix('deepseek-flash[1m]')).toBe(1_000_000);
        expect(contextWindowFromModelSuffix('vendor/model[200k]')).toBe(200_000);
        expect(contextWindowFromModelSuffix('deepseek-flash')).toBeUndefined();

        expect(contextWindowForModel('deepseek-flash[1m]')).toBe(1_000_000);
        expect(contextWindowForModel('deepseek-flash')).toBe(DEFAULT_CONTEXT_WINDOW_TOKENS);
    });

    it('matches curated model windows by exact id or model tail', () => {
        expect(contextWindowForModel('anthropic/opus-5')).toBe(1_000_000);
        expect(contextWindowForModel('opus-5')).toBe(1_000_000);
        expect(knownModelFor('anthropic/opus-5')?.autoCompactWindow).toBe(333_000);
        expect(autoCompactWindowForModel('anthropic/opus-5')).toBe(333_000);
    });

    it('gives native Claude tier aliases their catalog context window', () => {
        expect(knownModelFor('opus')?.id).toBe('anthropic/opus-5');
        expect(contextWindowForModel('opus')).toBe(1_000_000);
        expect(autoCompactWindowForModel('opus')).toBe(333_000);
        expect(knownModelFor('sonnet')?.id).toBe('anthropic/sonnet-5');
        expect(knownModelFor('fable')?.id).toBe('anthropic/fable-5');
    });

    it('applies profile overrides ahead of catalog and fallback windows', () => {
        expect(contextWindowForModel('deepseek-flash[1m]', {
            env: { CLAUDE_CODE_MAX_CONTEXT_TOKENS: '500000' },
        })).toBe(500_000);

        expect(autoCompactWindowForModel('deepseek-flash[1m]', {
            env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '900000' },
        })).toBe(900_000);

        expect(autoCompactWindowForModel('anthropic/opus-5', {
            env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '900000' },
        })).toBe(900_000);
    });

    it('falls back to 75% of the resolved context window', () => {
        expect(autoCompactWindowForModel('deepseek-flash[1m]')).toBe(750_000);
        expect(autoCompactWindowForModel('deepseek-flash')).toBe(150_000);
        expect(autoCompactWindowForModel(undefined)).toBe(150_000);
    });

    it('resolves GLM 5.3 aliases to their real 1M window and 750k auto-compact threshold', () => {
        expect(contextWindowForModel('glm-5.3-mb')).toBe(1_000_000);
        expect(contextWindowForModel('GLM-5.3')).toBe(1_000_000);
        expect(contextWindowForModel('zai/glm-5.3-mb[1m]')).toBe(1_000_000);
        expect(autoCompactWindowForModel('glm-5.3-mb')).toBe(750_000);
        expect(autoCompactWindowForModel('glm-5.3-mb', {
            env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '900000' },
        })).toBe(900_000);
    });

    it('resolves curated Grok 4.7/4.6 context windows even when the base catalog lacks them', () => {
        expect(contextWindowForModel('grok-4.7')).toBe(500_000);
        expect(contextWindowForModel('xai/grok-4.6')).toBe(500_000);
        expect(autoCompactWindowForModel('grok-4.7')).toBe(375_000);
        expect(contextWindowForModel('grok-composer-2.5-fast')).toBe(200_000);
    });

    it('ignores malformed env values instead of disabling compaction', () => {
        expect(autoCompactWindowForModel('deepseek-flash[1m]', {
            env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: 'auto' },
        })).toBe(750_000);
        expect(contextWindowForModel('deepseek-flash[1m]', {
            env: { CLAUDE_CODE_MAX_CONTEXT_TOKENS: '0' },
        })).toBe(1_000_000);
    });
});
