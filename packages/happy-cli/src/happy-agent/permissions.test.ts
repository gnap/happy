import { describe, expect, it } from 'vitest';

import {
    DEFAULT_HAPPY_AGENT_OPERATING_MODE,
    HAPPY_AGENT_OPERATING_MODES,
    toAgentPermissionMode,
    toAppPermissionMode,
} from './permissions';

describe('Happy Agent permission modes', () => {
    it('publishes the four App modes in the composer order', () => {
        expect(HAPPY_AGENT_OPERATING_MODES.map((mode) => mode.code)).toEqual([
            'default',
            'acceptEdits',
            'plan',
            'bypassPermissions',
        ]);
        expect(DEFAULT_HAPPY_AGENT_OPERATING_MODE).toBe('default');
    });

    it('maps every App mode to the Agent Base mode and back', () => {
        expect(toAgentPermissionMode('default')).toBe('auto');
        expect(toAgentPermissionMode('acceptEdits')).toBe('workspace_write');
        expect(toAgentPermissionMode('plan')).toBe('read_only');
        expect(toAgentPermissionMode('bypassPermissions')).toBe('full_access');

        expect(toAppPermissionMode('auto')).toBe('default');
        expect(toAppPermissionMode('workspace_write')).toBe('acceptEdits');
        expect(toAppPermissionMode('read_only')).toBe('plan');
        expect(toAppPermissionMode('full_access')).toBe('bypassPermissions');
    });

    it('accepts legacy aliases and leaves unknown modes unchanged', () => {
        expect(toAgentPermissionMode('safe-yolo')).toBe('auto');
        expect(toAgentPermissionMode('workspace-write')).toBe('workspace_write');
        expect(toAgentPermissionMode('read-only')).toBe('read_only');
        expect(toAgentPermissionMode('yolo')).toBe('full_access');
        expect(toAgentPermissionMode('force')).toBe('full_access');
        expect(toAgentPermissionMode('unknown-mode')).toBeUndefined();
        expect(toAgentPermissionMode(undefined)).toBeUndefined();
    });
});
