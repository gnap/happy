import { describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
    isUsableAgyAuth,
    profileAgyGeminiDir,
    readProfileAgyAuth,
    writeProfileAgyAuth,
} from './profileAgyAuth';

const tokenJson = (access: string) => JSON.stringify({
    token: { access_token: access, token_type: 'Bearer', refresh_token: 'refresh' },
    id_token_email: 'me@example.com',
    tier_display_name: 'Pro',
});
const encode = (value: string) => Buffer.from(value, 'utf8').toString('base64');

describe('readProfileAgyAuth', () => {
    it('decodes a usable login and keeps its saved time', () => {
        const json = tokenJson('access-1');
        expect(readProfileAgyAuth({ AGY_AUTH_JSON: encode(json), AGY_AUTH_SAVED_AT: '1234' })).toEqual({
            tokenJson: json,
            savedAt: 1234,
        });
    });

    it('ignores malformed or unusable values', () => {
        expect(readProfileAgyAuth({})).toBeUndefined();
        expect(readProfileAgyAuth({ AGY_AUTH_JSON: encode('{"nope":true}') })).toBeUndefined();
        expect(readProfileAgyAuth({ AGY_AUTH_JSON: 'not base64!' })).toBeUndefined();
        expect(isUsableAgyAuth('{"token":{"access_token":""}}')).toBe(false);
        expect(isUsableAgyAuth('{"token":{"refresh_token":"r"}}')).toBe(true);
    });
});

describe('writeProfileAgyAuth', () => {
    it('seeds the unified token and session marker in a managed Gemini dir', () => {
        const root = mkdtempSync(join(tmpdir(), 'happy-agy-auth-'));
        const dir = writeProfileAgyAuth(root, 'session/tag', { tokenJson: tokenJson('one'), savedAt: 1_000 });
        expect(dir).toBe(profileAgyGeminiDir(root, 'session/tag'));
        const cliDir = join(dir, 'antigravity-cli');
        expect(readFileSync(join(cliDir, 'antigravity-oauth-token-unified'), 'utf8')).toBe(tokenJson('one'));
        expect(existsSync(join(cliDir, 'antigravity-oauth-token-unified-session'))).toBe(true);
    });

    it('keeps a refreshed token file unless the profile has a newer sign-in', () => {
        const root = mkdtempSync(join(tmpdir(), 'happy-agy-auth-'));
        const savedAt = Date.now();
        const dir = writeProfileAgyAuth(root, 'tag', { tokenJson: tokenJson('one'), savedAt });
        const tokenPath = join(dir, 'antigravity-cli', 'antigravity-oauth-token-unified');
        writeFileSync(tokenPath, tokenJson('refreshed'));
        // Eslint/unit: the file's mtime is now, which is not older than savedAt.
        expect(writeProfileAgyAuth(root, 'tag', { tokenJson: tokenJson('one'), savedAt })).toBe(dir);
        expect(readFileSync(tokenPath, 'utf8')).toContain('refreshed');

        // Make the disk file old: a newer profile sign-in replaces it.
        const old = new Date(savedAt - 60_000);
        utimesSync(tokenPath, old, old);
        writeProfileAgyAuth(root, 'tag', { tokenJson: tokenJson('two'), savedAt: savedAt + 5_000 });
        expect(readFileSync(tokenPath, 'utf8')).toContain('two');
    });

    it('replaces a fresh token when the profile belongs to another login', () => {
        const root = mkdtempSync(join(tmpdir(), 'happy-agy-auth-'));
        const savedAt = Date.now();
        const dir = writeProfileAgyAuth(root, 'tag', { tokenJson: tokenJson('one'), savedAt });
        const tokenPath = join(dir, 'antigravity-cli', 'antigravity-oauth-token-unified');
        const otherAccount = JSON.stringify({
            token: { access_token: 'other', token_type: 'Bearer', refresh_token: 'another-refresh' },
            id_token_email: 'other@example.com',
            tier_display_name: 'Pro',
        });
        writeProfileAgyAuth(root, 'tag', { tokenJson: otherAccount, savedAt: savedAt - 60_000 });
        expect(readFileSync(tokenPath, 'utf8')).toBe(otherAccount);
    });

    it('replaces an unusable file on disk even when its mtime is fresh', () => {
        const root = mkdtempSync(join(tmpdir(), 'happy-agy-auth-'));
        const dir = writeProfileAgyAuth(root, 'tag', { tokenJson: tokenJson('one'), savedAt: 1_000 });
        const tokenPath = join(dir, 'antigravity-cli', 'antigravity-oauth-token-unified');
        writeFileSync(tokenPath, 'not json');
        writeProfileAgyAuth(root, 'tag', { tokenJson: tokenJson('two'), savedAt: 1_000 });
        expect(readFileSync(tokenPath, 'utf8')).toContain('two');
    });
});
