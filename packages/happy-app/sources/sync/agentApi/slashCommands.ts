import type { AgentWireSlashCommand } from '@slopus/happy-wire';

export type HappyHarnessSlashInvocation = {
    command: AgentWireSlashCommand;
    arguments?: string;
};

/**
 * Match a typed draft against the agent's slash catalog, as official clients do:
 * `/name`, or `/name arguments` after one run of whitespace. A command without
 * `hasArguments` followed by words is ordinary text, not a command.
 */
export function parseHappyHarnessSlashInvocation(
    draft: string,
    catalog: readonly AgentWireSlashCommand[],
): HappyHarnessSlashInvocation | null {
    const trimmed = draft.trim();
    if (!trimmed.startsWith('/')) return null;
    const match = /^\/([^\s]+)(?:\s([\s\S]+))?$/.exec(trimmed);
    if (!match?.[1]) return null;
    const command = catalog.find((candidate) => candidate.name === match[1]);
    if (!command) return null;
    const args = match[2]?.trim();
    if (args && !command.hasArguments) return null;
    return { command, ...(args ? { arguments: args } : {}) };
}

/** The message a skill command sends: `/name`, then its arguments after one space. */
export function happyHarnessSlashText(command: AgentWireSlashCommand, args?: string): string {
    const trimmed = args?.trim();
    return trimmed ? `/${command.name} ${trimmed}` : `/${command.name}`;
}

/** A skill command asks Happy Agent to run read_skill before inference. */
export function happyHarnessSlashToolRequest(
    command: AgentWireSlashCommand,
): { name: string; arguments: Record<string, string> } | null {
    if (command.kind !== 'skill') return null;
    return { name: 'read_skill', arguments: { name: command.name } };
}
