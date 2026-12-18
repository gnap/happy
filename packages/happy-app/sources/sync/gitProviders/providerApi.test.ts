import { describe, expect, it, vi } from 'vitest';
import {
    addGitHubSshKey,
    connectGitHubToken,
    deleteGitHubSshKey,
    listGitHubSshKeys,
    pollGitHubDeviceToken,
    startGitHubDeviceFlow,
} from './github';
import {
    addBitbucketSshKey,
    connectBitbucketToken,
    deleteBitbucketSshKey,
    listBitbucketSshKeys,
} from './bitbucket';

function jsonResponse(body: unknown, init?: { status?: number; headers?: Record<string, string> }) {
    return new Response(JSON.stringify(body), {
        status: init?.status ?? 200,
        headers: { 'content-type': 'application/json', ...init?.headers },
    });
}

describe('GitHub provider API', () => {
    it('starts and polls device flow without a client secret', async () => {
        const fetch = vi.fn()
            .mockResolvedValueOnce(jsonResponse({
                device_code: 'device-1',
                user_code: 'ABCD-1234',
                verification_uri: 'https://github.com/login/device',
                expires_in: 900,
                interval: 5,
            }))
            .mockResolvedValueOnce(jsonResponse({ error: 'authorization_pending' }))
            .mockResolvedValueOnce(jsonResponse({ error: 'slow_down', interval: 10 }))
            .mockResolvedValueOnce(jsonResponse({ access_token: 'gho_test', scope: 'read:user,admin:public_key' }));
        const started = await startGitHubDeviceFlow({ clientId: 'cid', fetch });
        expect(started).toMatchObject({ deviceCode: 'device-1', userCode: 'ABCD-1234', interval: 5 });
        expect(String(fetch.mock.calls[0]?.[1]?.body)).toContain('client_id=cid');
        expect(String(fetch.mock.calls[0]?.[1]?.body)).not.toContain('client_secret');
        expect(await pollGitHubDeviceToken({ clientId: 'cid', deviceCode: 'device-1', fetch }))
            .toEqual({ kind: 'pending' });
        expect(await pollGitHubDeviceToken({ clientId: 'cid', deviceCode: 'device-1', fetch }))
            .toEqual({ kind: 'slow-down', interval: 10 });
        expect(await pollGitHubDeviceToken({ clientId: 'cid', deviceCode: 'device-1', fetch }))
            .toEqual({ kind: 'token', token: 'gho_test', scopes: ['read:user', 'admin:public_key'] });
    });

    it('connects using /user and keeps the reported scopes', async () => {
        const fetch = vi.fn().mockResolvedValue(jsonResponse(
            { id: 42, login: 'octocat', name: 'Octo', avatar_url: 'https://example/avatar.png' },
            { headers: { 'x-oauth-scopes': 'read:user, admin:public_key' } },
        ));
        const connection = await connectGitHubToken({ token: 'gho_test', fetch, now: 1000 });
        expect(connection).toMatchObject({
            provider: 'github',
            login: 'octocat',
            userId: 42,
            token: 'gho_test',
            scopes: ['read:user', 'admin:public_key'],
            connectedAt: 1000,
            lastVerifiedAt: 1000,
        });
    });

    it('lists, adds and deletes user SSH keys', async () => {
        const fetch = vi.fn()
            .mockResolvedValueOnce(jsonResponse([{ id: 7, title: 'device', key: 'ssh-ed25519 AAAA', created_at: '2026-01-01T00:00:00Z' }]))
            .mockResolvedValueOnce(jsonResponse({ id: 8, title: 'new', key: 'ssh-ed25519 BBBB', read_only: false }, { status: 201 }))
            .mockResolvedValueOnce(new Response(null, { status: 204 }));
        expect(await listGitHubSshKeys({ token: 't', fetch })).toEqual([
            { id: 7, title: 'device', key: 'ssh-ed25519 AAAA', createdAt: '2026-01-01T00:00:00Z', readOnly: false },
        ]);
        expect(await addGitHubSshKey({ token: 't', title: 'new', key: 'ssh-ed25519 BBBB', fetch }))
            .toMatchObject({ id: 8, title: 'new', key: 'ssh-ed25519 BBBB', readOnly: false });
        await expect(deleteGitHubSshKey({ token: 't', id: 8, fetch })).resolves.toBeUndefined();
        expect(fetch.mock.calls[2]?.[0]).toBe('https://api.github.com/user/keys/8');
        expect(fetch.mock.calls[2]?.[1]?.method).toBe('DELETE');
    });
});

describe('Bitbucket provider API', () => {
    it('verifies an API token and uses the account id for SSH keys', async () => {
        const fetch = vi.fn().mockResolvedValueOnce(jsonResponse({
            account_id: '557058:abc',
            uuid: '{uuid-1}',
            display_name: 'Alice',
        }));
        const connection = await connectBitbucketToken({ email: 'a@example.com', token: 'ATATT', fetch, now: 2000 });
        expect(connection).toMatchObject({
            provider: 'bitbucket',
            email: 'a@example.com',
            accountId: '557058:abc',
            displayName: 'Alice',
            token: 'ATATT',
        });
        const authorization = fetch.mock.calls[0]?.[1]?.headers?.Authorization as string;
        expect(authorization).toMatch(/^Basic /);
    });

    it('paginates and manages Bitbucket user SSH keys', async () => {
        const fetch = vi.fn()
            .mockResolvedValueOnce(jsonResponse({
                values: [{ id: 'k1', key: 'ssh-ed25519 AAAA', label: 'laptop', fingerprint: 'SHA256:x' }],
                next: 'https://api.bitbucket.org/2.0/users/acc/ssh-keys?page=2',
            }))
            .mockResolvedValueOnce(jsonResponse({
                values: [{ uuid: '{k2}', key: 'ssh-ed25519 BBBB', label: 'desktop' }],
            }))
            .mockResolvedValueOnce(jsonResponse({ uuid: '{k3}', key: 'ssh-ed25519 CCCC', label: 'new' }, { status: 201 }))
            .mockResolvedValueOnce(new Response(null, { status: 204 }));
        const keys = await listBitbucketSshKeys({ email: 'a@example.com', token: 't', accountId: 'acc', fetch });
        expect(keys.map((key) => key.id)).toEqual(['k1', '{k2}']);
        expect(keys[0]).toMatchObject({ key: 'ssh-ed25519 AAAA', label: 'laptop', fingerprint: 'SHA256:x' });
        const added = await addBitbucketSshKey({ email: 'a@example.com', token: 't', accountId: 'acc', key: 'ssh-ed25519 CCCC', label: 'new', fetch });
        expect(added.id).toBe('{k3}');
        await deleteBitbucketSshKey({ email: 'a@example.com', token: 't', accountId: 'acc', id: 'k1', fetch });
        expect(fetch.mock.calls[3]?.[0]).toContain('/2.0/users/acc/ssh-keys/k1');
        expect(fetch.mock.calls[3]?.[1]?.method).toBe('DELETE');
    });
});
