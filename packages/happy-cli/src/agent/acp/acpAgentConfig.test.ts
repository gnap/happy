import { describe, expect, it } from 'vitest';
import { KNOWN_ACP_AGENTS, resolveAcpAgentConfig } from './acpAgentConfig';

describe('KNOWN_ACP_AGENTS', () => {
  it('defines built-in Gemini, OpenCode, Grok, Antigravity and Cursor command mappings', () => {
    expect(KNOWN_ACP_AGENTS.gemini).toEqual({ command: 'gemini', args: ['--experimental-acp'] });
    expect(KNOWN_ACP_AGENTS.opencode).toEqual({ command: 'opencode', args: ['acp'] });
    // The command may be an absolute path on a host with the official install.
    expect(KNOWN_ACP_AGENTS.agy.command.endsWith('agy')).toBe(true);
    expect(KNOWN_ACP_AGENTS.agy.args).toEqual(['acp']);
    expect(KNOWN_ACP_AGENTS.antigravity.command.endsWith('agy')).toBe(true);
    expect(KNOWN_ACP_AGENTS.antigravity.args).toEqual(['acp']);
    expect(KNOWN_ACP_AGENTS.cursor.args).toEqual(['acp']);
    expect(typeof KNOWN_ACP_AGENTS.cursor.command).toBe('string');
    expect(KNOWN_ACP_AGENTS.grok.command.endsWith('grok')).toBe(true);
    expect(KNOWN_ACP_AGENTS.grok.args).toEqual(['agent', 'stdio']);
    expect(Object.keys(KNOWN_ACP_AGENTS).sort()).toEqual(['agy', 'antigravity', 'cursor', 'gemini', 'grok', 'opencode']);
  });
});

describe('resolveAcpAgentConfig', () => {
  it('resolves known agent names to predefined command + args', () => {
    expect(resolveAcpAgentConfig(['gemini'])).toEqual({
      agentName: 'gemini',
      command: 'gemini',
      args: ['--experimental-acp'],
    });
  });

  it('appends extra CLI args for known agent aliases', () => {
    expect(resolveAcpAgentConfig(['opencode', '--foo'])).toEqual({
      agentName: 'opencode',
      command: 'opencode',
      args: ['acp', '--foo'],
    });
  });

  it('resolves Antigravity from either name to `agy acp`', () => {
    const agy = resolveAcpAgentConfig(['agy']);
    expect(agy.agentName).toBe('agy');
    expect(agy.command.endsWith('agy')).toBe(true);
    expect(agy.args).toEqual(['acp']);

    const antigravity = resolveAcpAgentConfig(['antigravity', '--verbose']);
    expect(antigravity.agentName).toBe('antigravity');
    expect(antigravity.command.endsWith('agy')).toBe(true);
    expect(antigravity.args).toEqual(['acp', '--verbose']);
  });

  it('strips legacy --acp for opencode compatibility', () => {
    expect(resolveAcpAgentConfig(['opencode', '--acp', '--foo'])).toEqual({
      agentName: 'opencode',
      command: 'opencode',
      args: ['acp', '--foo'],
    });
  });

  it('resolves Grok to its ACP stdio server and appends extra args', () => {
    const grok = resolveAcpAgentConfig(['grok', '--verbose']);
    expect(grok.agentName).toBe('grok');
    expect(grok.command.endsWith('grok')).toBe(true);
    expect(grok.args).toEqual(['agent', 'stdio', '--verbose']);
  });

  it('resolves custom command form with -- separator', () => {
    expect(resolveAcpAgentConfig(['--', 'custom-agent', '--flag'])).toEqual({
      agentName: 'custom-agent',
      command: 'custom-agent',
      args: ['--flag'],
    });
  });

  it('treats unknown agent names as direct commands', () => {
    expect(resolveAcpAgentConfig(['my-agent', '--x'])).toEqual({
      agentName: 'my-agent',
      command: 'my-agent',
      args: ['--x'],
    });
  });

  it('throws with helpful usage when no args are provided', () => {
    expect(() => resolveAcpAgentConfig([])).toThrow('Usage: happy acp <agent-name> or happy acp -- <command> [args]');
  });

  it('throws when separator form omits command', () => {
    expect(() => resolveAcpAgentConfig(['--'])).toThrow('Missing command after "--". Usage: happy acp -- <command> [args]');
  });
});
