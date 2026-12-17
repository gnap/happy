import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { withAgentConfig, withAgentPermissionMode, type AnyAgentTool } from '@slopus/happy-agent-base';
import { createRootContext, type Context } from '@steve.kite/stdlib';
import { afterEach, describe, expect, it } from 'vitest';

import type { SandboxConfig } from '@/persistence';
import { initializeSandbox } from '@/sandbox/manager';
import { createHappyHarnessTools } from './tools';
import { createHappyToolSandbox } from './toolSandbox';

const RUN_INTEGRATION = process.env.HAPPY_RUN_SANDBOX_TESTS === '1';
const roots: string[] = [];

function ctxFor(root: string): Context {
    return withAgentPermissionMode(withAgentConfig(createRootContext(), {
        environment: {
            osVersion: 'test',
            platform: process.platform,
            workingDirectory: root,
            shell: '/bin/bash',
        },
    }), 'full_access');
}

async function run(tool: AnyAgentTool, ctx: Context, args: unknown): Promise<unknown> {
    return await tool.execute(ctx, args as never, {
        id: 'call-1',
        kv: {} as never,
        commit: async (value: unknown) => value,
    } as never);
}

afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('happy tool sandbox integration', () => {
    it.skipIf(!RUN_INTEGRATION || process.platform === 'win32')('blocks denied reads through wrapped bash', async () => {
        const root = await mkdtemp(join(tmpdir(), 'happy-agent-sandbox-int-'));
        roots.push(root);
        await writeFile(join(root, 'visible.txt'), 'visible', 'utf8');
        await writeFile(join(root, 'secret.txt'), 'hidden', 'utf8');
        const config: SandboxConfig = {
            enabled: true,
            workspaceRoot: root,
            sessionIsolation: 'workspace',
            customWritePaths: [],
            denyReadPaths: [join(root, 'secret.txt')],
            extraWritePaths: [],
            denyWritePaths: [],
            networkMode: 'allowed',
            allowedDomains: [],
            deniedDomains: [],
            allowLocalBinding: true,
        };
        const cleanup = await initializeSandbox(config, root);
        try {
            const sandbox = createHappyToolSandbox(config, root);
            const tools = createHappyHarnessTools({ sandbox });
            const bash = tools.find((tool) => tool.name === 'bash')!;
            const ctx = ctxFor(root);
            const visible = await run(bash, ctx, { command: 'cat visible.txt' }) as { stdout: string; exit_code: number };
            expect(visible.exit_code).toBe(0);
            expect(visible.stdout.trim()).toBe('visible');
            const secret = await run(bash, ctx, { command: 'cat secret.txt' }) as { stdout: string; exit_code: number };
            expect(secret.exit_code).not.toBe(0);
            expect(secret.stdout).not.toContain('hidden');
        } finally {
            await cleanup();
        }
    }, 30_000);
});
