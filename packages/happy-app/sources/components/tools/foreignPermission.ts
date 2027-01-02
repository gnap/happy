/**
 * Presentation for a foreign-harness permission request (`<harness>:permission`).
 *
 * The CLI names these requests by the harness that asked (claude-code, codex-cli, ...); the App
 * turns that into a readable source line plus the concrete action, instead of rendering the
 * request id as a tool name and dumping its raw JSON input.
 */
export type ForeignPermissionPresentation = {
    readonly isForeignPermission: boolean;
    readonly harnessId?: string;
    readonly title?: string;
    readonly detail?: string;
};

const HARNESS_LABELS: Record<string, string> = {
    'claude-code': 'Claude Code',
    'codex-cli': 'Codex CLI',
    grok: 'Grok',
};

export function foreignPermissionPresentation(
    toolName: string,
    input: Record<string, unknown> | null | undefined,
    permissionRequiredLabel: string,
): ForeignPermissionPresentation {
    const match = /^(.+):permission$/.exec(toolName);
    if (!match) return { isForeignPermission: false };
    const harnessId = match[1]!;
    const label = HARNESS_LABELS[harnessId] ?? harnessId;
    const action = typeof input?.action === 'string' && input.action.trim()
        ? input.action.trim()
        : permissionRequiredLabel;
    return {
        isForeignPermission: true,
        harnessId,
        title: `${label} · ${permissionRequiredLabel}`,
        detail: action,
    };
}
