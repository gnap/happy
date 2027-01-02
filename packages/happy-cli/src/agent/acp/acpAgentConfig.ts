import { execSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export type AcpAgentConfig = {
  command: string;
  args: string[];
};

function resolveCursorAgentPath(): string {
  const envPath = process.env.CURSOR_AGENT_PATH;
  if (envPath) return envPath;
  // Prefer the ~/.local version (2026.03.x+) which fixes sub-agent Task LLM calls hanging forever.
  // The Homebrew version (2026.02.x) has richer rawInput for tool calls but sub-agent tasks never
  // complete (LLM API calls hang indefinitely). Local bin Task description falls back to title.
  const preferred = [
    '/Users/gnap/.local/bin/cursor-agent',
    '/opt/homebrew/bin/cursor-agent',
    '/usr/local/bin/cursor-agent',
  ];
  const found = preferred.find(p => existsSync(p));
  if (found) return found;
  try {
    const fromWhich = execSync('which cursor-agent', { encoding: 'utf8' }).trim();
    if (fromWhich) return fromWhich;
  } catch { /* not in PATH */ }
  return 'cursor-agent';
}

/**
 * Locate the Antigravity CLI. The official installer writes `~/.local/bin/agy`, which a daemon
 * started by launchd may not have on PATH, so check the known install locations before `which`.
 */
export function resolveAntigravityPath(): string {
  const envPath = process.env.ANTIGRAVITY_CLI_PATH;
  if (envPath) return envPath;
  const preferred = [
    join(homedir(), '.local/bin/agy'),
    '/opt/homebrew/bin/agy',
    '/usr/local/bin/agy',
  ];
  const found = preferred.find((candidate) => existsSync(candidate));
  if (found) return found;
  try {
    const fromWhich = execSync('which agy', { encoding: 'utf8' }).trim();
    if (fromWhich) return fromWhich;
  } catch { /* not in PATH */ }
  return 'agy';
}

/**
 * Locate the official Grok CLI. The installer writes `~/.local/bin/grok`, which a daemon started
 * by launchd may not have on PATH, so check known locations before `which`.
 */
export function resolveGrokPath(env: NodeJS.ProcessEnv = process.env): string {
  const envPath = env.GROK_CLI_PATH?.trim();
  if (envPath) return envPath;
  const home = env.HOME?.trim() || homedir();
  const preferred = [
    join(home, '.local/bin/grok'),
    '/opt/homebrew/bin/grok',
    '/usr/local/bin/grok',
  ];
  const found = preferred.find((candidate) => existsSync(candidate));
  if (found) return found;
  try {
    const fromWhich = execSync('which grok', { encoding: 'utf8' }).trim();
    if (fromWhich) return fromWhich;
  } catch { /* not in PATH */ }
  return 'grok';
}

export const KNOWN_ACP_AGENTS: Record<string, AcpAgentConfig> = {
  gemini: { command: 'gemini', args: ['--experimental-acp'] },
  opencode: { command: 'opencode', args: ['acp'] },
  get grok() { return { command: resolveGrokPath(), args: ['agent', 'stdio'] }; },
  // Antigravity replaced the retired Gemini CLI as the Gemini-family harness. `antigravity`
  // is accepted as the same agent's name for callers that spell the product out.
  get agy() { return { command: resolveAntigravityPath(), args: ['acp'] }; },
  get antigravity() { return { command: resolveAntigravityPath(), args: ['acp'] }; },
  get cursor() { return { command: resolveCursorAgentPath(), args: ['acp'] }; },
};

export type ResolvedAcpAgentConfig = {
  agentName: string;
  command: string;
  args: string[];
};

export function resolveAcpAgentConfig(cliArgs: string[]): ResolvedAcpAgentConfig {
  if (cliArgs.length === 0) {
    throw new Error('Usage: happy acp <agent-name> or happy acp -- <command> [args]');
  }

  if (cliArgs[0] === '--') {
    const command = cliArgs[1];
    if (!command) {
      throw new Error('Missing command after "--". Usage: happy acp -- <command> [args]');
    }
    return {
      agentName: command,
      command,
      args: cliArgs.slice(2),
    };
  }

  const agentName = cliArgs[0];
  const known = KNOWN_ACP_AGENTS[agentName];
  if (known) {
    const passthroughArgs = cliArgs
      .slice(1)
      // Backward-compatible with old OpenCode docs/flags.
      .filter((arg) => !(agentName === 'opencode' && arg === '--acp'));
    return {
      agentName,
      command: known.command,
      args: [...known.args, ...passthroughArgs],
    };
  }

  return {
    agentName,
    command: agentName,
    args: cliArgs.slice(1),
  };
}
