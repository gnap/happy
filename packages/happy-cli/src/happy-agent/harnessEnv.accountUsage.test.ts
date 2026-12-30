import { describe, expect, it, vi } from 'vitest';

const captured = vi.hoisted(() => [] as Array<Record<string, unknown>>);

vi.mock('@slopus/happy-providers', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@slopus/happy-providers')>();
    class CapturingAnthropicProvider extends actual.AnthropicProvider {
        constructor(options: Record<string, unknown>) {
            super(options as any);
            captured.push(options);
        }
    }
    return { ...actual, AnthropicProvider: CapturingAnthropicProvider };
});

import { resolveHappyHarnessRuntime } from './harnessEnv';

describe('resolveHappyHarnessRuntime account usage', () => {
    it('passes onAccountUsage to the Claude provider', async () => {
        const onAccountUsage = vi.fn();
        const runtime = await resolveHappyHarnessRuntime({
            ANTHROPIC_AUTH_TOKEN: 'token',
            ANTHROPIC_MODEL: 'claude-opus-4-6',
        }, { onAccountUsage });
        expect(runtime.kind).toBe('claude');
        expect(captured.at(-1)?.onAccountUsage).toBe(onAccountUsage);
    });
});
