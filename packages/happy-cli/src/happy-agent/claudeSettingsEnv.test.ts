import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
    mergeClaudeSettingsEnvironment,
    readClaudeSettingsEnvironment,
} from './claudeSettingsEnv';

const roots: string[] = [];

function root(): string {
    const dir = mkdtempSync(join(tmpdir(), 'happy-claude-settings-'));
    roots.push(dir);
    return dir;
}

afterEach(() => {
    for (const dir of roots.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
    }
});

describe('readClaudeSettingsEnvironment', () => {
    it('reads only string values from the settings env block', async () => {
        const dir = root();
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'settings.json'), JSON.stringify({
            env: {
                ANTHROPIC_BASE_URL: 'https://gateway.example/anthropic',
                ANTHROPIC_AUTH_TOKEN: 'settings-token',
                ANTHROPIC_MODEL: 'settings-model',
                NUMERIC: 123,
                FLAG: true,
                EMPTY: null,
            },
        }));
        await expect(readClaudeSettingsEnvironment(dir)).resolves.toEqual({
            path: join(dir, 'settings.json'),
            env: {
                ANTHROPIC_BASE_URL: 'https://gateway.example/anthropic',
                ANTHROPIC_AUTH_TOKEN: 'settings-token',
                ANTHROPIC_MODEL: 'settings-model',
            },
        });
    });

    it('treats missing, malformed, oversized, and non-object settings as empty', async () => {
        const missing = root();
        await expect(readClaudeSettingsEnvironment(missing)).resolves.toEqual({
            path: join(missing, 'settings.json'),
            env: {},
        });

        const malformed = root();
        writeFileSync(join(malformed, 'settings.json'), '{not json');
        await expect(readClaudeSettingsEnvironment(malformed)).resolves.toEqual({
            path: join(malformed, 'settings.json'),
            env: {},
        });

        const badShape = root();
        writeFileSync(join(badShape, 'settings.json'), JSON.stringify({ env: ['not', 'an', 'object'] }));
        await expect(readClaudeSettingsEnvironment(badShape)).resolves.toEqual({
            path: join(badShape, 'settings.json'),
            env: {},
        });

        const oversized = root();
        writeFileSync(join(oversized, 'settings.json'), `{"env":{"A":"${'x'.repeat(1024 * 1024)}"}}`);
        await expect(readClaudeSettingsEnvironment(oversized)).resolves.toEqual({
            path: join(oversized, 'settings.json'),
            env: {},
        });
    });
});

describe('mergeClaudeSettingsEnvironment', () => {
    it('lets explicit profile keys win while settings fill the rest', () => {
        const merged = mergeClaudeSettingsEnvironment(
            {
                PATH: '/bin',
                ANTHROPIC_AUTH_TOKEN: 'profile-token',
                ANTHROPIC_MODEL: 'profile-model',
                ANTHROPIC_BASE_URL: 'https://ambient.example',
            },
            {
                ANTHROPIC_AUTH_TOKEN: 'settings-token',
                ANTHROPIC_MODEL: 'settings-model',
                ANTHROPIC_BASE_URL: 'https://settings.example',
                ANTHROPIC_SMALL_FAST_MODEL: 'settings-small',
            },
            new Set(['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_MODEL']),
        );
        expect(merged).toMatchObject({
            PATH: '/bin',
            ANTHROPIC_AUTH_TOKEN: 'profile-token',
            ANTHROPIC_MODEL: 'profile-model',
            ANTHROPIC_BASE_URL: 'https://settings.example',
            ANTHROPIC_SMALL_FAST_MODEL: 'settings-small',
        });
    });
});
