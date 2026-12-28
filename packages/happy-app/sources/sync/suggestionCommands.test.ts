import { describe, expect, it } from 'vitest';
import type { AgentWireSlashCommand } from '@slopus/happy-wire';
import { commandItemsFromSlashCatalog } from './agentApi/slashCommandItems';

describe('commandItemsFromSlashCatalog', () => {
    it('maps the Agent API catalog and runs only no-argument commands on selection', () => {
        const catalog: AgentWireSlashCommand[] = [
            { name: 'compact', hasArguments: false, description: 'Compact', kind: 'compaction' },
            { name: 'goal', hasArguments: true, description: 'Goal' },
            { name: 'code-review', hasArguments: true, description: 'Review changes', kind: 'skill' },
            { name: '   ', hasArguments: true, description: 'Ignored' },
        ];
        expect(commandItemsFromSlashCatalog(catalog)).toEqual([
            {
                command: 'compact',
                description: 'Compact',
                hasArguments: false,
                kind: 'compaction',
                runOnSelect: true,
            },
            {
                command: 'goal',
                description: 'Goal',
                hasArguments: true,
                runOnSelect: false,
            },
            {
                command: 'code-review',
                description: 'Review changes',
                hasArguments: true,
                kind: 'skill',
                runOnSelect: false,
            },
        ]);
    });
});
