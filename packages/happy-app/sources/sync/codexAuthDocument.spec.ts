import { describe, expect, it } from 'vitest';
import {
    codexAuthClaimsFromJson,
    codexAuthReadMessage,
    codexAuthSigningMessage,
    type CodexAuthEnvelope,
} from './codexAuthDocument';

function jwt(payload: Record<string, unknown>): string {
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return `${header}.${body}.sig`;
}

describe('codexAuthClaimsFromJson', () => {
    it('reads the account, email and plan from the auth snapshot', () => {
        const authJson = JSON.stringify({
            auth_mode: 'chatgpt',
            tokens: {
                account_id: 'acct-1',
                id_token: jwt({
                    email: 'me@example.com',
                    'https://api.openai.com/auth': {
                        chatgpt_account_id: 'acct-1',
                        chatgpt_plan_type: 'pro',
                    },
                }),
                access_token: 'a',
                refresh_token: 'r',
            },
        });
        const claims = codexAuthClaimsFromJson(authJson);
        expect(claims.parsed?.auth_mode).toBe('chatgpt');
        expect(claims.accountId).toBe('acct-1');
        expect(claims.email).toBe('me@example.com');
        expect(claims.planType).toBe('pro');
    });

    it('returns no parsed object for invalid JSON', () => {
        expect(codexAuthClaimsFromJson('not json')).toEqual({ parsed: null });
    });
});

describe('codexAuthSigningMessage', () => {
    it('is stable across wrap ordering', () => {
        const base: CodexAuthEnvelope = {
            schema: 1,
            vaultId: 'a'.repeat(64),
            docId: 'b'.repeat(64),
            version: 2,
            keyEpoch: 'epoch',
            nonce: 'nonce',
            ciphertext: 'cipher',
            wraps: [
                { recipient: 'b-tag', kind: 'daemon', box: 'b-box' },
                { recipient: 'account', kind: 'account', box: 'acct-box' },
                { recipient: 'a-tag', kind: 'daemon', box: 'a-box' },
            ],
            updatedAt: 1000,
        };
        const reordered: CodexAuthEnvelope = { ...base, wraps: [...base.wraps].reverse() };
        expect(codexAuthSigningMessage(reordered)).toBe(codexAuthSigningMessage(base));
        expect(codexAuthReadMessage(base.vaultId, base.docId, 5)).toBe(`happy-codex-auth-v1.get\n${base.vaultId}\n${base.docId}\n5`);
    });
});
