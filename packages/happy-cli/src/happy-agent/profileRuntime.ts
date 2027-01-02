/**
 * Happy Agent provider registration and profile-env switching.
 *
 * A session starts with the App profile env supplied at spawn, then each user message may carry
 * a new profile env. The provider registry and the foreign-harness list must move together: the
 * old provider is replaced under its stable ID, newly available harnesses are added once, and a
 * failed switch leaves the previous runtime in service.
 */

import { createHash } from 'node:crypto';

import type { AgentProviders } from '@slopus/happy-agent-base';
import type { ProviderUsage } from '@slopus/happy-providers';

import { isProfileManagedEnvKey } from '@/utils/profileEnv';

import {
    createForeignHarnesses,
    type ForeignPermissionAsker,
    type HappyForeignHarness,
} from './foreignHarnesses';
import {
    HAPPY_AGENT_PROVIDER_ID,
    resolveHappyHarnessRuntime,
    type HappyHarnessRuntimeConfig,
} from './harnessEnv';

/** Opaque, secret-free identity of the provider environment a message runs under. */
export function happyProfileSignature(env: NodeJS.ProcessEnv): string {
    const entries = Object.entries(env)
        .filter(([key, value]) => typeof value === 'string' && isProfileManagedEnvKey(key))
        .sort(([a], [b]) => a.localeCompare(b));
    return `happy-${createHash('sha256').update(JSON.stringify(entries)).digest('hex').slice(0, 24)}`;
}

/** Register (or replace) the session's main provider under the stable Happy provider ID. */
export function registerHappyProvider(
    providers: AgentProviders,
    runtime: HappyHarnessRuntimeConfig,
    replace = false,
): void {
    if (replace) {
        providers.remove(HAPPY_AGENT_PROVIDER_ID);
    }
    providers.add(
        HAPPY_AGENT_PROVIDER_ID,
        runtime.providerForModel
            ? ({ model }) => runtime.providerForModel!(model)
            : runtime.provider,
        runtime.kind,
    );
}

/** Add any foreign harnesses not registered yet, leaving existing harness registrations alone. */
export function registerForeignHarnessProviders(
    providers: AgentProviders,
    registeredHarnessIds: Set<string>,
    harnesses: readonly HappyForeignHarness[],
    getEnv: () => NodeJS.ProcessEnv,
): void {
    for (const harness of harnesses) {
        if (registeredHarnessIds.has(harness.id)) continue;
        providers.add(harness.id, () => harness.createProvider(getEnv()), 'foreign');
        registeredHarnessIds.add(harness.id);
    }
}

export interface HappyProfileSwitchContext {
    providers: AgentProviders;
    harnessStateRoot: string;
    registeredHarnessIds: Set<string>;
    currentForeignHarnesses: readonly HappyForeignHarness[];
    askPermission?: ForeignPermissionAsker;
    /** Filesystem context for profile credentials that need a managed home (Codex/Agy login). */
    happyHomeDir?: string;
    sessionKey?: string;
    /** Machine credentials for shared Codex/Antigravity login references. */
    machineKey?: Uint8Array;
    accountSigningPublicKey?: Uint8Array;
    relayUrl?: string | null;
    /** Receives account rate-limit readings from the rebuilt providers. */
    onAccountUsage?: (usage: ProviderUsage) => void;
}

export type HappyProfileSwitchResult =
    | {
        signature: string;
        changed: false;
        foreignHarnesses: HappyForeignHarness[];
        error?: string;
    }
    | {
        signature: string;
        changed: true;
        runtime: HappyHarnessRuntimeConfig;
        foreignHarnesses: HappyForeignHarness[];
    };

/**
 * Apply a changed profile env to the live provider registry.
 *
 * Returns `changed: false` without touching providers when the signature matches or when the new
 * env has no usable provider; a failed switch keeps the previous signature so the next message
 * can retry.
 */
export async function switchHappyHarnessProfile(
    context: HappyProfileSwitchContext,
    env: NodeJS.ProcessEnv,
    previousSignature: string,
): Promise<HappyProfileSwitchResult> {
    const signature = happyProfileSignature(env);
    if (signature === previousSignature) {
        return {
            signature,
            changed: false,
            foreignHarnesses: [...context.currentForeignHarnesses],
        };
    }
    try {
        const runtime = await resolveHappyHarnessRuntime(env, {
            ...(context.happyHomeDir !== undefined ? { happyHomeDir: context.happyHomeDir } : {}),
            ...(context.sessionKey !== undefined ? { sessionKey: context.sessionKey } : {}),
            ...(context.machineKey !== undefined ? { machineKey: context.machineKey } : {}),
            ...(context.accountSigningPublicKey !== undefined ? { accountSigningPublicKey: context.accountSigningPublicKey } : {}),
            ...(context.relayUrl !== undefined ? { relayUrl: context.relayUrl } : {}),
            ...(context.onAccountUsage !== undefined ? { onAccountUsage: context.onAccountUsage } : {}),
        });
        registerHappyProvider(context.providers, runtime, true);
        const refreshedHarnesses = createForeignHarnesses(
            context.harnessStateRoot,
            env,
            context.askPermission,
            {
                ...(context.happyHomeDir !== undefined ? { happyHomeDir: context.happyHomeDir } : {}),
                ...(context.sessionKey !== undefined ? { sessionKey: context.sessionKey } : {}),
                ...(context.machineKey !== undefined ? { machineKey: context.machineKey } : {}),
                ...(context.accountSigningPublicKey !== undefined ? { accountSigningPublicKey: context.accountSigningPublicKey } : {}),
                ...(context.relayUrl !== undefined ? { relayUrl: context.relayUrl } : {}),
                ...(context.onAccountUsage !== undefined ? { onAccountUsage: context.onAccountUsage } : {}),
            },
        );
        registerForeignHarnessProviders(
            context.providers,
            context.registeredHarnessIds,
            refreshedHarnesses,
            () => env,
        );
        return {
            signature,
            changed: true,
            runtime,
            foreignHarnesses: refreshedHarnesses,
        };
    } catch (error) {
        return {
            signature: previousSignature,
            changed: false,
            foreignHarnesses: [...context.currentForeignHarnesses],
            error: error instanceof Error ? error.message : String(error),
        };
    }
}
