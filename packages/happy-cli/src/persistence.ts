/**
 * Minimal persistence functions for happy CLI
 * 
 * Handles settings and private key storage in ~/.happy/ or local .happy/
 */

import { FileHandle } from 'node:fs/promises'
import type { CapabilityActivation } from './daemon/machineCapabilities';
import { readFile, writeFile, mkdir, open, unlink, rename, stat } from 'node:fs/promises'
import { existsSync, writeFileSync, readFileSync, unlinkSync, mkdirSync, renameSync, chmodSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { constants } from 'node:fs'
import { configuration } from '@/configuration'
import * as z from 'zod';
import { encodeBase64 } from '@/api/encryption';
import { logger } from '@/ui/logger';

// AI backend profile schema - MUST match happy app exactly
// Using same Zod schema as GUI for runtime validation consistency

// Environment variable schemas for different AI providers (matching GUI exactly)
const AnthropicConfigSchema = z.object({
    baseUrl: z.string().url().optional(),
    authToken: z.string().optional(),
    model: z.string().optional(),
});

const OpenAIConfigSchema = z.object({
    apiKey: z.string().optional(),
    baseUrl: z.string().url().optional(),
    model: z.string().optional(),
});

const AzureOpenAIConfigSchema = z.object({
    apiKey: z.string().optional(),
    endpoint: z.string().url().optional(),
    apiVersion: z.string().optional(),
    deploymentName: z.string().optional(),
});

const TogetherAIConfigSchema = z.object({
    apiKey: z.string().optional(),
    model: z.string().optional(),
});

/** The `auth.json` a ChatGPT sign-in produced, kept so sessions can log in without the browser. */
const CodexAuthSchema = z.object({
    authJson: z.string().min(1).optional(),
    accountId: z.string().min(1).optional(),
    savedAt: z.number(),
    email: z.string().optional(),
    planType: z.string().optional(),
});

/**
 * The Codex credential a profile states as data. `runCodex` materialises either a provider
 * `config.toml` (endpoint + key) or the shared `auth.json` of a ChatGPT login.
 */
const CodexConfigSchema = z.object({
    baseUrl: z.string().optional(),
    apiKey: z.string().optional(),
    model: z.string().optional(),
    auth: CodexAuthSchema.optional(),
});

const CODEX_AUTH_REFERENCE_PLACEHOLDER_KEY = 'happyCodexAuthReference';

function isCodexAuthReferencePlaceholder(authJson: string | undefined): boolean {
  if (!authJson) return false;
  try {
    const parsed = JSON.parse(authJson) as Record<string, unknown>;
    const reference = parsed?.[CODEX_AUTH_REFERENCE_PLACEHOLDER_KEY];
    return !!reference && typeof reference === 'object';
  } catch {
    return false;
  }
}

function isCodexAuthAccountReference(auth: z.infer<typeof CodexAuthSchema> | undefined): auth is z.infer<typeof CodexAuthSchema> & { accountId: string } {
  return !!auth?.accountId && (!auth.authJson || isCodexAuthReferencePlaceholder(auth.authJson));
}

/** The Antigravity unified OAuth token file a Google sign-in produced. */
const AgyAuthSchema = z.object({
    tokenJson: z.string().min(1),
    accountId: z.string().min(1).optional(),
    savedAt: z.number(),
    email: z.string().optional(),
    tier: z.string().optional(),
});

const AGY_AUTH_REFERENCE_PLACEHOLDER_KEY = 'happyAgyAuthReference';

function isAgyAuthReferencePlaceholder(tokenJson: string | undefined): boolean {
  if (!tokenJson) return false;
  try {
    const parsed = JSON.parse(tokenJson) as Record<string, unknown>;
    const reference = parsed?.[AGY_AUTH_REFERENCE_PLACEHOLDER_KEY];
    return !!reference && typeof reference === 'object';
  } catch {
    return false;
  }
}

function isAgyAuthAccountReference(auth: z.infer<typeof AgyAuthSchema> | undefined): auth is z.infer<typeof AgyAuthSchema> & { accountId: string } {
  return !!auth?.accountId && (!auth.tokenJson || isAgyAuthReferencePlaceholder(auth.tokenJson));
}

/**
 * Antigravity's credential: an API key/endpoint, or a Google login materialised into a managed
 * Gemini directory by the ACP runner.
 */
const AgyConfigSchema = z.object({
    baseUrl: z.string().optional(),
    apiKey: z.string().optional(),
    auth: AgyAuthSchema.optional(),
});

/** A Grok OAuth sign-in from the official CLI's device-code flow. */
const GrokAuthSchema = z.object({
    authJson: z.string().min(1).optional(),
    accountId: z.string().min(1).optional(),
    savedAt: z.number(),
    userId: z.string().optional(),
    email: z.string().optional(),
});

const GROK_AUTH_REFERENCE_PLACEHOLDER_KEY = 'happyGrokAuthReference';

function isGrokAuthReferencePlaceholder(authJson: string | undefined): boolean {
  if (!authJson) return false;
  try {
    const parsed = JSON.parse(authJson) as Record<string, unknown>;
    const reference = parsed?.[GROK_AUTH_REFERENCE_PLACEHOLDER_KEY];
    return !!reference && typeof reference === 'object';
  } catch {
    return false;
  }
}

function isGrokAuthAccountReference(auth: z.infer<typeof GrokAuthSchema> | undefined): auth is z.infer<typeof GrokAuthSchema> & { accountId: string } {
  return !!auth?.accountId && (!auth.authJson || isGrokAuthReferencePlaceholder(auth.authJson));
}

/**
 * Grok's credential: an xAI API key/endpoint, or a device-code OAuth login materialised into a
 * managed GROK_HOME by ACP / Happy Harness.
 */
const GrokConfigSchema = z.object({
    baseUrl: z.string().optional(),
    apiKey: z.string().optional(),
    model: z.string().optional(),
    auth: GrokAuthSchema.optional(),
});

// Tmux configuration schema (matching GUI exactly)
const TmuxConfigSchema = z.object({

    sessionName: z.string().optional(),
    tmpDir: z.string().optional(),
    updateEnvironment: z.boolean().optional(),
});

// Environment variables schema with validation (matching GUI exactly)
const EnvironmentVariableSchema = z.object({
    name: z.string().regex(/^[A-Z_][A-Z0-9_]*$/, 'Invalid environment variable name'),
    value: z.string(),
});

// Profile compatibility schema (matching GUI exactly)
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

export const SandboxConfigSchema = z.object({
  enabled: z.boolean().default(false),
  workspaceRoot: z.string().optional(),
  sessionIsolation: z.enum(['strict', 'workspace', 'custom']).default('workspace'),
  customWritePaths: z.array(z.string()).default([]),
  denyReadPaths: z.array(z.string()).default(['~/.ssh', '~/.aws', '~/.gnupg']),
  extraWritePaths: z.array(z.string()).default(['/tmp']),
  denyWritePaths: z.array(z.string()).default(['.env']),
  networkMode: z.enum(['blocked', 'allowed', 'custom']).default('allowed'),
  allowedDomains: z.array(z.string()).default([]),
  deniedDomains: z.array(z.string()).default([]),
  allowLocalBinding: z.boolean().default(true),
});

export type SandboxConfig = z.infer<typeof SandboxConfigSchema>;

// AIBackendProfile schema - EXACT MATCH with GUI schema
export const AIBackendProfileSchema = z.object({
    id: z.string().uuid(),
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

    // Environment variables (validated)
    environmentVariables: z.array(EnvironmentVariableSchema).default([]),

    /**
     * Send this profile's traffic through the relay: through the SOCKS5 hop when the environment
     * names one, straight from the relay otherwise. Absent means off — the profile keeps the
     * machine's own route — because only a profile that needs the relay should pay for it. The
     * App sends the same field on the spawn request and on each user message, because either the
     * choice or the hop can change mid-session.
     */
    proxyViaRelay: z.boolean().optional(),

    /**
     * A named route the relay defines and this machine serves on a fixed port. Takes precedence
     * over `proxyViaRelay` and over any SOCKS5 hop in the environment: naming a route is saying
     * where the traffic leaves from.
     */
    proxyRoute: z.string().optional(),

    // Default session type for this profile
    defaultSessionType: z.enum(['simple', 'worktree']).optional(),

    // Default permission mode for this profile (supports both Claude and Codex modes)
    defaultPermissionMode: z.enum([
        'default', 'acceptEdits', 'bypassPermissions', 'plan',  // Claude modes
        'read-only', 'safe-yolo', 'yolo'  // Codex modes
    ]).optional(),

    // Default model mode for this profile
    defaultModelMode: z.string().optional(),

    // Compatibility metadata
    compatibility: ProfileCompatibilitySchema.default({ claude: true, codex: true, gemini: true }),

    // Built-in profile indicator
    isBuiltIn: z.boolean().default(false),

    // Metadata
    createdAt: z.number().default(() => Date.now()),
    updatedAt: z.number().default(() => Date.now()),
    version: z.string().default('1.0.0'),
});

export type AIBackendProfile = z.infer<typeof AIBackendProfileSchema>;

/**
 * Which agent a legacy profile was actually written for.
 *
 * Profiles used to default to "supports everything", so a Claude endpoint was offered to Codex
 * sessions and vice versa. The environment is the honest signal; see the App's copy of this rule.
 */
function inferProfileAgent(profile: AIBackendProfile): 'claude' | 'codex' | 'cursor' | 'gemini' | 'agy' | 'grok' | undefined {
  let anthropic = 0;
  let codex = 0;
  let agy = 0;
  let grok = 0;
  if (profile.anthropicConfig) anthropic += 3;
  if (profile.openaiConfig || profile.azureOpenAIConfig) codex += 3;
  if (profile.codexConfig) codex += 3;
  if (profile.agyConfig) agy += 3;
  if (profile.grokConfig) grok += 3;
  for (const env of profile.environmentVariables ?? []) {
    if (env.name.startsWith('ANTHROPIC_') || env.name.startsWith('CLAUDE_CODE_')) {
      anthropic += 1;
    } else if (env.name.startsWith('CODEX_') || env.name.startsWith('OPENAI_') || env.name.startsWith('AZURE_OPENAI_')) {
      codex += 1;
    } else if (env.name.startsWith('XAI_') || env.name.startsWith('GROK_')) {
      grok += 1;
    }
  }
  if (anthropic === 0 && codex === 0 && agy === 0 && grok === 0) return undefined;
  if (grok > anthropic && grok > codex && grok > agy) return 'grok';
  if (agy > anthropic && agy > codex) return 'agy';
  return codex > anthropic ? 'codex' : 'claude';
}

// Helper functions matching the happy app exactly
export function validateProfileForAgent(profile: AIBackendProfile, agent: 'claude' | 'codex' | 'gemini' | 'agy' | 'grok' | 'cursor' | 'cursor-acp' | 'acp-cursor' | 'happy-agent'): boolean {
  // cursor / cursor-acp / acp-cursor: profile compat doesn't filter cursor sessions — always allow.
  // happy-agent: its harness interprets the whole profile env and may launch other harnesses
  // from it, so any profile the user wrote is valid.
  if (agent === 'cursor' || agent === 'cursor-acp' || agent === 'acp-cursor' || agent === 'happy-agent') return true;
  const enabled = (['claude', 'codex', 'cursor', 'gemini', 'agy', 'grok'] as const).filter((key) => profile.compatibility[key]);
  if (agent === 'agy') {
    // An explicit Antigravity profile, or a Gemini-family profile written before the field
    // existed; both use the same key and base URL.
    if (enabled.length === 1) return enabled[0] === 'agy' || enabled[0] === 'gemini';
    if (profile.isBuiltIn) return profile.compatibility.agy === true || profile.compatibility.gemini;
    const inferred = inferProfileAgent(profile);
    return inferred !== undefined
      ? inferred === 'gemini' || inferred === 'agy'
      : profile.compatibility.agy === true || profile.compatibility.gemini;
  }
  const compatAgent = agent;
  if (enabled.length === 1) return enabled[0] === compatAgent;
  if (profile.isBuiltIn) return profile.compatibility[compatAgent] === true;
  const inferred = inferProfileAgent(profile);
  return inferred !== undefined ? inferred === compatAgent : profile.compatibility[compatAgent] === true;
}

export function getProfileEnvironmentVariables(profile: AIBackendProfile): Record<string, string> {
  const envVars: Record<string, string> = {};

  // Add validated environment variables
  profile.environmentVariables.forEach(envVar => {
    envVars[envVar.name] = envVar.value;
  });

  // A named relay route the machine serves. The profile carries the name; the port behind it is
  // the machine's, and the hop behind that is the relay's.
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

  // Codex endpoint: `runCodex` turns these into a managed CODEX_HOME/config.toml. Generic names
  // on purpose — the same variables mean the same thing to any Codex session, wherever it runs.
  if (profile.codexConfig) {
    // A shared login travels as its account id only; the token stays in the account document /
    // local machine store. Legacy inline snapshots remain readable during the rollout.
    if (isCodexAuthAccountReference(profile.codexConfig.auth)) {
      envVars.CODEX_AUTH_ACCOUNT_ID = profile.codexConfig.auth.accountId;
    } else if (profile.codexConfig.auth?.authJson) {
      envVars.CODEX_AUTH_JSON = Buffer.from(profile.codexConfig.auth.authJson, 'utf8').toString('base64');
      envVars.CODEX_AUTH_SAVED_AT = String(profile.codexConfig.auth.savedAt);
    } else {
      if (profile.codexConfig.baseUrl) envVars.CODEX_BASE_URL = profile.codexConfig.baseUrl;
      if (profile.codexConfig.apiKey) envVars.CODEX_API_KEY = profile.codexConfig.apiKey;
    }
    if (profile.codexConfig.model) envVars.CODEX_MODEL = profile.codexConfig.model;
  }

  // Antigravity credential: a Google login travels as an account reference; legacy inline token
  // snapshots remain readable during rollout. An API key/endpoint uses the variables Antigravity
  // already reads.
  if (profile.agyConfig) {
    if (isAgyAuthAccountReference(profile.agyConfig.auth)) {
      envVars.AGY_AUTH_ACCOUNT_ID = profile.agyConfig.auth.accountId;
      delete envVars.AGY_AUTH_JSON;
      delete envVars.AGY_AUTH_SAVED_AT;
      delete envVars.GEMINI_API_KEY;
      delete envVars.GOOGLE_GEMINI_BASE_URL;
    } else if (profile.agyConfig.auth?.tokenJson) {
      envVars.AGY_AUTH_JSON = Buffer.from(profile.agyConfig.auth.tokenJson, 'utf8').toString('base64');
      envVars.AGY_AUTH_SAVED_AT = String(profile.agyConfig.auth.savedAt);
      delete envVars.AGY_AUTH_ACCOUNT_ID;
      delete envVars.GEMINI_API_KEY;
      delete envVars.GOOGLE_GEMINI_BASE_URL;
    } else {
      if (profile.agyConfig.baseUrl) envVars.GOOGLE_GEMINI_BASE_URL = profile.agyConfig.baseUrl;
      if (profile.agyConfig.apiKey) envVars.GEMINI_API_KEY = profile.agyConfig.apiKey;
    }
  }

  // Grok credential: an OAuth login travels as an account reference; the token lives in the
  // account-scoped Grok login document and is materialised into GROK_HOME by the session. Legacy
  // inline snapshots remain readable during rollout. An API key/endpoint uses the variables the
  // CLI and Happy Harness already read.
  if (profile.grokConfig) {
    if (isGrokAuthAccountReference(profile.grokConfig.auth)) {
      envVars.GROK_AUTH_ACCOUNT_ID = profile.grokConfig.auth.accountId;
      delete envVars.GROK_AUTH_JSON;
      delete envVars.GROK_AUTH_SAVED_AT;
      delete envVars.XAI_API_KEY;
      delete envVars.GROK_API_KEY;
      delete envVars.GROK_BASE_URL;
      delete envVars.XAI_BASE_URL;
    } else if (profile.grokConfig.auth?.authJson) {
      envVars.GROK_AUTH_JSON = Buffer.from(profile.grokConfig.auth.authJson, 'utf8').toString('base64');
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
    if (profile.tmuxConfig.tmpDir) envVars.TMUX_TMPDIR = profile.tmuxConfig.tmpDir;
    if (profile.tmuxConfig.updateEnvironment !== undefined) {
      envVars.TMUX_UPDATE_ENVIRONMENT = profile.tmuxConfig.updateEnvironment.toString();
    }
  }

  return envVars;
}

// Profile validation function using Zod schema
export function validateProfile(profile: unknown): AIBackendProfile {
  const result = AIBackendProfileSchema.safeParse(profile);
  if (!result.success) {
    throw new Error(`Invalid profile data: ${result.error.message}`);
  }
  return result.data;
}


// Profile versioning system
// Profile version: Semver string for individual profile data compatibility (e.g., "1.0.0")
// Used to version the AIBackendProfile schema itself (anthropicConfig, tmuxConfig, etc.)
export const CURRENT_PROFILE_VERSION = '1.0.0';

// Settings schema version: Integer for overall Settings structure compatibility
// Incremented when Settings structure changes (e.g., adding profiles array was v1→v2)
// Used for migration logic in readSettings()
export const SUPPORTED_SCHEMA_VERSION = 2;

// Profile version validation
export function validateProfileVersion(profile: AIBackendProfile): boolean {
  // Simple semver validation for now
  const semverRegex = /^\d+\.\d+\.\d+$/;
  return semverRegex.test(profile.version || '');
}

// Profile compatibility check for version upgrades
export function isProfileVersionCompatible(profileVersion: string, requiredVersion: string = CURRENT_PROFILE_VERSION): boolean {
  // For now, all 1.x.x versions are compatible
  const [major] = profileVersion.split('.');
  const [requiredMajor] = requiredVersion.split('.');
  return major === requiredMajor;
}

interface Settings {
  // Schema version for backwards compatibility
  schemaVersion: number
  onboardingCompleted: boolean
  // This ID is used as the actual database ID on the server
  // All machine operations use this ID
  machineId?: string
  machineIdConfirmedByServer?: boolean
  daemonAutoStartWhenRunningHappy?: boolean
  chromeMode?: boolean  // Default Chrome mode setting for Claude
  // Profile management settings (synced with happy app)
  activeProfileId?: string
  profiles: AIBackendProfile[]
  sandboxConfig?: SandboxConfig
  daemonHttpPort?: number
  // CLI-local environment variable cache (not synced)
  localEnvironmentVariables: Record<string, Record<string, string>> // profileId -> env vars
}

const defaultSettings: Settings = {
  schemaVersion: SUPPORTED_SCHEMA_VERSION,
  onboardingCompleted: false,
  profiles: [],
  sandboxConfig: undefined,
  localEnvironmentVariables: {}
}

/**
 * Migrate settings from old schema versions to current
 * Always backwards compatible - preserves all data
 */
function migrateSettings(raw: any, fromVersion: number): any {
  let migrated = { ...raw };

  // Migration from v1 to v2 (added profile support)
  if (fromVersion < 2) {
    // Ensure profiles array exists
    if (!migrated.profiles) {
      migrated.profiles = [];
    }
    // Ensure localEnvironmentVariables exists
    if (!migrated.localEnvironmentVariables) {
      migrated.localEnvironmentVariables = {};
    }
    // Update schema version
    migrated.schemaVersion = 2;
  }

  // Future migrations go here:
  // if (fromVersion < 3) { ... }

  return migrated;
}

/**
 * Single session record — the canonical persisted representation.
 * Every session the daemon knows about has one of these, regardless of
 * whether it's running, stopped, or archived.
 */
export interface PersistedSession {
  /**
   * The stable local address: the server id for a registered session, the public `sessionUid`
   * for a local-first one. `serverSessionId` carries the server's name when it exists.
   */
  sessionId: string;
  sessionUid?: string;
  serverSessionId?: string;
  localFirst?: boolean;
  directory: string;
  sessionTag: string;
  agent: string;
  /** Per-session sandbox config (may be undefined if never set). */
  sandbox?: SandboxConfig | null;
  /** Transient systemd scope the session ran in, when the daemon spawns scoped sessions. */
  scopeUnit?: string;
  /** PID of the child process (-1 if unknown after daemon restart). */
  pid: number;
  /** 'running' = active, 'stopped' = exited but not archived. */
  status: 'running' | 'stopped';
  /** Last known message seq from server poll. */
  lastSeq: number;
  exitReason?: string;
  exitTime?: number;
  lastHeartbeat?: number;
  /** Started through Happy Sidecar, in the user's desktop session. */
  requiresDesktop?: boolean;
  /**
   * Capabilities the process that currently (or last) represented this session was spawned
   * with. This is activation evidence, not the requirement: requirements live in the lifecycle
   * spec and `requiresDesktop`. Absent for rows written before the capability model.
   */
  capabilityActivations?: CapabilityActivation[];
  /**
   * Where this row came from: a process this machine started, or a session imported from the
   * server so that the catalog is complete on a machine that never ran it.
   */
  origin?: 'daemon' | 'server';
  /**
   * The server's encrypted session record, kept verbatim so a reader can open it with the account
   * key without asking the server. The daemon never decrypts these.
   */
  serverMetadata?: { version: number; value: string } | null;
  serverAgentState?: { version: number; value: string | null } | null;
  /** The server's wrapped session key, already addressed to the account's box key. */
  dataEncryptionKey?: string | null;
  /**
   * The spec revision this record describes.
   *
   * Absent on rows written by earlier builds; absent means 0, which reads as "settled". It is
   * bumped when this machine accepts a new desired state (a restart), and the status projection
   * reports it as `observedGeneration` only once the new process has converged.
   */
  generation?: number;
  createdAt?: number;
  updatedAt?: number;
}

/**
 * A spawn this machine has accepted but has not seen register.
 *
 * Written before the process is launched, which is what makes a session visible during the two
 * windows where it used to vanish: after the request was accepted but before spawn, and after the
 * process exists but before the server has named it. Keyed by tag because that is the only name
 * the session has for the whole of that time — the id arrives with the webhook.
 *
 * The spec is a statement of intent, not a claim about the process. The roster projects it as
 * `Scheduling`, which is deliberately not "running": nothing here proves a process exists, and a
 * spec that outlived its spawn must be able to go away without pretending a session did.
 */
export interface PendingSpawnSpec {
  /** The lineage tag, minted by the daemon so the session is nameable before it reports. */
  tag: string;
  /** The public lineage name; a reader can key a pending row by it before the tag's log is written. */
  sessionUid?: string;
  directory: string;
  agent: string;
  /** The spec revision this spawn realizes. */
  generation: number;
  requestedAt: number;
  /** `restart` means it replaces the process of `replacesSessionId`. */
  reason: 'create' | 'restart';
  replacesSessionId?: string;
  requiresDesktop?: boolean;
}

/**
 * Daemon state persisted locally (different from API DaemonState)
 * This is written to disk by the daemon to track its local process state.
 *
 * `sessions` is the canonical session store — all other session-keyed maps
 * are derived from it at runtime, not persisted independently.
 */
export interface DaemonLocallyPersistedState {
  /** Absent in tombstone state (daemon stopped but session data preserved) */
  pid?: number;
  /** Absent in tombstone state */
  httpPort?: number;
  startTime?: string;
  startedWithCliVersion?: string;
  lastHeartbeat?: string;
  daemonLogPath?: string;
  /**
   * Primary session state: sessionId -> all session attributes.
   * Replaces the previous parallel maps (lastSessionTagBySessionId,
   * lastDirectoryBySessionId, lastAgentBySessionId, lastSandboxBySessionId,
   * stoppedSessions, lastSeqBySessionId).
   */
  sessions?: Record<string, PersistedSession>;
  /** Session IDs that have been explicitly archived and must never respawn. */
  archivedSessionIds?: Record<string, number>;
  /**
   * Spawns accepted by this machine that have not registered yet, keyed by tag.
   *
   * Persisted so a daemon restart does not erase a session that was mid-spawn; restored with a
   * short grace and pruned once that passes, because a spec with no process behind it is a row
   * nobody can act on.
   */
  pendingSpawns?: Record<string, PendingSpawnSpec>;
  // ── legacy fields — read for backward compat during migration, no longer written ──
  /** @deprecated Migrated into `sessions` on load. */
  lastSessionTagByDirectory?: Record<string, string>;
  /** @deprecated Migrated into `sessions` on load. */
  lastSessionTagBySessionId?: Record<string, string>;
  /** @deprecated Migrated into `sessions` on load. */
  lastDirectoryBySessionId?: Record<string, string>;
  /** @deprecated Migrated into `sessions` on load. */
  lastAgentBySessionId?: Record<string, string>;
  /** @deprecated Migrated into `sessions` on load. */
  lastSandboxBySessionId?: Record<string, any>;
  /** @deprecated Migrated into `sessions` on load. */
  stoppedSessions?: Array<{
    happySessionId: string;
    pid: number;
    directory?: string;
    sessionTag?: string;
    agent?: string;
    exitReason?: string;
    exitTime?: number;
    lastHeartbeat?: number;
  }>;
  /** @deprecated Migrated into `sessions[].lastSeq` on load. */
  lastSeqBySessionId?: Record<string, number>;
}

/**
 * Migrate legacy parallel-map state into the unified `sessions` record.
 * Runs once on daemon startup when old-format state is detected.
 * Returns the merged sessions map (mutates `state.sessions` in place).
 */
export function migrateLegacySessionState(state: DaemonLocallyPersistedState): Record<string, PersistedSession> {
  const sessions: Record<string, PersistedSession> = state.sessions ?? {};

  // Seed from the separate maps — each map provides one attribute per sessionId.
  // lastDirectoryBySessionId has the most complete key set (every persisted session has a directory).
  const allIds = new Set([
    ...Object.keys(state.lastDirectoryBySessionId ?? {}),
    ...Object.keys(state.lastSessionTagBySessionId ?? {}),
    ...Object.keys(state.lastAgentBySessionId ?? {}),
    ...Object.keys(state.lastSandboxBySessionId ?? {}),
    ...Object.keys(state.lastSeqBySessionId ?? {}),
  ]);

  for (const id of allIds) {
    if (!sessions[id]) {
      sessions[id] = {
        sessionId: id,
        directory: state.lastDirectoryBySessionId?.[id] ?? '',
        sessionTag: state.lastSessionTagBySessionId?.[id] ?? '',
        agent: state.lastAgentBySessionId?.[id] ?? 'cursor',
        sandbox: state.lastSandboxBySessionId?.[id],
        pid: -1,
        status: 'stopped',
        lastSeq: state.lastSeqBySessionId?.[id] ?? -1,
      };
    }
  }

  // Merge stoppedSessions entries — these have exit metadata and possibly valid PIDs
  for (const s of state.stoppedSessions ?? []) {
    if (!s.happySessionId) continue;
    const existing = sessions[s.happySessionId];
    if (existing) {
      existing.pid = s.pid > 0 ? s.pid : existing.pid;
      existing.status = 'stopped';
      existing.exitReason = s.exitReason ?? existing.exitReason;
      existing.exitTime = s.exitTime ?? existing.exitTime;
      existing.lastHeartbeat = s.lastHeartbeat ?? existing.lastHeartbeat;
      if (s.directory && !existing.directory) existing.directory = s.directory;
      if (s.sessionTag && !existing.sessionTag) existing.sessionTag = s.sessionTag;
      if (s.agent && existing.agent === 'cursor') existing.agent = s.agent;
    } else {
      sessions[s.happySessionId] = {
        sessionId: s.happySessionId,
        directory: s.directory ?? '',
        sessionTag: s.sessionTag ?? '',
        agent: s.agent ?? 'cursor',
        pid: s.pid,
        status: 'stopped',
        lastSeq: -1,
        exitReason: s.exitReason,
        exitTime: s.exitTime,
        lastHeartbeat: s.lastHeartbeat,
      };
    }
  }

  // Carry over lastSessionTagByDirectory — reverse index, pick most recent per directory
  for (const [dir, tag] of Object.entries(state.lastSessionTagByDirectory ?? {})) {
    const existing = Object.values(sessions).find(s => s.directory === dir && s.sessionTag === tag);
    if (!existing) {
      // This tag isn't linked to any sessionId in the other maps; keep a lightweight entry
      const orphanId = `dir:${dir}`;
      if (!sessions[orphanId]) {
        sessions[orphanId] = {
          sessionId: orphanId,
          directory: dir,
          sessionTag: tag,
          agent: 'cursor',
          pid: -1,
          status: 'stopped',
          lastSeq: -1,
        };
      }
    }
  }

  // Clear legacy fields so they aren't written back
  delete state.lastSessionTagByDirectory;
  delete state.lastSessionTagBySessionId;
  delete state.lastDirectoryBySessionId;
  delete state.lastAgentBySessionId;
  delete state.lastSandboxBySessionId;
  delete state.stoppedSessions;
  delete state.lastSeqBySessionId;

  state.sessions = sessions;
  return sessions;
}

function writeFileAtomically(filePath: string, content: string, mode?: number): void {
  const directory = dirname(filePath);
  const tempFilePath = join(
    directory,
    `.${basename(filePath)}.${process.pid}.${Date.now()}.tmp`
  );

  if (!existsSync(directory)) {
    mkdirSync(directory, { recursive: true });
  }

  try {
    writeFileSync(tempFilePath, content, 'utf-8');
    if (mode !== undefined) {
      // chmod rather than the writeFileSync mode option, which umask can narrow.
      chmodSync(tempFilePath, mode);
    }
    renameSync(tempFilePath, filePath);
  } catch (error) {
    try {
      if (existsSync(tempFilePath)) {
        unlinkSync(tempFilePath);
      }
    } catch {
      // Best-effort cleanup only; preserve the original error.
    }
    throw error;
  }
}

export async function readSettings(): Promise<Settings> {
  if (!existsSync(configuration.settingsFile)) {
    return { ...defaultSettings }
  }

  try {
    // Read raw settings
    const content = await readFile(configuration.settingsFile, 'utf8')
    const raw = JSON.parse(content)

    // Check schema version (default to 1 if missing)
    const schemaVersion = raw.schemaVersion ?? 1;

    // Warn if schema version is newer than supported
    if (schemaVersion > SUPPORTED_SCHEMA_VERSION) {
      logger.warn(
        `⚠️ Settings schema v${schemaVersion} > supported v${SUPPORTED_SCHEMA_VERSION}. ` +
        'Update happy-cli for full functionality.'
      );
    }

    // Migrate if needed
    const migrated = migrateSettings(raw, schemaVersion);

    // Validate and clean profiles gracefully (don't crash on invalid profiles)
    if (migrated.profiles && Array.isArray(migrated.profiles)) {
      const validProfiles: AIBackendProfile[] = [];
      for (const profile of migrated.profiles) {
        try {
          const validated = AIBackendProfileSchema.parse(profile);
          validProfiles.push(validated);
        } catch (error: any) {
          logger.warn(
            `⚠️ Invalid profile "${profile?.name || profile?.id || 'unknown'}" - skipping. ` +
            `Error: ${error.message}`
          );
          // Continue processing other profiles
        }
      }
      migrated.profiles = validProfiles;
    }

    if (migrated.sandboxConfig !== undefined) {
      try {
        migrated.sandboxConfig = SandboxConfigSchema.parse(migrated.sandboxConfig);
      } catch (error: any) {
        logger.warn(`⚠️ Invalid sandbox config - skipping. Error: ${error.message}`);
        migrated.sandboxConfig = undefined;
      }
    }

    // Merge with defaults to ensure all required fields exist
    return { ...defaultSettings, ...migrated };
  } catch (error: any) {
    logger.warn(`Failed to read settings: ${error.message}`);
    // Return defaults on any error
    return { ...defaultSettings }
  }
}

export async function writeSettings(settings: Settings): Promise<void> {
  if (!existsSync(configuration.happyHomeDir)) {
    await mkdir(configuration.happyHomeDir, { recursive: true })
  }

  // Ensure schema version is set before writing
  const settingsWithVersion = {
    ...settings,
    schemaVersion: settings.schemaVersion ?? SUPPORTED_SCHEMA_VERSION
  };

  writeFileAtomically(configuration.settingsFile, JSON.stringify(settingsWithVersion, null, 2))
}

/**
 * Atomically update settings with multi-process safety via file locking
 * @param updater Function that takes current settings and returns updated settings
 * @returns The updated settings
 */
export async function updateSettings(
  updater: (current: Settings) => Settings | Promise<Settings>
): Promise<Settings> {
  // Timing constants
  const LOCK_RETRY_INTERVAL_MS = 100;  // How long to wait between lock attempts
  const MAX_LOCK_ATTEMPTS = 50;        // Maximum number of attempts (5 seconds total)
  const STALE_LOCK_TIMEOUT_MS = 10000; // Consider lock stale after 10 seconds

  const lockFile = configuration.settingsFile + '.lock';
  const tmpFile = configuration.settingsFile + '.tmp';
  let fileHandle;
  let attempts = 0;

  // Acquire exclusive lock with retries
  while (attempts < MAX_LOCK_ATTEMPTS) {
    try {
      // O_CREAT | O_EXCL | O_WRONLY = create exclusively, fail if exists
      fileHandle = await open(lockFile, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY);
      break;
    } catch (err: any) {
      if (err.code === 'EEXIST') {
        // Lock file exists, wait and retry
        attempts++;
        await new Promise(resolve => setTimeout(resolve, LOCK_RETRY_INTERVAL_MS));

        // Check for stale lock
        try {
          const stats = await stat(lockFile);
          if (Date.now() - stats.mtimeMs > STALE_LOCK_TIMEOUT_MS) {
            await unlink(lockFile).catch(() => { });
          }
        } catch { }
      } else {
        throw err;
      }
    }
  }

  if (!fileHandle) {
    throw new Error(`Failed to acquire settings lock after ${MAX_LOCK_ATTEMPTS * LOCK_RETRY_INTERVAL_MS / 1000} seconds`);
  }

  try {
    // Read current settings with defaults
    const current = await readSettings() || { ...defaultSettings };

    // Apply update
    const updated = await updater(current);

    // Ensure directory exists
    if (!existsSync(configuration.happyHomeDir)) {
      await mkdir(configuration.happyHomeDir, { recursive: true });
    }

    // Write atomically using rename
    await writeFile(tmpFile, JSON.stringify(updated, null, 2));
    await rename(tmpFile, configuration.settingsFile); // Atomic on POSIX

    return updated;
  } finally {
    // Release lock
    await fileHandle.close();
    await unlink(lockFile).catch(() => { }); // Remove lock file
  }
}

//
// Authentication
//

const credentialsSchema = z.object({
  token: z.string(),
  secret: z.string().base64().nullish(), // Legacy
  encryption: z.object({
    publicKey: z.string().base64(),
    machineKey: z.string().base64(),
    /**
     * The account's Ed25519 signing public key, when the App that paired this terminal sent it.
     *
     * Kept beside the box key because the two are different keys derived from the same account
     * seed: `publicKey` is curve25519 (encryption, what session keys are wrapped to), this one is
     * ed25519 (what the account signs with). A machine verifying an account proof needs this one;
     * the box key can never verify a signature.
     */
    signPublicKey: z.string().base64().nullish()
  }).nullish()
})

export type Credentials = {
  token: string,
  encryption: {
    type: 'legacy', secret: Uint8Array
  } | {
    type: 'dataKey', publicKey: Uint8Array, machineKey: Uint8Array, signPublicKey?: Uint8Array
  }
}

export async function readCredentials(): Promise<Credentials | null> {
  if (!existsSync(configuration.privateKeyFile)) {
    return null
  }
  try {
    const keyBase64 = (await readFile(configuration.privateKeyFile, 'utf8'));
    const credentials = credentialsSchema.parse(JSON.parse(keyBase64));
    if (credentials.secret) {
      return {
        token: credentials.token,
        encryption: {
          type: 'legacy',
          secret: new Uint8Array(Buffer.from(credentials.secret, 'base64'))
        }
      };
    } else if (credentials.encryption) {
      return {
        token: credentials.token,
        encryption: {
          type: 'dataKey',
          publicKey: new Uint8Array(Buffer.from(credentials.encryption.publicKey, 'base64')),
          machineKey: new Uint8Array(Buffer.from(credentials.encryption.machineKey, 'base64')),
          ...(credentials.encryption.signPublicKey
            ? { signPublicKey: new Uint8Array(Buffer.from(credentials.encryption.signPublicKey, 'base64')) }
            : {})
        }
      }
    }
  } catch {
    return null
  }
  return null
}

export async function writeCredentialsLegacy(credentials: { secret: Uint8Array, token: string }): Promise<void> {
  if (!existsSync(configuration.happyHomeDir)) {
    await mkdir(configuration.happyHomeDir, { recursive: true })
  }
  writeFileAtomically(configuration.privateKeyFile, JSON.stringify({
    secret: encodeBase64(credentials.secret),
    token: credentials.token
  }, null, 2), 0o600);
}

export async function writeCredentialsDataKey(credentials: { publicKey: Uint8Array, machineKey: Uint8Array, signPublicKey?: Uint8Array, token: string }): Promise<void> {
  if (!existsSync(configuration.happyHomeDir)) {
    await mkdir(configuration.happyHomeDir, { recursive: true })
  }
  writeFileAtomically(configuration.privateKeyFile, JSON.stringify({
    encryption: {
      publicKey: encodeBase64(credentials.publicKey),
      machineKey: encodeBase64(credentials.machineKey),
      ...(credentials.signPublicKey ? { signPublicKey: encodeBase64(credentials.signPublicKey) } : {})
    },
    token: credentials.token
  }, null, 2), 0o600);
}

export async function clearCredentials(): Promise<void> {
  if (existsSync(configuration.privateKeyFile)) {
    await unlink(configuration.privateKeyFile);
  }
}

export async function clearMachineId(): Promise<void> {
  await updateSettings(settings => ({
    ...settings,
    machineId: undefined
  }));
}

/**
 * Read daemon state from local file
 */
export async function readDaemonState(): Promise<DaemonLocallyPersistedState | null> {
  try {
    if (!existsSync(configuration.daemonStateFile)) {
      return null;
    }
    const content = await readFile(configuration.daemonStateFile, 'utf-8');
    return JSON.parse(content) as DaemonLocallyPersistedState;
  } catch (error) {
    // State corrupted somehow :(
    console.error(`[PERSISTENCE] Daemon state file corrupted: ${configuration.daemonStateFile}`, error);
    return null;
  }
}

/**
 * Write daemon state to local file atomically.
 * We write to a temp file in the same directory first, then rename into place,
 * so ENOSPC or partial writes do not clobber the previous state file.
 */
export function writeDaemonState(state: DaemonLocallyPersistedState): void {
  writeFileAtomically(configuration.daemonStateFile, JSON.stringify(state, null, 2));
}

/**
 * Clean up daemon state file and lock file.
 * Instead of deleting daemon.state.json entirely, writes a tombstone that preserves
 * stopped sessions and session maps so they survive clean daemon restarts.
 * The absence of pid/httpPort signals that no daemon is currently running.
 */
export async function clearDaemonState(): Promise<void> {
  // Preserve stopped sessions and directory maps across restart
  const existing = await readDaemonState();
  const hasDataToPreserve =
    (existing?.stoppedSessions?.length ?? 0) > 0 ||
    Object.keys(existing?.lastDirectoryBySessionId ?? {}).length > 0 ||
    Object.keys(existing?.lastSessionTagBySessionId ?? {}).length > 0 ||
    Object.keys(existing?.lastSessionTagByDirectory ?? {}).length > 0 ||
    Object.keys(existing?.lastAgentBySessionId ?? {}).length > 0 ||
    Object.keys(existing?.archivedSessionIds ?? {}).length > 0 ||
    Object.keys(existing?.sessions ?? {}).length > 0;

  if (hasDataToPreserve) {
    // Write tombstone: no pid/httpPort (signals daemon is stopped), but keep session data.
    // Write both new `sessions` format and legacy fields for backward compat.
    const sessions = existing!.sessions ?? {};
    const lastSessionTagByDirectory: Record<string, string> = {};
    const lastSessionTagBySessionId: Record<string, string> = {};
    const lastDirectoryBySessionId: Record<string, string> = {};
    const lastAgentBySessionId: Record<string, string> = {};
    for (const [, entry] of Object.entries(sessions)) {
      if (!entry.sessionId || entry.sessionId.startsWith('dir:')) continue;
      if (entry.directory && entry.sessionTag) lastSessionTagByDirectory[entry.directory] = entry.sessionTag;
      if (entry.sessionTag) lastSessionTagBySessionId[entry.sessionId] = entry.sessionTag;
      if (entry.directory) lastDirectoryBySessionId[entry.sessionId] = entry.directory;
      if (entry.agent) lastAgentBySessionId[entry.sessionId] = entry.agent;
    }
    writeFileAtomically(configuration.daemonStateFile, JSON.stringify({
      sessions: existing!.sessions,
      archivedSessionIds: existing!.archivedSessionIds,
      // Legacy fields for old daemon binaries
      stoppedSessions: existing!.stoppedSessions ?? Object.values(sessions).filter(e => e.status === 'stopped').map(e => ({
        happySessionId: e.sessionId, pid: e.pid, directory: e.directory,
        sessionTag: e.sessionTag, agent: e.agent,
        exitReason: e.exitReason, exitTime: e.exitTime, lastHeartbeat: e.lastHeartbeat,
      })),
      lastDirectoryBySessionId: existing!.lastDirectoryBySessionId ?? lastDirectoryBySessionId,
      lastSessionTagBySessionId: existing!.lastSessionTagBySessionId ?? lastSessionTagBySessionId,
      lastSessionTagByDirectory: existing!.lastSessionTagByDirectory ?? lastSessionTagByDirectory,
      lastAgentBySessionId: existing!.lastAgentBySessionId ?? lastAgentBySessionId,
      lastSandboxBySessionId: existing!.lastSandboxBySessionId,
      lastSeqBySessionId: existing!.lastSeqBySessionId,
    }, null, 2));
  } else if (existsSync(configuration.daemonStateFile)) {
    await unlink(configuration.daemonStateFile);
  }

  // Clean up lock file
  if (existsSync(configuration.daemonLockFile)) {
    try {
      await unlink(configuration.daemonLockFile);
    } catch {
      // Lock file might be held by running daemon, ignore error
    }
  }
}

/**
 * Acquire an exclusive lock file for the daemon.
 * The lock file proves the daemon is running and prevents multiple instances.
 * Returns the file handle to hold for the daemon's lifetime, or null if locked.
 */
export async function acquireDaemonLock(
  maxAttempts: number = 5,
  delayIncrementMs: number = 200
): Promise<FileHandle | null> {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      // O_EXCL ensures we only create if it doesn't exist (atomic lock acquisition)
      const fileHandle = await open(
        configuration.daemonLockFile,
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY
      );
      // Write PID to lock file for debugging
      await fileHandle.writeFile(String(process.pid));
      return fileHandle;
    } catch (error: any) {
      if (error.code === 'EEXIST') {
        // Lock file exists, check if process is still running
        try {
          const lockPid = readFileSync(configuration.daemonLockFile, 'utf-8').trim();
          if (lockPid && !isNaN(Number(lockPid))) {
            try {
              process.kill(Number(lockPid), 0); // Check if process exists
            } catch {
              // Process doesn't exist, remove stale lock
              unlinkSync(configuration.daemonLockFile);
              continue; // Retry acquisition
            }
          }
        } catch {
          // Can't read lock file, might be corrupted
        }
      }

      if (attempt === maxAttempts) {
        return null;
      }
      const delayMs = attempt * delayIncrementMs;
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
  }
  return null;
}

/**
 * Release daemon lock by closing handle and deleting lock file
 */
export async function releaseDaemonLock(lockHandle: FileHandle): Promise<void> {
  try {
    await lockHandle.close();
  } catch { }

  try {
    if (existsSync(configuration.daemonLockFile)) {
      unlinkSync(configuration.daemonLockFile);
    }
  } catch { }
}

//
// Profile Management
//

/**
 * Get all profiles from settings
 */
export async function getProfiles(): Promise<AIBackendProfile[]> {
  const settings = await readSettings();
  return settings.profiles || [];
}

/**
 * Get a specific profile by ID
 */
export async function getProfile(profileId: string): Promise<AIBackendProfile | null> {
  const settings = await readSettings();
  return settings.profiles.find(p => p.id === profileId) || null;
}

/**
 * Get the active profile
 */
export async function getActiveProfile(): Promise<AIBackendProfile | null> {
  const settings = await readSettings();
  if (!settings.activeProfileId) return null;
  return settings.profiles.find(p => p.id === settings.activeProfileId) || null;
}

/**
 * Set the active profile by ID
 */
export async function setActiveProfile(profileId: string): Promise<void> {
  await updateSettings(settings => ({
    ...settings,
    activeProfileId: profileId
  }));
}

/**
 * Update profiles (synced from happy app) with validation
 */
export async function updateProfiles(profiles: unknown[]): Promise<void> {
  // Validate all profiles using Zod schema
  const validatedProfiles = profiles.map(profile => validateProfile(profile));

  await updateSettings(settings => {
    // Preserve active profile ID if it still exists
    const activeProfileId = settings.activeProfileId;
    const activeProfileStillExists = activeProfileId && validatedProfiles.some(p => p.id === activeProfileId);

    return {
      ...settings,
      profiles: validatedProfiles,
      activeProfileId: activeProfileStillExists ? activeProfileId : undefined
    };
  });
}

/**
 * Get environment variables for a profile
 * Combines profile custom env vars with CLI-local cached env vars
 */
export async function getEnvironmentVariables(profileId: string): Promise<Record<string, string>> {
  const settings = await readSettings();
  const profile = settings.profiles.find(p => p.id === profileId);
  if (!profile) return {};

  // Start with profile's environment variables (new schema)
  const envVars: Record<string, string> = {};
  if (profile.environmentVariables) {
    profile.environmentVariables.forEach(envVar => {
      envVars[envVar.name] = envVar.value;
    });
  }

  // Override with CLI-local cached environment variables
  const localEnvVars = settings.localEnvironmentVariables[profileId] || {};
  Object.assign(envVars, localEnvVars);

  return envVars;
}

/**
 * Set environment variables for a profile in CLI-local cache
 */
export async function setEnvironmentVariables(profileId: string, envVars: Record<string, string>): Promise<void> {
  await updateSettings(settings => ({
    ...settings,
    localEnvironmentVariables: {
      ...settings.localEnvironmentVariables,
      [profileId]: envVars
    }
  }));
}

/**
 * Get a specific environment variable for a profile
 * Checks CLI-local cache first, then profile environment variables
 */
export async function getEnvironmentVariable(profileId: string, key: string): Promise<string | undefined> {
  const settings = await readSettings();

  // Check CLI-local cache first
  const localEnvVars = settings.localEnvironmentVariables[profileId] || {};
  if (localEnvVars[key] !== undefined) {
    return localEnvVars[key];
  }

  // Fall back to profile environment variables (new schema)
  const profile = settings.profiles.find(p => p.id === profileId);
  if (profile?.environmentVariables) {
    const envVar = profile.environmentVariables.find(env => env.name === key);
    if (envVar) {
      return envVar.value;
    }
  }

  return undefined;
}

// ---------------------------------------------------------------------------
// Session PID mapping: CLI writes sessionId to ~/.happy/session-pids/<pid>
// so daemon list can show which process manages which session.
// ---------------------------------------------------------------------------

const SESSION_PIDS_DIR = 'session-pids';

function getSessionPidsDir(): string {
  return join(configuration.happyHomeDir, SESSION_PIDS_DIR);
}

export function writeSessionPidFile(sessionId: string): void {
  try {
    const dir = getSessionPidsDir();
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    const path = join(dir, String(process.pid));
    writeFileSync(path, sessionId, 'utf8');
  } catch (e) {
    logger.debug('[persistence] writeSessionPidFile failed:', e);
  }
}

export function removeSessionPidFile(): void {
  try {
    const path = join(getSessionPidsDir(), String(process.pid));
    if (existsSync(path)) {
      unlinkSync(path);
    }
  } catch {
    // ignore
  }
}

export async function readSessionPidMapping(): Promise<Map<number, string>> {
  const out = new Map<number, string>();
  const dir = getSessionPidsDir();
  if (!existsSync(dir)) return out;
  try {
    const names = await readdir(dir);
    for (const name of names) {
      const pid = parseInt(name, 10);
      if (String(pid) !== name || pid <= 0) continue;
      try { process.kill(pid, 0); } catch { continue; }
      const path = join(dir, name);
      const sessionId = readFileSync(path, 'utf8').trim();
      if (sessionId) out.set(pid, sessionId);
    }
  } catch { /* ignore */ }
  return out;
}
