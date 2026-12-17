import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { SandboxConfig } from '@/persistence';
import { createHappyToolSandbox } from './toolSandbox';

const roots: string[] = [];

async function makeRoot(): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), 'happy-agent-sandbox-'));
    roots.push(root);
    return root;
}

function configFor(root: string): SandboxConfig {
    return {
        enabled: true,
        workspaceRoot: root,
        sessionIsolation: 'workspace',
        customWritePaths: [],
        denyReadPaths: [join(root, 'secret')],
        extraWritePaths: ['/tmp'],
        denyWritePaths: ['.env'],
        networkMode: 'allowed',
        allowedDomains: [],
        deniedDomains: [],
        allowLocalBinding: true,
    };
}

afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('createHappyToolSandbox', () => {
    it('enforces read deny paths and write allow/deny paths', async () => {
        const root = await makeRoot();
        const sandbox = createHappyToolSandbox(configFor(root), root, async (command) => command);

        expect(sandbox.allowsRead(join(root, 'src/index.ts'))).toBe(true);
        expect(sandbox.allowsRead(join(root, 'secret/key'))).toBe(false);
        expect(sandbox.allowsWrite(join(root, 'src/index.ts'))).toBe(true);
        expect(sandbox.allowsWrite(join(root, '.env'))).toBe(false);
        expect(sandbox.allowsWrite('/etc/passwd')).toBe(false);
    });

    it('wraps bash commands through the installed runtime wrapper', async () => {
        const root = await makeRoot();
        const calls: string[] = [];
        const sandbox = createHappyToolSandbox(configFor(root), root, async (command) => {
            calls.push(command);
            return `printf wrapped:${command}`;
        });
        expect(await sandbox.wrapBash('echo hi')).toBe('printf wrapped:echo hi');
        expect(calls).toEqual(['echo hi']);
    });
});
