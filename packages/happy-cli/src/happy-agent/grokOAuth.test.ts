import { describe, expect, it } from 'vitest';
import { mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
    GROK_OAUTH_SCOPE,
    grokAuthFilePath,
    sessionGrokAuthPath,
    writeGrokAuthRecordFile,
    type GrokAuthRecord,
} from '@/agent/acp/profileGrokAuth';
import { detectHappyHarnessEnvSupport, resolveHappyHarnessRuntime } from './harnessEnv';
import { createForeignHarnesses } from './foreignHarnesses';

const accountId = 'user-grok-1';

function fakeJwt(payload: Record<string, unknown>): string {
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return `${header}.${body}.sig`;
}

function record(): GrokAuthRecord {
    return {
        auth_mode: 'oidc',
        key: fakeJwt({ sub: accountId }),
        refresh_token: 'refresh-1',
        expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
        create_time: new Date().toISOString(),
        oidc_issuer: 'https://auth.x.ai',
        oidc_client_id: 'b1a00492-073a-47ea-816f-4c329264a828',
        user_id: accountId,
    };
}

describe('Grok OAuth Happy Harness runtime', () => {
    it('accepts an account reference as a supported Grok credential', async () => {
        const support = await detectHappyHarnessEnvSupport({ GROK_AUTH_ACCOUNT_ID: accountId });
        expect(support).toEqual({ supported: true, kind: 'grok' });
        const harnesses = createForeignHarnesses(mkdtempSync(join(tmpdir(), 'happy-grok-foreign-')), {
            GROK_AUTH_ACCOUNT_ID: accountId,
        });
        expect(harnesses.some((harness) => harness.id === 'grok')).toBe(true);
    });

    it('materialises GROK_HOME from the canonical account file and loads a session credential', async () => {
        const root = mkdtempSync(join(tmpdir(), 'happy-grok-harness-'));
        writeGrokAuthRecordFile(grokAuthFilePath(root, accountId), record());
        const sessionKey = 'session-grok';
        const runtime = await resolveHappyHarnessRuntime(
            { GROK_AUTH_ACCOUNT_ID: accountId, GROK_MODEL: 'grok-4.6' },
            { happyHomeDir: root, sessionKey },
        );
        expect(runtime.kind).toBe('grok');
        expect(runtime.model).toBe('grok-4.6');
        const sessionPath = sessionGrokAuthPath(root, sessionKey);
        expect(statSync(sessionPath).mode & 0o777).toBe(0o600);
        const provider = runtime.provider as unknown as { credential?: { credential?: { source?: string } } };
        expect(provider.credential?.credential?.source).toBe('session');
        expect(JSON.stringify(JSON.parse(await import('node:fs').then((fs) => fs.readFileSync(sessionPath, 'utf8')))))
            .toContain(GROK_OAUTH_SCOPE);
    });
});
