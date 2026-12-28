import type { AgentWireSlashCommand } from '@slopus/happy-wire';

export interface CommandItem {
    command: string;        // The command without slash (e.g., "compact")
    description?: string;   // Optional description of what the command does
    hasArguments?: boolean;
    kind?: string;
    /** A no-argument command the palette can run as soon as it is picked. */
    runOnSelect?: boolean;
}

/**
 * The Happy Harness Agent API owns its slash catalog, including installed skills. Commands that
 * take no arguments run as soon as the palette selects them; argument-taking commands stay in
 * the composer for the user to complete. Kept pure so unit tests and the dev fixture share it
 * without pulling the sync runtime into the test.
 */
export function commandItemsFromSlashCatalog(
    commands: readonly AgentWireSlashCommand[],
): CommandItem[] {
    return commands
        .filter((command) => command.name.trim().length > 0)
        .map((command) => ({
            command: command.name,
            description: command.description || undefined,
            hasArguments: command.hasArguments,
            ...(command.kind ? { kind: command.kind } : {}),
            runOnSelect: command.hasArguments === false,
        }));
}
