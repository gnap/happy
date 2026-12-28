import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
    discoverHappyHarnessSlashCommands,
    happyHarnessBuiltinSlashCommands,
    parseSkillSlashCommand,
} from './slashCommands';

const roots: string[] = [];
afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('Happy Harness slash commands', () => {
    it('lists installed skills after the built-in commands with their descriptions', async () => {
        const root = await mkdtemp(join(tmpdir(), 'happy-slash-'));
        roots.push(root);
        await mkdir(join(root, 'code-review'), { recursive: true });
        await writeFile(join(root, 'code-review', 'SKILL.md'), '---\nname: code-review\ndescription: Review changes carefully\n---\n# Skill\n');
        await mkdir(join(root, 'bad name'), { recursive: true });
        await writeFile(join(root, 'bad name', 'SKILL.md'), '---\nname: bad name\ndescription: Not slashable\n---\n');

        const commands = await discoverHappyHarnessSlashCommands({ workspacePath: root, skillRoots: [root] });
        expect(commands.map((command) => command.name)).toEqual(['compact', 'goal', 'code-review']);
        expect(commands[0]).toMatchObject({ hasArguments: false, kind: 'compaction' });
        expect(commands[2]).toEqual({
            name: 'code-review',
            hasArguments: true,
            description: 'Review changes carefully',
            kind: 'skill',
        });
        expect(happyHarnessBuiltinSlashCommands().map((command) => command.name)).toEqual(['compact', 'goal']);
    });

    it('parses a skill invocation and leaves other drafts for normal handling', async () => {
        const catalog = [
            ...happyHarnessBuiltinSlashCommands(),
            { name: 'code-review', hasArguments: true, description: 'Review', kind: 'skill' },
        ];
        expect(parseSkillSlashCommand('/code-review', catalog)).toEqual({ command: catalog[2] });
        expect(parseSkillSlashCommand('/code-review the cache', catalog)).toEqual({
            command: catalog[2],
            arguments: 'the cache',
        });
        expect(parseSkillSlashCommand('/compact', catalog)).toBeNull();
        expect(parseSkillSlashCommand('/missing', catalog)).toBeNull();
        expect(parseSkillSlashCommand('code-review', catalog)).toBeNull();
    });
});
