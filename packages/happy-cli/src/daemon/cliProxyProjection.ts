/**
 * Daemon-side profile Codex OAuth projection for the CLI proxy local service.
 *
 * The profile vault and Happy's Codex auth store are owned by the daemon. This module computes
 * access-token-only CLIProxyAPI auth records from the vault, refreshes expiring accounts through
 * the shared leased/CAS auth path, and pushes the complete projection to the independent
 * `happy services` process over its local control socket. The services module owns the files and
 * the proxy process; the daemon never spawns CLIProxyAPI itself.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
    CODEX_AUTH_REFRESH_BEFORE_MS,
    codexAccessTokenExpiresAt,
    codexAccountIdOfAuth,
    codexAuthFilePath,
    ensureFreshCodexAuth,
    parseCodexAuthJson,
    type CodexAuthDotJson,
} from '@/codex/codexAuthStore';
import {
    buildProjectedCodexAuth,
    projectedCodexAuthFileName,
    resolveProfileCodexAccounts,
    resolveProfileProxy,
    type CliProxyProfileVaultSnapshot,
} from './cliProxyCodexAuths';
import {
    replaceServicesCliProxyCodexAuths,
} from '@/services/controlClient';
import type {
    CliProxyProjectedAuthFile,
    CliProxyProjectionRequest,
    CliProxyProjectionResult,
} from '@/services/cliProxyService';

export type CliProxyCodexAuthContext = {
    happyHomeDir: string;
    relayUrl: string | null;
    machineKey: Uint8Array;
    accountSigningPublicKey: Uint8Array;
};

export type CliProxyProfileProjectionApplier = (
    request: CliProxyProjectionRequest,
) => Promise<CliProxyProjectionResult | null> | CliProxyProjectionResult | null;

export type CliProxyProfileCodexOptions = {
    /** Null while the profile vault has not loaded; existing projections are kept in that case. */
    getProfileVault: () => CliProxyProfileVaultSnapshot | null;
    getCodexAuthContext: () => CliProxyCodexAuthContext | null;
    /** Test seam; production uses Happy's leased/CAS Codex auth refresh. */
    ensureFreshCodexAuth?: typeof ensureFreshCodexAuth;
    /** Test seam; production sends the projection to the local services process. */
    applyProjection?: CliProxyProfileProjectionApplier;
};

export class CliProxyProfileProjector {
    private options: CliProxyProfileCodexOptions | null = null;
    private ensureCodexAuth: typeof ensureFreshCodexAuth = ensureFreshCodexAuth;
    private readonly clock: () => number;
    private readonly log: (message: string) => void;
    private syncInFlight: Promise<void> | null = null;
    private syncQueued = false;

    constructor(options: { clock?: () => number; log?: (message: string) => void } = {}) {
        this.clock = options.clock ?? (() => Date.now());
        this.log = options.log ?? (() => {});
    }

    configureProfileCodexAuths(options: CliProxyProfileCodexOptions): void {
        this.options = options;
        if (options.ensureFreshCodexAuth) {
            this.ensureCodexAuth = options.ensureFreshCodexAuth;
        }
    }

    /**
     * Reconcile the local services proxy's Codex auth files with the profile vault.
     *
     * Access tokens are projected without refresh tokens; the account store remains the sole
     * refresh owner. A vault that has not loaded yet keeps the existing projection instead of
     * clearing it, and concurrent calls coalesce into one follow-up pass.
     */
    async syncProfileCodexAuths(): Promise<void> {
        const options = this.options;
        if (!options) return;
        if (this.syncInFlight) {
            this.syncQueued = true;
            return await this.syncInFlight;
        }
        const run = (async () => {
            do {
                this.syncQueued = false;
                await this.reconcileProfileCodexAuths(options);
            } while (this.syncQueued);
        })();
        this.syncInFlight = run;
        try {
            await run;
        } finally {
            if (this.syncInFlight === run) {
                this.syncInFlight = null;
            }
        }
    }

    private async applyProjection(
        options: CliProxyProfileCodexOptions,
        request: CliProxyProjectionRequest,
    ): Promise<CliProxyProjectionResult | null> {
        if (options.applyProjection) {
            return await options.applyProjection(request);
        }
        const response = await replaceServicesCliProxyCodexAuths(request);
        if (response.ok) return response.value;
        this.log(`profile codex projection update failed: ${response.error}`);
        return null;
    }

    private async reconcileProfileCodexAuths(options: CliProxyProfileCodexOptions): Promise<void> {
        const snapshot = options.getProfileVault();
        if (!snapshot) return; // Vault has not loaded; leave the last projection in place.
        const context = options.getCodexAuthContext();
        if (!context) {
            this.log('profile codex projection skipped: Codex auth context is unavailable');
            return;
        }
        const accounts = resolveProfileCodexAccounts(snapshot.profiles);
        const files: CliProxyProjectedAuthFile[] = [];
        const preserveFileNames: string[] = [];
        const now = this.clock();
        for (const account of accounts) {
            const fileName = projectedCodexAuthFileName(account.accountId);
            const proxy = resolveProfileProxy(account.proxyRoute, context.happyHomeDir);
            if (proxy.kind === 'unavailable') {
                // Fail closed: never publish an account whose profile asked for a route this
                // machine does not serve, or the request would leave by another path.
                this.log(
                    `profile codex route "${proxy.routeName}" is not served for `
                    + `${account.accountId.slice(0, 8)}; skipping projection`,
                );
                continue;
            }
            const proxyUrl = proxy.kind === 'direct'
                ? 'direct'
                : proxy.kind === 'proxy' ? proxy.proxyUrl : undefined;
            const refreshProxyUrl = proxy.kind === 'direct'
                ? null
                : proxy.kind === 'proxy' ? proxy.proxyUrl : undefined;
            let auth = this.readCanonicalCodexAuth(context.happyHomeDir, account.accountId);
            if (this.shouldEnsureProfileCodexAuth(auth, now)) {
                try {
                    await this.ensureCodexAuth({
                        accountId: account.accountId,
                        happyHomeDir: context.happyHomeDir,
                        relayUrl: context.relayUrl,
                        machineKey: context.machineKey,
                        accountSigningPublicKey: context.accountSigningPublicKey,
                        now: () => this.clock(),
                        refreshBeforeMs: CODEX_AUTH_REFRESH_BEFORE_MS,
                        ...(refreshProxyUrl !== undefined ? { proxyUrl: refreshProxyUrl } : {}),
                    });
                } catch (error) {
                    this.log(
                        `profile codex auth refresh failed for ${account.accountId.slice(0, 8)}: `
                        + (error instanceof Error ? error.message : String(error)),
                    );
                }
                auth = this.readCanonicalCodexAuth(context.happyHomeDir, account.accountId);
            }
            const actualAccountId = auth ? codexAccountIdOfAuth(auth) : undefined;
            const usable = auth !== null
                && (actualAccountId === undefined || actualAccountId === account.accountId);
            const expiresAt = usable && auth ? codexAccessTokenExpiresAt(auth) : null;
            const expired = expiresAt !== null && expiresAt <= now;
            const record = usable && auth && !expired
                ? buildProjectedCodexAuth(auth, account, { proxyUrl })
                : null;
            if (!record) {
                // Keep the previous projection on a transient refresh failure; the next pass
                // retries and a removed profile still cleans it up because it is not preserved.
                preserveFileNames.push(fileName);
                if (!existsSync(join(context.happyHomeDir, 'cli-proxy', 'auths', fileName))) {
                    this.log(`profile codex auth unavailable for ${account.accountId.slice(0, 8)}; skipping projection`);
                }
                continue;
            }
            files.push({
                fileName,
                content: JSON.stringify(record, null, 2) + '\n',
            });
        }
        await this.applyProjection(options, { files, preserveFileNames });
    }

    private readCanonicalCodexAuth(happyHomeDir: string, accountId: string): CodexAuthDotJson | null {
        try {
            const path = codexAuthFilePath(happyHomeDir, accountId);
            if (!existsSync(path)) return null;
            return parseCodexAuthJson(readFileSync(path, 'utf8'));
        } catch {
            return null;
        }
    }

    private shouldEnsureProfileCodexAuth(auth: CodexAuthDotJson | null, now: number): boolean {
        if (!auth) return true;
        const accessToken = auth.tokens?.access_token;
        if (typeof accessToken !== 'string' || accessToken.trim().length === 0) return true;
        const expiresAt = codexAccessTokenExpiresAt(auth);
        return expiresAt !== null && expiresAt - now <= CODEX_AUTH_REFRESH_BEFORE_MS;
    }
}
