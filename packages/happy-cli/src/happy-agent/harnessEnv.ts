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
    GrokSessionCredential,
    OpenAICompatibleProvider,
    loadCodexCredential,
    resolveClaudeCodeExecutablePath,
    type BaseProvider,
    type ClaudeCredential,
    type CodexCredential,
    type ProviderModality,
    type ProviderUsage,
    type SessionReasoningEffort,
} from '@slopus/happy-providers';
import type { AgentModel } from '@slopus/happy-agent-base';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { readProfileCodexConfig, writeProfileCodexHome } from '@/codex/profileCodexHome';
import { ensureFreshCodexAuth } from '@/codex/codexAuthStore';
import {
    ensureFreshGrokAuth,
    materializeGrokAuthForSession,
} from '@/agent/acp/grokAuthStore';
import {
    GROK_OAUTH_SCOPE,
    grokAuthFilePath,
    profileGrokHomeDir,
    readGrokAuthRecordFile,
    readProfileGrokAuth,
    readProfileGrokAuthAccountId,
    writeGrokAuthRecordFile,
    type GrokAuthRecord,
} from '@/agent/acp/profileGrokAuth';
import { isProfileManagedEnvKey } from '@/utils/profileEnv';
import {
    CLAUDE_MODEL_OPTIONS,
    DEFAULT_CLAUDE_MODEL,
    DEFAULT_GROK_MODEL,
    DEFAULT_MODEL_OPTION,
    GROK_MODEL_IDS,
    claudeModelForEnv,
    codexDefaultModelCode,
    codexModelForEnv,
    codexModelOptionsForApp,
    grokModelDefinition,
    grokModelOptions,
    type HappyModelOption,
} from './modelTiers';
import {
    claudeSettingsConfigDirectory,
    mergeClaudeSettingsEnvironment,
    readClaudeSettingsEnvironment,
} from './claudeSettingsEnv';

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
    /** Tier resolution when the provider is not one of the runtime's ordinary catalog kinds. */
    readonly resolveModel?: (requested?: string | null) => string;
    /**
     * The profile's model spelling before provider normalization (for example
     * `deepseek-flash[1m]`), used to resolve the model's context window. The provider wire model
     * strips Claude Code's opt-in suffix, but the suffix still describes the real window.
     */
    readonly contextModelFor?: (requested?: string | null) => string;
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
    /** Receives account rate-limit readings the provider sees during inference. */
    readonly onAccountUsage?: (usage: ProviderUsage) => void;
    /**
     * Keys supplied explicitly by the active profile. Claude Code's settings env may fill other
     * keys but must not replace these. Defaults to the daemon's `HAPPY_PROFILE_ENV_KEYS` marker.
     */
    readonly profileEnvKeys?: readonly string[];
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

function profileOwnedEnvKeys(
    env: NodeJS.ProcessEnv,
    options?: HappyHarnessRuntimeOptions,
): Set<string> {
    if (options?.profileEnvKeys !== undefined) return new Set(options.profileEnvKeys);
    if (Object.prototype.hasOwnProperty.call(env, 'HAPPY_PROFILE_ENV_KEYS')) {
        return new Set(
            (env.HAPPY_PROFILE_ENV_KEYS ?? '')
                .split(',')
                .map((key) => key.trim())
                .filter((key) => key.length > 0),
        );
    }
    if (env.HAPPY_INITIAL_PROFILE_ID?.trim()) {
        return new Set(
            Object.keys(env).filter((key) => env[key] !== undefined && isProfileManagedEnvKey(key)),
        );
    }
    return new Set();
}

/**
 * Adds Claude Code's settings env to the runtime environment, with the same family precedence
 * as normal profile detection. Explicit profile keys always win over settings; settings still
 * fill keys the profile did not set (and override inherited ambient values).
 */
async function environmentWithClaudeSettings(
    sourceEnv: NodeJS.ProcessEnv,
    options?: HappyHarnessRuntimeOptions,
): Promise<NodeJS.ProcessEnv> {
    const explicitOpenAICompatible = hasEnvFamily(sourceEnv, ['OPENAI_COMPATIBLE_']);
    const explicitClaude = hasEnvFamily(sourceEnv, ['ANTHROPIC_', 'CLAUDE_CODE_']);
    const explicitCodex = hasEnvFamily(sourceEnv, ['OPENAI_', 'CODEX_', 'AZURE_OPENAI_']);
    const explicitTogether = hasEnvFamily(sourceEnv, ['TOGETHER_']);
    const explicitGrok = hasEnvFamily(sourceEnv, ['XAI_', 'GROK_']);
    const explicitDeepSeek = hasEnvFamily(sourceEnv, ['DEEPSEEK_']);
    const explicitGemini = hasEnvFamily(sourceEnv, ['GEMINI_', 'GOOGLE_GEMINI_', 'AGY_']);
    const explicitOpencode = hasEnvFamily(sourceEnv, ['OPENCODE_']);
    const otherFamilyFirst = explicitOpenAICompatible
        || (!explicitClaude && (
            explicitCodex
            || explicitTogether
            || explicitGrok
            || explicitDeepSeek
            || explicitGemini
            || explicitOpencode
        ));
    if (otherFamilyFirst) return { ...sourceEnv };

    const settings = await readClaudeSettingsEnvironment(claudeSettingsConfigDirectory(sourceEnv));
    if (Object.keys(settings.env).length === 0) return { ...sourceEnv };
    if (!explicitClaude && !hasEnvFamily(settings.env as NodeJS.ProcessEnv, ['ANTHROPIC_', 'CLAUDE_CODE_'])) {
        return { ...sourceEnv };
    }
    return mergeClaudeSettingsEnvironment(
        sourceEnv,
        settings.env,
        profileOwnedEnvKeys(sourceEnv, options),
    );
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

function hasLocalGrokLogin(env: NodeJS.ProcessEnv): boolean {
    const grokHome = nonEmpty(env.GROK_HOME);
    const home = nonEmpty(env.HOME) ?? homedir();
    const path = grokHome ? join(grokHome, 'auth.json') : join(home, '.grok', 'auth.json');
    return readGrokAuthRecordFile(path) !== null;
}

function grokAuthRuntimeOptions(
    env: NodeJS.ProcessEnv,
    options?: HappyHarnessRuntimeOptions,
) {
    return {
        ...(options?.relayUrl !== undefined ? { relayUrl: options.relayUrl } : {}),
        ...(options?.machineKey !== undefined ? { machineKey: options.machineKey } : {}),
        ...(options?.accountSigningPublicKey !== undefined
            ? { accountSigningPublicKey: options.accountSigningPublicKey }
            : {}),
        ...(nonEmpty(env.HAPPY_PROXY_ROUTE) ? { routeName: nonEmpty(env.HAPPY_PROXY_ROUTE) } : {}),
    };
}

async function loadGrokCredential(
    env: NodeJS.ProcessEnv,
    options?: HappyHarnessRuntimeOptions,
): Promise<GrokApiKeyCredential | GrokSessionCredential | null> {
    const accountId = readProfileGrokAuthAccountId(env);
    if (accountId) {
        if (!options?.happyHomeDir || !options.sessionKey) return null;
        let record: GrokAuthRecord | undefined;
        try {
            const ensured = await ensureFreshGrokAuth({
                accountId,
                happyHomeDir: options.happyHomeDir,
                ...grokAuthRuntimeOptions(env, options),
            });
            record = ensured.record;
        } catch (error) {
            record = readGrokAuthRecordFile(grokAuthFilePath(options.happyHomeDir, accountId)) ?? undefined;
            if (!record) {
                throw new Error(
                    `Grok account login is unavailable: ${error instanceof Error ? error.message : String(error)}. Sign in again in the profile editor.`,
                );
            }
        }
        const materialized = materializeGrokAuthForSession({
            accountId,
            happyHomeDir: options.happyHomeDir,
            sessionKey: options.sessionKey,
            record,
            ...grokAuthRuntimeOptions(env, options),
        });
        const credential = await GrokSessionCredential.tryLoad({
            env: { ...env, GROK_HOME: materialized.grokHome },
        });
        if (!credential) {
            throw new Error('Grok account login could not be loaded; sign in again in the profile editor.');
        }
        return credential;
    }

    // Legacy inline snapshot (mixed-build rollout): materialise it into a session GROK_HOME.
    const inline = readProfileGrokAuth(env);
    if (inline) {
        if (options?.happyHomeDir && options.sessionKey) {
            try {
                const parsed = JSON.parse(inline.authJson) as Record<string, unknown>;
                const candidate = parsed[GROK_OAUTH_SCOPE];
                if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
                    const record = candidate as GrokAuthRecord;
                    const grokHome = profileGrokHomeDir(options.happyHomeDir, `${options.sessionKey}-grok-inline`);
                    writeGrokAuthRecordFile(join(grokHome, 'auth.json'), record);
                    const credential = await GrokSessionCredential.tryLoad({
                        env: { ...env, GROK_HOME: grokHome },
                    });
                    if (credential) return credential;
                }
            } catch {
                // Fall through to the API-key/local-login paths.
            }
        }
    }

    const apiKey = nonEmpty(env.XAI_API_KEY) ?? nonEmpty(env.GROK_API_KEY);
    if (apiKey) {
        return await GrokApiKeyCredential.tryLoad({ apiKey });
    }
    // No explicit API key or account reference: a manual `grok login` on this machine still works.
    if (nonEmpty(env.GROK_HOME) || hasLocalGrokLogin(env)) {
        const credential = await GrokSessionCredential.tryLoad({ env });
        if (credential) return credential;
    }
    return null;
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

function makeGrokModel(model: string): AgentModel {
    const definition = grokModelDefinition(model);
    return {
        providerId: HAPPY_AGENT_PROVIDER_ID,
        id: model,
        name: definition.name,
        effortLevels: definition.effortLevels,
        defaultEffort: definition.defaultEffort,
    };
}

function makeGrokCatalog(defaultModel: string): AgentModel[] {
    const unique = [...new Set([defaultModel, ...GROK_MODEL_IDS].filter((model) => model.trim().length > 0))];
    return unique.map((model) => makeGrokModel(model));
}

function parseInputTypes(value: string | undefined): readonly ProviderModality[] {
    const parsed = value
        ?.split(',')
        .map((part) => part.trim().toLowerCase())
        .filter((part): part is ProviderModality => part === 'text' || part === 'image');
    return parsed && parsed.length > 0 ? [...new Set(parsed)] : ['text'];
}

function isDeepSeekHost(raw: string | undefined): boolean {
    const value = nonEmpty(raw);
    if (!value) return false;
    try {
        const host = new URL(value).hostname.toLowerCase();
        return host === 'api.deepseek.com' || host.endsWith('.deepseek.com');
    } catch {
        return false;
    }
}

function isDeepSeekModel(model: string | undefined): boolean {
    return !!model && model.toLowerCase().includes('deepseek');
}

/** Convert an Anthropic-compatible DeepSeek base URL into the Chat Completions base URL. */
function deepSeekEndpoint(raw: string | undefined): string | undefined {
    const value = nonEmpty(raw);
    if (!value) return undefined;
    try {
        const url = new URL(value);
        const host = url.hostname.toLowerCase();
        if (host === 'api.deepseek.com' || host.endsWith('.deepseek.com')) {
            return `${url.protocol}//${url.host}/v1`;
        }
        if (/\/anthropic\/?$/i.test(url.pathname)) {
            const path = url.pathname.replace(/\/anthropic\/?$/i, '/v1');
            return `${url.origin}${path}${url.search}`;
        }
        return value.replace(/\/+$/, '');
    } catch {
        return undefined;
    }
}

/** Claude Code's `[1m]` context suffix is not part of DeepSeek's Chat Completions model ID. */
function deepSeekModel(model: string): string {
    const trimmed = model.trim();
    return trimmed.replace(/\[[^\]]+\]$/u, '');
}

function deepSeekRuntime(
    env: NodeJS.ProcessEnv,
    endpoint: string,
    apiKey: string,
    modelOptions: readonly HappyModelOption[],
    resolveModel: (requested?: string | null) => string,
    contextModelFor?: (requested?: string | null) => string,
): HappyHarnessRuntimeConfig {
    const defaultModelCode = 'default';
    const defaultModel = resolveModel(defaultModelCode);
    const catalog = [...new Set([
        ...modelOptions.map((option) => resolveModel(option.code)),
        defaultModel,
    ].filter((model) => model.trim().length > 0))];
    const providerForModel = (selectedModel?: string): BaseProvider => {
        const requested = selectedModel?.trim() ? deepSeekModel(selectedModel) : defaultModel;
        return new OpenAICompatibleProvider({
            apiKey,
            endpoint,
            vendor: 'DeepSeek',
            models: catalog.map((id) => ({ id, inputTypes: ['text', 'image'] })),
            model: catalog.includes(requested) ? requested : defaultModel,
            reasoningField: 'reasoning_content',
        });
    };
    return {
        kind: 'openai_compatible',
        provider: providerForModel(),
        providerForModel,
        model: defaultModel,
        modelName: displayModelName(defaultModel),
        models: makeCatalog(catalog),
        modelOptions,
        defaultModelCode,
        resolveModel,
        ...(contextModelFor ? { contextModelFor } : {}),
        env,
        defaultEffort: DEFAULT_EFFORT,
    };
}

function claudeProfileDeepSeekRuntime(env: NodeJS.ProcessEnv): HappyHarnessRuntimeConfig | undefined {
    const baseUrl = nonEmpty(env.ANTHROPIC_BASE_URL) ?? nonEmpty(env.DEEPSEEK_BASE_URL);
    if (!isDeepSeekHost(baseUrl)) return undefined;
    const endpoint = deepSeekEndpoint(nonEmpty(env.DEEPSEEK_BASE_URL) ?? baseUrl);
    const apiKey = nonEmpty(env.DEEPSEEK_API_KEY)
        ?? nonEmpty(env.ANTHROPIC_AUTH_TOKEN)
        ?? nonEmpty(env.ANTHROPIC_API_KEY);
    if (!endpoint || !apiKey) return undefined;
    const contextModelFor = (requested?: string | null): string => {
        const raw = claudeModelForEnv(env, requested);
        return raw === DEFAULT_CLAUDE_MODEL ? 'deepseek-reasoner' : raw;
    };
    const resolveModel = (requested?: string | null): string => deepSeekModel(contextModelFor(requested));
    return deepSeekRuntime(env, endpoint, apiKey, CLAUDE_MODEL_OPTIONS, resolveModel, contextModelFor);
}

function standaloneDeepSeekRuntime(env: NodeJS.ProcessEnv): HappyHarnessRuntimeConfig | undefined {
    const apiKey = nonEmpty(env.DEEPSEEK_API_KEY) ?? nonEmpty(env.DEEPSEEK_AUTH_TOKEN);
    if (!apiKey) return undefined;
    const endpoint = deepSeekEndpoint(nonEmpty(env.DEEPSEEK_BASE_URL) ?? 'https://api.deepseek.com/v1');
    if (!endpoint) return undefined;
    const rawModel = nonEmpty(env.DEEPSEEK_MODEL) ?? 'deepseek-reasoner';
    const model = deepSeekModel(rawModel);
    return deepSeekRuntime(
        env,
        endpoint,
        apiKey,
        [DEFAULT_MODEL_OPTION],
        () => model,
        () => rawModel,
    );
}

/**
 * Resolve the one provider a happy-cli happy-agent session runs on from the environment the App
 * supplied to this session.
 *
 * A profile is an environment-var contract shared with the other runners, so this supports every
 * provider family the provider library can run from those variables:
 * - Anthropic/Claude (Anthropic-compatible endpoints such as Z.AI); a known DeepSeek endpoint is
 *   routed to DeepSeek's OpenAI-compatible Chat Completions API with reasoning replay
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
    const env: NodeJS.ProcessEnv = await environmentWithClaudeSettings(sourceEnv, options);
    const wantsOpenAICompatible = hasEnvFamily(env, ['OPENAI_COMPATIBLE_']);
    const wantsClaude = hasEnvFamily(env, ['ANTHROPIC_', 'CLAUDE_CODE_']);
    const wantsCodex = hasEnvFamily(env, ['OPENAI_', 'CODEX_', 'AZURE_OPENAI_']);
    const wantsTogether = hasEnvFamily(env, ['TOGETHER_']);
    const wantsGrok = hasEnvFamily(env, ['XAI_', 'GROK_']);

    // A generic Chat Completions endpoint has its own explicit variable family; check it before
    // the Codex branch because `OPENAI_COMPATIBLE_` also starts with `OPENAI_`.
    if (wantsOpenAICompatible) {
        const rawEndpoint = nonEmpty(env.OPENAI_COMPATIBLE_BASE_URL);
        const endpoint = isDeepSeekHost(rawEndpoint) ? deepSeekEndpoint(rawEndpoint) : rawEndpoint;
        const apiKey = nonEmpty(env.OPENAI_COMPATIBLE_API_KEY);
        const model = nonEmpty(env.OPENAI_COMPATIBLE_MODEL);
        const vendor = nonEmpty(env.OPENAI_COMPATIBLE_VENDOR) ?? 'OpenAI-compatible';
        if (!endpoint || !apiKey || !model) {
            throw new Error(
                'The OpenAI-compatible profile needs OPENAI_COMPATIBLE_BASE_URL, OPENAI_COMPATIBLE_API_KEY and OPENAI_COMPATIBLE_MODEL.',
            );
        }
        const inputTypes = parseInputTypes(env.OPENAI_COMPATIBLE_INPUT_TYPES);
        const deepSeek = isDeepSeekModel(model) || isDeepSeekHost(endpoint);
        const provider = new OpenAICompatibleProvider({
            apiKey,
            endpoint,
            vendor,
            models: [{ id: model, inputTypes }],
            model,
            ...(deepSeek ? { reasoningField: 'reasoning_content' } : {}),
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
        // DeepSeek's Anthropic-compatible endpoint is supported by Claude Code, but the native
        // Chat Completions route gives Happy Agent the model's proper reasoning replay and the
        // official OpenAI-compatible harness shape. Convert only known DeepSeek endpoints.
        const deepSeek = claudeProfileDeepSeekRuntime(env);
        if (deepSeek) return deepSeek;
        const credential = await loadClaudeCredential(env);
        if (credential) {
            const model = claudeModelForEnv(env, 'default');
            let pathToClaudeCodeExecutable: string | undefined;
            try {
                pathToClaudeCodeExecutable = resolveClaudeCodeExecutablePath();
            } catch {
                // Let the SDK try its own resolution when no optional platform package is installed.
            }
            const provider = new AnthropicProvider({
                credential,
                env,
                cwd: nonEmpty(env.HAPPY_AGENT_CWD) ?? process.cwd(),
                model,
                ...(pathToClaudeCodeExecutable === undefined ? {} : { pathToClaudeCodeExecutable }),
                ...(options?.onAccountUsage === undefined ? {} : { onAccountUsage: options.onAccountUsage }),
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
                ...(options?.onAccountUsage === undefined ? {} : { onAccountUsage: options.onAccountUsage }),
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
        const credential = await loadGrokCredential(env, options);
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
            const modelOptions = grokModelOptions(model);
            return {
                kind: 'grok',
                provider,
                model,
                modelName: displayModelName(model),
                models: makeGrokCatalog(model),
                modelOptions,
                defaultModelCode: model,
                env,
                defaultEffort: grokModelDefinition(model).defaultEffort,
            };
        }
    }

    const standaloneDeepSeek = standaloneDeepSeekRuntime(env);
    if (standaloneDeepSeek) return standaloneDeepSeek;

    throw new Error(
        'Happy Agent needs an App profile with provider credentials it can run: '
        + 'Claude (ANTHROPIC_AUTH_TOKEN / ANTHROPIC_API_KEY / CLAUDE_CODE_OAUTH_TOKEN / local login), '
        + 'DeepSeek (DEEPSEEK_API_KEY / DEEPSEEK_AUTH_TOKEN, or a DeepSeek Anthropic profile), '
        + 'Codex (OPENAI_API_KEY / CODEX_API_KEY / CODEX_AUTH_JSON), '
        + 'Grok (XAI_API_KEY), Together (TOGETHER_API_KEY + TOGETHER_MODEL), '
        + 'or an OpenAI-compatible endpoint (OPENAI_COMPATIBLE_BASE_URL / OPENAI_COMPATIBLE_API_KEY / OPENAI_COMPATIBLE_MODEL).',
    );
}

/**
 * The model metadata of a provider a profile can run, without creating credentials or a provider.
 *
 * The provider directory is a projection for clients: it needs each profile's runtime kind and
 * model catalog, never a live credential. Keeping this separate from
 * {@link resolveHappyHarnessRuntime} means listing providers does not touch keychains, auth files
 * or network logins.
 */
export type HappyHarnessCatalogRuntime = Pick<
    HappyHarnessRuntimeConfig,
    'kind' | 'model' | 'modelOptions' | 'defaultModelCode' | 'defaultEffort' | 'env' | 'resolveModel' | 'contextModelFor'
>;

function openAICompatibleCatalogRuntime(
    env: NodeJS.ProcessEnv,
    modelOptions: HappyHarnessCatalogRuntime['modelOptions'],
    resolveModel: (requested?: string | null) => string,
    contextModelFor?: (requested?: string | null) => string,
): HappyHarnessCatalogRuntime {
    const model = resolveModel();
    if (!model.trim()) throw new Error('The OpenAI-compatible profile has no model.');
    return {
        kind: 'openai_compatible',
        model,
        modelOptions,
        defaultModelCode: 'default',
        defaultEffort: DEFAULT_EFFORT,
        env,
        resolveModel,
        ...(contextModelFor ? { contextModelFor } : {}),
    };
}

/**
 * Resolve a profile environment into the model catalog a provider entry advertises.
 *
 * This mirrors the provider-family order of {@link resolveHappyHarnessRuntime} but never loads a
 * credential or opens a provider session, so a directory refresh cannot prompt for a login or
 * write auth material. Availability itself is decided by {@link detectHappyHarnessEnvSupport}.
 */
export async function resolveHappyHarnessCatalogRuntime(
    sourceEnv: NodeJS.ProcessEnv = process.env,
    options?: HappyHarnessRuntimeOptions,
): Promise<HappyHarnessCatalogRuntime> {
    const env = await environmentWithClaudeSettings(sourceEnv, options);
    const wantsOpenAICompatible = hasEnvFamily(env, ['OPENAI_COMPATIBLE_']);
    const wantsClaude = hasEnvFamily(env, ['ANTHROPIC_', 'CLAUDE_CODE_']);
    const wantsCodex = hasEnvFamily(env, ['OPENAI_', 'CODEX_', 'AZURE_OPENAI_']);
    const wantsTogether = hasEnvFamily(env, ['TOGETHER_']);
    const wantsGrok = hasEnvFamily(env, ['XAI_', 'GROK_']);

    if (wantsOpenAICompatible) {
        const model = nonEmpty(env.OPENAI_COMPATIBLE_MODEL);
        if (!model) throw new Error('The OpenAI-compatible profile has no model.');
        return openAICompatibleCatalogRuntime(env, [DEFAULT_MODEL_OPTION], () => model);
    }

    if (wantsClaude) {
        const baseUrl = nonEmpty(env.ANTHROPIC_BASE_URL) ?? nonEmpty(env.DEEPSEEK_BASE_URL);
        const deepSeekEndpointUrl = isDeepSeekHost(baseUrl)
            ? deepSeekEndpoint(nonEmpty(env.DEEPSEEK_BASE_URL) ?? baseUrl)
            : undefined;
        const deepSeekKey = nonEmpty(env.DEEPSEEK_API_KEY)
            ?? nonEmpty(env.ANTHROPIC_AUTH_TOKEN)
            ?? nonEmpty(env.ANTHROPIC_API_KEY);
        if (deepSeekEndpointUrl && deepSeekKey) {
            const contextModelFor = (requested?: string | null): string => {
                const raw = claudeModelForEnv(env, requested);
                return raw === DEFAULT_CLAUDE_MODEL ? 'deepseek-reasoner' : raw;
            };
            const resolveModel = (requested?: string | null): string => deepSeekModel(contextModelFor(requested));
            return openAICompatibleCatalogRuntime(env, CLAUDE_MODEL_OPTIONS, resolveModel, contextModelFor);
        }
        const model = claudeModelForEnv(env, 'default');
        return {
            kind: 'claude',
            model,
            modelOptions: CLAUDE_MODEL_OPTIONS,
            defaultModelCode: 'default',
            defaultEffort: DEFAULT_EFFORT,
            env,
        };
    }

    if (wantsCodex) {
        const defaultModelCode = codexDefaultModelCode(env);
        return {
            kind: 'codex',
            model: codexModelForEnv(env, defaultModelCode),
            modelOptions: codexModelOptionsForApp(),
            defaultModelCode,
            defaultEffort: DEFAULT_EFFORT,
            env,
        };
    }

    if (wantsTogether) {
        const model = nonEmpty(env.TOGETHER_MODEL);
        if (!model) throw new Error('The Together profile has no model.');
        return openAICompatibleCatalogRuntime(env, [DEFAULT_MODEL_OPTION], () => model);
    }

    if (wantsGrok) {
        const model = nonEmpty(env.GROK_MODEL)
            ?? nonEmpty(env.XAI_MODEL)
            ?? DEFAULT_GROK_MODEL;
        return {
            kind: 'grok',
            model,
            modelOptions: grokModelOptions(model),
            defaultModelCode: model,
            defaultEffort: grokModelDefinition(model).defaultEffort,
            env,
        };
    }

    const deepSeekKey = nonEmpty(env.DEEPSEEK_API_KEY) ?? nonEmpty(env.DEEPSEEK_AUTH_TOKEN);
    if (deepSeekKey) {
        const rawModel = nonEmpty(env.DEEPSEEK_MODEL) ?? 'deepseek-reasoner';
        const model = deepSeekModel(rawModel);
        return openAICompatibleCatalogRuntime(
            env,
            [DEFAULT_MODEL_OPTION],
            () => model,
            () => rawModel,
        );
    }

    throw new Error('Profile has no Happy Agent runtime.');
}

export type HappyHarnessEnvSupport =
    | { supported: true; kind: HappyHarnessKind }
    | { supported: false; reason: string; missing?: string[]; suggestedHarness?: 'agy' };

/**
 * Pure-ish availability probe for a profile's Happy Harness provider env.
 *
 * This mirrors the provider-family order in {@link resolveHappyHarnessRuntime} without creating a
 * provider, so the daemon can tell the App whether a profile can run the Happy harness before a
 * session is spawned. Only the local Claude login probe touches the host (keychain/file), and it
 * is skipped when the profile carries an explicit credential or tests disable it.
 */
export async function detectHappyHarnessEnvSupport(
    sourceEnv: NodeJS.ProcessEnv = process.env,
    options?: HappyHarnessRuntimeOptions & { probeLocalClaudeLogin?: boolean },
): Promise<HappyHarnessEnvSupport> {
    const env: NodeJS.ProcessEnv = await environmentWithClaudeSettings(sourceEnv, options);
    const failures: string[] = [];

    if (hasEnvFamily(env, ['OPENAI_COMPATIBLE_'])) {
        const missing = [
            ...(nonEmpty(env.OPENAI_COMPATIBLE_BASE_URL) ? [] : ['OPENAI_COMPATIBLE_BASE_URL']),
            ...(nonEmpty(env.OPENAI_COMPATIBLE_API_KEY) ? [] : ['OPENAI_COMPATIBLE_API_KEY']),
            ...(nonEmpty(env.OPENAI_COMPATIBLE_MODEL) ? [] : ['OPENAI_COMPATIBLE_MODEL']),
        ];
        if (missing.length > 0) {
            return {
                supported: false,
                reason: `The OpenAI-compatible profile needs ${missing.join(', ')}.`,
                missing,
            };
        }
        return { supported: true, kind: 'openai_compatible' };
    }

    if (hasEnvFamily(env, ['ANTHROPIC_', 'CLAUDE_CODE_'])) {
        const baseUrl = nonEmpty(env.ANTHROPIC_BASE_URL) ?? nonEmpty(env.DEEPSEEK_BASE_URL);
        if (isDeepSeekHost(baseUrl) && (nonEmpty(env.DEEPSEEK_API_KEY) ?? nonEmpty(env.ANTHROPIC_AUTH_TOKEN) ?? nonEmpty(env.ANTHROPIC_API_KEY))) {
            return { supported: true, kind: 'openai_compatible' };
        }
        if (nonEmpty(env.ANTHROPIC_AUTH_TOKEN) || nonEmpty(env.ANTHROPIC_API_KEY) || nonEmpty(env.CLAUDE_CODE_OAUTH_TOKEN)) {
            return { supported: true, kind: 'claude' };
        }
        if (options?.probeLocalClaudeLogin !== false) {
            try {
                if (await ClaudeCodeCredential.tryLoad({ env })) {
                    return { supported: true, kind: 'claude' };
                }
            } catch {
                // A missing keychain/file is an unavailable credential, not a detection failure.
            }
        }
        failures.push(
            'Claude profile has no credential: set ANTHROPIC_AUTH_TOKEN, ANTHROPIC_API_KEY, or CLAUDE_CODE_OAUTH_TOKEN, or sign in to Claude Code on this machine.',
        );
    }

    if (hasEnvFamily(env, ['OPENAI_', 'CODEX_', 'AZURE_OPENAI_'])) {
        const codexConfig = readProfileCodexConfig(env);
        if (codexConfig?.auth || codexConfig?.authAccountId || nonEmpty(env.CODEX_API_KEY) || nonEmpty(env.OPENAI_API_KEY)) {
            return { supported: true, kind: 'codex' };
        }
        failures.push('Codex profile has no credential: set CODEX_API_KEY or OPENAI_API_KEY, or configure a Codex login.');
    }

    if (hasEnvFamily(env, ['TOGETHER_'])) {
        const missing = [
            ...(nonEmpty(env.TOGETHER_API_KEY) ? [] : ['TOGETHER_API_KEY']),
            ...(nonEmpty(env.TOGETHER_MODEL) ? [] : ['TOGETHER_MODEL']),
        ];
        if (missing.length === 0) {
            return { supported: true, kind: 'openai_compatible' };
        }
        failures.push(`Together profile is missing ${missing.join(', ')}.`);
    }

    if (hasEnvFamily(env, ['XAI_', 'GROK_'])) {
        if (readProfileGrokAuthAccountId(env)
            || readProfileGrokAuth(env)
            || nonEmpty(env.XAI_API_KEY)
            || nonEmpty(env.GROK_API_KEY)
            || hasLocalGrokLogin(env)) {
            return { supported: true, kind: 'grok' };
        }
        failures.push('Grok profile has no credential: sign in to Grok in the profile editor, or set XAI_API_KEY / GROK_API_KEY.');
    }

    if (nonEmpty(env.DEEPSEEK_API_KEY) || nonEmpty(env.DEEPSEEK_AUTH_TOKEN)) {
        return { supported: true, kind: 'openai_compatible' };
    }

    if (hasEnvFamily(env, ['GEMINI_', 'GOOGLE_GEMINI_', 'AGY_'])) {
        return {
            supported: false,
            reason: 'Antigravity/Gemini profiles need the antigravity harness, not Happy Agent.',
            suggestedHarness: 'agy',
        };
    }

    if (failures.length > 0) {
        return { supported: false, reason: failures[0]! };
    }

    return {
        supported: false,
        reason: 'This profile has no provider credentials the Happy Agent harness can run: use Claude, DeepSeek, Codex, Grok, Together, or an OpenAI-compatible endpoint.',
    };
}

export function normalizeHappyAgentEffort(value: string | null | undefined): SessionReasoningEffort | undefined {
    if (!value) return undefined;
    const normalized = value.trim().toLowerCase();
    return (HAPPY_AGENT_EFFORT_LEVELS as readonly string[]).includes(normalized)
        ? normalized as SessionReasoningEffort
        : undefined;
}
