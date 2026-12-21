import {
    ClaudeApiKeyCredential,
    ClaudeAuthTokenCredential,
    ClaudeCodeCredential,
    ClaudeOAuthCredential,
    AnthropicProvider,
    CodexApiKeyCredential,
    CodexProvider,
    GrokApiKeyCredential,
    GrokProvider,
    OpenAICompatibleProvider,
    loadCodexCredential,
    type BaseProvider,
    type ClaudeCredential,
    type CodexCredential,
    type ProviderModality,
    type SessionReasoningEffort,
} from '@slopus/happy-providers';
import type { AgentModel } from '@slopus/happy-agent-base';

import { readProfileCodexConfig, writeProfileCodexHome } from '@/codex/profileCodexHome';
import { ensureFreshCodexAuth } from '@/codex/codexAuthStore';
import {
    CLAUDE_MODEL_OPTIONS,
    DEFAULT_GROK_MODEL,
    DEFAULT_MODEL_OPTION,
    GROK_MODEL_IDS,
    claudeModelForEnv,
    codexDefaultModelCode,
    codexModelForEnv,
    codexModelOptionsForApp,
    grokModelOptions,
    type HappyModelOption,
} from './modelTiers';

/** The registry id the one Happy harness provider is registered under. */
export const HAPPY_AGENT_PROVIDER_ID = 'happy';

export type HappyHarnessKind = 'claude' | 'codex' | 'grok' | 'openai_compatible';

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
const TOGETHER_DEFAULT_ENDPOINT = 'https://api.together.xyz/v1';

export interface HappyHarnessRuntimeConfig {
    readonly kind: HappyHarnessKind;
    readonly provider: BaseProvider;
    /**
     * A fresh provider for a selected model when the provider binds model-visible configuration
     * to the session it opens (Codex rejects switching to a model that was not configured when
     * the session was created). Plain providers expose only {@link provider}.
     */
    readonly providerForModel?: (model?: string) => BaseProvider;
    readonly model: string;
    readonly modelName: string;
    readonly models: AgentModel[];
    readonly modelOptions: readonly HappyModelOption[];
    readonly defaultModelCode: string;
    readonly env: NodeJS.ProcessEnv;
    readonly defaultEffort: SessionReasoningEffort;
}

/** Filesystem context needed for profile credentials that must be materialised (Codex login). */
export interface HappyHarnessRuntimeOptions {
    readonly happyHomeDir?: string;
    readonly sessionKey?: string;
    /** Machine credentials for a profile's shared Codex login reference. */
    readonly machineKey?: Uint8Array;
    readonly accountSigningPublicKey?: Uint8Array;
    readonly relayUrl?: string | null;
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
    // A profile can use the machine's native Claude Code login instead of carrying a token.
    const codeCredential = await ClaudeCodeCredential.tryLoad({ env });
    if (codeCredential) return codeCredential;
    return null;
}

async function loadCodexProfileCredential(
    env: NodeJS.ProcessEnv,
    options: HappyHarnessRuntimeOptions | undefined,
): Promise<CodexCredential | null> {
    const config = readProfileCodexConfig(env);
    if (config?.auth || config?.authAccountId) {
        if (!options?.happyHomeDir || !options.sessionKey) {
            return null;
        }
        if (config.authAccountId && options.machineKey && options.accountSigningPublicKey) {
            await ensureFreshCodexAuth({
                accountId: config.authAccountId,
                happyHomeDir: options.happyHomeDir,
                relayUrl: options.relayUrl ?? null,
                machineKey: options.machineKey,
                accountSigningPublicKey: options.accountSigningPublicKey,
            });
        }
        const home = writeProfileCodexHome(options.happyHomeDir, options.sessionKey, config);
        return await loadCodexCredential({ env: { ...env, CODEX_HOME: home } });
    }
    const apiKey = nonEmpty(env.CODEX_API_KEY) ?? nonEmpty(env.OPENAI_API_KEY);
    if (apiKey) {
        const credential = await CodexApiKeyCredential.tryLoad({ apiKey });
        if (credential) return credential;
    }
    return null;
}

async function loadGrokCredential(env: NodeJS.ProcessEnv): Promise<GrokApiKeyCredential | null> {
    const apiKey = nonEmpty(env.XAI_API_KEY) ?? nonEmpty(env.GROK_API_KEY);
    if (!apiKey) return null;
    return await GrokApiKeyCredential.tryLoad({ apiKey });
}

function makeModel(
    model: string,
    effortLevels: readonly SessionReasoningEffort[] = HAPPY_AGENT_EFFORT_LEVELS,
    defaultEffort: SessionReasoningEffort = DEFAULT_EFFORT,
): AgentModel {
    return {
        providerId: HAPPY_AGENT_PROVIDER_ID,
        id: model,
        name: displayModelName(model),
        effortLevels,
        defaultEffort,
    };
}

function makeCatalog(models: readonly string[]): AgentModel[] {
    const unique = [...new Set(models.filter((model) => model.trim().length > 0))];
    return unique.map((model) => makeModel(model));
}

function parseInputTypes(value: string | undefined): readonly ProviderModality[] {
    const parsed = value
        ?.split(',')
        .map((part) => part.trim().toLowerCase())
        .filter((part): part is ProviderModality => part === 'text' || part === 'image');
    return parsed && parsed.length > 0 ? [...new Set(parsed)] : ['text'];
}

/**
 * Resolve the one provider a happy-cli happy-agent session runs on from the environment the App
 * supplied to this session.
 *
 * A profile is an environment-var contract shared with the other runners, so this supports every
 * provider family the provider library can run from those variables:
 * - Anthropic/Claude (including Anthropic-compatible endpoints such as DeepSeek and Z.AI)
 * - OpenAI/Codex (API key or profile ChatGPT login)
 * - Grok (XAI_API_KEY)
 * - Together AI (TOGETHER_API_KEY + TOGETHER_MODEL)
 * - generic OpenAI-compatible Chat Completions endpoints (OPENAI_COMPATIBLE_*)
 *
 * The selected provider is the one source of credentials for both the main loop and child
 * harnesses; a profile switch rebuilds it through `profileRuntime`.
 */
export async function resolveHappyHarnessRuntime(
    sourceEnv: NodeJS.ProcessEnv = process.env,
    options?: HappyHarnessRuntimeOptions,
): Promise<HappyHarnessRuntimeConfig> {
    const env: NodeJS.ProcessEnv = { ...sourceEnv };
    const wantsOpenAICompatible = hasEnvFamily(env, ['OPENAI_COMPATIBLE_']);
    const wantsClaude = hasEnvFamily(env, ['ANTHROPIC_', 'CLAUDE_CODE_']);
    const wantsCodex = hasEnvFamily(env, ['OPENAI_', 'CODEX_', 'AZURE_OPENAI_']);
    const wantsTogether = hasEnvFamily(env, ['TOGETHER_']);
    const wantsGrok = hasEnvFamily(env, ['XAI_', 'GROK_']);

    // A generic Chat Completions endpoint has its own explicit variable family; check it before
    // the Codex branch because `OPENAI_COMPATIBLE_` also starts with `OPENAI_`.
    if (wantsOpenAICompatible) {
        const endpoint = nonEmpty(env.OPENAI_COMPATIBLE_BASE_URL);
        const apiKey = nonEmpty(env.OPENAI_COMPATIBLE_API_KEY);
        const model = nonEmpty(env.OPENAI_COMPATIBLE_MODEL);
        const vendor = nonEmpty(env.OPENAI_COMPATIBLE_VENDOR) ?? 'OpenAI-compatible';
        if (!endpoint || !apiKey || !model) {
            throw new Error(
                'The OpenAI-compatible profile needs OPENAI_COMPATIBLE_BASE_URL, OPENAI_COMPATIBLE_API_KEY and OPENAI_COMPATIBLE_MODEL.',
            );
        }
        const inputTypes = parseInputTypes(env.OPENAI_COMPATIBLE_INPUT_TYPES);
        const provider = new OpenAICompatibleProvider({
            apiKey,
            endpoint,
            vendor,
            models: [{ id: model, inputTypes }],
            model,
        });
        return {
            kind: 'openai_compatible',
            provider,
            model,
            modelName: displayModelName(model),
            models: [makeModel(model)],
            modelOptions: [DEFAULT_MODEL_OPTION],
            defaultModelCode: 'default',
            env,
            defaultEffort: DEFAULT_EFFORT,
        };
    }

    if (wantsClaude) {
        const credential = await loadClaudeCredential(env);
        if (credential) {
            const model = claudeModelForEnv(env, 'default');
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
                modelOptions: CLAUDE_MODEL_OPTIONS,
                defaultModelCode: 'default',
                env,
                defaultEffort: DEFAULT_EFFORT,
            };
        }
    }

    if (wantsCodex) {
        const credential = await loadCodexProfileCredential(env, options);
        if (credential) {
            const defaultModelCode = codexDefaultModelCode(env);
            const model = codexModelForEnv(env, defaultModelCode);
            const endpoint = credential.name === 'codex-session'
                ? undefined
                : nonEmpty(env.OPENAI_BASE_URL)
                    ?? nonEmpty(env.CODEX_BASE_URL)
                    ?? nonEmpty(env.OPENAI_API_BASE);
            const providerForModel = (selectedModel?: string): BaseProvider => new CodexProvider({
                credential,
                model: selectedModel?.trim() || model,
                ...(endpoint ? { endpoint } : {}),
            });
            const provider = providerForModel();
            return {
                kind: 'codex',
                provider,
                providerForModel,
                model,
                modelName: displayModelName(model),
                models: [makeModel(model)],
                modelOptions: codexModelOptionsForApp(),
                defaultModelCode,
                env,
                defaultEffort: DEFAULT_EFFORT,
            };
        }
    }

    if (wantsTogether) {
        const apiKey = nonEmpty(env.TOGETHER_API_KEY);
        const model = nonEmpty(env.TOGETHER_MODEL);
        if (apiKey && model) {
            const endpoint = nonEmpty(env.TOGETHER_BASE_URL) ?? TOGETHER_DEFAULT_ENDPOINT;
            const provider = new OpenAICompatibleProvider({
                apiKey,
                endpoint,
                vendor: 'Together AI',
                models: [{ id: model, inputTypes: ['text'] }],
                model,
            });
            return {
                kind: 'openai_compatible',
                provider,
                model,
                modelName: displayModelName(model),
                models: [makeModel(model)],
                modelOptions: [DEFAULT_MODEL_OPTION],
                defaultModelCode: 'default',
                env,
                defaultEffort: DEFAULT_EFFORT,
            };
        }
    }

    if (wantsGrok) {
        const credential = await loadGrokCredential(env);
        if (credential) {
            const model = nonEmpty(env.GROK_MODEL)
                ?? nonEmpty(env.XAI_MODEL)
                ?? DEFAULT_GROK_MODEL;
            const endpoint = nonEmpty(env.GROK_BASE_URL) ?? nonEmpty(env.XAI_BASE_URL);
            const provider = new GrokProvider({
                credential,
                model,
                ...(endpoint ? { endpoint } : {}),
            });
            return {
                kind: 'grok',
                provider,
                model,
                modelName: displayModelName(model),
                models: makeCatalog([model, ...GROK_MODEL_IDS]),
                modelOptions: grokModelOptions(model),
                defaultModelCode: model,
                env,
                defaultEffort: DEFAULT_EFFORT,
            };
        }
    }

    throw new Error(
        'Happy Agent needs an App profile with provider credentials it can run: '
        + 'Claude (ANTHROPIC_AUTH_TOKEN / ANTHROPIC_API_KEY / CLAUDE_CODE_OAUTH_TOKEN / local login), '
        + 'Codex (OPENAI_API_KEY / CODEX_API_KEY / CODEX_AUTH_JSON), '
        + 'Grok (XAI_API_KEY), Together (TOGETHER_API_KEY + TOGETHER_MODEL), '
        + 'or an OpenAI-compatible endpoint (OPENAI_COMPATIBLE_BASE_URL / OPENAI_COMPATIBLE_API_KEY / OPENAI_COMPATIBLE_MODEL).',
    );
}

export function normalizeHappyAgentEffort(value: string | null | undefined): SessionReasoningEffort | undefined {
    if (!value) return undefined;
    const normalized = value.trim().toLowerCase();
    return (HAPPY_AGENT_EFFORT_LEVELS as readonly string[]).includes(normalized)
        ? normalized as SessionReasoningEffort
        : undefined;
}
