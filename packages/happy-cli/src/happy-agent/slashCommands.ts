import type { AgentWireSlashCommand } from '@slopus/happy-wire';
import { discoverHappyHarnessSkills, type HappyHarnessSystemPromptOptions } from './systemPrompt';

/** The tool a skill slash command asks Agent Base to run before inference. */
export const HAPPY_HARNESS_READ_SKILL_TOOL = 'read_skill';

/** Names accepted as slash words (same alphabet as the official palette query). */
const SLASH_NAME = /^[A-Za-z0-9._:-]+$/;

/** Built-in commands every Happy Harness agent offers, in the official catalog order. */
export function happyHarnessBuiltinSlashCommands(): AgentWireSlashCommand[] {
    return [
        {
            name: 'compact',
            hasArguments: false,
            description: 'Summarize older messages to free context space.',
            kind: 'compaction',
        },
        {
            name: 'goal',
            hasArguments: true,
            description: 'Arm, show, or clear a session goal.',
        },
    ];
}

/** Turn an installed skill into the `kind: skill` command official clients render. */
export function skillSlashCommand(skill: { name: string; description?: string }): AgentWireSlashCommand | null {
    const name = skill.name.trim();
    if (!name || !SLASH_NAME.test(name)) return null;
    return {
        name,
        hasArguments: true,
        description: skill.description?.trim() ?? '',
        kind: 'skill',
    };
}

/**
 * Discover the built-in commands and every installed skill, using the same
 * project/global skill roots the system prompt advertises. A skill whose name
 * cannot be typed as one slash word is left out (the model can still
 * `load_skill` it by name).
 */
export async function discoverHappyHarnessSlashCommands(
    options: Pick<HappyHarnessSystemPromptOptions, 'workspacePath' | 'happyHomeDir' | 'platform' | 'skillRoots'>,
): Promise<AgentWireSlashCommand[]> {
    const skills = await discoverHappyHarnessSkills({
        providerId: 'happy',
        permissionMode: 'auto',
        ...options,
    });
    const seen = new Set<string>();
    const commands = happyHarnessBuiltinSlashCommands();
    for (const command of commands) seen.add(command.name);
    for (const skill of skills) {
        const command = skillSlashCommand(skill);
        if (!command || seen.has(command.name)) continue;
        seen.add(command.name);
        commands.push(command);
    }
    return commands;
}

/**
 * Match a typed or legacy-sent draft against the agent's skill commands:
 * `/name` or `/name arguments`. A built-in command is not a skill request;
 * callers handle those separately.
 */
export function parseSkillSlashCommand(
    draft: string,
    catalog: readonly AgentWireSlashCommand[],
): { command: AgentWireSlashCommand; arguments?: string } | null {
    const trimmed = draft.trim();
    if (!trimmed.startsWith('/')) return null;
    const match = /^\/([^\s]+)(?:\s([\s\S]+))?$/.exec(trimmed);
    if (!match?.[1]) return null;
    const command = catalog.find((candidate) => candidate.name === match[1] && candidate.kind === 'skill');
    if (!command) return null;
    const args = match[2]?.trim();
    return { command, ...(args ? { arguments: args } : {}) };
}
