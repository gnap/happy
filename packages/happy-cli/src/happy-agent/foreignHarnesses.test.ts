import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AcpProvider } from '@slopus/happy-providers';
import { afterEach, describe, expect, it } from 'vitest';

import { createForeignHarnesses } from './foreignHarnesses';

const roots: string[] = [];

async function root(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'happy-agent-harnesses-'));
    roots.push(dir);
    return dir;
}

afterEach(async () => {
    await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('createForeignHarnesses', () => {
    it('offers claude-code only when Claude profile env is present', async () => {
        const dir = await root();
        const harnesses = createForeignHarnesses(dir, { ANTHROPIC_AUTH_TOKEN: 'token' });
        expect(harnesses.map((harness) => harness.id)).toEqual(['claude-code']);
        expect(harnesses[0].models[0]).toMatchObject({ providerId: 'claude-code' });
        expect(harnesses[0].createProvider({ ANTHROPIC_AUTH_TOKEN: 'token' })).toBeInstanceOf(AcpProvider);
    });

    it('offers claude-code and codex-cli when both env families are present', async () => {
        const dir = await root();
        const harnesses = createForeignHarnesses(dir, {
            ANTHROPIC_AUTH_TOKEN: 'token',
            OPENAI_API_KEY: 'key',
        });
        expect(harnesses.map((harness) => harness.id)).toEqual(['claude-code', 'codex-cli']);
        expect(harnesses.every((harness) => harness.models.length > 0)).toBe(true);
    });

    it('offers nothing without provider env', async () => {
        const dir = await root();
        expect(createForeignHarnesses(dir, {})).toEqual([]);
    });
});
