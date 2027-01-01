import { describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
    buildProjectedCodexAuth,
    isProjectedCodexAuthFileName,
    profileCodexAccountId,
    profileProxyRoute,
    projectedCodexAuthFileName,
    resolveProfileCodexAccounts,
    resolveProfileProxy,
    type CliProxyProfile,
} from './cliProxyCodexAuths';
import { CliProxyService } from '@/services/cliProxyService';
import { CliProxyProfileProjector, type CliProxyProfileCodexOptions } from './cliProxyProjection';
import { codexAuthFilePath, type CodexAuthDotJson } from '@/codex/codexAuthStore';

function jwt(claims: Record<string, unknown>): string {
    return [
        Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url'),
        Buffer.from(JSON.stringify(claims)).toString('base64url'),
        'sig',
    ].join('.');
}

function codexAuth(options: {
    accountId: string;
    accessExp: number;
    accessToken?: string;
    email?: string;
    planType?: string;
    refreshToken?: string;
}): CodexAuthDotJson {
    const idToken = jwt({
        email: options.email,
        'https://api.openai.com/auth': { chatgpt_plan_type: options.planType ?? 'plus' },
    });
    return {
        auth_mode: 'chatgpt',
        last_refresh: '2027-01-01T00:00:00.000Z',
        ...(options.refreshToken ? { OPENAI_API_KEY: null } : {}),
        tokens: {
            access_token: options.accessToken ?? jwt({
                exp: options.accessExp,
                'https://api.openai.com/auth': { chatgpt_account_id: options.accountId },
            }),
            refresh_token: options.refreshToken ?? 'refresh-token-must-not-leak',
            id_token: idToken,
            account_id: options.accountId,
        },
    };
}

function writeCanonicalAuth(home: string, accountId: string, auth: CodexAuthDotJson): void {
    const path = codexAuthFilePath(home, accountId);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(auth), { mode: 0o600 });
}

describe('profile Codex account mapping', () => {
    it('maps current and legacy profile references, filters incompatible/API-key profiles, and dedupes by account', () => {
        const legacyReference = Buffer.from(JSON.stringify({
            happyCodexAuthReference: { accountId: 'acct-b' },
        })).toString('base64');
        const legacySnapshot = Buffer.from(JSON.stringify(codexAuth({
            accountId: 'acct-d',
            accessExp: 2_000_000_000,
        }))).toString('base64');
        const profiles: CliProxyProfile[] = [
            {
                id: 'p1',
                name: 'Work',
                compatibility: { codex: true },
                environmentVariables: { CODEX_AUTH_ACCOUNT_ID: 'acct-a' },
            },
            {
                id: 'p2',
                name: 'Personal',
                environmentVariables: { CODEX_AUTH_JSON: legacyReference },
            },
            {
                id: 'p3',
                name: 'Work duplicate',
                environmentVariables: { CODEX_AUTH_ACCOUNT_ID: 'acct-a' },
            },
            {
                id: 'p4',
                name: 'API key only',
                compatibility: { codex: true },
                environmentVariables: { CODEX_API_KEY: 'sk-test' },
            },
            {
                id: 'p5',
                name: 'Not Codex',
                compatibility: { codex: false },
                environmentVariables: { CODEX_AUTH_ACCOUNT_ID: 'acct-c' },
            },
            {
                id: 'p6',
                name: 'Legacy snapshot',
                environmentVariables: { CODEX_AUTH_JSON: legacySnapshot },
            },
        ];

        expect(profileCodexAccountId(profiles[1]!)).toBe('acct-b');
        expect(profileCodexAccountId(profiles[5]!)).toBe('acct-d');
        expect(resolveProfileCodexAccounts(profiles)).toEqual([
            {
                accountId: 'acct-a',
                label: 'Work',
                priority: 3,
                profileIds: ['p1', 'p3'],
                profileNames: ['Work', 'Work duplicate'],
            },
            {
                accountId: 'acct-b',
                label: 'Personal',
                priority: 2,
                profileIds: ['p2'],
                profileNames: ['Personal'],
            },
            {
                accountId: 'acct-d',
                label: 'Legacy snapshot',
                priority: 1,
                profileIds: ['p6'],
                profileNames: ['Legacy snapshot'],
            },
        ]);
    });

    it('reorders priority by profile order', () => {
        const a = { id: 'a', name: 'A', environmentVariables: { CODEX_AUTH_ACCOUNT_ID: 'acct-a' } };
        const b = { id: 'b', name: 'B', environmentVariables: { CODEX_AUTH_ACCOUNT_ID: 'acct-b' } };
        expect(resolveProfileCodexAccounts([a, b]).map((account) => [account.accountId, account.priority]))
            .toEqual([['acct-a', 2], ['acct-b', 1]]);
        expect(resolveProfileCodexAccounts([b, a]).map((account) => [account.accountId, account.priority]))
            .toEqual([['acct-b', 2], ['acct-a', 1]]);
    });

    it('inherits named and direct routes from the highest-priority profile and resolves local listeners', () => {
        const home = mkdtempSync(join(tmpdir(), 'happy-cliproxy-routes-'));
        writeFileSync(join(home, 'proxy-routes.json'), JSON.stringify({
            'Vendor 6': { port: 57001 },
            Relay: 57317,
        }));
        const profiles: CliProxyProfile[] = [
            {
                id: 'a',
                name: 'A',
                proxyRoute: 'Vendor 6',
                environmentVariables: { CODEX_AUTH_ACCOUNT_ID: 'acct-a' },
            },
            {
                id: 'b',
                name: 'B',
                proxyRoute: 'direct',
                environmentVariables: { CODEX_AUTH_ACCOUNT_ID: 'acct-b' },
            },
            {
                id: 'c',
                name: 'C',
                environmentVariables: { CODEX_AUTH_ACCOUNT_ID: 'acct-a', HAPPY_PROXY_ROUTE: 'Relay' },
            },
        ];
        const accounts = resolveProfileCodexAccounts(profiles);
        expect(accounts.map((account) => [account.accountId, account.proxyRoute])).toEqual([
            ['acct-a', 'Vendor 6'],
            ['acct-b', 'direct'],
        ]);
        expect(profileProxyRoute({ environmentVariables: { HAPPY_PROXY_ROUTE: 'Relay' } })).toBe('Relay');
        expect(resolveProfileProxy('Vendor 6', home)).toEqual({
            kind: 'proxy',
            proxyUrl: 'http://127.0.0.1:57001',
        });
        expect(resolveProfileProxy('direct', home)).toEqual({ kind: 'direct' });
        expect(resolveProfileProxy(undefined, home)).toEqual({ kind: 'none' });
        expect(resolveProfileProxy('missing', home)).toEqual({ kind: 'unavailable', routeName: 'missing' });
    });

    it('builds access-token-only auth records and never projects the refresh token', () => {
        const account = resolveProfileCodexAccounts([{
            id: 'p1',
            name: 'Work',
            environmentVariables: { CODEX_AUTH_ACCOUNT_ID: 'acct-a' },
        }])[0]!;
        const auth = codexAuth({
            accountId: 'acct-a',
            accessExp: 1_800_000_000,
            email: 'work@example.com',
            planType: 'pro',
        });
        const record = buildProjectedCodexAuth(auth, account)!;
        expect(record).toMatchObject({
            type: 'codex',
            label: 'Work',
            priority: 1,
            account_id: 'acct-a',
            email: 'work@example.com',
            plan_type: 'pro',
            last_refresh: '2027-01-01T00:00:00.000Z',
            expired: new Date(1_800_000_000_000).toISOString(),
        });
        expect(typeof record.access_token).toBe('string');
        expect(record).not.toHaveProperty('proxy_url');
        expect(buildProjectedCodexAuth(auth, account, { proxyUrl: 'http://127.0.0.1:57001' }))
            .toMatchObject({ proxy_url: 'http://127.0.0.1:57001' });
        expect(buildProjectedCodexAuth(auth, account, { proxyUrl: 'direct' })).toMatchObject({ proxy_url: 'direct' });
        expect(JSON.stringify(record)).not.toContain('refresh-token-must-not-leak');
        expect(record).not.toHaveProperty('refresh_token');
        expect(buildProjectedCodexAuth({ tokens: { refresh_token: 'only-refresh' } }, account)).toBeNull();
        expect(isProjectedCodexAuthFileName(projectedCodexAuthFileName('acct-a'))).toBe(true);
        expect(isProjectedCodexAuthFileName('../escape.json')).toBe(false);
    });
});

describe('CLI proxy profile Codex projection', () => {
    function setup(now: number) {
        const root = mkdtempSync(join(tmpdir(), 'happy-cliproxy-codex-'));
        const home = mkdtempSync(join(tmpdir(), 'happy-cliproxy-home-'));
        const service = new CliProxyService({ rootDir: root, clock: () => now, binaryPath: join(root, 'missing') });
        const projector = new CliProxyProfileProjector({ clock: () => now });
        const configure = (options: CliProxyProfileCodexOptions) => {
            projector.configureProfileCodexAuths({
                ...options,
                applyProjection: (request) => service.applyProjectedCodexAuths(request),
            });
        };
        return { root, home, service, projector, configure };
    }

    it('projects access-only auth files, rewrites priority on profile reorder, and removes stale managed files', async () => {
        const now = Date.UTC(2027, 0, 1);
        const { root, home, projector, configure } = setup(now);
        writeCanonicalAuth(home, 'acct-a', codexAuth({ accountId: 'acct-a', accessExp: now / 1000 + 86_400 * 5, email: 'a@example.com' }));
        writeCanonicalAuth(home, 'acct-b', codexAuth({ accountId: 'acct-b', accessExp: now / 1000 + 86_400 * 5, email: 'b@example.com' }));
        let profiles: CliProxyProfile[] = [
            { id: 'a', name: 'A', environmentVariables: { CODEX_AUTH_ACCOUNT_ID: 'acct-a' } },
            { id: 'b', name: 'B', environmentVariables: { CODEX_AUTH_ACCOUNT_ID: 'acct-b' } },
        ];
        const ensure = vi.fn(async () => ({ ok: true as const, accountId: 'unused', authPath: '', refreshed: false, relayDegraded: false }));
        configure({
            getProfileVault: () => ({ profiles }),
            getCodexAuthContext: () => ({
                happyHomeDir: home,
                relayUrl: null,
                machineKey: new Uint8Array(32),
                accountSigningPublicKey: new Uint8Array(32),
            }),
            ensureFreshCodexAuth: ensure,
        });

        await projector.syncProfileCodexAuths();
        expect(ensure).not.toHaveBeenCalled();
        const authDir = join(root, 'auths');
        const manual = join(authDir, 'manual-user-file.json');
        writeFileSync(manual, '{"keep":true}');
        const aFile = join(authDir, projectedCodexAuthFileName('acct-a'));
        const bFile = join(authDir, projectedCodexAuthFileName('acct-b'));
        expect(existsSync(aFile)).toBe(true);
        expect(existsSync(bFile)).toBe(true);
        expect(statSync(aFile).mode & 0o077).toBe(0);
        expect(JSON.parse(readFileSync(aFile, 'utf8'))).toMatchObject({ type: 'codex', label: 'A', priority: 2, account_id: 'acct-a' });
        expect(JSON.parse(readFileSync(bFile, 'utf8'))).toMatchObject({ label: 'B', priority: 1, account_id: 'acct-b' });
        expect(readFileSync(aFile, 'utf8')).not.toContain('refresh-token-must-not-leak');

        // Reorder profiles: the projected priority follows profile order.
        profiles = [profiles[1]!, profiles[0]!];
        await projector.syncProfileCodexAuths();
        expect(JSON.parse(readFileSync(aFile, 'utf8'))).toMatchObject({ label: 'A', priority: 1 });
        expect(JSON.parse(readFileSync(bFile, 'utf8'))).toMatchObject({ label: 'B', priority: 2 });

        // Removing a profile removes only its manifest-managed file.
        profiles = [profiles[0]!];
        await projector.syncProfileCodexAuths();
        expect(existsSync(aFile)).toBe(false);
        expect(existsSync(bFile)).toBe(true);
        expect(existsSync(manual)).toBe(true);
        expect(JSON.parse(readFileSync(join(root, 'projected-codex-auths.json'), 'utf8')).files)
            .toEqual([projectedCodexAuthFileName('acct-b')]);
        expect(readdirSync(authDir).filter(isProjectedCodexAuthFileName).every((name) => name === projectedCodexAuthFileName('acct-b'))).toBe(true);
    });

    it('projected auth follows the profile route and fails closed when a named route is unavailable', async () => {
        const now = Date.UTC(2027, 0, 1);
        const { root, home, projector, configure } = setup(now);
        const exp = now / 1000 + 86_400 * 5;
        writeCanonicalAuth(home, 'acct-a', codexAuth({ accountId: 'acct-a', accessExp: exp }));
        writeCanonicalAuth(home, 'acct-b', codexAuth({ accountId: 'acct-b', accessExp: exp }));
        writeCanonicalAuth(home, 'acct-c', codexAuth({ accountId: 'acct-c', accessExp: exp }));
        writeFileSync(join(home, 'proxy-routes.json'), JSON.stringify({ 'Vendor 6': { port: 57001 } }));
        let profiles: CliProxyProfile[] = [
            {
                id: 'a',
                name: 'A',
                proxyRoute: 'Vendor 6',
                environmentVariables: { CODEX_AUTH_ACCOUNT_ID: 'acct-a' },
            },
            {
                id: 'b',
                name: 'B',
                proxyRoute: 'direct',
                environmentVariables: { CODEX_AUTH_ACCOUNT_ID: 'acct-b' },
            },
            {
                id: 'c',
                name: 'C',
                proxyRoute: 'Missing route',
                environmentVariables: { CODEX_AUTH_ACCOUNT_ID: 'acct-c' },
            },
        ];
        configure({
            getProfileVault: () => ({ profiles }),
            getCodexAuthContext: () => ({
                happyHomeDir: home,
                relayUrl: null,
                machineKey: new Uint8Array(32),
                accountSigningPublicKey: new Uint8Array(32),
            }),
        });
        await projector.syncProfileCodexAuths();
        const authDir = join(root, 'auths');
        const aFile = join(authDir, projectedCodexAuthFileName('acct-a'));
        const bFile = join(authDir, projectedCodexAuthFileName('acct-b'));
        const cFile = join(authDir, projectedCodexAuthFileName('acct-c'));
        expect(JSON.parse(readFileSync(aFile, 'utf8'))).toMatchObject({ proxy_url: 'http://127.0.0.1:57001' });
        expect(JSON.parse(readFileSync(bFile, 'utf8'))).toMatchObject({ proxy_url: 'direct' });
        expect(existsSync(cFile)).toBe(false);

        // A previously projected account whose route disappears fails closed instead of leaving directly.
        profiles = [{ ...profiles[0]!, proxyRoute: 'Missing route' }];
        await projector.syncProfileCodexAuths();
        expect(existsSync(aFile)).toBe(false);
    });

    it('keeps the last projection while the vault has not loaded', async () => {
        const now = Date.UTC(2027, 0, 1);
        const { root, home, projector, configure } = setup(now);
        writeCanonicalAuth(home, 'acct-a', codexAuth({ accountId: 'acct-a', accessExp: now / 1000 + 86_400 * 5 }));
        let snapshot: { profiles: CliProxyProfile[] } | null = {
            profiles: [{ id: 'a', name: 'A', environmentVariables: { CODEX_AUTH_ACCOUNT_ID: 'acct-a' } }],
        };
        configure({
            getProfileVault: () => snapshot,
            getCodexAuthContext: () => ({
                happyHomeDir: home,
                relayUrl: null,
                machineKey: new Uint8Array(32),
                accountSigningPublicKey: new Uint8Array(32),
            }),
        });
        await projector.syncProfileCodexAuths();
        const aFile = join(root, 'auths', projectedCodexAuthFileName('acct-a'));
        expect(existsSync(aFile)).toBe(true);

        snapshot = null;
        await projector.syncProfileCodexAuths();
        expect(existsSync(aFile)).toBe(true);
    });

    it('refreshes through the shared Codex auth store before projecting an expiring token', async () => {
        const now = Date.UTC(2027, 0, 1);
        const { root, home, projector, configure } = setup(now);
        const oldAccess = jwt({
            exp: now / 1000 + 3600, // inside the 24h refresh window
            'https://api.openai.com/auth': { chatgpt_account_id: 'acct-a' },
        });
        writeCanonicalAuth(home, 'acct-a', codexAuth({
            accountId: 'acct-a',
            accessExp: now / 1000 + 3600,
            accessToken: oldAccess,
        }));
        writeFileSync(join(home, 'proxy-routes.json'), JSON.stringify({ 'Vendor 6': { port: 57001 } }));
        const refreshedAccess = jwt({
            exp: now / 1000 + 86_400 * 7,
            'https://api.openai.com/auth': { chatgpt_account_id: 'acct-a' },
        });
        const ensure = vi.fn(async (options: { accountId: string; happyHomeDir: string }) => {
            writeCanonicalAuth(options.happyHomeDir, options.accountId, codexAuth({
                accountId: 'acct-a',
                accessExp: now / 1000 + 86_400 * 7,
                accessToken: refreshedAccess,
            }));
            return { ok: true as const, accountId: options.accountId, authPath: '', refreshed: true, relayDegraded: false };
        });
        configure({
            getProfileVault: () => ({
                profiles: [{
                    id: 'a',
                    name: 'A',
                    proxyRoute: 'Vendor 6',
                    environmentVariables: { CODEX_AUTH_ACCOUNT_ID: 'acct-a' },
                }],
            }),
            getCodexAuthContext: () => ({
                happyHomeDir: home,
                relayUrl: 'https://relay.test',
                machineKey: new Uint8Array(32),
                accountSigningPublicKey: new Uint8Array(32),
            }),
            ensureFreshCodexAuth: ensure,
        });

        await projector.syncProfileCodexAuths();
        expect(ensure).toHaveBeenCalledTimes(1);
        expect(ensure.mock.calls[0]![0]).toMatchObject({
            accountId: 'acct-a',
            happyHomeDir: home,
            proxyUrl: 'http://127.0.0.1:57001',
        });
        const projected = JSON.parse(readFileSync(join(root, 'auths', projectedCodexAuthFileName('acct-a')), 'utf8'));
        expect(projected.access_token).toBe(refreshedAccess);
        expect(projected.proxy_url).toBe('http://127.0.0.1:57001');
        expect(projected.refresh_token).toBeUndefined();
    });

    it('writes session-affinity routing without enabling remote listen', async () => {
        const { root, service } = setup(Date.UTC(2027, 0, 1));
        await service.createKey('Codex CLI');
        const yaml = readFileSync(join(root, 'config.yaml'), 'utf8');
        expect(yaml).toContain('routing:\n  strategy: "round-robin"\n  session-affinity: true\n  session-affinity-ttl: "1h"');
        expect(yaml).toContain('host: "127.0.0.1"');
    });
});
