import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

import {
    AcpProvider,
    foreignAgent,
    type AcpPermissionAnswer,
    type AcpPermissionQuestion,
    type BaseProvider,
    type ForeignAgentType,
    type ProviderUsage,
} from '@slopus/happy-providers';
import { agentEnvironment, agentPermissionMode, type AgentModel } from '@slopus/happy-agent-base';

import { resolveAntigravityPath, resolveGrokPath } from '@/agent/acp/acpAgentConfig';
import { checkAntigravityVersion } from '@/agent/acp/antigravityVersion';
import { readProfileAgyAuth, readProfileAgyAuthAccountId, writeProfileAgyAuth } from '@/agent/acp/profileAgyAuth';
import {
    ensureFreshAgyAuth,
    materializeAgyAuthForSession,
    readAgyAuthAccountToken,
} from '@/agent/acp/agyAuthStore';
import { ensureFreshGrokAuth, materializeGrokAuthForSession } from '@/agent/acp/grokAuthStore';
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
import { readProfileCodexConfig, writeProfileCodexHome } from '@/codex/profileCodexHome';
import { CODEX_MODEL_TIERS, modelForTier, resolveCodexModel, type CodexModelTier } from '@/codex/modelTiers';
import { DEFAULT_GROK_MODEL, GROK_MODEL_IDS } from './modelTiers';

export type ForeignPermissionAsker = (
    harnessId: string,
    question: AcpPermissionQuestion,
    signal: AbortSignal,
) => Promise<AcpPermissionAnswer>;

export type HappyForeignHarnessModel = AgentModel & {
    /** Context window the provider reports for this model, when it knows one. */
    readonly contextWindow?: number;
};

/**
 * Antigravity's current account/CLI model catalog, in Happy model-id form.
 *
 * Agy advertises effort-suffixed selector values (`gemini-4-neon-high`, …). The ACP provider's
 * Antigravity profile already maps a Happy base id plus effort to that suffixed value; the
 * static list it ships with predates Neon/Helium/Hydrogen and defaults to Carbon. Keep base ids
 * here so `create_agent` can validate and pass them to the live selector, with Neon as the
 * default (matching Agy's own default) and legacy entries retained for API-key accounts.
 */
const ANTIGRAVITY_MODELS: readonly HappyForeignHarnessModel[] = [
    { providerId: 'antigravity', id: 'antigravity/gemini-4-neon', name: 'Gemini 4 Neon', effortLevels: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'medium', contextWindow: 1_000_000 },
    { providerId: 'antigravity', id: 'antigravity/gemini-4-carbon', name: 'Gemini 4 Carbon', effortLevels: ['low', 'medium', 'high'], defaultEffort: 'medium', contextWindow: 1_000_000 },
    { providerId: 'antigravity', id: 'antigravity/gemini-helium', name: 'Gemini Helium', effortLevels: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'medium', contextWindow: 1_000_000 },
    { providerId: 'antigravity', id: 'antigravity/gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', effortLevels: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'medium', contextWindow: 1_000_000 },
    { providerId: 'antigravity', id: 'antigravity/gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)', effortLevels: ['medium'], defaultEffort: 'medium', contextWindow: 1_000_000 },
    { providerId: 'antigravity', id: 'antigravity/gemini-pro-orchestrator', name: 'Orchestrator (Carbon)', effortLevels: ['medium'], defaultEffort: 'medium', contextWindow: 1_000_000 },
    { providerId: 'antigravity', id: 'antigravity/gemini-4-argon', name: 'Gemini 4 Argon', effortLevels: ['low', 'medium', 'high'], defaultEffort: 'medium', contextWindow: 1_000_000 },
    { providerId: 'antigravity', id: 'antigravity/gemini-3.8-flash', name: 'Gemini 3.8 Flash', effortLevels: ['low', 'medium', 'high'], defaultEffort: 'medium', contextWindow: 1_000_000 },
    { providerId: 'antigravity', id: 'antigravity/claude-opus-5-5', name: 'Claude Opus 5.5 (Antigravity)', effortLevels: ['low', 'medium', 'high'], defaultEffort: 'medium', contextWindow: 1_000_000 },
    { providerId: 'antigravity', id: 'antigravity/claude-sonnet-5-5', name: 'Claude Sonnet 5.5 (Antigravity)', effortLevels: ['low', 'medium', 'high'], defaultEffort: 'medium', contextWindow: 1_000_000 },
    { providerId: 'antigravity', id: 'antigravity/gpt-oss-120b', name: 'GPT-OSS 120B (Antigravity)', effortLevels: ['medium'], defaultEffort: 'medium', contextWindow: 1_000_000 },
];

export interface HappyForeignHarness {
    readonly id: string;
    readonly type: ForeignAgentType;
    readonly label: string;
    readonly description: string;
    readonly models: readonly HappyForeignHarnessModel[];
    readonly defaultModel: string;
    /** Model-id prefix the foreign agent expects, when it differs from the harness id. */
    readonly modelPrefix?: string;
    /** Maps a harness-level alias (for example a Codex tier name) to one of `models`' ids. */
    resolveModelAlias?(requested: string): string | undefined;
    /** Build a provider with the latest session env; called when a child agent needs it. */
    createProvider(env: NodeJS.ProcessEnv): BaseProvider | Promise<BaseProvider>;
}

const CLAUDE_CODE_MODEL_ENV_KEYS = [
    'ANTHROPIC_MODEL',
    'ANTHROPIC_SMALL_FAST_MODEL',
    'ANTHROPIC_DEFAULT_MODEL',
    'ANTHROPIC_DEFAULT_OPUS_MODEL',
    'ANTHROPIC_DEFAULT_SONNET_MODEL',
    'ANTHROPIC_DEFAULT_HAIKU_MODEL',
    'ANTHROPIC_DEFAULT_FABLE_MODEL',
    'CLAUDE_CODE_SUBAGENT_MODEL',
] as const;

/**
 * A Claude Code child with an OAuth sign-in must not inherit the parent's model aliases: they
 * describe the main session's proxy mapping (for example opus -> glm-5.3) and Claude Code would
 * resolve its requested opus/sonnet through them, sending a model the OAuth account cannot use.
 * The aliases are explicitly cleared (not deleted) so spawn layers merging process.env cannot
 * put the parent's values back.
 */
export function claudeCodeChildEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const oauth = typeof env.CLAUDE_CODE_OAUTH_TOKEN === 'string'
        && env.CLAUDE_CODE_OAUTH_TOKEN.trim().length > 0;
    if (!oauth) return env;
    const next: NodeJS.ProcessEnv = { ...env };
    for (const key of CLAUDE_CODE_MODEL_ENV_KEYS) next[key] = undefined;
    return next;
}

const CODEX_TIER_LABELS: Record<CodexModelTier, string> = {
    sol: 'Sol',
    astra: 'Astra',
    terra: 'Terra',
    luna: 'Luna',
};

/**
 * The Codex CLI child's model catalog. The provider package ships a fixed list of slugs, which
 * goes stale each time a tier moves to a new build (it still stops at GPT-6.2 Astra). Build it
 * from the same tier map the Codex session uses instead: each tier's current build, as
 * `CODEX_MODEL_<TIER>` in the profile or the default in `codex/modelTiers.ts`, comes first,
 * the session default (`CODEX_MODEL`, else Sol) leading; the shipped slugs stay selectable after
 * them.
 */
export function codexCliModels(
    shipped: readonly HappyForeignHarnessModel[],
    env: NodeJS.ProcessEnv,
): HappyForeignHarnessModel[] {
    type Effort = HappyForeignHarnessModel['defaultEffort'];
    const defaultEffortFor = (tier: CodexModelTier, id: string): Effort | undefined =>
        shipped.find((model) => model.id === id)?.defaultEffort
        ?? shipped.find((model) => model.id.endsWith(`-${tier}`))?.defaultEffort;
    const effortLevels: HappyForeignHarnessModel['effortLevels'] = shipped[0]?.effortLevels ?? ['low', 'medium', 'high'];
    const tierModels = CODEX_MODEL_TIERS.map((tier): HappyForeignHarnessModel => {
        const slug = modelForTier(tier, env);
        const id = `codex-cli/${slug}`;
        const known = shipped.find((model) => model.id === id);
        if (known) return known;
        return {
            providerId: 'codex-cli',
            id,
            name: `Codex · ${CODEX_TIER_LABELS[tier]} (${slug})`,
            effortLevels,
            defaultEffort: defaultEffortFor(tier, id) ?? 'medium',
            contextWindow: 272_000,
        };
    });
    const defaultId = `codex-cli/${resolveCodexModel(undefined, env)}`;
    const ordered = [
        ...tierModels.filter((model) => model.id === defaultId),
        ...tierModels.filter((model) => model.id !== defaultId),
        ...shipped,
    ];
    const seen = new Set<string>();
    return ordered.filter((model) => {
        if (seen.has(model.id)) return false;
        seen.add(model.id);
        return true;
    });
}

/** A Codex tier name (`astra`) names that tier's current build in this env. */
export function codexCliModelAlias(requested: string, env: NodeJS.ProcessEnv): string | undefined {
    const tier = requested.trim().toLowerCase();
    if (!(CODEX_MODEL_TIERS as readonly string[]).includes(tier)) return undefined;
    return `codex-cli/${modelForTier(tier as CodexModelTier, env)}`;
}

function hasEnvFamily(env: NodeJS.ProcessEnv, prefixes: readonly string[]): boolean {
    return Object.keys(env).some((key) => env[key] !== undefined && prefixes.some((prefix) => key.startsWith(prefix)));
}

function nonEmpty(value: string | undefined): string | undefined {
    const trimmed = value?.trim();
    return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

/**
 * The Grok CLI child reads its own local login or an explicit API key. The auth file lets a
 * machine that ran `grok login` launch the harness without copying the token into a profile.
 */
function hasGrokCredentials(env: NodeJS.ProcessEnv): boolean {
    if (readProfileGrokAuthAccountId(env) || readProfileGrokAuth(env)) return true;
    if (nonEmpty(env.XAI_API_KEY) || nonEmpty(env.GROK_API_KEY)) return true;
    const grokHome = nonEmpty(env.GROK_HOME)
        ?? (nonEmpty(env.HOME) ? join(nonEmpty(env.HOME)!, '.grok') : undefined);
    return grokHome !== undefined && existsSync(join(grokHome, 'auth.json'));
}

const GROK_CLI_MODEL_PREFIX = 'acp/grok';
const GROK_CLI_DEFAULT_MODEL = `acp/grok/${DEFAULT_GROK_MODEL}`;

/** The curated fallback models for `create_agent` until the ACP selector reports its live list. */
export function grokCliModels(env: NodeJS.ProcessEnv): HappyForeignHarnessModel[] {
    const configured = nonEmpty(env.GROK_MODEL) ?? nonEmpty(env.XAI_MODEL);
    const ids = [...new Set([
        ...(configured ? [configured] : []),
        DEFAULT_GROK_MODEL,
        ...GROK_MODEL_IDS,
    ])];
    return ids.map((id): HappyForeignHarnessModel => {
        const isFast = id === 'grok-composer-2.5-fast';
        return {
            providerId: 'grok',
            id: `${GROK_CLI_MODEL_PREFIX}/${id}`,
            name: id,
            effortLevels: isFast ? ['off', 'low', 'medium', 'high'] : ['low', 'medium', 'high'],
            defaultEffort: isFast ? 'off' : 'high',
            contextWindow: isFast ? 200_000 : 500_000,
        };
    });
}

/**
 * The foreign harnesses this session can launch as children, using the App-supplied env.
 *
 * Only harnesses whose provider credentials are present in the session env are offered. The
 * provider is constructed lazily from whatever env is current when the child is created, so a
 * mid-session profile change reaches newly spawned sub-agents.
 */
export type CreateForeignHarnessesOptions = {
    /** Base directory for managed profile homes such as the Antigravity Gemini dir. */
    happyHomeDir?: string;
    /** Session/profile key that namespaces managed homes across sessions and profiles. */
    sessionKey?: string;
    /** Machine credentials for an account-scoped Antigravity login reference. */
    machineKey?: Uint8Array;
    accountSigningPublicKey?: Uint8Array;
    relayUrl?: string | null;
    /** Receives account rate-limit readings reported by the child agent during inference. */
    onAccountUsage?: (usage: ProviderUsage) => void;
};

export function createForeignHarnesses(
    stateRoot: string,
    initialEnv: NodeJS.ProcessEnv,
    askPermission?: ForeignPermissionAsker,
    options?: CreateForeignHarnessesOptions,
): HappyForeignHarness[] {
    const harnesses: HappyForeignHarness[] = [];
    const canClaude = hasEnvFamily(initialEnv, ['ANTHROPIC_', 'CLAUDE_CODE_']);
    const canCodex = hasEnvFamily(initialEnv, ['OPENAI_', 'CODEX_', 'AZURE_OPENAI_']);
    const canAntigravity = hasEnvFamily(initialEnv, ['GEMINI_', 'GOOGLE_GEMINI_', 'AGY_']);
    const canOpencode = hasEnvFamily(initialEnv, ['OPENCODE_'])
        || ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'XAI_API_KEY', 'GROK_API_KEY', 'TOGETHER_API_KEY', 'AZURE_OPENAI_API_KEY']
            .some((key) => typeof initialEnv[key] === 'string' && initialEnv[key]!.trim().length > 0);
    const canGrok = hasGrokCredentials(initialEnv);

    const add = (type: Extract<ForeignAgentType, 'claude-code' | 'codex-cli' | 'antigravity' | 'opencode'>) => {
        const agent = foreignAgent(type, type);
        const stateDirectory = join(stateRoot, type);
        mkdirSync(stateDirectory, { recursive: true, mode: 0o700 });
        const listed: HappyForeignHarnessModel[] = (type === 'antigravity' ? ANTIGRAVITY_MODELS : agent.models).map((model) => ({
            providerId: type,
            id: model.id,
            name: model.name,
            effortLevels: model.effortLevels,
            defaultEffort: model.defaultEffort,
            ...(typeof model.contextWindow === 'number' && model.contextWindow > 0
                ? { contextWindow: model.contextWindow }
                : {}),
        }));
        const models = type === 'codex-cli' ? codexCliModels(listed, initialEnv) : listed;
        harnesses.push({
            id: type,
            type,
            label: agent.label,
            description: `${agent.label} sub-agent (own loop and tools)`,
            models,
            defaultModel: models[0]?.id ?? '',
            ...(type === 'codex-cli'
                ? { resolveModelAlias: (requested: string) => codexCliModelAlias(requested, initialEnv) }
                : {}),
            createProvider: (env) => {
                if (type === 'antigravity') {
                    // Antigravity's Google login is a unified token file oriented around a Gemini
                    // dir. A profile can reference an account document instead of relying on the
                    // host's keyring, so seed a managed dir per session/profile and point
                    // `agy acp` at it. Legacy inline AGY_AUTH_JSON profiles stay synchronous.
                    const command = resolveAntigravityPath();
                    const version = checkAntigravityVersion(command);
                    if (!version.ok) {
                        throw new Error(version.error ?? `Antigravity CLI is unavailable at ${command}.`);
                    }
                    const accountId = readProfileAgyAuthAccountId(env);
                    const buildProvider = (connectEnv: NodeJS.ProcessEnv, args: string[]) => new AcpProvider({
                        connect: agent.connect({
                            command,
                            args,
                            env: connectEnv,
                            ...(options?.onAccountUsage === undefined ? {} : { onAccountUsage: options.onAccountUsage }),
                        }),
                        stateDirectory,
                        environment: (ctx) => ({
                            cwd: agentEnvironment(ctx)?.workingDirectory ?? process.cwd(),
                            permissionMode: agentPermissionMode(ctx),
                            ...(askPermission === undefined
                                ? {}
                                : { askPermission: (question, signal) => askPermission(type, question, signal) }),
                        }),
                        profile: agent.profile,
                    });
                    if (accountId) {
                        return (async () => {
                            const home = options?.happyHomeDir ?? stateRoot;
                            let tokenJson: string | null = null;
                            if (options?.relayUrl && options.machineKey && options.accountSigningPublicKey) {
                                try {
                                    tokenJson = (await ensureFreshAgyAuth({
                                        accountId,
                                        happyHomeDir: home,
                                        relayUrl: options.relayUrl,
                                        machineKey: options.machineKey,
                                        accountSigningPublicKey: options.accountSigningPublicKey,
                                    })).tokenJson;
                                } catch {
                                    // Fall through to the local account cache below.
                                }
                            }
                            if (!tokenJson) tokenJson = readAgyAuthAccountToken(home, accountId);
                            if (!tokenJson) {
                                throw new Error('Antigravity account login is unavailable; sign in again in the profile editor.');
                            }
                            const key = `${options?.sessionKey ?? 'session'}-${type}`;
                            const materialized = materializeAgyAuthForSession({
                                happyHomeDir: home,
                                sessionKey: key,
                                accountId,
                                tokenJson,
                                relayUrl: options?.relayUrl,
                                machineKey: options?.machineKey,
                                accountSigningPublicKey: options?.accountSigningPublicKey,
                            });
                            const connectEnv: NodeJS.ProcessEnv = {
                                ...env,
                                AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
                            };
                            delete connectEnv.GEMINI_API_KEY;
                            delete connectEnv.GOOGLE_GEMINI_BASE_URL;
                            delete connectEnv.AGY_ADC_AUTH;
                            delete connectEnv.AGY_AUTH_JSON;
                            delete connectEnv.AGY_AUTH_SAVED_AT;
                            return buildProvider(connectEnv, ['acp', `--gemini_dir=${materialized.geminiDir}`]);
                        })();
                    }
                    const agyAuth = readProfileAgyAuth(env);
                    let connectEnv: NodeJS.ProcessEnv = env;
                    let args = ['acp'];
                    if (agyAuth) {
                        const home = options?.happyHomeDir ?? stateRoot;
                        const key = `${options?.sessionKey ?? 'session'}-${type}`;
                        const geminiDir = writeProfileAgyAuth(home, key, agyAuth);
                        connectEnv = { ...env, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' };
                        delete connectEnv.GEMINI_API_KEY;
                        delete connectEnv.GOOGLE_GEMINI_BASE_URL;
                        delete connectEnv.AGY_ADC_AUTH;
                        args = [...args, `--gemini_dir=${geminiDir}`];
                    }
                    return buildProvider(connectEnv, args);
                }
                // Codex reads its provider and login from CODEX_HOME, not env vars alone. A
                // profile's login/endpoint therefore needs a managed home per session/profile/harness.
                let connectEnv: NodeJS.ProcessEnv = type === 'claude-code' ? claudeCodeChildEnv(env) : env;
                if (type === 'codex-cli' && options?.happyHomeDir && options?.sessionKey) {
                    const codexConfig = readProfileCodexConfig(env);
                    if (codexConfig) {
                        const home = writeProfileCodexHome(
                            options.happyHomeDir,
                            `${options.sessionKey}-${type}`,
                            codexConfig,
                        );
                        connectEnv = { ...env, CODEX_HOME: home };
                    }
                }
                return new AcpProvider({
                    connect: agent.connect({
                        env: connectEnv,
                        ...(options?.onAccountUsage === undefined ? {} : { onAccountUsage: options.onAccountUsage }),
                    }),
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
                });
            },
        });
    };

    const addGrok = () => {
        const agent = foreignAgent('acp', 'grok');
        const stateDirectory = join(stateRoot, 'grok');
        mkdirSync(stateDirectory, { recursive: true, mode: 0o700 });
        const models = grokCliModels(initialEnv);
        harnesses.push({
            id: 'grok',
            type: 'acp',
            label: 'Grok',
            description: 'Grok Build sub-agent (own loop and tools)',
            modelPrefix: agent.modelPrefix,
            models,
            defaultModel: GROK_CLI_DEFAULT_MODEL,
            createProvider: (env) => {
                const buildProvider = (connectEnv: NodeJS.ProcessEnv) => new AcpProvider({
                    connect: agent.connect({
                        command: resolveGrokPath(connectEnv),
                        args: ['agent', 'stdio'],
                        env: connectEnv,
                        ...(options?.onAccountUsage === undefined ? {} : { onAccountUsage: options.onAccountUsage }),
                    }),
                    stateDirectory,
                    environment: (ctx) => ({
                        cwd: agentEnvironment(ctx)?.workingDirectory ?? process.cwd(),
                        permissionMode: agentPermissionMode(ctx),
                        ...(askPermission === undefined
                            ? {}
                            : { askPermission: (question, signal) => askPermission('grok', question, signal) }),
                    }),
                    profile: agent.profile,
                });
                const relayOptions = {
                    ...(options?.relayUrl !== undefined ? { relayUrl: options.relayUrl } : {}),
                    ...(options?.machineKey !== undefined ? { machineKey: options.machineKey } : {}),
                    ...(options?.accountSigningPublicKey !== undefined
                        ? { accountSigningPublicKey: options.accountSigningPublicKey }
                        : {}),
                };
                const accountId = readProfileGrokAuthAccountId(env);
                if (accountId) {
                    return (async () => {
                        const home = options?.happyHomeDir ?? stateRoot;
                        let record: GrokAuthRecord | undefined;
                        try {
                            record = (await ensureFreshGrokAuth({
                                accountId,
                                happyHomeDir: home,
                                ...relayOptions,
                                ...(nonEmpty(env.HAPPY_PROXY_ROUTE) ? { routeName: nonEmpty(env.HAPPY_PROXY_ROUTE) } : {}),
                            })).record;
                        } catch {
                            record = readGrokAuthRecordFile(grokAuthFilePath(home, accountId)) ?? undefined;
                        }
                        if (!record) {
                            throw new Error('Grok account login is unavailable; sign in again in the profile editor.');
                        }
                        const key = `${options?.sessionKey ?? 'session'}-grok`;
                        const materialized = materializeGrokAuthForSession({
                            accountId,
                            happyHomeDir: home,
                            sessionKey: key,
                            record,
                            ...relayOptions,
                        });
                        const connectEnv: NodeJS.ProcessEnv = {
                            ...env,
                            GROK_HOME: materialized.grokHome,
                        };
                        delete connectEnv.XAI_API_KEY;
                        delete connectEnv.GROK_API_KEY;
                        delete connectEnv.GROK_AUTH_JSON;
                        delete connectEnv.GROK_AUTH_SAVED_AT;
                        delete connectEnv.GROK_AUTH_ACCOUNT_ID;
                        return buildProvider(connectEnv);
                    })();
                }
                const inline = readProfileGrokAuth(env);
                if (inline && options?.happyHomeDir && options.sessionKey) {
                    try {
                        const parsed = JSON.parse(inline.authJson) as Record<string, unknown>;
                        const candidate = parsed[GROK_OAUTH_SCOPE];
                        if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
                            const grokHome = profileGrokHomeDir(options.happyHomeDir, `${options.sessionKey}-grok-inline`);
                            writeGrokAuthRecordFile(join(grokHome, 'auth.json'), candidate as GrokAuthRecord);
                            const connectEnv: NodeJS.ProcessEnv = { ...env, GROK_HOME: grokHome };
                            delete connectEnv.XAI_API_KEY;
                            delete connectEnv.GROK_API_KEY;
                            delete connectEnv.GROK_AUTH_JSON;
                            delete connectEnv.GROK_AUTH_SAVED_AT;
                            return buildProvider(connectEnv);
                        }
                    } catch {
                        // Fall through to env/local login.
                    }
                }
                return buildProvider(env);
            },
        });
    };

    if (canClaude) add('claude-code');
    if (canCodex) add('codex-cli');
    if (canAntigravity) add('antigravity');
    if (canOpencode) add('opencode');
    if (canGrok) addGrok();
    return harnesses;
}
