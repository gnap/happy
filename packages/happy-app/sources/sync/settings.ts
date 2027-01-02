import * as z from 'zod';
import { encodeBase64 } from '@/encryption/base64';

//
// Configuration Profile Schema (for environment variable profiles)
//

// Environment variable schemas for different AI providers
// Note: baseUrl fields accept either valid URLs or ${VAR} or ${VAR:-default} template strings
const AnthropicConfigSchema = z.object({
    baseUrl: z.string().refine(
        (val) => {
            if (!val) return true; // Optional
            // Allow ${VAR} and ${VAR:-default} template strings
            if (/^\$\{[A-Z_][A-Z0-9_]*(:-[^}]*)?\}$/.test(val)) return true;
            // Otherwise validate as URL
            try {
                new URL(val);
                return true;
            } catch {
                return false;
            }
        },
        { message: 'Must be a valid URL or ${VAR} or ${VAR:-default} template string' }
    ).optional(),
    authToken: z.string().optional(),
    model: z.string().optional(),
});

const OpenAIConfigSchema = z.object({
    apiKey: z.string().optional(),
    baseUrl: z.string().refine(
        (val) => {
            if (!val) return true;
            // Allow ${VAR} and ${VAR:-default} template strings
            if (/^\$\{[A-Z_][A-Z0-9_]*(:-[^}]*)?\}$/.test(val)) return true;
            try {
                new URL(val);
                return true;
            } catch {
                return false;
            }
        },
        { message: 'Must be a valid URL or ${VAR} or ${VAR:-default} template string' }
    ).optional(),
    model: z.string().optional(),
});

const AzureOpenAIConfigSchema = z.object({
    apiKey: z.string().optional(),
    endpoint: z.string().refine(
        (val) => {
            if (!val) return true;
            // Allow ${VAR} and ${VAR:-default} template strings
            if (/^\$\{[A-Z_][A-Z0-9_]*(:-[^}]*)?\}$/.test(val)) return true;
            try {
                new URL(val);
                return true;
            } catch {
                return false;
            }
        },
        { message: 'Must be a valid URL or ${VAR} or ${VAR:-default} template string' }
    ).optional(),
    apiVersion: z.string().optional(),
    deploymentName: z.string().optional(),
});

const TogetherAIConfigSchema = z.object({
    apiKey: z.string().optional(),
    model: z.string().optional(),
});

/** The `auth.json` a ChatGPT sign-in produced, kept so sessions can use the login headlessly. */
const CodexAuthSchema = z.object({
    /** Legacy inline login snapshot; profiles are migrated to an account reference on load. */
    authJson: z.string().min(1).optional(),
    /** Reference to the account-scoped Codex login document. */
    accountId: z.string().min(1).optional(),
    savedAt: z.number(),
    email: z.string().optional(),
    planType: z.string().optional(),
});

/**
 * Older App builds require `codexConfig.auth.authJson` to parse settings; a missing field makes
 * those builds fall back to defaults and overwrite the account. A migrated reference therefore
 * carries this non-secret placeholder in `authJson`, keeping older builds' profile list intact.
 * New readers use `accountId`; the CLI also recognises the placeholder if an older App sends it
 * through `CODEX_AUTH_JSON`.
 */
export const CODEX_AUTH_REFERENCE_PLACEHOLDER_KEY = 'happyCodexAuthReference';

export function codexAuthReferencePlaceholder(accountId: string): string {
    return JSON.stringify({ [CODEX_AUTH_REFERENCE_PLACEHOLDER_KEY]: { accountId } });
}

/** Read the account id back from a reference placeholder, or undefined for any other JSON. */
export function codexAuthReferenceAccountIdFromPlaceholder(authJson: string | undefined | null): string | undefined {
    if (!authJson) return undefined;
    try {
        const parsed = JSON.parse(authJson) as Record<string, unknown>;
        const reference = parsed?.[CODEX_AUTH_REFERENCE_PLACEHOLDER_KEY];
        const accountId = reference && typeof reference === 'object'
            ? (reference as Record<string, unknown>).accountId
            : undefined;
        return typeof accountId === 'string' && accountId ? accountId : undefined;
    } catch {
        return undefined;
    }
}

/** Whether an inline `authJson` is a reference placeholder rather than a real login snapshot. */
export function isCodexAuthReferencePlaceholder(authJson: string | undefined | null): boolean {
    return codexAuthReferenceAccountIdFromPlaceholder(authJson) !== undefined;
}

/** Whether a profile's Codex auth is the account reference, not a legacy inline login. */
export function isCodexAuthReference(auth: { accountId?: string; authJson?: string } | undefined): auth is { accountId: string; authJson?: string } {
    return !!auth?.accountId && (!auth.authJson || isCodexAuthReferencePlaceholder(auth.authJson));
}

/**
 * A Codex credential, written the way a person thinks about it: either an endpoint (URL, key,
 * optional model) or a ChatGPT login.
 *
 * Codex itself reads these from `CODEX_HOME`, not from environment variables. The profile states
 * them as data, and Happy materialises a small managed home for the session; the environment
 * variables below are the wire between the two, not something the user is meant to set by hand.
 */
const CodexConfigSchema = z.object({
    baseUrl: z.string().optional(),
    apiKey: z.string().optional(),
    model: z.string().optional(),
    auth: CodexAuthSchema.optional(),
});

/** The Antigravity unified OAuth token file a Google sign-in produced. */
const AgyAuthSchema = z.object({
    /** Legacy inline token file; profiles migrate to an account reference on save/vault publish. */
    tokenJson: z.string().min(1),
    /** Reference to the account-scoped Antigravity login document. */
    accountId: z.string().min(1).optional(),
    savedAt: z.number(),
    email: z.string().optional(),
    tier: z.string().optional(),
});

export const AGY_AUTH_REFERENCE_PLACEHOLDER_KEY = 'happyAgyAuthReference';

export function agyAuthReferencePlaceholder(accountId: string): string {
    return JSON.stringify({ [AGY_AUTH_REFERENCE_PLACEHOLDER_KEY]: { accountId } });
}

export function agyAuthReferenceAccountIdFromPlaceholder(tokenJson: string | undefined | null): string | undefined {
    if (!tokenJson) return undefined;
    try {
        const parsed = JSON.parse(tokenJson) as Record<string, unknown>;
        const reference = parsed?.[AGY_AUTH_REFERENCE_PLACEHOLDER_KEY];
        const accountId = reference && typeof reference === 'object'
            ? (reference as Record<string, unknown>).accountId
            : undefined;
        return typeof accountId === 'string' && accountId ? accountId : undefined;
    } catch {
        return undefined;
    }
}

export function isAgyAuthReferencePlaceholder(tokenJson: string | undefined | null): boolean {
    return agyAuthReferenceAccountIdFromPlaceholder(tokenJson) !== undefined;
}

/** Whether a profile's Antigravity auth is the account reference, not a legacy inline token. */
export function isAgyAuthReference(auth: { accountId?: string; tokenJson?: string } | undefined): auth is { accountId: string; tokenJson?: string } {
    return !!auth?.accountId && (!auth.tokenJson || isAgyAuthReferencePlaceholder(auth.tokenJson));
}

/**
 * Antigravity's credential. Antigravity is an ACP harness, not an env-configured one: the
 * profile states either an API key/endpoint or a Google login, and Happy materialises a managed
 * Gemini directory for the session whose token file is seeded from this login.
 */
const AgyConfigSchema = z.object({
    baseUrl: z.string().optional(),
    apiKey: z.string().optional(),
    auth: AgyAuthSchema.optional(),
});

/** A Grok OAuth sign-in from the official CLI's device-code flow. */
const GrokAuthSchema = z.object({
    /** Legacy inline auth.json snapshot (only mixed-build compatibility; new profiles use accountId). */
    authJson: z.string().min(1).optional(),
    /** Reference to the account-scoped Grok login document. */
    accountId: z.string().min(1).optional(),
    savedAt: z.number(),
    userId: z.string().optional(),
    email: z.string().optional(),
});

export const GROK_AUTH_REFERENCE_PLACEHOLDER_KEY = 'happyGrokAuthReference';

export function grokAuthReferencePlaceholder(accountId: string): string {
    return JSON.stringify({ [GROK_AUTH_REFERENCE_PLACEHOLDER_KEY]: { accountId } });
}

export function grokAuthReferenceAccountIdFromPlaceholder(authJson: string | undefined | null): string | undefined {
    if (!authJson) return undefined;
    try {
        const parsed = JSON.parse(authJson) as Record<string, unknown>;
        const reference = parsed?.[GROK_AUTH_REFERENCE_PLACEHOLDER_KEY];
        const accountId = reference && typeof reference === 'object'
            ? (reference as Record<string, unknown>).accountId
            : undefined;
        return typeof accountId === 'string' && accountId ? accountId : undefined;
    } catch {
        return undefined;
    }
}

export function isGrokAuthReferencePlaceholder(authJson: string | undefined | null): boolean {
    return grokAuthReferenceAccountIdFromPlaceholder(authJson) !== undefined;
}

export function isGrokAuthReference(auth: { accountId?: string; authJson?: string } | undefined): auth is { accountId: string; authJson?: string } {
    return !!auth?.accountId && (!auth.authJson || isGrokAuthReferencePlaceholder(auth.authJson));
}

/**
 * Grok's credential: either an xAI API key/endpoint, or a device-code OAuth account login managed
 * by the official Grok CLI. The login is materialised into a per-session GROK_HOME by the CLI/daemon.
 */
const GrokConfigSchema = z.object({
    baseUrl: z.string().optional(),
    apiKey: z.string().optional(),
    model: z.string().optional(),
    auth: GrokAuthSchema.optional(),
});

// Tmux configuration schema
const TmuxConfigSchema = z.object({
    sessionName: z.string().optional(),
    tmpDir: z.string().optional(),
    updateEnvironment: z.boolean().optional(),
});

// Environment variables schema with validation
const EnvironmentVariableSchema = z.object({
    name: z.string().regex(/^[A-Z_][A-Z0-9_]*$/, 'Invalid environment variable name'),
    value: z.string(),
});

// Profile compatibility schema
const ProfileCompatibilitySchema = z.object({
    claude: z.boolean().default(true),
    codex: z.boolean().default(true),
    cursor: z.boolean().default(true),
    gemini: z.boolean().default(true),
    /** Antigravity; absent on profiles written before the harness existed. */
    agy: z.boolean().optional(),
    /** Grok Build CLI harness; absent on profiles written before the harness existed. */
    grok: z.boolean().optional(),
});

export const AIBackendProfileSchema = z.object({
    // Accept both UUIDs (user profiles) and simple strings (built-in profiles like 'anthropic')
    // The isBuiltIn field distinguishes profile types
    id: z.string().min(1),
    name: z.string().min(1).max(100),
    description: z.string().max(500).optional(),

    // Agent-specific configurations
    anthropicConfig: AnthropicConfigSchema.optional(),
    openaiConfig: OpenAIConfigSchema.optional(),
    azureOpenAIConfig: AzureOpenAIConfigSchema.optional(),
    togetherAIConfig: TogetherAIConfigSchema.optional(),
    codexConfig: CodexConfigSchema.optional(),
    agyConfig: AgyConfigSchema.optional(),
    grokConfig: GrokConfigSchema.optional(),

    // Tmux configuration
    tmuxConfig: TmuxConfigSchema.optional(),

    // Startup bash script (executed before spawning session)
    startupBashScript: z.string().optional(),

    // Environment variables (validated)
    environmentVariables: z.array(EnvironmentVariableSchema).default([]),

    // Default session type for this profile
    defaultSessionType: z.enum(['simple', 'worktree']).optional(),

    // Send this profile's traffic through the relay. When the environment names a SOCKS5 hop the
    // relay connects to it; otherwise the relay dials the API and anything else itself. Undefined
    // means off: the machine's own proxy settings decide the route.
    proxyViaRelay: z.boolean().optional(),

    // Leave through a named relay route instead. The route — its hop and that hop's credentials —
    // is defined on the relay; the machine exposes the name on a fixed local port. This profile
    // only carries the name. When set it takes precedence over proxyViaRelay and any SOCKS5 hop
    // in the environment: naming a route is saying "use that path".
    proxyRoute: z.string().optional(),

    // Default permission mode for this profile
    defaultPermissionMode: z.enum(['default', 'acceptEdits', 'bypassPermissions', 'plan', 'read-only', 'safe-yolo', 'yolo']).optional(),

    // Default model mode for this profile
    defaultModelMode: z.string().optional(),

    // Compatibility metadata
    compatibility: ProfileCompatibilitySchema.default({ claude: true, codex: true, cursor: true, gemini: true }),

    // Built-in profile indicator
    isBuiltIn: z.boolean().default(false),

    // Metadata
    createdAt: z.number().default(() => Date.now()),
    updatedAt: z.number().default(() => Date.now()),
    version: z.string().default('1.0.0'),
});

export type AIBackendProfile = z.infer<typeof AIBackendProfileSchema>;

// Helper functions for profile validation and compatibility
type ProfileAgentKey = 'claude' | 'codex' | 'cursor' | 'gemini' | 'agy' | 'grok';
const PROFILE_AGENT_KEYS: readonly ProfileAgentKey[] = ['claude', 'codex', 'cursor', 'gemini', 'agy', 'grok'];

/**
 * Which agent a legacy profile was actually written for.
 *
 * Before profiles named a single agent they all defaulted to "supports everything", which made
 * the picker offer a Claude endpoint to a Codex session and vice versa. The environment a profile
 * carries is the honest signal: Anthropic/Claude Code variables are Claude, OpenAI/Codex/Azure
 * variables are Codex.
 */
function inferAgentFromProfile(profile: AIBackendProfile): ProfileAgentKey | undefined {
    let anthropic = 0;
    let codex = 0;
    let agy = 0;
    let grok = 0;
    if (profile.anthropicConfig) {
        anthropic += 3;
    }
    if (profile.openaiConfig || profile.azureOpenAIConfig) {
        codex += 3;
    }
    if (profile.codexConfig) {
        codex += 3;
    }
    if (profile.agyConfig) {
        agy += 3;
    }
    if (profile.grokConfig) {
        grok += 3;
    }
    for (const env of profile.environmentVariables ?? []) {
        if (env.name.startsWith('ANTHROPIC_') || env.name.startsWith('CLAUDE_CODE_')) {
            anthropic += 1;
        } else if (env.name.startsWith('CODEX_') || env.name.startsWith('OPENAI_') || env.name.startsWith('AZURE_OPENAI_')) {
            codex += 1;
        } else if (env.name.startsWith('XAI_') || env.name.startsWith('GROK_')) {
            grok += 1;
        }
    }
    if (anthropic === 0 && codex === 0 && agy === 0 && grok === 0) {
        return undefined;
    }
    if (grok > anthropic && grok > codex && grok > agy) {
        return 'grok';
    }
    if (agy > anthropic && agy > codex) {
        return 'agy';
    }
    return codex > anthropic ? 'codex' : 'claude';
}

/**
 * The one agent a profile is for.
 *
 * An explicit single-agent map wins. A legacy map that enables several is read by what the
 * profile actually carries (see `inferAgentFromProfile`). Built-ins keep their declared map —
 * several of them deliberately cover a CLI pair — and a profile with no signal at all falls back
 * to that map.
 */
export function effectiveProfileAgent(profile: AIBackendProfile): ProfileAgentKey | undefined {
    const enabled = PROFILE_AGENT_KEYS.filter((agent) => profile.compatibility[agent]);
    if (enabled.length === 1) {
        return enabled[0];
    }
    if (profile.isBuiltIn) {
        return undefined;
    }
    return inferAgentFromProfile(profile);
}

export function validateProfileForAgent(profile: AIBackendProfile, agent: 'claude' | 'codex' | 'cursor' | 'gemini' | 'agy' | 'grok' | 'happy-agent'): boolean {
    // The Happy Agent harness reads the whole profile env itself and may launch other harnesses
    // from it, so every profile the user wrote is valid input.
    if (agent === 'happy-agent') return true;
    const effective = effectiveProfileAgent(profile);
    if (agent === 'agy') {
        // A profile can be explicitly Antigravity (`agy`) or a Gemini-family profile written
        // before the field existed (`gemini`); both use the same key and base URL.
        if (effective !== undefined) {
            return effective === 'agy' || effective === 'gemini';
        }
        return profile.compatibility.agy === true || profile.compatibility.gemini;
    }
    return effective !== undefined ? effective === agent : profile.compatibility[agent] === true;
}

/**
 * Converts a profile into environment variables for session spawning.
 *
 * HOW ENVIRONMENT VARIABLES WORK:
 *
 * 1. USER LAUNCHES DAEMON with credentials in environment:
 *    Example: Z_AI_AUTH_TOKEN=sk-real-key Z_AI_BASE_URL=https://api.z.ai happy daemon start
 *
 * 2. PROFILE DEFINES MAPPINGS using ${VAR} syntax to map daemon env vars to what CLI expects:
 *    Z.AI example: { name: 'ANTHROPIC_AUTH_TOKEN', value: '${Z_AI_AUTH_TOKEN}' }
 *    DeepSeek example: { name: 'ANTHROPIC_BASE_URL', value: '${DEEPSEEK_BASE_URL}' }
 *    This maps provider-specific vars (Z_AI_AUTH_TOKEN, DEEPSEEK_BASE_URL) to CLI vars (ANTHROPIC_AUTH_TOKEN, ANTHROPIC_BASE_URL)
 *
 * 3. GUI SENDS to daemon: Profile env vars with ${VAR} placeholders unchanged
 *    Sent: ANTHROPIC_AUTH_TOKEN=${Z_AI_AUTH_TOKEN} (literal string with placeholder)
 *
 * 4. DAEMON EXPANDS ${VAR} from its process.env when spawning session:
 *    - Tmux mode: Shell expands via `export ANTHROPIC_AUTH_TOKEN="${Z_AI_AUTH_TOKEN}";` before launching
 *    - Non-tmux mode: Node.js spawn with env: { ...process.env, ...profileEnvVars } (shell expansion in child)
 *
 * 5. SESSION RECEIVES actual expanded values:
 *    ANTHROPIC_AUTH_TOKEN=sk-real-key (expanded from daemon's Z_AI_AUTH_TOKEN, not literal ${Z_AI_AUTH_TOKEN})
 *
 * 6. CLAUDE CLI reads ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN, ANTHROPIC_MODEL and connects to Z.AI/DeepSeek/etc
 *
 * This design lets users:
 * - Set credentials ONCE when launching daemon (Z_AI_AUTH_TOKEN, DEEPSEEK_AUTH_TOKEN, ANTHROPIC_AUTH_TOKEN)
 * - Create multiple sessions, each with a different backend profile selected
 * - Session 1 can use Z.AI backend, Session 2 can use DeepSeek backend (simultaneously)
 * - Each session uses its selected backend for its entire lifetime (no mid-session switching)
 * - Keep secrets in shell environment, not in GUI/profile storage
 *
 * PRIORITY ORDER when spawning (daemon/run.ts):
 * Final env = { ...daemon.process.env, ...expandedProfileVars, ...authVars }
 * authVars override profile, profile overrides daemon.process.env
 */
export function getProfileEnvironmentVariables(profile: AIBackendProfile): Record<string, string> {
    const envVars: Record<string, string> = {};

    // Add validated environment variables
    profile.environmentVariables.forEach(envVar => {
        envVars[envVar.name] = envVar.value;
    });

    // A named route travels as an environment variable because that is the channel every agent
    // process already honours. The port it stands for is the machine's, so nothing else about it
    // belongs in a profile.
    const route = profile.proxyRoute?.trim();
    if (route) envVars.HAPPY_PROXY_ROUTE = route;


    // Add Anthropic config
    if (profile.anthropicConfig) {
        if (profile.anthropicConfig.baseUrl) envVars.ANTHROPIC_BASE_URL = profile.anthropicConfig.baseUrl;
        if (profile.anthropicConfig.authToken) envVars.ANTHROPIC_AUTH_TOKEN = profile.anthropicConfig.authToken;
        if (profile.anthropicConfig.model) envVars.ANTHROPIC_MODEL = profile.anthropicConfig.model;
    }

    // Add OpenAI config
    if (profile.openaiConfig) {
        if (profile.openaiConfig.apiKey) envVars.OPENAI_API_KEY = profile.openaiConfig.apiKey;
        if (profile.openaiConfig.baseUrl) envVars.OPENAI_BASE_URL = profile.openaiConfig.baseUrl;
        if (profile.openaiConfig.model) envVars.OPENAI_MODEL = profile.openaiConfig.model;
    }

    // Codex endpoint. Generic names on the wire: the CLI reads them to write the session's
    // managed `$CODEX_HOME/config.toml`, and the key is what that config's provider points at.
    if (profile.codexConfig) {
        // A login is the whole credential. A shared login travels as its account id only; the
        // token itself stays in the account document / local machine store and never enters
        // profile settings, the vault, or message metadata. Legacy inline snapshots are kept for
        // pre-migration profiles until the migration publishes their document.
        if (isCodexAuthReference(profile.codexConfig.auth)) {
            envVars.CODEX_AUTH_ACCOUNT_ID = profile.codexConfig.auth.accountId;
        } else if (profile.codexConfig.auth?.authJson) {
            const raw = profile.codexConfig.auth.authJson;
            const bytes = new Uint8Array(raw.length);
            for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i) & 0xff;
            envVars.CODEX_AUTH_JSON = encodeBase64(bytes);
            envVars.CODEX_AUTH_SAVED_AT = String(profile.codexConfig.auth.savedAt);
        } else {
            if (profile.codexConfig.baseUrl) envVars.CODEX_BASE_URL = profile.codexConfig.baseUrl;
            if (profile.codexConfig.apiKey) envVars.CODEX_API_KEY = profile.codexConfig.apiKey;
        }
        if (profile.codexConfig.model) envVars.CODEX_MODEL = profile.codexConfig.model;
    }

    // Antigravity credential. A Google login travels as an account reference; the token itself
    // stays in the account-scoped login document. Legacy inline token snapshots remain readable
    // during rollout. An API key/endpoint is passed through the variables the CLI already reads.
    if (profile.agyConfig) {
        if (isAgyAuthReference(profile.agyConfig.auth)) {
            envVars.AGY_AUTH_ACCOUNT_ID = profile.agyConfig.auth.accountId;
            delete envVars.AGY_AUTH_JSON;
            delete envVars.AGY_AUTH_SAVED_AT;
            delete envVars.GEMINI_API_KEY;
            delete envVars.GOOGLE_GEMINI_BASE_URL;
        } else if (profile.agyConfig.auth?.tokenJson) {
            const raw = profile.agyConfig.auth.tokenJson;
            const bytes = new Uint8Array(raw.length);
            for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i) & 0xff;
            envVars.AGY_AUTH_JSON = encodeBase64(bytes);
            envVars.AGY_AUTH_SAVED_AT = String(profile.agyConfig.auth.savedAt);
            delete envVars.AGY_AUTH_ACCOUNT_ID;
            delete envVars.GEMINI_API_KEY;
            delete envVars.GOOGLE_GEMINI_BASE_URL;
        } else {
            if (profile.agyConfig.baseUrl) envVars.GOOGLE_GEMINI_BASE_URL = profile.agyConfig.baseUrl;
            if (profile.agyConfig.apiKey) envVars.GEMINI_API_KEY = profile.agyConfig.apiKey;
        }
    }

    // Grok credential. An OAuth login travels as its account reference only; the token lives in
    // the account-scoped Grok login document and is materialised into GROK_HOME per session.
    // Legacy inline snapshots remain readable during rollout. An API key/endpoint uses the
    // variables the CLI and Happy Harness already read.
    if (profile.grokConfig) {
        if (isGrokAuthReference(profile.grokConfig.auth)) {
            envVars.GROK_AUTH_ACCOUNT_ID = profile.grokConfig.auth.accountId;
            delete envVars.GROK_AUTH_JSON;
            delete envVars.GROK_AUTH_SAVED_AT;
            delete envVars.XAI_API_KEY;
            delete envVars.GROK_API_KEY;
            delete envVars.GROK_BASE_URL;
            delete envVars.XAI_BASE_URL;
        } else if (profile.grokConfig.auth?.authJson) {
            const raw = profile.grokConfig.auth.authJson;
            const bytes = new Uint8Array(raw.length);
            for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i) & 0xff;
            envVars.GROK_AUTH_JSON = encodeBase64(bytes);
            envVars.GROK_AUTH_SAVED_AT = String(profile.grokConfig.auth.savedAt);
            delete envVars.GROK_AUTH_ACCOUNT_ID;
            delete envVars.XAI_API_KEY;
            delete envVars.GROK_API_KEY;
            delete envVars.GROK_BASE_URL;
            delete envVars.XAI_BASE_URL;
        } else {
            if (profile.grokConfig.apiKey) envVars.XAI_API_KEY = profile.grokConfig.apiKey;
            if (profile.grokConfig.baseUrl) envVars.GROK_BASE_URL = profile.grokConfig.baseUrl;
        }
        if (profile.grokConfig.model) envVars.GROK_MODEL = profile.grokConfig.model;
    }

    // Add Azure OpenAI config
    if (profile.azureOpenAIConfig) {
        if (profile.azureOpenAIConfig.apiKey) envVars.AZURE_OPENAI_API_KEY = profile.azureOpenAIConfig.apiKey;
        if (profile.azureOpenAIConfig.endpoint) envVars.AZURE_OPENAI_ENDPOINT = profile.azureOpenAIConfig.endpoint;
        if (profile.azureOpenAIConfig.apiVersion) envVars.AZURE_OPENAI_API_VERSION = profile.azureOpenAIConfig.apiVersion;
        if (profile.azureOpenAIConfig.deploymentName) envVars.AZURE_OPENAI_DEPLOYMENT_NAME = profile.azureOpenAIConfig.deploymentName;
    }

    // Add Together AI config
    if (profile.togetherAIConfig) {
        if (profile.togetherAIConfig.apiKey) envVars.TOGETHER_API_KEY = profile.togetherAIConfig.apiKey;
        if (profile.togetherAIConfig.model) envVars.TOGETHER_MODEL = profile.togetherAIConfig.model;
    }

    // Add Tmux config
    if (profile.tmuxConfig) {
        // Empty string means "use current/most recent session", so include it
        if (profile.tmuxConfig.sessionName !== undefined) envVars.TMUX_SESSION_NAME = profile.tmuxConfig.sessionName;
        // Empty string may be valid for tmpDir to use tmux defaults
        if (profile.tmuxConfig.tmpDir !== undefined) envVars.TMUX_TMPDIR = profile.tmuxConfig.tmpDir;
        if (profile.tmuxConfig.updateEnvironment !== undefined) {
            envVars.TMUX_UPDATE_ENVIRONMENT = profile.tmuxConfig.updateEnvironment.toString();
        }
    }

    return envVars;
}

// Profile versioning system
export const CURRENT_PROFILE_VERSION = '1.0.0';

// Profile version validation
export function validateProfileVersion(profile: AIBackendProfile): boolean {
    // Simple semver validation for now
    const semverRegex = /^\d+\.\d+\.\d+$/;
    return semverRegex.test(profile.version);
}

// Profile compatibility check for version upgrades
export function isProfileVersionCompatible(profileVersion: string, requiredVersion: string = CURRENT_PROFILE_VERSION): boolean {
    // For now, all 1.x.x versions are compatible
    const [major] = profileVersion.split('.');
    const [requiredMajor] = requiredVersion.split('.');
    return major === requiredMajor;
}

//
// Settings Schema
//

// Current schema version for backward compatibility
export const SUPPORTED_SCHEMA_VERSION = 2;

export const SettingsSchema = z.object({
    // Schema version for compatibility detection
    schemaVersion: z.number().default(SUPPORTED_SCHEMA_VERSION).describe('Settings schema version for compatibility checks'),

    viewInline: z.boolean().describe('Whether to view inline tool calls'),
    inferenceOpenAIKey: z.string().nullish().describe('OpenAI API key for inference'),
    expandTodos: z.boolean().describe('Whether to expand todo lists'),
    showLineNumbers: z.boolean().describe('Whether to show line numbers in diffs'),
    showLineNumbersInToolViews: z.boolean().describe('Whether to show line numbers in tool view diffs'),
    wrapLinesInDiffs: z.boolean().describe('Whether to wrap long lines in diff views'),
    analyticsOptOut: z.boolean().describe('Whether to opt out of anonymous analytics'),
    experiments: z.boolean().describe('Whether to enable experimental features'),
    useEnhancedSessionWizard: z.boolean().describe('A/B test flag: Use enhanced profile-based session wizard UI'),
    alwaysShowContextSize: z.boolean().describe('Always show context size in agent input'),
    agentInputEnterToSend: z.boolean().describe('Whether pressing Enter submits/sends in the agent input (web)'),
    avatarStyle: z.string().describe('Avatar display style'),
    showFlavorIcons: z.boolean().describe('Whether to show AI provider icons in avatars'),
    compactSessionView: z.boolean().describe('Whether to use compact view for active sessions'),
    sessionListGrouping: z.enum(['flat', 'project']).describe('How the home list groups sessions'),
    hideInactiveSessions: z.boolean().describe('Hide inactive sessions in the main list'),
    reviewPromptAnswered: z.boolean().describe('Whether the review prompt has been answered'),
    reviewPromptLikedApp: z.boolean().nullish().describe('Whether user liked the app when asked'),
    voiceAssistantLanguage: z.string().nullable().describe('Preferred language for voice assistant (null for auto-detect)'),
    preferredLanguage: z.string().nullable().describe('Preferred UI language (null for auto-detect from device locale)'),
    recentMachinePaths: z.array(z.object({
        machineId: z.string(),
        path: z.string()
    })).describe('Last 10 machine-path combinations, ordered by most recent first'),
    lastUsedAgent: z.string().nullable().describe('Last selected agent type for new sessions'),
    lastUsedPermissionMode: z.string().nullable().describe('Last selected permission mode for new sessions'),
    lastUsedModelMode: z.string().nullable().describe('Last selected model mode for new sessions (server value; used as cold-start fallback when no local override is set)'),
    // Profile management settings
    profiles: z.array(AIBackendProfileSchema).describe('User-defined profiles for AI backend and environment variables'),
    lastUsedProfile: z.string().nullable().describe('Last selected profile for new sessions'),
    lastUsedSmartProfile: z.string().nullable().default(null).describe('Last selected Smart Profile for new sessions'),
    // Favorite directories for quick path selection
    favoriteDirectories: z.array(z.string()).describe('User-defined favorite directories for quick access in path selection'),
    // Favorite machines for quick machine selection
    favoriteMachines: z.array(z.string()).describe('User-defined favorite machines (machine IDs) for quick access in machine selection'),
    // Account-level memory sync remote (SSH URL); synced via the account vault to paired daemons.
    memoryGitRemote: z.string().nullable().describe('Git remote URL used to sync project memory across machines'),
    // Dismissed CLI warning banners (supports both per-machine and global dismissal)
    dismissedCLIWarnings: z.object({
        perMachine: z.record(z.string(), z.object({
            claude: z.boolean().optional(),
            codex: z.boolean().optional(),
            cursor: z.boolean().optional(),
            gemini: z.boolean().optional(),
        })).default({}),
        global: z.object({
            claude: z.boolean().optional(),
            codex: z.boolean().optional(),
            cursor: z.boolean().optional(),
            gemini: z.boolean().optional(),
        }).default({}),
    }).default({ perMachine: {}, global: {} }).describe('Tracks which CLI installation warnings user has dismissed (per-machine or globally)'),
});

//
// NOTE: Settings must be a flat object with no to minimal nesting, one field == one setting,
// you can name them with a prefix if you want to group them, but don't nest them.
// You can nest if value is a single value (like image with url and width and height)
// Settings are always merged with defaults and field by field.
// 
// This structure must be forward and backward compatible. Meaning that some versions of the app
// could be missing some fields or have a new fields. Everything must be preserved and client must 
// only touch the fields it knows about.
//

const SettingsSchemaPartial = SettingsSchema.partial();

export type Settings = z.infer<typeof SettingsSchema>;

//
// Defaults
//

export const settingsDefaults: Settings = {
    schemaVersion: SUPPORTED_SCHEMA_VERSION,
    viewInline: false,
    inferenceOpenAIKey: null,
    expandTodos: true,
    showLineNumbers: true,
    showLineNumbersInToolViews: false,
    wrapLinesInDiffs: false,
    analyticsOptOut: false,
    experiments: false,
    useEnhancedSessionWizard: false,
    alwaysShowContextSize: false,
    agentInputEnterToSend: true,
    avatarStyle: 'brutalist',
    showFlavorIcons: false,
    compactSessionView: false,
    sessionListGrouping: 'project',
    hideInactiveSessions: false,
    reviewPromptAnswered: false,
    reviewPromptLikedApp: null,
    voiceAssistantLanguage: null,
    preferredLanguage: null,
    recentMachinePaths: [],
    lastUsedAgent: null,
    lastUsedPermissionMode: null,
    lastUsedModelMode: null,
    // Profile management defaults
    profiles: [],
    lastUsedProfile: null,
    lastUsedSmartProfile: null,
    // Default favorite directories (real common directories on Unix-like systems)
    favoriteDirectories: ['~/src', '~/Desktop', '~/Documents'],
    // Favorite machines (empty by default)
    favoriteMachines: [],
    // Account-level memory sync remote (empty = use local git config / walk CLI setup)
    memoryGitRemote: null,
    // Dismissed CLI warnings (empty by default)
    dismissedCLIWarnings: { perMachine: {}, global: {} },
};
Object.freeze(settingsDefaults);

//
// Resolving
//

export function settingsParse(settings: unknown): Settings {
    // Handle null/undefined/invalid inputs
    if (!settings || typeof settings !== 'object') {
        return { ...settingsDefaults };
    }

    const parsed = SettingsSchemaPartial.safeParse(settings);
    if (!parsed.success) {
        // For invalid settings, preserve unknown fields but use defaults for known fields
        const unknownFields = { ...(settings as any) };
        // Remove all known schema fields from unknownFields
        const knownFields = Object.keys(SettingsSchema.shape);
        knownFields.forEach(key => delete unknownFields[key]);
        return { ...settingsDefaults, ...unknownFields };
    }

    // Migration: Convert old 'zh' language code to 'zh-Hans'
    if (parsed.data.preferredLanguage === 'zh') {
        console.log('[Settings Migration] Converting language code from "zh" to "zh-Hans"');
        parsed.data.preferredLanguage = 'zh-Hans';
    }

    // Merge defaults, parsed settings, and preserve unknown fields
    const unknownFields = { ...(settings as any) };
    // Remove known fields from unknownFields to preserve only the unknown ones
    Object.keys(parsed.data).forEach(key => delete unknownFields[key]);

    return { ...settingsDefaults, ...parsed.data, ...unknownFields };
}

//
// Applying changes
// NOTE: May be something more sophisticated here around defaults and merging, but for now this is fine.
//

export function applySettings(settings: Settings, delta: Partial<Settings>): Settings {
    // Original behavior: start with settings, apply delta, fill in missing with defaults
    const result = { ...settings, ...delta };

    // Fill in any missing fields with defaults
    Object.keys(settingsDefaults).forEach(key => {
        if (!(key in result)) {
            (result as any)[key] = (settingsDefaults as any)[key];
        }
    });

    return result;
}
