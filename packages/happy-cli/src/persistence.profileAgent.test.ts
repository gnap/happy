import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { AIBackendProfileSchema, validateProfileForAgent } from './persistence';

function geminiOnlyProfile() {
  return AIBackendProfileSchema.parse({
    id: randomUUID(),
    name: 'LLMCenter',
    compatibility: { claude: false, codex: false, cursor: false, gemini: true },
  });
}

describe('validateProfileForAgent with Antigravity', () => {
  it('reuses the Gemini compatibility for Antigravity profiles', () => {
    const profile = geminiOnlyProfile();
    expect(validateProfileForAgent(profile, 'gemini')).toBe(true);
    expect(validateProfileForAgent(profile, 'agy')).toBe(true);
    expect(validateProfileForAgent(profile, 'claude')).toBe(false);
  });

  it('does not offer a Gemini-only profile to another harness', () => {
    const profile = geminiOnlyProfile();
    expect(validateProfileForAgent(profile, 'codex')).toBe(false);
  });

  it('keeps an explicit Antigravity profile distinct from Gemini', () => {
    const profile = AIBackendProfileSchema.parse({
      id: randomUUID(),
      name: 'Antigravity LLMCenter',
      compatibility: { claude: false, codex: false, cursor: false, gemini: false, agy: true },
    });
    expect(validateProfileForAgent(profile, 'agy')).toBe(true);
    expect(validateProfileForAgent(profile, 'gemini')).toBe(false);
  });
});

describe('validateProfileForAgent with Grok', () => {
  it('offers a Grok profile only to the Grok harness', () => {
    const profile = AIBackendProfileSchema.parse({
      id: randomUUID(),
      name: 'Grok Build',
      compatibility: { claude: false, codex: false, cursor: false, gemini: false, agy: false, grok: true },
      environmentVariables: [{ name: 'XAI_API_KEY', value: 'xai-key' }],
    });
    expect(validateProfileForAgent(profile, 'grok')).toBe(true);
    expect(validateProfileForAgent(profile, 'claude')).toBe(false);
    expect(validateProfileForAgent(profile, 'codex')).toBe(false);
  });
});
