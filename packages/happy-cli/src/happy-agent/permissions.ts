import type { AgentPermissionMode } from '@slopus/happy-agent-base';

/**
 * App permission keys and the Happy Agent Base modes they run under.
 *
 * The App keeps its existing vocabulary so every harness presents the same choices. The Happy
 * harness maps those choices onto Agent Base's four modes in one place; tools read the Base mode
 * from their context and never interpret App strings directly.
 */
export const HAPPY_AGENT_OPERATING_MODES: ReadonlyArray<{ code: string; value: string; description?: string | null }> = [
    { code: 'default', value: 'Default', description: 'Ask before changing anything' },
    { code: 'acceptEdits', value: 'Accept Edits', description: 'Allow edits in the workspace' },
    { code: 'plan', value: 'Plan Mode', description: 'Read only; no changes' },
    { code: 'bypassPermissions', value: 'Full Access', description: 'No permission prompts' },
];

export const DEFAULT_HAPPY_AGENT_OPERATING_MODE = 'default';

export function toAgentPermissionMode(mode: string | null | undefined): AgentPermissionMode | undefined {
    switch (mode) {
        case 'read-only':
        case 'plan':
            return 'read_only';
        case 'acceptEdits':
        case 'workspace-write':
            return 'workspace_write';
        case 'default':
        case 'safe-yolo':
        case 'ask':
            return 'auto';
        case 'bypassPermissions':
        case 'yolo':
        case 'force':
        case 'full_access':
            return 'full_access';
        case 'read_only':
        case 'workspace_write':
        case 'auto':
            return mode;
        default:
            return undefined;
    }
}

/** The App permission key matching a Base mode, for the session metadata's current selection. */
export function toAppPermissionMode(mode: AgentPermissionMode): string {
    switch (mode) {
        case 'read_only':
            return 'plan';
        case 'workspace_write':
            return 'acceptEdits';
        case 'auto':
            return 'default';
        case 'full_access':
            return 'bypassPermissions';
    }
}
