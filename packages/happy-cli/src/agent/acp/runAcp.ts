import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { ApiClient } from '@/api/api';
import type { ApiSessionClient } from '@/api/apiSession';
import { getUserMessageText } from '@/api/types';
import type { UserMessage, Metadata } from '@/api/types';
import type { AgentBackend, AgentMessage, StartSessionResult } from '@/agent/core';
import { AcpBackend, type AcpPermissionHandler } from './AcpBackend';
import { AcpCursorBackend } from './AcpCursorBackend';
import { DefaultTransport } from '@/agent/transport';
import { AcpSessionManager } from './AcpSessionManager';
import { AntigravityBackgroundTasks } from './antigravityTasks';
import { reconcileSubagentRecords } from '@/api/subagents';
import type { SessionEnvelope } from '@slopus/happy-wire';
import { logger } from '@/ui/logger';
import { MessageQueue2 } from '@/utils/MessageQueue2';
import { hashObject } from '@/utils/deterministicJson';
import { Credentials, readSettings, writeSessionPidFile, removeSessionPidFile, getProfileEnvironmentVariables } from '@/persistence';
import { initialMachineMetadata } from '@/daemon/run';
import { createSessionMetadata } from '@/utils/createSessionMetadata';
import { setupOfflineReconnection } from '@/utils/setupOfflineReconnection';
import { notifyDaemonSessionStarted } from '@/daemon/controlClient';
import { startUnixSocketClient, reportLanDelivery, resolveDaemonProfile } from '@/daemon/unixSocketClient';
import { registerKillSessionHandler } from '@/claude/registerKillSessionHandler';
import { startHappyServer } from '@/claude/utils/startHappyServer';
import { BridgeSessionAdapter } from '@/bridge/adapter';
import { createBridgeTurnDeduper } from '@/bridge/dedupe';
import { formatBridgeTurnText, readBridgeTurnMeta } from '@/bridge/protocol';
import type { BridgeInboundTurn } from '@/bridge/types';
import { createMemoryServiceBridge, memoryInstructionsForSession, memoryScopeInputForSession } from '@/memory/tools';
import { projectPath } from '@/projectPath';
import { configuration } from '@/configuration';
import {
  applyNetworkProxyPolicy,
  networkProxySettled,
  profileEnvChanged,
  reassertNetworkProxy,
  resetNetworkProxyPolicy,
  stripNetworkProxyKeys,
} from '@/utils/networkProxy';
import {
  applyProfileEnvToProcess,
  initialProfileIdFromEnv,
  isProfileManagedEnvKey,
  mergeProfileIntoEnv,
} from '@/utils/profileEnv';
import { readProfileAgyAuth, readProfileAgyAuthAccountId, writeProfileAgyAuth } from './profileAgyAuth';
import { ensureFreshAgyAuth, materializeAgyAuthForSession } from './agyAuthStore';
import {
  GROK_OAUTH_SCOPE,
  grokAuthFilePath,
  profileGrokHomeDir,
  readGrokAuthRecordFile,
  readProfileGrokAuth,
  readProfileGrokAuthAccountId,
  writeGrokAuthRecordFile,
  type GrokAuthRecord,
} from './profileGrokAuth';
import { ensureFreshGrokAuth, materializeGrokAuthForSession } from './grokAuthStore';
import { readAcpSessionRef, writeAcpSessionRef } from './sessionRef';
import { initialLegacySmartProfileId, isLegacySmartProfileAutoTurn, resolveLegacySmartProfileSelection } from '@/smartProfile/legacy';
import { BasePermissionHandler, type PermissionResult } from '@/utils/BasePermissionHandler';
import { connectionState } from '@/utils/serverConnectionErrors';
import {
  extractConfigOptionsFromPayload,
  extractCurrentModeIdFromPayload,
  extractModeStateFromPayload,
  extractModelStateFromPayload,
  mergeAcpSessionConfigIntoMetadata,
} from './sessionConfigMetadata';
import type { SessionConfigOption, SessionModeState, SessionModelState } from '@agentclientprotocol/sdk';

/** Turn timeout must exceed the per-tool-call timeout (CursorTransport uses 10 min). */
const TURN_TIMEOUT_MS = 30 * 60 * 1000;
const ACP_EVENT_PREVIEW_CHARS = 240;
const ACP_RAW_PREVIEW_CHARS = 2000;
const ACP_COLOR_RESET = '\u001b[0m';
const ACP_LOG_COLORS = {
  muted: '\u001b[90m',
  error: '\u001b[31m',
  incoming: '\u001b[32m',
  outgoing: '\u001b[34m',
  tool: '\u001b[38;5;208m',
} as const;

type AcpLogKind = keyof typeof ACP_LOG_COLORS;
type AcpFormattedLog = {
  kind: AcpLogKind;
  text: string;
};

function shouldUseColoredAcpLogs(): boolean {
  if (process.env.FORCE_COLOR === '0') {
    return false;
  }
  if (process.env.FORCE_COLOR !== undefined) {
    return true;
  }
  return process.stdout.isTTY === true || process.stderr.isTTY === true;
}

function formatAcpTime(date: Date = new Date()): string {
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  return `${hours}:${minutes}`;
}

function colorizeAcpLine(kind: AcpLogKind, line: string): string {
  if (!shouldUseColoredAcpLogs()) {
    return line;
  }
  return `${ACP_LOG_COLORS[kind]}${line}${ACP_COLOR_RESET}`;
}

function logAcp(kind: AcpLogKind, message: string): void {
  const line = `[${formatAcpTime()}] ${message}`;
  console.log(colorizeAcpLine(kind, line));
}

function toSingleLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function truncateForConsole(text: string, limit: number): string {
  if (text.length <= limit) {
    return text;
  }
  return `${text.slice(0, limit)}...`;
}

function formatUnknownForConsole(value: unknown, limit: number): string {
  let serialized = '';
  if (typeof value === 'string') {
    serialized = value;
  } else {
    try {
      serialized = JSON.stringify(value);
    } catch {
      serialized = String(value);
    }
  }
  return truncateForConsole(toSingleLine(serialized), limit);
}

function formatTextForConsole(text: string): string {
  return JSON.stringify(truncateForConsole(toSingleLine(text), ACP_EVENT_PREVIEW_CHARS));
}

function formatOptionalDetail(text: string | null | undefined, limit = ACP_EVENT_PREVIEW_CHARS): string {
  if (!text) {
    return '';
  }
  return ` - ${truncateForConsole(toSingleLine(text), limit)}`;
}

function extractThinkingText(payload: unknown): string {
  if (typeof payload === 'string') {
    return payload;
  }
  if (payload && typeof payload === 'object' && typeof (payload as { text?: unknown }).text === 'string') {
    return (payload as { text: string }).text;
  }
  return '';
}

function formatAcpMessageForFrontend(agentName: string, msg: AgentMessage, detailed: boolean): AcpFormattedLog | null {
  switch (msg.type) {
    case 'status':
      return null;
    case 'model-output': {
      const text = msg.textDelta ?? msg.fullText ?? '';
      return {
        kind: 'outgoing',
        text: `Outgoing message: ${formatTextForConsole(text)}`,
      };
    }
    case 'tool-call': {
      const desc = (msg as { description?: string }).description;
      const titleLine = typeof desc === 'string' && desc ? ` title="${desc}"` : '';
      return {
        kind: 'tool',
        text: `Tool: ${msg.toolName} started (callId=${msg.callId})${titleLine}`,
      };
    }
    case 'tool-result':
      return {
        kind: 'tool',
        text: `Tool: ${msg.toolName} completed (callId=${msg.callId})`,
      };
    case 'permission-request':
      if (!detailed) {
        return null;
      }
      return {
        kind: 'muted',
        text: `Outgoing permission request from ${agentName}: id=${msg.id} reason=${msg.reason}`,
      };
    case 'permission-response':
      if (!detailed) {
        return null;
      }
      return {
        kind: 'muted',
        text: `Outgoing permission response from ${agentName}: id=${msg.id} approved=${msg.approved}`,
      };
    case 'fs-edit':
      if (!detailed) {
        return null;
      }
      return {
        kind: 'muted',
        text: `Outgoing fs edit from ${agentName}: description=${formatTextForConsole(msg.description)}`,
      };
    case 'terminal-output':
      if (!detailed) {
        return null;
      }
      return {
        kind: 'muted',
        text: `Outgoing terminal output from ${agentName}: text=${formatTextForConsole(msg.data)}`,
      };
    case 'event': {
      if (msg.name === 'thinking') {
        const thinkingText = extractThinkingText(msg.payload);
        return {
          kind: 'muted',
          text: `Thinking: ${formatTextForConsole(thinkingText)}`,
        };
      }
      if (!detailed) {
        return null;
      }
      return {
        kind: 'muted',
        text: `Outgoing event from ${agentName}: name=${msg.name} payload=${formatUnknownForConsole(msg.payload, ACP_EVENT_PREVIEW_CHARS)}`,
      };
    }
    case 'token-count':
      if (!detailed) {
        return null;
      }
      return {
        kind: 'muted',
        text: `Outgoing token count from ${agentName}: data=${formatUnknownForConsole(msg, ACP_EVENT_PREVIEW_CHARS)}`,
      };
    case 'exec-approval-request':
      if (!detailed) {
        return null;
      }
      return {
        kind: 'muted',
        text: `Outgoing exec approval request from ${agentName}: callId=${msg.call_id}`,
      };
    case 'patch-apply-begin':
      if (!detailed) {
        return null;
      }
      return {
        kind: 'muted',
        text: `Outgoing patch apply begin from ${agentName}: callId=${msg.call_id} autoApproved=${msg.auto_approved === true}`,
      };
    case 'patch-apply-end':
      if (!detailed) {
        return null;
      }
      return {
        kind: 'muted',
        text: `Outgoing patch apply end from ${agentName}: callId=${msg.call_id} success=${msg.success}`,
      };
    default:
      return null;
  }
}

function formatEnvelopeForServerLog(agentName: string, envelope: SessionEnvelope): AcpFormattedLog {
  if (envelope.ev.t === 'text') {
    const thinkingPrefix = envelope.ev.thinking ? 'thinking' : 'text';
    return {
      kind: 'incoming',
      text: `Incoming ${thinkingPrefix} prompt for ${agentName}: ${formatUnknownForConsole(envelope.ev.text, ACP_EVENT_PREVIEW_CHARS)}`,
    };
  }
  if (envelope.ev.t === 'tool-call-start') {
    const title = (envelope.ev as { title?: string }).title ?? '';
    const description = (envelope.ev as { description?: string }).description ?? '';
    const titleDesc = title || description ? ` title="${title || description}"` : '';
    return {
      kind: 'tool',
      text: `Tool start sent to server from ${agentName}: tool=${envelope.ev.name} callId=${envelope.ev.call}${titleDesc} args=${formatUnknownForConsole(envelope.ev.args, ACP_EVENT_PREVIEW_CHARS)}`,
    };
  }
  if (envelope.ev.t === 'tool-call-end') {
    return {
      kind: 'tool',
      text: `Tool end sent to server from ${agentName}: callId=${envelope.ev.call}`,
    };
  }
  if (envelope.ev.t === 'turn-start') {
    return {
      kind: 'incoming',
      text: `Incoming turn start for ${agentName}`,
    };
  }
  if (envelope.ev.t === 'turn-end') {
    return {
      kind: 'incoming',
      text: `Incoming turn end for ${agentName}: status=${envelope.ev.status}`,
    };
  }
  return {
    kind: 'incoming',
    text: `Incoming ${envelope.ev.t} for ${agentName}: ${formatUnknownForConsole(envelope.ev, ACP_EVENT_PREVIEW_CHARS)}`,
  };
}

type AcpSwitchMode = {
  permissionMode?: string;
  model?: string | null;
  effort?: string | null;
  /** Profile fields only when this message states them. */
  profileId?: string | null;
  profileIdProvided?: boolean;
  smartProfileId?: string | null;
  smartProfileIdProvided?: boolean;
  smartProfileTier?: string | null;
  smartProfileSelectionMode?: 'human' | 'auto';
  profileEnvironmentVariables?: Record<string, string>;
  profileEnvFallback?: boolean;
  profileProxyViaRelay?: boolean;
};

type AcpSelectableOption = {
  code: string;
  value: string;
};

type AcpConfigSelector = {
  configId: string;
  currentCode: string;
  options: AcpSelectableOption[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object';
}

function isSelectValue(value: unknown): value is { value: string; name: string } {
  return isRecord(value) && typeof value.value === 'string' && typeof value.name === 'string';
}

function isSelectGroup(value: unknown): value is { options: unknown[] } {
  return isRecord(value) && Array.isArray(value.options);
}

function flattenSelectOptions(options: unknown): AcpSelectableOption[] {
  if (!Array.isArray(options)) {
    return [];
  }

  const flattened: AcpSelectableOption[] = [];

  for (const entry of options) {
    if (isSelectValue(entry)) {
      flattened.push({ code: entry.value, value: entry.name });
      continue;
    }
    if (isSelectGroup(entry)) {
      for (const grouped of entry.options) {
        if (!isSelectValue(grouped)) {
          continue;
        }
        flattened.push({ code: grouped.value, value: grouped.name });
      }
    }
  }

  return flattened;
}

function matchesConfigCategoryFallback(
  option: SessionConfigOption,
  category: 'mode' | 'model' | 'thought_level',
): boolean {
  const id = normalizeComparable(option.id);
  const name = normalizeComparable(option.name);
  const tokens = (value: string) => value.split(/[^a-z0-9]+/).filter(Boolean);
  const hasToken = (words: readonly string[]) =>
    tokens(id).some((token) => words.includes(token))
    || tokens(name).some((token) => words.includes(token));

  if (category === 'model') {
    return hasToken(['model', 'models']);
  }
  if (category === 'thought_level') {
    return hasToken(['thought', 'thoughts', 'effort', 'efforts', 'reasoning']);
  }
  return hasToken(['mode', 'modes', 'permission', 'permissions']);
}

function extractConfigSelector(
  configOptions: SessionConfigOption[],
  category: 'mode' | 'model' | 'thought_level',
): AcpConfigSelector | null {
  const selectable = configOptions.filter((option) => option.type === 'select');

  // Prefer an explicit category match before any heuristic. Providers such as Antigravity
  // publish `model` before `mode`; a substring heuristic like `"model".includes("mode")` would
  // otherwise select the model option as the permission-mode selector.
  const exact = selectable.find((option) => option.category === category);
  const option = exact ?? selectable.find((candidate) =>
    !candidate.category && matchesConfigCategoryFallback(candidate, category),
  );
  if (!option) {
    return null;
  }
  return {
    configId: option.id,
    currentCode: option.currentValue,
    options: flattenSelectOptions(option.options),
  };
}

function normalizeComparable(value: string): string {
  return value.trim().toLowerCase();
}

/**
 * Antigravity's legacy `models` list names effort-suffixed variants (`gemini-3.1-pro-low`) while
 * its `model` config option takes the base model and a separate `thought_level`. A request that
 * still names a variant is split so both settings can be applied.
 */
export function splitAgyModelEffort(
  agentName: string,
  model: string,
): { model: string; effort?: string } {
  if (agentName !== 'agy' && agentName !== 'antigravity') {
    return { model };
  }
  const match = model.match(/^(.*)-(low|medium|high|xhigh)$/);
  if (!match) {
    return { model };
  }
  return { model: match[1], effort: match[2] };
}

function resolveRequestedCode(options: AcpSelectableOption[], requested: string): string | null {
  for (const option of options) {
    if (option.code === requested || option.value === requested) {
      return option.code;
    }
  }

  const normalizedRequested = normalizeComparable(requested);
  for (const option of options) {
    if (normalizeComparable(option.code) === normalizedRequested || normalizeComparable(option.value) === normalizedRequested) {
      return option.code;
    }
  }

  return null;
}

function buildPermissionModeCandidates(agentName: string, requestedMode: string): string[] {
  const trimmed = requestedMode.trim();
  if (!trimmed) {
    return [];
  }

  const unique = new Set<string>([trimmed]);
  const normalized = normalizeComparable(trimmed);

  // Cursor ACP often advertises mode IDs that differ from App keys:
  // App sends `default | plan | ask | force` while ACP mode options are commonly
  // `agent | plan | ask` (or `code` as an "agent/code" equivalent).
  if (agentName === 'cursor') {
    if (normalized === 'default') {
      unique.add('agent');
      unique.add('code');
    } else if (
      normalized === 'force' ||
      normalized === 'bypasspermissions' ||
      normalized === 'yolo' ||
      normalized === 'safe-yolo'
    ) {
      unique.add('agent');
      unique.add('code');
      unique.add('default');
    } else if (normalized === 'acceptedits') {
      unique.add('code');
      unique.add('agent');
      unique.add('default');
    } else if (normalized === 'read-only') {
      unique.add('ask');
      unique.add('plan');
    }
  }

  // Antigravity advertises `accept-edits` while the App's key is `acceptEdits`. It has no
  // ACP-level yolo mode: `auto` is gated on an OS terminal sandbox this account does not have.
  // Happy answers a yolo session's permission requests itself (isAcpAutoApproveMode), and
  // `safe-yolo` keeps asking for commands while accepting edits, which is `accept-edits`.
  if (agentName === 'agy' || agentName === 'antigravity') {
    if (
      normalized === 'acceptedits' ||
      normalized === 'bypasspermissions' ||
      normalized === 'yolo' ||
      normalized === 'safe-yolo'
    ) {
      unique.add('accept-edits');
    }
  }

  return Array.from(unique);
}

function resolveRequestedCodeWithCandidates(
  options: AcpSelectableOption[],
  candidates: string[],
): string | null {
  for (const candidate of candidates) {
    const resolved = resolveRequestedCode(options, candidate);
    if (resolved) {
      return resolved;
    }
  }
  return null;
}

function resolveRequestedLegacyModeCode(modes: SessionModeState, requested: string): string | null {
  for (const mode of modes.availableModes) {
    if (mode.id === requested || mode.name === requested) {
      return mode.id;
    }
  }

  const normalizedRequested = normalizeComparable(requested);
  for (const mode of modes.availableModes) {
    if (normalizeComparable(mode.id) === normalizedRequested || normalizeComparable(mode.name) === normalizedRequested) {
      return mode.id;
    }
  }

  return null;
}

function resolveRequestedLegacyModelCode(models: SessionModelState, requested: string): string | null {
  for (const model of models.availableModels) {
    if (model.modelId === requested || model.name === requested) {
      return model.modelId;
    }
  }

  const normalizedRequested = normalizeComparable(requested);
  for (const model of models.availableModels) {
    if (normalizeComparable(model.modelId) === normalizedRequested || normalizeComparable(model.name) === normalizedRequested) {
      return model.modelId;
    }
  }

  return null;
}

/**
 * Permission modes where Happy approves every tool call without asking the App.
 *
 * ACP agents have no common yolo mode: Cursor exposes `force`, while Antigravity advertises only
 * `default`/`accept-edits`/`plan` and rejects `yolo` and `bypass-permissions`. Approving at the
 * permission handler is what makes the App's yolo key mean the same thing on every agent, and it
 * keeps working mid-session because the mode travels with each user message.
 */
export function isAcpAutoApproveMode(mode: string | undefined): boolean {
  if (!mode) {
    return false;
  }
  const normalized = mode.trim().toLowerCase();
  return normalized === 'force' || normalized === 'yolo' || normalized === 'bypasspermissions';
}

class GenericAcpPermissionHandler extends BasePermissionHandler implements AcpPermissionHandler {
  private readonly logPrefix: string;
  private readonly getCurrentPermissionMode: (() => string | undefined) | undefined;

  constructor(
    session: ApiSessionClient,
    agentName: string,
    getCurrentPermissionMode?: () => string | undefined,
  ) {
    super(session);
    this.logPrefix = `[${agentName}]`;
    this.getCurrentPermissionMode = getCurrentPermissionMode;
  }

  protected getLogPrefix(): string {
    return this.logPrefix;
  }

  async handleToolCall(toolCallId: string, toolName: string, input: unknown): Promise<PermissionResult> {
    const mode = this.getCurrentPermissionMode?.();
    if (isAcpAutoApproveMode(mode)) {
      logger.debug(`${this.logPrefix} Auto-approving tool (${mode} mode): ${toolName} (${toolCallId})`);
      return { decision: 'approved_for_session' };
    }

    return new Promise<PermissionResult>((resolve, reject) => {
      this.pendingRequests.set(toolCallId, {
        resolve,
        reject,
        toolName,
        input,
      });
      this.addPendingRequestToState(toolCallId, toolName, input);
      logger.debug(`${this.logPrefix} Permission request sent for tool: ${toolName} (${toolCallId})`);
    });
  }
}

type PendingTurn = {
  resolve: () => void;
  reject: (err: Error) => void;
  timeout: NodeJS.Timeout;
};

function resolveSessionFlavor(agentName: string): 'gemini' | 'agy' | 'opencode' | 'grok' | 'acp-cursor' | 'acp' {
  if (agentName === 'gemini') {
    return 'gemini';
  }
  if (agentName === 'grok') {
    return 'grok';
  }
  // Antigravity is the Gemini-family harness, but keeps its own flavor so the App can show the
  // Antigravity label and its `low`/`high` effort scale.
  if (agentName === 'agy' || agentName === 'antigravity') {
    return 'agy';
  }
  if (agentName === 'opencode') {
    return 'opencode';
  }
  if (agentName === 'cursor') {
    return 'acp-cursor';
  }
  return 'acp';
}

export interface RunAcpOptions {
  credentials: Credentials;
  agentName: string;
  command?: string;
  args?: string[];
  startedBy?: 'daemon' | 'terminal';
  verbose?: boolean;
  /** Explicit session tag to resume when daemon respawns this ACP process. */
  resumeSessionTag?: string;
  resumeAfterSeq?: number;
  /** When set, use this backend instead of spawning AcpBackend from command/args. */
  backend?: import('@/agent/core').AgentBackend;
  /** Custom transport handler; used when backend is not provided. Defaults to DefaultTransport. */
  transportHandler?: import('@/agent/transport').TransportHandler;
}

export async function runAcp(opts: RunAcpOptions): Promise<void> {
  const verbose = opts.verbose === true;
  const isAntigravity = opts.agentName === 'agy' || opts.agentName === 'antigravity';
  const isGrok = opts.agentName === 'grok';
  // When daemon restarts an acp-cursor session, it passes --resume-session-tag so we
  // reconnect to the same server session instead of creating a new one.
  const sessionTag = opts.resumeSessionTag?.trim() || randomUUID();
  connectionState.setBackend(opts.agentName);
  let currentSmartProfileId: string | null = initialLegacySmartProfileId();

  // The environment the daemon gave this process is the baseline a cleared profile returns to,
  // and the snapshot the first message is compared against (the App resends the active profile).
  const spawnProfileEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && isProfileManagedEnvKey(key)) {
      spawnProfileEnv[key] = value;
    }
  }
  for (const key of (process.env.HAPPY_PROFILE_ENV_KEYS ?? '').split(',')) {
    const name = key.trim();
    const value = name ? process.env[name] : undefined;
    if (name && value !== undefined) {
      spawnProfileEnv[name] = value;
    }
  }
  let currentProfileId: string | null = initialProfileIdFromEnv() ?? null;
  let currentProfileEnv: Record<string, string> = { ...spawnProfileEnv };
  let currentViaRelay: boolean | null = process.env.HAPPY_PROXY_VIA_RELAY === undefined
    ? null
    : process.env.HAPPY_PROXY_VIA_RELAY === '1';

  // A profile's route has to be in this process's environment before the agent is spawned: the
  // agent inherits it, and a profile that selected a route must not dial the model directly.
  applyNetworkProxyPolicy({}, { label: sessionTag });
  await networkProxySettled();

  // A profile's Antigravity Google login is referenced by its account document. Materialise the
  // shared token into a per-session Gemini directory and point `agy acp` at it; the profile
  // credential is the whole login, so any inherited Gemini API key is removed so ACP does not
  // prefer it. Legacy inline AGY_AUTH_JSON profiles remain readable during rollout.
  const agyAuthRuntime = (() => {
    const encryption = opts.credentials.encryption;
    const base = {
      happyHomeDir: configuration.happyHomeDir,
      relayUrl: configuration.relayUrl ?? process.env.HAPPY_RELAY_URL ?? null,
    };
    if (encryption.type === 'dataKey' && encryption.signPublicKey) {
      return {
        ...base,
        machineKey: encryption.machineKey,
        accountSigningPublicKey: encryption.signPublicKey,
      };
    }
    return base;
  })();
  const baseBackendArgs = opts.args ?? [];
  let agyBackendArgs: string[] | undefined;
  let stopAgyAuthWatch: (() => void) | null = null;
  const configureAntigravityAuth = async (): Promise<boolean> => {
    if (opts.agentName !== 'agy' && opts.agentName !== 'antigravity') {
      return false;
    }
    const previousArgs = agyBackendArgs;
    const accountId = readProfileAgyAuthAccountId(process.env);
    if (accountId) {
      const ensured = await ensureFreshAgyAuth({
        accountId,
        ...agyAuthRuntime,
      });
      stopAgyAuthWatch?.();
      const materialized = materializeAgyAuthForSession({
        sessionKey: sessionTag,
        accountId,
        tokenJson: ensured.tokenJson,
        ...agyAuthRuntime,
      });
      stopAgyAuthWatch = materialized.stop;
      delete process.env.GEMINI_API_KEY;
      delete process.env.GOOGLE_GEMINI_BASE_URL;
      delete process.env.AGY_ADC_AUTH;
      delete process.env.AGY_AUTH_JSON;
      delete process.env.AGY_AUTH_SAVED_AT;
      process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = '1';
      agyBackendArgs = [`--gemini_dir=${materialized.geminiDir}`, ...baseBackendArgs];
      logger.info(`[${opts.agentName}] Google login — gemini dir at ${materialized.geminiDir}`);
    } else {
      const agyAuth = readProfileAgyAuth(process.env);
      if (agyAuth) {
        stopAgyAuthWatch?.();
        stopAgyAuthWatch = null;
        const geminiDir = writeProfileAgyAuth(configuration.happyHomeDir, sessionTag, agyAuth);
        delete process.env.GEMINI_API_KEY;
        delete process.env.GOOGLE_GEMINI_BASE_URL;
        delete process.env.AGY_ADC_AUTH;
        process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = '1';
        agyBackendArgs = [`--gemini_dir=${geminiDir}`, ...baseBackendArgs];
        logger.info(`[${opts.agentName}] Google login — gemini dir at ${geminiDir}`);
      } else {
        stopAgyAuthWatch?.();
        stopAgyAuthWatch = null;
        delete process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE;
        agyBackendArgs = undefined;
      }
    }
    return JSON.stringify(previousArgs) !== JSON.stringify(agyBackendArgs);
  };
  let stopGrokAuthWatch: (() => void) | null = null;
  const configureGrokAuth = async (): Promise<boolean> => {
    if (opts.agentName !== 'grok') return false;
    const previousHome = process.env.GROK_HOME;
    const accountId = readProfileGrokAuthAccountId(process.env);
    if (accountId) {
      let record: GrokAuthRecord | undefined;
      try {
        record = (await ensureFreshGrokAuth({
          accountId,
          ...agyAuthRuntime,
          ...(process.env.HAPPY_PROXY_ROUTE ? { routeName: process.env.HAPPY_PROXY_ROUTE } : {}),
        })).record;
      } catch (error) {
        record = readGrokAuthRecordFile(grokAuthFilePath(configuration.happyHomeDir, accountId)) ?? undefined;
        if (!record) {
          throw new Error(
            `Grok account login is unavailable: ${error instanceof Error ? error.message : String(error)}. Sign in again in the profile editor.`,
          );
        }
      }
      stopGrokAuthWatch?.();
      const materialized = materializeGrokAuthForSession({
        accountId,
        sessionKey: sessionTag,
        record,
        ...agyAuthRuntime,
      });
      stopGrokAuthWatch = materialized.stop;
      process.env.GROK_HOME = materialized.grokHome;
      delete process.env.XAI_API_KEY;
      delete process.env.GROK_API_KEY;
      delete process.env.GROK_AUTH_ACCOUNT_ID;
      delete process.env.GROK_AUTH_JSON;
      delete process.env.GROK_AUTH_SAVED_AT;
      logger.info(`[${opts.agentName}] Grok OAuth login — GROK_HOME at ${materialized.grokHome}`);
    } else {
      const inline = readProfileGrokAuth(process.env);
      if (inline) {
        try {
          const parsed = JSON.parse(inline.authJson) as Record<string, unknown>;
          const candidate = parsed[GROK_OAUTH_SCOPE];
          if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) throw new Error('missing OAuth scope');
          stopGrokAuthWatch?.();
          stopGrokAuthWatch = null;
          const grokHome = profileGrokHomeDir(configuration.happyHomeDir, `${sessionTag}-grok-inline`);
          writeGrokAuthRecordFile(join(grokHome, 'auth.json'), candidate as GrokAuthRecord);
          process.env.GROK_HOME = grokHome;
          delete process.env.XAI_API_KEY;
          delete process.env.GROK_API_KEY;
          delete process.env.GROK_AUTH_ACCOUNT_ID;
          delete process.env.GROK_AUTH_JSON;
          delete process.env.GROK_AUTH_SAVED_AT;
        } catch {
          stopGrokAuthWatch?.();
          stopGrokAuthWatch = null;
          delete process.env.GROK_HOME;
          delete process.env.GROK_AUTH_JSON;
          delete process.env.GROK_AUTH_SAVED_AT;
        }
      } else {
        stopGrokAuthWatch?.();
        stopGrokAuthWatch = null;
      }
    }
    return previousHome !== process.env.GROK_HOME;
  };
  await configureAntigravityAuth();
  await configureGrokAuth();

  const api = await ApiClient.create(opts.credentials);
  const settings = await readSettings();
  if (!settings?.machineId) {
    throw new Error('No machine ID found in settings');
  }

  const { state, metadata: baseMetadata } = createSessionMetadata({
    flavor: resolveSessionFlavor(opts.agentName),
    machineId: settings.machineId,
    startedBy: opts.startedBy,
    sessionTag,
    sandbox: settings.sandboxConfig,
  });

  // Initial permission/model from App (daemon passes via env when spawning cursor-acp)
  const initialPermissionMode = opts.agentName === 'cursor' ? process.env.HAPPY_CURSOR_INITIAL_PERMISSION_MODE?.trim() || undefined : undefined;
  const initialModel = opts.agentName === 'cursor' ? (process.env.HAPPY_CURSOR_INITIAL_MODEL?.trim() || undefined) : undefined;
  const metadata: Metadata = {
    ...baseMetadata,
    ...(initialPermissionMode ? { currentOperatingModeCode: initialPermissionMode } : {}),
    ...(initialModel ? { currentModelCode: initialModel } : {}),
  };
  const memoryInstructions = memoryInstructionsForSession({
    sessionUid: metadata.sessionUid,
    sessionTag,
    workspacePath: process.cwd(),
    projectPath: metadata.projectPath,
    branchName: metadata.branchName,
    isWorktree: metadata.isWorktree,
    machineId: metadata.machineId,
    host: metadata.host,
  });
  const daemonMetadata: Metadata = {
    ...metadata,
    hostPid: process.pid,
    sessionTag,
  };
  let session: ApiSessionClient;
  let reportToDaemonInterval: ReturnType<typeof setInterval> | null = null;
  const currentDaemonMetadata = (): Metadata => ({
    ...daemonMetadata,
    ...(session?.getMetadata?.() ?? {}),
    ...(Object.prototype.hasOwnProperty.call(metadata, 'profileId')
      ? { profileId: metadata.profileId }
      : {}),
    hostPid: process.pid,
    sessionTag,
  });
  const reportSessionToDaemon = (sessionId: string) => {
    notifyDaemonSessionStarted(sessionId, currentDaemonMetadata(), reportIdentity).catch((err) =>
      logger.debug('[acp] Failed to report session to daemon:', err)
    );
  };

  // When started by the daemon, the machine is already registered — skip the redundant call.
  // Otherwise, parallelize machine registration and session creation since they are independent.
  const localFirstSupported = opts.startedBy === 'daemon' && process.env.HAPPY_LOCAL_FIRST === '1';
  const serverAnswer = api.getOrCreateSession({ tag: sessionTag, site: settings.machineId, metadata, state });
  let response: Awaited<typeof serverAnswer>;
  if (localFirstSupported) {
    // The daemon has already minted the tag/uid and the create transaction is durable. Start
    // from the local identity instead of waiting for a server round trip; the daemon's own
    // server sink replays create/messages later. The background answer only settles the
    // server id/seq for a process that later adopts it.
    response = api.loadLocalSession({
      tag: sessionTag,
      site: settings.machineId,
      metadata,
      state,
    });
    serverAnswer.catch((error: unknown) => {
      logger.debug('[acp] Server create still pending for the local-first session:', error);
    });
  } else {
    [, response] = await Promise.all([
      opts.startedBy === 'daemon'
        ? Promise.resolve(null)
        : api.getOrCreateMachine({ machineId: settings.machineId, metadata: initialMachineMetadata }),
      serverAnswer,
    ]);
  }
  if (response) {
    logAcp('muted', `Happy Session ID: ${response.id}`);
  }
  const reportIdentity: {
    sessionTag: string;
    sessionUid?: string;
    serverSessionId?: string;
    localFirst?: boolean;
    adopted?: boolean;
  } = {
    sessionTag,
    ...(response?.sessionUid !== undefined ? { sessionUid: response.sessionUid } : {}),
    ...(response?.serverSessionId !== undefined ? { serverSessionId: response.serverSessionId } : {}),
    localFirst: response?.localFirst === true,
  };

  let permissionHandler: GenericAcpPermissionHandler;
  /** Re-seeds Antigravity activity state after local-first adoption (see below). */
  let resetAntigravityState: ((target: ApiSessionClient) => void) | null = null;
  /** Restores the last chosen permission mode when an existing session is adopted. */
  let restorePermissionModeFromMetadata: ((target: ApiSessionClient) => void) | null = null;
  // Forward reference so onSessionSwap can re-register the callback on the new session.
  let userMessageHandler: ((message: UserMessage) => void) | null = null;
  /**
   * The daemon's Unix-socket client, restarted when the session id changes (local-first → server
   * id). ACP sessions used to start without it: the daemon had liveness over HTTP but no state
   * mirror, the session never declared `lanSocket`, and the App stayed on the server channel.
   */
  const lanSocketRef: { stop: (() => void) | null } = { stop: null };
  const startLanSocket = () => {
    lanSocketRef.stop?.();
    session.updateAgentState((current) => ({ ...current, lanSocket: true }));
    lanSocketRef.stop = startUnixSocketClient({
      sessionId: session.sessionId,
      pid: process.pid,
      metadata,
      ...reportIdentity,
    }, () => reportSessionToDaemon(session.sessionId), (payload) => {
      const delivered = session.deliverLanUserMessage(payload);
      logger.debug(`[acp] LAN user message ${delivered ? 'routed' : 'rejected (did not decrypt)'}`);
      reportLanDelivery(payload.localId, delivered);
    }, (rpc) => {
      return session.rpcHandlerManager.handleRequest({
        method: `${session.sessionId}:${rpc.method}`,
        params: rpc.params ?? '',
      });
    }, () => session.getPresence());
  };
  const { session: initialSession, reconnectionHandle } = setupOfflineReconnection({
    api,
    sessionTag,
    metadata,
    state,
    response,
    serverAnswer,
    localFirst: response?.localFirst === true,
    site: settings.machineId,
    initialLastSeq: opts.resumeAfterSeq,
    onSessionSwap: (newSession) => {
      session = newSession;
      if (permissionHandler) {
        permissionHandler.updateSession(newSession);
      }
      if (userMessageHandler) {
        newSession.onUserMessage(userMessageHandler);
      }
      // Re-register run-specific RPC handlers so kill/abort work after reconnect.
      newSession.rpcHandlerManager.registerHandler('abort', handleAbort);
      registerKillSessionHandler(newSession.rpcHandlerManager, async () => {
        shouldExit = true;
        messageQueue.close();
        clearPendingTurn(new Error('Session terminated'));
        await handleAbort();
      });
      if (reportIdentity.localFirst === true) {
        reportIdentity.serverSessionId = newSession.sessionId;
        reportIdentity.adopted = true;
      }
      reportSessionToDaemon(newSession.sessionId);
      startLanSocket();
      resetAntigravityState?.(newSession);
      restorePermissionModeFromMetadata?.(newSession);
      if (reportToDaemonInterval === null) {
        reportToDaemonInterval = setInterval(() => reportSessionToDaemon(session.sessionId), 60_000);
      }
    },
  });
  session = initialSession;

  if (response) {
    reportSessionToDaemon(session.sessionId);
    reportToDaemonInterval = setInterval(() => reportSessionToDaemon(session.sessionId), 60_000);
  }

  const publishSubagent = (record: import('./AcpSessionManager').AcpSubagentSnapshot) => {
    session.updateSubagent({
      id: record.id,
      ...(record.taskCall !== undefined ? { taskCall: record.taskCall } : {}),
      ...(record.agentType !== undefined ? { agentType: record.agentType } : {}),
      ...(record.prompt !== undefined ? { prompt: record.prompt } : {}),
      ...(record.startModel !== undefined ? { startModel: record.startModel } : {}),
      ...(record.model !== undefined ? { model: record.model } : {}),
      description: record.description,
      status: record.status,
      startedAt: record.startedAt,
      updatedAt: record.updatedAt,
    });
  };

  permissionHandler = new GenericAcpPermissionHandler(session, opts.agentName, () => currentPermissionMode);
  const sessionManager = new AcpSessionManager({
    agentName: opts.agentName,
    onSubagent: publishSubagent,
  });
  const antigravityBackgroundTasks = isAntigravity
    ? new AntigravityBackgroundTasks((tasks) => {
        session.updateAgentState((state) => ({ ...state, backgroundTasks: tasks }));
      })
    : null;

  if (isAntigravity) {
    // A fresh process owns neither the previous process's background commands nor its running
    // sub-agents. Settled sub-agent history is kept; still-running records become interrupted.
    // The same reset runs again after local-first adoption because the real client's server state
    // replaces the pending row's state; active local work is republished after the reset.
    resetAntigravityState = (target) => {
      target.updateAgentState((state) => ({
        ...state,
        backgroundTasks: antigravityBackgroundTasks?.tasks() ?? [],
        subagents: reconcileSubagentRecords(state.subagents),
      }));
      for (const record of sessionManager.activeSubagentRecords()) {
        target.updateSubagent({
          id: record.id,
          ...(record.taskCall !== undefined ? { taskCall: record.taskCall } : {}),
          ...(record.agentType !== undefined ? { agentType: record.agentType } : {}),
          ...(record.prompt !== undefined ? { prompt: record.prompt } : {}),
          ...(record.startModel !== undefined ? { startModel: record.startModel } : {}),
          ...(record.model !== undefined ? { model: record.model } : {}),
          description: record.description,
          status: record.status,
          startedAt: record.startedAt,
          updatedAt: record.updatedAt,
        });
      }
    };
    resetAntigravityState(session);
  }
  const messageQueue = new MessageQueue2<AcpSwitchMode>((mode) => hashObject(mode));
  let currentPermissionMode: string | undefined = initialPermissionMode;
  let currentModel: string | null | undefined = initialModel ?? undefined;
  let currentEffort: string | null | undefined;
  /** True while a prompt is being sent/awaited, so a steering message can interrupt it. */
  let turnInFlight = false;
  let modeSelector: AcpConfigSelector | null = null;
  let modelSelector: AcpConfigSelector | null = null;
  let effortSelector: AcpConfigSelector | null = null;
  let legacyModes: SessionModeState | null = null;
  let legacyModels: SessionModelState | null = null;
  let appliedInitialPermissionMode = false;
  let appliedInitialModel = false;
  let sawSlashCommands = false;
  let sawModes = false;
  let sawModels = false;

  /**
   * Antigravity's `yolo` and `safe-yolo` are Happy-level modes put on top of ACP's
   * `accept-edits`. They must survive ACP's config updates and process restarts, because the
   * native config can only report `accept-edits`.
   */
  const virtualPermissionModeForMetadata = (mode: string | undefined): 'yolo' | 'safe-yolo' | undefined => {
    if (!isAntigravity) return undefined;
    const normalized = mode?.trim().toLowerCase();
    if (normalized === 'yolo') return 'yolo';
    if (normalized === 'safe-yolo') return 'safe-yolo';
    return undefined;
  };

  const canonicalGrokPermissionMode = (mode: string): string => {
    const trimmed = mode.trim();
    const normalized = trimmed.toLowerCase();
    if (normalized === 'yolo' || normalized === 'force') {
      return 'bypassPermissions';
    }
    return trimmed;
  };

  const persistPermissionModeMetadata = (mode: string): void => {
    if (!isAntigravity && !isGrok) return;
    const trimmed = mode.trim();
    if (!trimmed) return;
    if (isGrok) {
      const storedMode = canonicalGrokPermissionMode(trimmed);
      const dangerouslySkipPermissions = isAcpAutoApproveMode(trimmed);
      void session.updateMetadata((currentMetadata) =>
        currentMetadata.currentOperatingModeCode === storedMode
          && currentMetadata.dangerouslySkipPermissions === dangerouslySkipPermissions
          ? currentMetadata
          : {
              ...currentMetadata,
              currentOperatingModeCode: storedMode,
              dangerouslySkipPermissions,
            },
      ).catch((error) => logger.debug(`[${opts.agentName}] Failed to persist permission mode:`, error));
      return;
    }
    void session.updateMetadata((currentMetadata) =>
      currentMetadata.currentOperatingModeCode === mode
        ? currentMetadata
        : { ...currentMetadata, currentOperatingModeCode: mode },
    ).catch((error) => logger.debug(`[${opts.agentName}] Failed to persist permission mode:`, error));
  };

  const persistEffectivePermissionMode = (requestedMode: string, nativeMode: string | undefined): void => {
    const displayMode = virtualPermissionModeForMetadata(requestedMode) ?? virtualPermissionModeForMetadata(nativeMode) ?? nativeMode;
    if (displayMode) {
      persistPermissionModeMetadata(displayMode);
    }
  };

  const withActiveVirtualPermissionMode = (metadata: Metadata): Metadata => {
    const virtual = virtualPermissionModeForMetadata(currentPermissionMode);
    if (!virtual || metadata.currentOperatingModeCode === virtual) {
      return metadata;
    }
    return { ...metadata, currentOperatingModeCode: virtual };
  };

  const restorePermissionMode = (target: ApiSessionClient): void => {
    if ((!isAntigravity && !isGrok) || currentPermissionMode !== undefined) return;
    const metadata = target.getMetadata?.();
    const stored = metadata?.currentOperatingModeCode;
    if (typeof stored === 'string' && stored.trim().length > 0) {
      currentPermissionMode = isGrok ? canonicalGrokPermissionMode(stored) : stored.trim();
      logger.debug(`[${opts.agentName}] Restored permission mode from session metadata: ${currentPermissionMode}`);
      return;
    }
    if (isGrok && metadata?.dangerouslySkipPermissions === true) {
      currentPermissionMode = 'bypassPermissions';
      logger.debug(`[${opts.agentName}] Restored permission mode from session metadata: ${currentPermissionMode}`);
    }
  };
  restorePermissionModeFromMetadata = restorePermissionMode;
  restorePermissionModeFromMetadata(session);

  const bridgeTurns = createBridgeTurnDeduper();
  let bridgeAdapter: BridgeSessionAdapter | null = null;
  const enqueueBridgeTurn = (turn: BridgeInboundTurn): boolean => {
    if (!bridgeTurns.isNew(turn.msgId)) {
      logger.debug(`[${opts.agentName}] Bridge turn ${turn.msgId} already queued; duplicate ignored`);
      return false;
    }
    const mode: AcpSwitchMode = {
      permissionMode: currentPermissionMode,
      model: currentModel,
      effort: currentEffort,
    };
    messageQueue.pushIsolated(formatBridgeTurnText(turn), mode, { bridgeTurn: turn });
    logger.debug(`[${opts.agentName}] Bridge turn queued: ${turn.msgId} from ${turn.from.agent}`);
    return true;
  };

  const happyServer = await startHappyServer(() => session, {
    useDaemonA2ARoute: opts.startedBy === 'daemon',
    onA2aMessage: (message) => userMessageHandler?.(message),
    memory: createMemoryServiceBridge(() => memoryScopeInputForSession({
      sessionUid: metadata.sessionUid,
      sessionTag,
      workspacePath: process.cwd(),
      projectPath: metadata.projectPath,
      branchName: metadata.branchName,
      isWorktree: metadata.isWorktree,
      machineId: metadata.machineId,
      host: metadata.host,
    })),
    ...(isAntigravity ? {
      bridge: {
        peerId: sessionTag,
        getToken: () => bridgeAdapter?.token ?? null,
        onTurn: async (turn: BridgeInboundTurn) => ({ accepted: true, queued: enqueueBridgeTurn(turn) }),
      },
    } : {}),
  });
  if (isAntigravity) {
    bridgeAdapter = new BridgeSessionAdapter({
      peerId: sessionTag,
      agent: 'agy',
      inboundUrl: happyServer.url,
      directory: process.cwd(),
    });
    bridgeAdapter.start();
  }
  const mcpServers = {
    happy: {
      // Launch through the current runtime, not the script's `#!/usr/bin/env node` shebang:
      // bun-only hosts have no node, and the failed launch hides every Happy tool.
      command: process.execPath,
      args: [join(projectPath(), 'bin', 'happy-mcp.mjs'), '--url', happyServer.url],
    },
  };

  let defaultTransport = opts.transportHandler;
  if (!defaultTransport) {
    if (opts.agentName === 'cursor') {
      const { cursorTransport } = await import('@/agent/transport');
      defaultTransport = cursorTransport;
    } else {
      defaultTransport = new DefaultTransport(opts.agentName);
    }
  }

  const backendFactory = () => {
    const backendOptions = {
      agentName: opts.agentName,
      cwd: process.cwd(),
      command: opts.command!,
      args: agyBackendArgs ?? opts.args ?? [],
      mcpServers,
      permissionHandler,
      transportHandler: defaultTransport,
      verbose,
    };
    return opts.agentName === 'cursor'
      ? new AcpCursorBackend(backendOptions)
      : new AcpBackend(backendOptions);
  };

  let backend = opts.backend ?? backendFactory();

  /** Only Agy needs ACP resume in the first rollout; other ACP runners keep starting fresh. */
  const canResumeAcpSession = isAntigravity;
  const persistAcpSession = canResumeAcpSession && opts.startedBy === 'daemon';
  const persistedAcpSessionId = persistAcpSession
    ? readAcpSessionRef(configuration.happyHomeDir, sessionTag, opts.agentName)
    : null;

  let thinking = false;
  let acpSessionId: string | null = null;
  let shouldExit = false;
  let backendStopped = false;
  let backendNeedsStart = false;
  let abortController = new AbortController();
  let pendingTurn: PendingTurn | null = null;
  let memoryPreambleSent = false;

  const rememberAcpSessionId = (sessionId: string | null): void => {
    acpSessionId = sessionId;
    if (persistAcpSession && sessionId) {
      writeAcpSessionRef(configuration.happyHomeDir, sessionTag, opts.agentName, sessionId);
    }
  };

  const startBackendSessionWithResume = async (
    target: AgentBackend,
    resumeSessionId: string | null,
  ): Promise<StartSessionResult> => {
    if (canResumeAcpSession && resumeSessionId) {
      const resumed = await target.startSession(undefined, { resumeSessionId });
      logger.debug(`[${opts.agentName}] Resumed ACP session ${resumed.sessionId}`);
      return resumed;
    }
    return target.startSession();
  };

  const clearPendingTurn = (error?: Error) => {
    if (!pendingTurn) {
      return;
    }
    clearTimeout(pendingTurn.timeout);
    const current = pendingTurn;
    pendingTurn = null;
    if (error) {
      current.reject(error);
      return;
    }
    logger.debug(`[${opts.agentName}] Turn ended, resolving waitForTurnEnd`);
    current.resolve();
  };

  const waitForTurnEnd = () => new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      pendingTurn = null;
      reject(new Error(`Timed out waiting for ${opts.agentName} to finish the turn`));
    }, TURN_TIMEOUT_MS);
    pendingTurn = { resolve, reject, timeout };
  });

  /**
   * Extend the turn deadline by TURN_TIMEOUT_MS from now.
   * Called on any meaningful activity (tool call, model output) so a long-running
   * sub-task that keeps producing output never hits the static deadline.
   */
  const extendTurnTimeout = () => {
    if (!pendingTurn) return;
    clearTimeout(pendingTurn.timeout);
    const current = pendingTurn;
    current.timeout = setTimeout(() => {
      pendingTurn = null;
      current.reject(new Error(`Timed out waiting for ${opts.agentName} to finish the turn`));
    }, TURN_TIMEOUT_MS);
  };

  const stopRunnerFromBackendStatus = (status: 'error' | 'stopped', detail?: string) => {
    const reason = detail
      ? `${opts.agentName} backend ${status}: ${detail}`
      : `${opts.agentName} backend ${status}`;
    if (status === 'error' && isAntigravity && acpSessionId === null) {
      // The ACP agent cannot always start before the first message carries its profile (for
      // example an Antigravity login arrives with the message that selects the profile). Keep
      // the Happy session alive so that message can start/restart the managed ACP backend,
      // instead of tearing down the only process that could receive it.
      logger.debug(`[${opts.agentName}] ${reason}; keeping session alive for the next message`);
      backendNeedsStart = true;
      clearPendingTurn(new Error(reason));
      return;
    }
    if (status === 'stopped') {
      if (turnInFlight) {
        // The current operation was cancelled; the backend will be restarted for the next turn.
        logger.debug(`[${opts.agentName}] ${reason}; will restart backend for next message`);
        backendStopped = true;
      } else {
        // A stop pressed just after the turn ended is a no-op, not a request to replace an
        // idle backend: leaving the flag set made the next prompt run on a stopped backend and
        // prevented a following steering prompt from interrupting it.
        logger.debug(`[${opts.agentName}] ${reason}; no turn in flight, keeping the backend`);
      }
    } else {
      logger.debug(`[${opts.agentName}] ${reason}; stopping ACP runner`);
      shouldExit = true;
      messageQueue.close();
    }
    clearPendingTurn(new Error(reason));
  };

  const sendEnvelopes = (envelopes: SessionEnvelope[]) => {
    for (const envelope of envelopes) {
      if (verbose) {
        const formatted = formatEnvelopeForServerLog(opts.agentName, envelope);
        logAcp('muted', formatted.text);
      }
      session.sendSessionProtocolMessage(envelope);
      if (verbose) {
        logAcp('muted', `Incoming raw envelope for ${opts.agentName}: ${formatUnknownForConsole(envelope, ACP_RAW_PREVIEW_CHARS)}`);
      }
    }
    if (envelopes.length > 0) {
      session.flush().catch((err) => logger.debug(`[${opts.agentName}] flush after sendEnvelopes failed`, err));
    }
  };

  const switchPermissionModeIfRequested = async (requestedMode: string): Promise<void> => {
    if (!requestedMode) {
      return;
    }

    const requestedCandidates = buildPermissionModeCandidates(opts.agentName, requestedMode);
    if (requestedCandidates.length === 0) {
      return;
    }

    if (modeSelector) {
      const resolved = resolveRequestedCodeWithCandidates(modeSelector.options, requestedCandidates);
      if (!resolved) {
        logger.debug(
          `[${opts.agentName}] Ignoring unknown ACP permission mode request: ${requestedMode} (candidates: ${requestedCandidates.join(', ')})`,
        );
        return;
      }
      if (resolved === modeSelector.currentCode) {
        persistEffectivePermissionMode(requestedMode, resolved);
        return;
      }
      const switched =
        'setSessionConfigOption' in backend && typeof (backend as { setSessionConfigOption?: (id: string, value: string) => Promise<boolean> }).setSessionConfigOption === 'function'
          ? await (backend as { setSessionConfigOption: (id: string, value: string) => Promise<boolean> }).setSessionConfigOption(modeSelector.configId, resolved)
          : false;
      if (switched) {
        modeSelector.currentCode = resolved;
        persistEffectivePermissionMode(requestedMode, resolved);
        return;
      }
    }

    if (!legacyModes) {
      return;
    }

    let resolvedLegacyMode: string | null = null;
    for (const candidate of requestedCandidates) {
      resolvedLegacyMode = resolveRequestedLegacyModeCode(legacyModes, candidate);
      if (resolvedLegacyMode) {
        break;
      }
    }
    if (!resolvedLegacyMode) {
      logger.debug(
        `[${opts.agentName}] Ignoring unknown ACP legacy mode request: ${requestedMode} (candidates: ${requestedCandidates.join(', ')})`,
      );
      return;
    }
    if (resolvedLegacyMode === legacyModes.currentModeId) {
      persistEffectivePermissionMode(requestedMode, resolvedLegacyMode);
      return;
    }

    const switched =
      'setSessionMode' in backend && typeof (backend as { setSessionMode?: (mode: string) => Promise<boolean> }).setSessionMode === 'function'
        ? await (backend as { setSessionMode: (mode: string) => Promise<boolean> }).setSessionMode(resolvedLegacyMode)
        : false;
    if (switched) {
      legacyModes = {
        ...legacyModes,
        currentModeId: resolvedLegacyMode,
      };
      persistEffectivePermissionMode(requestedMode, resolvedLegacyMode);
    }
  };

  const switchModelIfRequested = async (requestedModel: string): Promise<void> => {
    if (!requestedModel) {
      return;
    }

    if (modelSelector) {
      const resolved = resolveRequestedCode(modelSelector.options, requestedModel);
      if (!resolved) {
        logger.debug(`[${opts.agentName}] Ignoring unknown ACP model request: ${requestedModel}`);
        return;
      }
      if (resolved === modelSelector.currentCode) {
        return;
      }
      const switched =
        'setSessionConfigOption' in backend && typeof (backend as { setSessionConfigOption?: (id: string, value: string) => Promise<boolean> }).setSessionConfigOption === 'function'
          ? await (backend as { setSessionConfigOption: (id: string, value: string) => Promise<boolean> }).setSessionConfigOption(modelSelector.configId, resolved)
          : false;
      if (switched) {
        modelSelector.currentCode = resolved;
        return;
      }
    }

    if (!legacyModels) {
      return;
    }

    const resolvedLegacyModel = resolveRequestedLegacyModelCode(legacyModels, requestedModel);
    if (!resolvedLegacyModel) {
      logger.debug(`[${opts.agentName}] Ignoring unknown ACP legacy model request: ${requestedModel}`);
      return;
    }
    if (resolvedLegacyModel === legacyModels.currentModelId) {
      return;
    }

    const switched =
      'setSessionModel' in backend && typeof (backend as { setSessionModel?: (model: string) => Promise<boolean> }).setSessionModel === 'function'
        ? await (backend as { setSessionModel: (model: string) => Promise<boolean> }).setSessionModel(resolvedLegacyModel)
        : false;
    if (switched) {
      legacyModels = {
        ...legacyModels,
        currentModelId: resolvedLegacyModel,
      };
    }
  };

  /**
   * Apply the App's requested thinking effort through the ACP `thought_level` config option.
   * Agents that expose the option advertise their own values (Antigravity currently offers
   * low/high); an unknown value is ignored rather than guessed, so the App can keep a wider
   * scale for other harnesses.
   */
  const switchEffortIfRequested = async (requestedEffort: string): Promise<void> => {
    if (!requestedEffort || !effortSelector) {
      return;
    }
    const resolved = resolveRequestedCode(effortSelector.options, requestedEffort);
    if (!resolved) {
      logger.debug(`[${opts.agentName}] Ignoring unknown ACP effort request: ${requestedEffort}`);
      return;
    }
    if (resolved === effortSelector.currentCode) {
      return;
    }
    const switched =
      'setSessionConfigOption' in backend && typeof (backend as { setSessionConfigOption?: (id: string, value: string) => Promise<boolean> }).setSessionConfigOption === 'function'
        ? await (backend as { setSessionConfigOption: (id: string, value: string) => Promise<boolean> }).setSessionConfigOption(effortSelector.configId, resolved)
        : false;
    if (switched) {
      effortSelector.currentCode = resolved;
    }
  };

  const onBackendMessage = (msg: AgentMessage) => {
    if (verbose) {
      logAcp('muted', `Outgoing raw backend message from ${opts.agentName}: ${formatUnknownForConsole(msg, ACP_RAW_PREVIEW_CHARS)}`);
    }

    if (antigravityBackgroundTasks) {
      if (msg.type === 'tool-call') {
        antigravityBackgroundTasks.noteToolCall(msg.callId, msg.args, msg.status);
      } else if (msg.type === 'tool-result') {
        antigravityBackgroundTasks.noteToolResult(msg.callId);
      } else if (msg.type === 'event' && msg.name === 'tool-status') {
        const payload = msg.payload as { callId?: unknown; status?: unknown } | null | undefined;
        if (payload && typeof payload.callId === 'string' && typeof payload.status === 'string') {
          antigravityBackgroundTasks.noteStatus(payload.callId, payload.status);
        }
      }
    }

    if (msg.type === 'event' && msg.name === 'available_commands') {
      const commands = msg.payload as { name: string; description?: string }[];
      const commandNames = commands.map((c) => c.name);
      sawSlashCommands = commands.length > 0;
      if (verbose) {
        logAcp('muted', `Outgoing slash commands from ${opts.agentName} (${commands.length}):`);
        for (const command of commands) {
          logAcp('muted', `  /${command.name}${formatOptionalDetail(command.description, 160)}`);
        }
      }
      session.updateMetadata((currentMetadata) => ({
        ...currentMetadata,
        slashCommands: commandNames,
      }));
    }

    if (msg.type === 'event' && msg.name === 'config_options_update') {
      const configOptions = extractConfigOptionsFromPayload(msg.payload);
      if (configOptions) {
        if (verbose) {
          logAcp('muted', `Outgoing config options from ${opts.agentName} (${configOptions.length}):`);
          for (const option of configOptions) {
            if (option.type === 'select') {
              const optionValues = flattenSelectOptions(option.options);
              logAcp('muted', `  config=${option.id} category=${option.category ?? 'unknown'} current=${option.currentValue} options=${optionValues.length}`);
            } else {
              logAcp('muted', `  config=${option.id} type=${option.type} category=${option.category ?? 'unknown'}`);
            }
          }
        }

        modeSelector = extractConfigSelector(configOptions, 'mode');
        modelSelector = extractConfigSelector(configOptions, 'model');
        effortSelector = extractConfigSelector(configOptions, 'thought_level');
        if (verbose) {
          if (modeSelector) {
            sawModes = true;
            logAcp('muted', `Outgoing mode options from ${opts.agentName} (${modeSelector.options.length}), current=${modeSelector.currentCode}:`);
            for (const option of modeSelector.options) {
              logAcp('muted', `  mode=${option.code} label=${option.value}`);
            }
          } else {
            logAcp('muted', `Outgoing mode options from ${opts.agentName}: not reported in config options`);
          }
          if (modelSelector) {
            sawModels = true;
            logAcp('muted', `Outgoing model options from ${opts.agentName} (${modelSelector.options.length}), current=${modelSelector.currentCode}:`);
            for (const option of modelSelector.options) {
              logAcp('muted', `  model=${option.code} label=${option.value}`);
            }
          } else {
            logAcp('muted', `Outgoing model options from ${opts.agentName}: not reported in config options`);
          }
          if (effortSelector) {
            logAcp('muted', `Outgoing effort options from ${opts.agentName} (${effortSelector.options.length}), current=${effortSelector.currentCode}:`);
            for (const option of effortSelector.options) {
              logAcp('muted', `  effort=${option.code} label=${option.value}`);
            }
          } else {
            logAcp('muted', `Outgoing effort options from ${opts.agentName}: not reported in config options`);
          }
        }
        session.updateMetadata((currentMetadata) =>
          withActiveVirtualPermissionMode(
            mergeAcpSessionConfigIntoMetadata(currentMetadata, { configOptions }),
          ),
        );
        if ((opts.agentName === 'cursor' || isAntigravity) && currentPermissionMode && !appliedInitialPermissionMode) {
          appliedInitialPermissionMode = true;
          void switchPermissionModeIfRequested(currentPermissionMode);
        }
        if (opts.agentName === 'cursor' && currentModel && !appliedInitialModel) {
          appliedInitialModel = true;
          void switchModelIfRequested(currentModel);
        }
      }
    }

    if (msg.type === 'event' && msg.name === 'modes_update') {
      const modes = extractModeStateFromPayload(msg.payload);
      if (modes) {
        legacyModes = modes;
        sawModes = true;
        if (verbose) {
          logAcp('muted', `Outgoing modes from ${opts.agentName} (${modes.availableModes.length}), current=${modes.currentModeId}:`);
          for (const mode of modes.availableModes) {
            logAcp('muted', `  mode=${mode.id} name=${mode.name}${formatOptionalDetail(mode.description, 160)}`);
          }
        }
        session.updateMetadata((currentMetadata) =>
          withActiveVirtualPermissionMode(
            mergeAcpSessionConfigIntoMetadata(currentMetadata, { modes }),
          ),
        );
        if ((opts.agentName === 'cursor' || isAntigravity) && currentPermissionMode && !appliedInitialPermissionMode) {
          appliedInitialPermissionMode = true;
          void switchPermissionModeIfRequested(currentPermissionMode);
        }
      }
    }

    if (msg.type === 'event' && msg.name === 'models_update') {
      const models = extractModelStateFromPayload(msg.payload);
      if (models) {
        legacyModels = models;
        sawModels = true;
        if (verbose) {
          logAcp('muted', `Outgoing models from ${opts.agentName} (${models.availableModels.length}), current=${models.currentModelId}:`);
          for (const model of models.availableModels) {
            logAcp('muted', `  model=${model.modelId} name=${model.name}`);
          }
        }
        // ACP agents (Antigravity) publish both `models` with effort-suffixed variants and a
        // `model` config option with the base models plus a separate `thought_level`. The config
        // option is the one the App should choose from; a legacy `models` update must not
        // overwrite it with variants the config cannot select.
        if (!modelSelector) {
          session.updateMetadata((currentMetadata) =>
            mergeAcpSessionConfigIntoMetadata(currentMetadata, { models }),
          );
        }
        if (opts.agentName === 'cursor' && currentModel && !appliedInitialModel) {
          appliedInitialModel = true;
          void switchModelIfRequested(currentModel);
        }
      }
    }

    if (msg.type === 'event' && msg.name === 'current_mode_update') {
      const currentModeId = extractCurrentModeIdFromPayload(msg.payload);
      if (currentModeId) {
        if (modeSelector) {
          modeSelector = {
            ...modeSelector,
            currentCode: currentModeId,
          };
        }
        if (legacyModes) {
          legacyModes = {
            ...legacyModes,
            currentModeId,
          };
        }
        session.updateMetadata((currentMetadata) =>
          withActiveVirtualPermissionMode(
            mergeAcpSessionConfigIntoMetadata(currentMetadata, { currentModeId }),
          ),
        );
      }
    }

    if (msg.type === 'tool-call' || msg.type === 'model-output' || (msg.type === 'event' && msg.name === 'tool-status')) {
      // Any activity from the agent extends the turn deadline so long-running
      // sub-tasks (e.g. Task sub-agents) don't hit the static TURN_TIMEOUT_MS.
      extendTurnTimeout();
    }

    if (msg.type === 'status') {
      const suffix = msg.detail ? `: ${msg.detail}` : '';
      const statusLine = `Status: ${msg.status}${suffix}`;
      logAcp('muted', statusLine);
      const nextThinking = msg.status === 'running';
      if (thinking !== nextThinking) {
        thinking = nextThinking;
        session.setThinking(thinking);
      }
      if (msg.status === 'idle') {
        clearPendingTurn();
      }
      if (msg.status === 'error' || msg.status === 'stopped') {
        stopRunnerFromBackendStatus(msg.status, msg.detail);
      }
    }

    const frontendMessage = formatAcpMessageForFrontend(opts.agentName, msg, verbose);
    if (frontendMessage) {
      logAcp(frontendMessage.kind, frontendMessage.text);
    }

    // Apply lazy encoding for CursorEdit/CursorWrite in the ACP path (same as direct cursor path).
    let mappableMsg = msg;
    if (msg.type === 'tool-result' && (msg.toolName === 'CursorEdit' || msg.toolName === 'CursorWrite')) {
      const encoded = session.maybeLazyEncodeResult(msg.toolName, msg.callId, msg.result);
      mappableMsg = { ...msg, result: encoded };
    }
    sendEnvelopes(sessionManager.mapMessage(mappableMsg));
  };

  backend.onMessage(onBackendMessage);

  /** Replace the managed ACP backend with a fresh process and start/resume its session. */
  const replaceBackend = async (
    reason: string,
    options?: { allowFallbackToNew?: boolean },
  ): Promise<void> => {
    antigravityBackgroundTasks?.clear();
    backend.offMessage?.(onBackendMessage);
    const resumeId = canResumeAcpSession ? acpSessionId : null;
    try {
      await backend.dispose();
    } catch (error) {
      logger.debug(`[${opts.agentName}] Failed to dispose backend for ${reason}:`, error);
    }
    backend = backendFactory();
    backend.onMessage(onBackendMessage);
    let restarted: StartSessionResult;
    try {
      restarted = await startBackendSessionWithResume(backend, resumeId);
    } catch (error) {
      if (!resumeId || options?.allowFallbackToNew === false) {
        throw error;
      }
      logger.debug(`[${opts.agentName}] ACP session resume failed after restart; starting fresh: ${error instanceof Error ? error.message : String(error)}`);
      try {
        await backend.dispose();
      } catch { /* ignore dispose errors */ }
      backend = backendFactory();
      backend.onMessage(onBackendMessage);
      restarted = await backend.startSession();
    }
    rememberAcpSessionId(restarted.sessionId);
    memoryPreambleSent = false;
    logger.debug(`[${opts.agentName}] Backend started (${reason}) (session: ${acpSessionId})`);
  };

  /**
   * Start a replacement backend beside the old one and only swap after the new session is
   * ready. A failed resume/profile switch keeps the old backend and context intact, which is
   * what makes Agy member switching live-preserving instead of destructive.
   */
  const restartBackendTransactional = async (reason: string): Promise<void> => {
    const previousBackend = backend;
    const previousSessionId = acpSessionId;
    const nextBackend = backendFactory();
    const buffered: AgentMessage[] = [];
    const capture = (message: AgentMessage) => {
      buffered.push(message);
    };
    nextBackend.onMessage(capture);
    try {
      const restarted = await startBackendSessionWithResume(
        nextBackend,
        canResumeAcpSession ? previousSessionId : null,
      );
      nextBackend.offMessage?.(capture);
      antigravityBackgroundTasks?.clear();
      try {
        previousBackend.offMessage?.(onBackendMessage);
        await previousBackend.dispose();
      } catch (error) {
        logger.debug(`[${opts.agentName}] Failed to dispose previous backend for ${reason}:`, error);
      }
      backend = nextBackend;
      backend.onMessage(onBackendMessage);
      rememberAcpSessionId(restarted.sessionId);
      memoryPreambleSent = false;
      for (const message of buffered) {
        onBackendMessage(message);
      }
      logger.debug(`[${opts.agentName}] Backend replaced (${reason}) (session: ${acpSessionId})`);
    } catch (error) {
      nextBackend.offMessage?.(capture);
      try {
        await nextBackend.dispose();
      } catch { /* best-effort cleanup of the failed replacement */ }
      acpSessionId = previousSessionId;
      throw error;
    }
  };

  /**
   * Applies a profile change carried by a user message.
   *
   * The ACP agent inherits its environment and command arguments when it spawns, so a profile
   * that changes credentials, endpoint, proxy or the managed Antigravity login can only take
   * effect on a fresh backend process. A profile that resolves to the same environment (the App
   * repeats the active profile on every message) does not restart anything.
   */
  const applyProfileChangeIfNeeded = async (mode: AcpSwitchMode): Promise<void> => {
    const previousProfileId = currentProfileId;
    const previousProfileEnv = { ...currentProfileEnv };
    const previousViaRelay = currentViaRelay;
    const previousSmartProfileId = currentSmartProfileId;
    const previousMetadataProfileId = metadata.profileId;
    const previousMetadataSmartProfileId = metadata.currentSmartProfileId;

    const smartProfileProvided = mode.smartProfileIdProvided === true;
    const rawSmartProfileId = mode.smartProfileId ?? null;
    let smartProfileChanged = false;
    if (smartProfileProvided && typeof rawSmartProfileId === 'string' && rawSmartProfileId.trim().length > 0) {
      const selection = await resolveLegacySmartProfileSelection(rawSmartProfileId, {
        harness: isAntigravity ? 'agy' : opts.agentName,
        tier: mode.smartProfileTier ?? mode.model ?? null,
        currentProfileId: currentProfileId ?? null,
        mode: mode.smartProfileSelectionMode ?? 'human',
      });
      if (!selection) {
        throw new Error(`Smart Profile group ${rawSmartProfileId} has no available member`);
      }
      mode = {
        ...mode,
        profileId: selection.profile.id,
        profileIdProvided: true,
        profileEnvFallback: true,
        profileEnvironmentVariables: selection.profile.environmentVariables,
        ...(selection.profile.proxyViaRelay !== undefined || mode.profileProxyViaRelay !== undefined
          ? { profileProxyViaRelay: selection.profile.proxyViaRelay ?? mode.profileProxyViaRelay }
          : {}),
      };
      if (currentSmartProfileId !== selection.groupId) {
        currentSmartProfileId = selection.groupId;
        smartProfileChanged = true;
      }
    } else if (smartProfileProvided) {
      if (currentSmartProfileId !== null) {
        currentSmartProfileId = null;
        smartProfileChanged = true;
      }
    } else if (currentSmartProfileId !== null && mode.profileIdProvided === true) {
      const explicitProfileId = mode.profileId ?? null;
      if (explicitProfileId !== currentProfileId) {
        currentSmartProfileId = null;
        smartProfileChanged = true;
      }
    }

    const profileIdProvided = mode.profileIdProvided === true;
    const relayProvided = typeof mode.profileProxyViaRelay === 'boolean';
    if (!smartProfileProvided && !profileIdProvided && mode.profileEnvironmentVariables === undefined && !relayProvided && !backendNeedsStart) {
      reassertNetworkProxy();
      return;
    }

    const messageProfileId = profileIdProvided ? (mode.profileId ?? null) : undefined;
    let targetProfileId = profileIdProvided ? messageProfileId! : currentProfileId;
    let targetEnv: Record<string, string> | undefined = mode.profileEnvironmentVariables;
    if (profileIdProvided && targetProfileId !== null && mode.profileEnvFallback !== true) {
      // profileId is the primary input: let the daemon vault resolve it first. The env carried by
      // the message is used when it was an explicit fallback, or when the vault cannot answer.
      const resolved = await resolveDaemonProfile(targetProfileId);
      if (resolved) {
        targetEnv = resolved.environmentVariables;
        if (mode.profileProxyViaRelay === undefined && resolved.proxyViaRelay !== undefined) {
          mode.profileProxyViaRelay = resolved.proxyViaRelay;
        }
      }
    }
    if (profileIdProvided && targetProfileId !== null && (!targetEnv || Object.keys(targetEnv).length === 0)) {
      try {
        const currentSettings = await readSettings();
        const profile = currentSettings.profiles.find((candidate) => candidate.id === targetProfileId);
        if (profile) {
          targetEnv = getProfileEnvironmentVariables(profile);
        }
      } catch (error) {
        logger.debug(`[${opts.agentName}] Failed to resolve profile env from local settings:`, error);
      }
    }

    const nextViaRelay = relayProvided ? mode.profileProxyViaRelay! : currentViaRelay;
    const envBefore = currentProfileEnv;
    let envChanged = false;
    let viaRelayChanged = relayProvided && nextViaRelay !== currentViaRelay;
    let applyTargetEnv: Record<string, string> | undefined;
    let useSpawnBaseline = false;

    if (profileIdProvided && targetProfileId === null) {
      applyTargetEnv = spawnProfileEnv;
      envChanged = profileEnvChanged(envBefore, spawnProfileEnv);
      useSpawnBaseline = true;
    } else if (targetEnv !== undefined) {
      // Merged against the current environment, so dropping a key from the profile also drops it
      // from the child (profileEnvChanged compares what the agent can actually see).
      applyTargetEnv = mergeProfileIntoEnv(
        stripNetworkProxyKeys(envBefore),
        targetEnv,
        process.env,
      );
      envChanged = profileEnvChanged(envBefore, applyTargetEnv);
    }

    if (envChanged || viaRelayChanged) {
      if (useSpawnBaseline) {
        await resetNetworkProxyPolicy();
        applyProfileEnvToProcess(spawnProfileEnv);
        currentProfileEnv = { ...spawnProfileEnv };
      } else if (applyTargetEnv !== undefined) {
        const policy = applyNetworkProxyPolicy(applyTargetEnv, {
          viaRelay: nextViaRelay ?? undefined,
          label: session.sessionId,
        });
        await policy.settled;
        applyProfileEnvToProcess(policy.env);
        currentProfileEnv = mergeProfileIntoEnv(
          stripNetworkProxyKeys(currentProfileEnv),
          policy.env,
          process.env,
        );
      }
      currentViaRelay = nextViaRelay;
    }

    const profileIdentityChanged = profileIdProvided && messageProfileId !== currentProfileId;
    if (profileIdentityChanged) {
      currentProfileId = messageProfileId ?? null;
      // Keep the live metadata snapshot and the child environment in step with the switch:
      // the periodic daemon report, socket hello and any backend process must see the new
      // profile instead of the one the process happened to start with.
      metadata.profileId = currentProfileId;
      daemonMetadata.profileId = currentProfileId;
      if (currentProfileId) {
        process.env.HAPPY_INITIAL_PROFILE_ID = currentProfileId;
        currentProfileEnv.HAPPY_INITIAL_PROFILE_ID = currentProfileId;
      } else {
        delete process.env.HAPPY_INITIAL_PROFILE_ID;
        delete currentProfileEnv.HAPPY_INITIAL_PROFILE_ID;
      }
    }
    if (smartProfileChanged) {
      metadata.currentSmartProfileId = currentSmartProfileId;
      daemonMetadata.currentSmartProfileId = currentSmartProfileId;
      if (currentSmartProfileId) process.env.HAPPY_INITIAL_SMART_PROFILE_ID = currentSmartProfileId;
      else delete process.env.HAPPY_INITIAL_SMART_PROFILE_ID;
    }
    if (profileIdentityChanged || smartProfileChanged) {
      process.env.HAPPY_PROFILE_ENV_KEYS = Object.keys(currentProfileEnv).join(',');
      session.updateMetadata((currentMetadata) => ({
        ...currentMetadata,
        profileId: currentProfileId,
        currentSmartProfileId: currentSmartProfileId ?? null,
      })).catch((error) => logger.debug(`[${opts.agentName}] Failed to persist profile/smart profile to session metadata`, error));
      reportSessionToDaemon(session.sessionId);
    }

    const needsBackendRestart = envChanged || viaRelayChanged || backendNeedsStart;
    if (needsBackendRestart) {
      try {
        await configureAntigravityAuth();
        await configureGrokAuth();
        if (!opts.backend) {
          const reason = envChanged || viaRelayChanged ? 'profile change' : 'session start';
          logger.debug(`[${opts.agentName}] ${envChanged || viaRelayChanged ? 'Profile changed' : 'Backend start'} (${currentProfileId ?? 'none'}), restarting ACP backend`);
          await restartBackendTransactional(reason);
          backendNeedsStart = false;
        }
      } catch (error) {
        // A failed resume/profile switch rolls back to the old member and its environment. The
        // old backend was never disposed by the transactional path, so the conversation survives.
        logger.debug(`[${opts.agentName}] Backend switch failed; rolling back profile state:`, error);
        currentProfileId = previousProfileId;
        currentProfileEnv = { ...previousProfileEnv };
        currentViaRelay = previousViaRelay;
        currentSmartProfileId = previousSmartProfileId;
        metadata.profileId = previousMetadataProfileId;
        metadata.currentSmartProfileId = previousMetadataSmartProfileId;
        daemonMetadata.profileId = previousMetadataProfileId;
        daemonMetadata.currentSmartProfileId = previousMetadataSmartProfileId;
        await resetNetworkProxyPolicy().catch(() => {});
        applyProfileEnvToProcess({ ...previousProfileEnv });
        if (previousProfileId) {
          process.env.HAPPY_INITIAL_PROFILE_ID = previousProfileId;
          currentProfileEnv.HAPPY_INITIAL_PROFILE_ID = previousProfileId;
        } else {
          delete process.env.HAPPY_INITIAL_PROFILE_ID;
          delete currentProfileEnv.HAPPY_INITIAL_PROFILE_ID;
        }
        if (previousSmartProfileId) process.env.HAPPY_INITIAL_SMART_PROFILE_ID = previousSmartProfileId;
        else delete process.env.HAPPY_INITIAL_SMART_PROFILE_ID;
        process.env.HAPPY_PROFILE_ENV_KEYS = Object.keys(currentProfileEnv).join(',');
        if (isAntigravity) {
          try { await configureAntigravityAuth(); } catch { /* best-effort credential restore */ }
        }
        if (opts.agentName === 'grok') {
          try { await configureGrokAuth(); } catch { /* best-effort credential restore */ }
        }
        session.updateMetadata((currentMetadata) => ({
          ...currentMetadata,
          profileId: currentProfileId,
          currentSmartProfileId: currentSmartProfileId ?? null,
        })).catch(() => {});
        reportSessionToDaemon(session.sessionId);
        throw error;
      }
    }
    reassertNetworkProxy();
  };

  userMessageHandler = (message) => {
    if (!getUserMessageText(message)) {
      const keys = message?.content && typeof message.content === 'object' ? Object.keys(message.content).join(',') : 'n/a';
      logger.debug(`[${opts.agentName}] onUserMessage skipped: no text (keys: ${keys})`);
      return;
    }

    logger.debug(`[${opts.agentName}] User message received from app, pushing to queue (len=${getUserMessageText(message).length})`);
    if (typeof message.meta?.permissionMode === 'string') {
      currentPermissionMode = message.meta.permissionMode;
      logger.debug(`[${opts.agentName}] Requested ACP permission mode: ${currentPermissionMode}`);
      if (isGrok) {
        persistPermissionModeMetadata(currentPermissionMode);
      }
    }

    if (message.meta && Object.prototype.hasOwnProperty.call(message.meta, 'model')) {
      currentModel = message.meta.model ?? null;
      logger.debug(`[${opts.agentName}] Requested ACP model: ${currentModel ?? 'null'}`);
    }

    if (message.meta && Object.prototype.hasOwnProperty.call(message.meta, 'effort')) {
      currentEffort = message.meta.effort ?? null;
      logger.debug(`[${opts.agentName}] Requested ACP effort: ${currentEffort ?? 'null'}`);
    }

    const metaSmartProfileProvided = message.meta !== undefined
      && Object.prototype.hasOwnProperty.call(message.meta, 'smartProfileId');
    const metaSmartProfileId = metaSmartProfileProvided
      ? ((message.meta as { smartProfileId?: string | null }).smartProfileId ?? null)
      : undefined;
    const smartGroupSelected = typeof metaSmartProfileId === 'string' && metaSmartProfileId.trim().length > 0;
    // A Smart Profile group is authoritative over the legacy concrete profile fields on the same
    // message; the daemon resolves the member. Explicit null exits the group and lets any concrete
    // profile fields apply.
    const metaProfileIdProvided = !smartGroupSelected
      && message.meta !== undefined
      && Object.prototype.hasOwnProperty.call(message.meta, 'profileId');
    const metaProfileId = metaProfileIdProvided
      ? ((message.meta as { profileId?: string | null }).profileId ?? null)
      : undefined;
    const metaProfileEnv = !smartGroupSelected
      && message.meta?.environmentVariables
      && Object.keys(message.meta.environmentVariables).length > 0
      ? message.meta.environmentVariables
      : undefined;
    const metaProxyViaRelay = typeof message.meta?.proxyViaRelay === 'boolean'
      ? message.meta.proxyViaRelay
      : undefined;
    const mode: AcpSwitchMode = {
      permissionMode: currentPermissionMode,
      model: currentModel,
      effort: currentEffort,
      ...(metaProfileIdProvided ? { profileId: metaProfileId ?? null, profileIdProvided: true } : {}),
      ...(metaSmartProfileProvided ? {
        smartProfileId: typeof metaSmartProfileId === 'string' ? metaSmartProfileId : null,
        smartProfileIdProvided: true,
        smartProfileTier: currentModel ?? null,
        smartProfileSelectionMode: isLegacySmartProfileAutoTurn(message.meta as Record<string, unknown> | undefined)
          ? 'auto'
          : 'human',
      } : {}),
      ...(metaProfileEnv ? { profileEnvironmentVariables: metaProfileEnv } : {}),
      ...(message.meta?.profileEnvFallback === true ? { profileEnvFallback: true } : {}),
      ...(metaProxyViaRelay !== undefined ? { profileProxyViaRelay: metaProxyViaRelay } : {}),
    };
    const isA2A = (message.meta as { origin?: string } | undefined)?.origin === 'a2a';
    if (isA2A) {
      messageQueue.pushIsolated(getUserMessageText(message), mode, message.meta);
    } else {
      messageQueue.push(getUserMessageText(message), mode, message.meta);
    }

    // The App marks a prompt sent into a running turn as steering. ACP agents have no
    // "append to the current turn" operation, so the honest equivalent is an interrupted turn:
    // cancel the prompt, then run the new one as the next turn.
    const wantsSteering = (message.meta as { steering?: boolean } | undefined)?.steering === true;
    if (wantsSteering && turnInFlight && !backendStopped) {
      logger.debug(`[${opts.agentName}] Steering prompt interrupts the running turn`);
      void handleAbort();
    }
  };
  session.onUserMessage(userMessageHandler);
  writeSessionPidFile(session.sessionId);

  // Flush accumulated text chunks every 80ms so App receives batched envelopes
  // instead of one per token (avoids each token rendering as a separate bubble).
  const textFlushInterval = setInterval(() => {
    const envelopes = sessionManager.flushText();
    if (envelopes.length > 0) {
      sendEnvelopes(envelopes);
    }
  }, 80);

  async function handleAbort() {
    try {
      if (acpSessionId) {
        await backend.cancel(acpSessionId);
      }
      permissionHandler.reset();
      abortController.abort();
    } catch (error) {
      logger.debug(`[${opts.agentName}] Abort failed:`, error);
    } finally {
      abortController = new AbortController();
    }
  }

  session.rpcHandlerManager.registerHandler('abort', handleAbort);
  registerKillSessionHandler(session.rpcHandlerManager, async () => {
    shouldExit = true;
    messageQueue.close();
    clearPendingTurn(new Error('Session terminated'));
    await handleAbort();
  });

  // The daemon reaches an ACP session over this socket just as it does for Claude/Codex:
  // registration, log mirroring and LAN-delivered user messages. The capability is declared
  // before the App chooses a channel, over the server, because the LAN cannot be asked first.
  startLanSocket();
  process.once('exit', () => lanSocketRef.stop?.());

  // Exit signals: exit loop so finally runs (session-end 反注册)
  const triggerExit = () => {
    shouldExit = true;
    messageQueue.close();
    clearPendingTurn(new Error('Exit signal'));
  };
  process.on('SIGTERM', triggerExit);
  process.on('SIGINT', triggerExit);
  process.on('SIGHUP', triggerExit);

  try {
    let started: StartSessionResult | null = null;
    let initialStartError: unknown = null;
    try {
      started = await startBackendSessionWithResume(backend, persistedAcpSessionId);
    } catch (error) {
      initialStartError = error;
      if (persistedAcpSessionId) {
        logger.debug(`[${opts.agentName}] Persisted ACP session resume failed; starting fresh: ${error instanceof Error ? error.message : String(error)}`);
        try {
          await backend.dispose();
        } catch { /* ignore dispose errors */ }
        backend = backendFactory();
        backend.onMessage(onBackendMessage);
        try {
          started = await backend.startSession();
          initialStartError = null;
        } catch (freshError) {
          initialStartError = freshError;
        }
      }
    }
    if (!started && initialStartError) {
      if (!isAntigravity || opts.backend) {
        throw initialStartError;
      }
      // Antigravity requires its profile credential during ACP `session/new`, while the App
      // applies a profile with the next message. Keep the Happy session process alive so that
      // message reaches applyProfileChangeIfNeeded and starts the managed ACP backend, instead
      // of exiting before the only process able to receive the profile exists.
      logger.debug(`[${opts.agentName}] Initial ACP backend could not start (${initialStartError instanceof Error ? initialStartError.message : String(initialStartError)}); waiting for a message`);
      backendNeedsStart = true;
      shouldExit = false;
      backend.offMessage?.(onBackendMessage);
      try {
        await backend.dispose();
      } catch (disposeError) {
        logger.debug(`[${opts.agentName}] Failed to dispose backend after startup failure:`, disposeError);
      }
      backend = backendFactory();
      backend.onMessage(onBackendMessage);
    }
    if (started) {
      rememberAcpSessionId(started.sessionId);

      if (opts.agentName === 'cursor') {
        // Modes come from session/new response (agent/plan/ask); no need to hardcode here.
        session.sendSessionEvent({ type: 'ready' });
        try {
          api.push().sendToAllDevices("It's ready!", "Cursor is waiting for your command", { sessionId: session.sessionId });
        } catch (pushError) {
          logger.debug('[cursor] Failed to send ready push', pushError);
        }
      }

      if (verbose) {
        if (!sawSlashCommands) {
          logAcp('muted', `Outgoing slash commands from ${opts.agentName}: not reported yet`);
        }
        if (!sawModes) {
          logAcp('muted', `Outgoing modes from ${opts.agentName}: not reported yet`);
        }
        if (!sawModels) {
          logAcp('muted', `Outgoing models from ${opts.agentName}: not reported yet`);
        }
      }
    }

    while (!shouldExit) {
      const waitSignal = abortController.signal;
      const batch = await messageQueue.waitForMessagesAndGetAsString(waitSignal);
      if (!batch) {
        if (shouldExit) {
          break;
        }
        if (waitSignal.aborted) {
          continue;
        }
        break;
      }

      const bridgeTurn = readBridgeTurnMeta(batch.meta);
      if (bridgeTurn) {
        bridgeAdapter?.turnStarted(bridgeTurn.msgId);
      }

      try {
        await applyProfileChangeIfNeeded(batch.mode);
        if (!acpSessionId) {
          throw new Error('ACP session is not started');
        }
      } catch (error) {
        logAcp('error', `Profile change failed for ${opts.agentName}: ${error instanceof Error ? error.message : String(error)}`);
        if (bridgeTurn) {
          bridgeAdapter?.turnFailed(bridgeTurn.msgId, error instanceof Error ? error.message : String(error));
        }
        sendEnvelopes(sessionManager.startTurn());
        sendEnvelopes(sessionManager.endTurn('failed'));
        await session.flush().catch(() => {});
        session.sendSessionEvent({ type: 'ready' });
        continue;
      }

      logAcp('incoming', `Incoming prompt: ${formatUnknownForConsole(batch.message, ACP_EVENT_PREVIEW_CHARS)}`);
      logger.debug(`[${opts.agentName}] Sending turn-start and starting backend`);
      sendEnvelopes(sessionManager.startTurn());
      const turnEnded = waitForTurnEnd();
      // A cancel can reject this before the loop reaches `await turnEnded` (sendPrompt is
      // still unwinding). Keep that rejection observed; the await below still gets it.
      void turnEnded.catch(() => {});
      try {
        if (typeof batch.mode.permissionMode === 'string' && batch.mode.permissionMode.length > 0) {
          currentPermissionMode = batch.mode.permissionMode;
          await switchPermissionModeIfRequested(batch.mode.permissionMode);
        }
        let effortFromModel: string | undefined;
        if (typeof batch.mode.model === 'string' && batch.mode.model.length > 0) {
          const requested = splitAgyModelEffort(opts.agentName, batch.mode.model);
          effortFromModel = requested.effort;
          await switchModelIfRequested(requested.model);
        }
        const requestedEffort = typeof batch.mode.effort === 'string' && batch.mode.effort.length > 0
          ? batch.mode.effort
          : effortFromModel;
        if (requestedEffort) {
          await switchEffortIfRequested(requestedEffort);
        }
        turnInFlight = true;
        let prompt = batch.message;
        // ACP has no generic system-prompt field; Antigravity gets the canonical preamble on its
        // first user turn. Other ACP harnesses already receive the Happy MCP memory tools.
        if (!memoryPreambleSent && memoryInstructions && (opts.agentName === 'agy' || opts.agentName === 'antigravity')) {
          memoryPreambleSent = true;
          prompt = `${memoryInstructions}\n\n---\n\n${prompt}`;
        }
        await backend.sendPrompt(acpSessionId, prompt);
        await turnEnded;
        turnInFlight = false;
        // A stop that landed while the prompt was unwinding had no turn left to cancel. The
        // turn completed normally, so the backend is still usable; leaving the flag set would
        // make the next prompt run on a "stopped" backend and swallow a steering interrupt.
        if (backendStopped) {
          logger.debug(`[${opts.agentName}] Stop arrived after the turn ended; keeping the backend`);
          backendStopped = false;
        }
        if (backend instanceof AcpCursorBackend) {
          backend.flushPendingOnTurnEnd();
        }
        sendEnvelopes(sessionManager.endTurn('completed'));
        await session.flush();
        session.sendSessionEvent({ type: 'ready' });
        if (bridgeTurn) {
          bridgeAdapter?.turnCompleted(bridgeTurn.msgId);
        }
        if (verbose) {
          logAcp('muted', `Outgoing prompt completion from ${opts.agentName}`);
        }
      } catch (error) {
        turnInFlight = false;
        if (backendStopped && !opts.backend) {
          // agent stopped due to cancellation; dispose old backend and restart for next message
          backendStopped = false;
          // A cancelled turn is not a failed one: the App draws the stop state from this status.
          antigravityBackgroundTasks?.clear();
          sendEnvelopes(sessionManager.endTurn('cancelled'));
          await session.flush().catch(() => {});
          if (bridgeTurn) {
            bridgeAdapter?.turnFailed(bridgeTurn.msgId, `${opts.agentName} turn cancelled`);
          }
          try {
            await replaceBackend('cancellation', { allowFallbackToNew: true });
          } catch (restartError) {
            logger.debug(`[${opts.agentName}] Failed to restart backend after cancellation:`, restartError);
          }
          session.sendSessionEvent({ type: 'ready' });
          logAcp('muted', `Backend restarted after cancellation (session: ${acpSessionId})`);
          continue;
        }
        antigravityBackgroundTasks?.clear();
        sendEnvelopes(sessionManager.endTurn('failed'));
        if (bridgeTurn) {
          bridgeAdapter?.turnFailed(bridgeTurn.msgId, error instanceof Error ? error.message : String(error));
        }
        await session.flush();
        session.sendSessionEvent({ type: 'ready' });
        logAcp('error', `Prompt error from ${opts.agentName}: ${error instanceof Error ? error.message : String(error)}`);
        clearPendingTurn(error instanceof Error ? error : new Error(String(error)));
        throw error;
      }
    }
  } finally {
    removeSessionPidFile();
    lanSocketRef.stop?.();
    if (reportToDaemonInterval !== null) {
      clearInterval(reportToDaemonInterval);
    }
    clearInterval(textFlushInterval);
    reconnectionHandle?.cancel();
    antigravityBackgroundTasks?.clear();
    clearPendingTurn(new Error('ACP runner shutting down'));

    try {
      permissionHandler.reset();
    } catch (error) {
      logger.debug(`[${opts.agentName}] Failed to reset permission handler:`, error);
    }

    backend.offMessage?.(onBackendMessage);
    await backend.dispose();

    if (bridgeAdapter) {
      try {
        await bridgeAdapter.stop();
      } catch (error) {
        logger.debug(`[${opts.agentName}] Failed to stop bridge adapter:`, error);
      }
      bridgeAdapter = null;
    }

    try {
      happyServer.stop();
    } catch (error) {
      logger.debug(`[${opts.agentName}] Failed to stop Happy MCP server:`, error);
    }

    await resetNetworkProxyPolicy();

    try {
      await session.updateMetadata((currentMetadata) => ({
        ...currentMetadata,
        lifecycleState: 'archived',
        lifecycleStateSince: Date.now(),
        archivedBy: 'cli',
        archiveReason: 'Session ended',
        expectedStatus: 'offline',
        expectedStatusSince: Date.now(),
      }));
      session.sendSessionDeath();
      await session.flush();
      await session.close();
    } catch (error) {
      logger.debug(`[${opts.agentName}] Session close failed:`, error);
    }
  }
}
