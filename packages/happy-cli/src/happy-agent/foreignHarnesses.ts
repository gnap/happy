import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import {
    AcpProvider,
    foreignAgent,
    type AcpPermissionAnswer,
    type AcpPermissionQuestion,
    type BaseProvider,
    type ForeignAgentType,
} from '@slopus/happy-providers';
import { agentEnvironment, agentPermissionMode, type AgentModel } from '@slopus/happy-agent-base';

export type ForeignPermissionAsker = (
    harnessId: string,
    question: AcpPermissionQuestion,
    signal: AbortSignal,
) => Promise<AcpPermissionAnswer>;

export interface HappyForeignHarness {
    readonly id: string;
    readonly type: ForeignAgentType;
    readonly label: string;
    readonly description: string;
    readonly models: readonly AgentModel[];
    readonly defaultModel: string;
    /** Build a provider with the latest session env; called when a child agent needs it. */
    createProvider(env: NodeJS.ProcessEnv): BaseProvider;
}

function hasEnvFamily(env: NodeJS.ProcessEnv, prefixes: readonly string[]): boolean {
    return Object.keys(env).some((key) => env[key] !== undefined && prefixes.some((prefix) => key.startsWith(prefix)));
}

/**
 * The foreign harnesses this session can launch as children, using the App-supplied env.
 *
 * Only harnesses whose provider credentials are present in the session env are offered. The
 * provider is constructed lazily from whatever env is current when the child is created, so a
 * mid-session profile change reaches newly spawned sub-agents.
 */
export function createForeignHarnesses(
    stateRoot: string,
    initialEnv: NodeJS.ProcessEnv,
    askPermission?: ForeignPermissionAsker,
): HappyForeignHarness[] {
    const harnesses: HappyForeignHarness[] = [];
    const canClaude = hasEnvFamily(initialEnv, ['ANTHROPIC_', 'CLAUDE_CODE_']);
    const canCodex = hasEnvFamily(initialEnv, ['OPENAI_', 'CODEX_', 'AZURE_OPENAI_']);

    const add = (type: Extract<ForeignAgentType, 'claude-code' | 'codex-cli'>) => {
        const agent = foreignAgent(type, type);
        const stateDirectory = join(stateRoot, type);
        mkdirSync(stateDirectory, { recursive: true, mode: 0o700 });
        const models: AgentModel[] = agent.models.map((model) => ({
            providerId: type,
            id: model.id,
            name: model.name,
            effortLevels: model.effortLevels,
            defaultEffort: model.defaultEffort,
        }));
        harnesses.push({
            id: type,
            type,
            label: agent.label,
            description: `${agent.label} sub-agent (own loop and tools)`,
            models,
            defaultModel: models[0]?.id ?? '',
            createProvider: (env) => new AcpProvider({
                connect: agent.connect({ env }),
                stateDirectory,
                environment: (ctx) => ({
                    cwd: agentEnvironment(ctx)?.workingDirectory ?? process.cwd(),
                    permissionMode: agentPermissionMode(ctx),
                    ...(askPermission === undefined
                        ? {}
                        : {
                            askPermission: (question, signal) => askPermission(type, question, signal),
                        }),
                }),
                profile: agent.profile,
            }),
        });
    };

    if (canClaude) add('claude-code');
    if (canCodex) add('codex-cli');
    return harnesses;
}
