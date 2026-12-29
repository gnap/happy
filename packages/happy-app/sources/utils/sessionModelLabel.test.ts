import { describe, expect, it } from 'vitest';
import { resolveSessionModelIdentity, resolveSessionModelLabel } from './sessionModelLabel';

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

describe('resolveSessionModelIdentity', () => {
    it('keeps the init and result models apart', () => {
        expect(resolveSessionModelIdentity({
            usageModel: 'glm-5.3',
            modelKey: 'glm-5.3',
            configuredModel: 'deepseek-v4-pro[1m]',
        })).toEqual({
            initModel: 'deepseek-v4-pro[1m]',
            resultModel: 'glm-5.3',
            resultKey: 'glm-5.3',
            label: 'glm-5.3',
            mismatch: true,
        });
    });

    it('does not flag the [1m] spelling as a different model', () => {
        expect(resolveSessionModelIdentity({
            usageModel: 'deepseek-v4-pro',
            modelKey: 'deepseek-v4-pro',
            configuredModel: 'deepseek-v4-pro[1m]',
        }).mismatch).toBe(false);
    });

    it('only claims a mismatch when both sides are known', () => {
        expect(resolveSessionModelIdentity({
            configuredModel: 'deepseek-v4-pro[1m]',
        }).mismatch).toBe(false);
        expect(resolveSessionModelIdentity({
            usageModel: 'glm-5.3',
        }).mismatch).toBe(false);
    });

    it('does not flash red from a display alias when the CLI sent no canonical key', () => {
        // Older CLIs only sent the assistant's display name. It cannot prove a switch.
        expect(resolveSessionModelIdentity({
            usageModel: 'GLM-5.3',
            configuredModel: 'glm-5.3-mb[1m]',
        }).mismatch).toBe(false);
    });

    it('compares the canonical modelUsage key, not the assistant display alias', () => {
        // Real session: init `glm-5.3-mb[1m]`; the assistant stream echoes `GLM-5.3`,
        // while the result's modelUsage names `glm-5.3-mb`. They are the same model.
        const identity = resolveSessionModelIdentity({
            usageModel: 'GLM-5.3',
            modelKey: 'glm-5.3-mb',
            configuredModel: 'glm-5.3-mb[1m]',
        });
        expect(identity.label).toBe('GLM-5.3');
        expect(identity.mismatch).toBe(false);
        expect(identity.resultKey).toBe('glm-5.3-mb');
    });

    it('still flags a real model switch reported under a different key', () => {
        expect(resolveSessionModelIdentity({
            usageModel: 'GLM-5.3',
            modelKey: 'glm-5.3-mb',
            configuredModel: 'claude-opus-4-8[1m]',
        }).mismatch).toBe(true);
    });

    it('does not flag a configured family alias that resolves to a concrete model', () => {
        expect(resolveSessionModelIdentity({
            usageModel: 'claude-opus-4-8',
            modelKey: 'claude-opus-4-8',
            configuredModel: 'opus',
        }).mismatch).toBe(false);
    });

    it('does not color a configured profile tier resolved through its environment', () => {
        expect(resolveSessionModelIdentity({
            usageModel: 'GLM-5.3-FP8',
            modelKey: 'GLM-5.3-FP8',
            configuredModel: 'opus',
        }).mismatch).toBe(false);
    });

    it('flags a concrete version downgrade', () => {
        expect(resolveSessionModelIdentity({
            usageModel: 'claude-opus-4-8',
            modelKey: 'claude-opus-4-8',
            configuredModel: 'claude-opus-5-5',
        }).mismatch).toBe(true);
    });

    it('compares the rejected model, not the fallback init, while the fallback answers', () => {
        // A safeguard switched Opus 5.5 to Opus 4.8 and the SDK emitted a fresh init for 4.8.
        // The session's `sessionModel` mirror follows that init; the mismatch is against 5.5.
        const identity = resolveSessionModelIdentity({
            usageModel: 'claude-opus-4-8',
            modelKey: 'claude-opus-4-8',
            configuredModel: 'claude-opus-4-8',
            fallbackOriginalModel: 'claude-opus-5-5',
            fallbackModel: 'claude-opus-4-8',
        });
        expect(identity.initModel).toBe('claude-opus-4-8');
        expect(identity.fallbackFrom).toBe('claude-opus-5-5');
        expect(identity.mismatch).toBe(true);
    });

    it('ignores a stale fallback once the result names another model', () => {
        const identity = resolveSessionModelIdentity({
            usageModel: 'claude-sonnet-5',
            modelKey: 'claude-sonnet-5',
            configuredModel: 'claude-sonnet-5',
            fallbackOriginalModel: 'claude-opus-5-5',
            fallbackModel: 'claude-opus-4-8',
        });
        expect(identity.fallbackFrom).toBeUndefined();
        expect(identity.mismatch).toBe(false);
    });

    it('does not use the fallback pair without a canonical result key', () => {
        const identity = resolveSessionModelIdentity({
            usageModel: 'claude-opus-4-8',
            configuredModel: 'claude-opus-4-8',
            fallbackOriginalModel: 'claude-opus-5-5',
            fallbackModel: 'claude-opus-4-8',
        });
        expect(identity.mismatch).toBe(false);
    });

    it('keeps the configured model in the header until a result names one', () => {
        const identity = resolveSessionModelIdentity({
            contextModel: 'Opus 5.5',
            configuredModel: 'claude-opus-5-5',
        });
        expect(identity.label).toBe('Opus 5.5');
        expect(identity.initModel).toBe('claude-opus-5-5');
        expect(identity.resultModel).toBeUndefined();
    });
});
