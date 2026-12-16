import {
    ClaudeApiKeyCredential,
    ClaudeAuthTokenCredential,
    ClaudeOAuthCredential,
    AnthropicProvider,
    CodexApiKeyCredential,
    CodexProvider,
    type BaseProvider,
    type ClaudeCredential,
    type CodexCredential,
    type SessionReasoningEffort,
} from '@slopus/happy-providers';
import type { AgentModel } from '@slopus/happy-agent-base';

/** The registry id the one Happy harness provider is registered under. */
export const HAPPY_AGENT_PROVIDER_ID = 'happy';

export type HappyHarnessKind = 'claude' | 'codex';

export const HAPPY_AGENT_EFFORT_LEVELS: readonly SessionReasoningEffort[] = [
    'off',
    'minimal',
    'low',
    'medium',
    'high',
    'xhigh',
    'max',
];

const DEFAULT_EFFORT: SessionReasoningEffort = 'medium';
const DEFAULT_CLAUDE_MODEL = 'anthropic/sonnet-5';
const DEFAULT_CODEX_MODEL = 'openai/gpt-6.2-sol';

export interface HappyHarnessRuntimeConfig {
    readonly kind: HappyHarnessKind;
    readonly provider: BaseProvider;
    readonly model: string;
    readonly modelName: string;
    readonly models: AgentModel[];
    readonly env: NodeJS.ProcessEnv;
    readonly defaultEffort: SessionReasoningEffort;
}

function nonEmpty(value: string | undefined): string | undefined {
    const trimmed = value?.trim();
    return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function hasEnvFamily(env: NodeJS.ProcessEnv, prefixes: readonly string[]): boolean {
    return Object.keys(env).some((key) => {
        if (env[key] === undefined) return false;
        return prefixes.some((prefix) => key.startsWith(prefix));
    });
}

function displayModelName(model: string): string {
    const slash = model.indexOf('/');
    return slash >= 0 && slash < model.length - 1 ? model.slice(slash + 1) : model;
}

async function loadClaudeCredential(env: NodeJS.ProcessEnv): Promise<ClaudeCredential | null> {
    const authToken = nonEmpty(env.ANTHROPIC_AUTH_TOKEN);
    if (authToken) {
        const credential = await ClaudeAuthTokenCredential.tryLoad({ authToken });
        if (credential) return credential;
    }
    const apiKey = nonEmpty(env.ANTHROPIC_API_KEY);
    if (apiKey) {
        const credential = await ClaudeApiKeyCredential.tryLoad({ apiKey });
        if (credential) return credential;
    }
    const oauthToken = nonEmpty(env.CLAUDE_CODE_OAUTH_TOKEN);
    if (oauthToken) {
        const credential = await ClaudeOAuthCredential.tryLoad({ oauthToken });
        if (credential) return credential;
    }
    return null;
}

async function loadCodexKeyCredential(env: NodeJS.ProcessEnv): Promise<CodexCredential | null> {
    const apiKey = nonEmpty(env.CODEX_API_KEY) ?? nonEmpty(env.OPENAI_API_KEY);
    if (apiKey) {
        const credential = await CodexApiKeyCredential.tryLoad({ apiKey });
        if (credential) return credential;
    }
    return null;
}

function makeModel(model: string): AgentModel {
    return {
        providerId: HAPPY_AGENT_PROVIDER_ID,
        id: model,
        name: displayModelName(model),
        effortLevels: HAPPY_AGENT_EFFORT_LEVELS,
        defaultEffort: DEFAULT_EFFORT,
    };
}

/**
 * Resolve the one provider a happy-cli happy-agent session runs on from the environment the App
 * supplied to this session.
 *
 * This first slice recognizes the two env families the App already sends: Anthropic/Claude
 * profile env and OpenAI/Codex profile env. Later stages add the remaining vendors and live
 * provider/harness switching when a message changes the profile; the selection here is the one
 * source of provider credentials for both the main loop and child harnesses.
 */
export async function resolveHappyHarnessRuntime(
    sourceEnv: NodeJS.ProcessEnv = process.env,
): Promise<HappyHarnessRuntimeConfig> {
    const env: NodeJS.ProcessEnv = { ...sourceEnv };
    const wantsClaude = hasEnvFamily(env, ['ANTHROPIC_', 'CLAUDE_CODE_']);
    const wantsCodex = hasEnvFamily(env, ['OPENAI_', 'CODEX_', 'AZURE_OPENAI_']);

    if (wantsClaude || !wantsCodex) {
        const credential = await loadClaudeCredential(env);
        if (credential) {
            const model = nonEmpty(env.ANTHROPIC_MODEL)
                ?? nonEmpty(env.ANTHROPIC_DEFAULT_SONNET_MODEL)
                ?? DEFAULT_CLAUDE_MODEL;
            const provider = new AnthropicProvider({
                credential,
                env,
                cwd: nonEmpty(env.HAPPY_AGENT_CWD) ?? process.cwd(),
                model,
            });
            return {
                kind: 'claude',
                provider,
                model,
                modelName: displayModelName(model),
                models: [makeModel(model)],
                env,
                defaultEffort: DEFAULT_EFFORT,
            };
        }
    }

    if (wantsCodex || wantsClaude) {
        const credential = await loadCodexKeyCredential(env);
        if (credential) {
            const model = nonEmpty(env.OPENAI_MODEL)
                ?? nonEmpty(env.CODEX_MODEL)
                ?? DEFAULT_CODEX_MODEL;
            const endpoint = nonEmpty(env.OPENAI_BASE_URL)
                ?? nonEmpty(env.CODEX_BASE_URL)
                ?? nonEmpty(env.OPENAI_API_BASE);
            const provider = new CodexProvider({
                credential,
                model,
                ...(endpoint ? { endpoint } : {}),
            });
            return {
                kind: 'codex',
                provider,
                model,
                modelName: displayModelName(model),
                models: [makeModel(model)],
                env,
                defaultEffort: DEFAULT_EFFORT,
            };
        }
    }

    throw new Error(
        'Happy Agent needs an App profile with provider credentials: set ANTHROPIC_AUTH_TOKEN / ANTHROPIC_API_KEY / CLAUDE_CODE_OAUTH_TOKEN, or OPENAI_API_KEY / CODEX_API_KEY.',
    );
}

export function normalizeHappyAgentEffort(value: string | null | undefined): SessionReasoningEffort | undefined {
    if (!value) return undefined;
    const normalized = value.trim().toLowerCase();
    return (HAPPY_AGENT_EFFORT_LEVELS as readonly string[]).includes(normalized)
        ? normalized as SessionReasoningEffort
        : undefined;
}
