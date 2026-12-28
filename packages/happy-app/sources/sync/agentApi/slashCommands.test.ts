import { describe, expect, it } from 'vitest';
import type { AgentWireSlashCommand } from '@slopus/happy-wire';
import {
    happyHarnessSlashText,
    happyHarnessSlashToolRequest,
    parseHappyHarnessSlashInvocation,
} from './slashCommands';

const catalog: AgentWireSlashCommand[] = [
    { name: 'compact', hasArguments: false, description: 'Compact', kind: 'compaction' },
    { name: 'goal', hasArguments: true, description: 'Goal' },
    { name: 'code-review', hasArguments: true, description: 'Review skill', kind: 'skill' },
];

describe('Happy Harness slash commands', () => {
    it('parses skills with and without arguments and built-ins', () => {
        expect(parseHappyHarnessSlashInvocation('/code-review', catalog)).toEqual({
            command: catalog[2],
        });
        expect(parseHappyHarnessSlashInvocation('/code-review the cache', catalog)).toEqual({
            command: catalog[2],
            arguments: 'the cache',
        });
        expect(parseHappyHarnessSlashInvocation('  /compact  ', catalog)).toEqual({
            command: catalog[0],
        });
        expect(parseHappyHarnessSlashInvocation('/goal ship it', catalog)).toEqual({
            command: catalog[1],
            arguments: 'ship it',
        });
    });

    it('leaves ordinary text, unknown names and no-arg commands with words alone', () => {
        expect(parseHappyHarnessSlashInvocation('/code-review', [])).toBeNull();
        expect(parseHappyHarnessSlashInvocation('code-review', catalog)).toBeNull();
        expect(parseHappyHarnessSlashInvocation('/unknown', catalog)).toBeNull();
        expect(parseHappyHarnessSlashInvocation('/compact now', catalog)).toBeNull();
    });

    it('builds the skill message and its read_skill request', () => {
        const skill = catalog[2]!;
        expect(happyHarnessSlashText(skill)).toBe('/code-review');
        expect(happyHarnessSlashText(skill, '  the cache  ')).toBe('/code-review the cache');
        expect(happyHarnessSlashToolRequest(skill)).toEqual({
            name: 'read_skill',
            arguments: { name: 'code-review' },
        });
        expect(happyHarnessSlashToolRequest(catalog[0]!)).toBeNull();
    });
});
