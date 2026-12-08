import { describe, expect, it } from 'vitest';
import { resolveSessionModelLabel } from './sessionModelLabel';

describe('resolveSessionModelLabel', () => {
    it('prefers the model the provider actually used over the configured one', () => {
        expect(resolveSessionModelLabel({
            usageModel: 'claude-opus-5',
            configuredModel: 'claude-opus-5-5',
        })).toBe('claude-opus-5');
    });

    it('keeps the last provider model when a fallback changed it', () => {
        // The configured model stays the one the session was opened with; the header must not
        // fall back to it after a safeguard switched the answering model.
        expect(resolveSessionModelLabel({
            usageModel: 'claude-opus-5',
            contextModel: 'Opus 5.5',
            configuredModel: 'claude-opus-5-5',
        })).toBe('claude-opus-5');
    });

    it('falls back to the /context model when no inference has reported one', () => {
        expect(resolveSessionModelLabel({
            usageModel: undefined,
            contextModel: 'Opus 5.5',
            configuredModel: 'claude-opus-5-5',
        })).toBe('Opus 5.5');
    });

    it('uses the configured model only before any provider model is known', () => {
        expect(resolveSessionModelLabel({
            configuredModel: 'deepseek-flash[1m]',
        })).toBe('deepseek-flash[1m]');
    });

    it('treats empty and blank strings as absent', () => {
        expect(resolveSessionModelLabel({
            usageModel: '',
            contextModel: '   ',
            configuredModel: 'claude-opus-5-5',
        })).toBe('claude-opus-5-5');
        expect(resolveSessionModelLabel({})).toBeUndefined();
    });
});
