import { describe, expect, it } from 'vitest';

import {
    detectHarnessAvailability,
    getHarnessSupport,
    resetHarnessSupportCacheForTest,
    type HarnessSupportDeps,
    type VersionProbe,
} from './harnessSupport';

function machineDeps(overrides: Partial<HarnessSupportDeps> = {}): HarnessSupportDeps {
    const versions: Record<string, VersionProbe> = {
        codex: { ok: true, stdout: 'codex-cli 0.153.0\n', stderr: '' },
        agy: { ok: true, stdout: 'agy 1.5.25\n', stderr: '' },
        grok: { ok: true, stdout: 'grok 0.2.111 (94172f2aa4e5) [stable]\n', stderr: '' },
    };
    return {
        env: { PATH: '/usr/bin', HOME: '/tmp/happy-home' },
        isExecutable: () => true,
        findOnPath: (command) => `/usr/bin/${command}`,
        runVersion: async (binary) => {
            const key = binary.endsWith('/codex') ? 'codex' : binary.endsWith('/agy') ? 'agy' : binary.endsWith('/grok') ? 'grok' : '';
            return versions[key] ?? { ok: true, stdout: '', stderr: '' };
        },
        now: () => 1_000,
        cliVersion: '0.14.0-test',
        probeLocalClaudeLogin: false,
        ...overrides,
    };
}

const claudeProfile = {
    profileId: 'claude-profile',
    name: 'Claude',
    compatibility: { claude: true, codex: false, cursor: false, gemini: false, agy: false },
    environmentVariables: { ANTHROPIC_AUTH_TOKEN: 'token' },
};

const antigravityProfile = {
    profileId: 'agy-profile',
    name: 'Antigravity (Luo Yang)',
    compatibility: { claude: false, codex: false, cursor: false, gemini: false, agy: true },
    environmentVariables: { AGY_AUTH_ACCOUNT_ID: 'luo@example.test' },
};

describe('daemon harness support detection', () => {
    it('reports per-harness CLI availability with versions and install reasons', async () => {
        const available = await detectHarnessAvailability(machineDeps());
        expect(available.claude).toMatchObject({ available: true, binary: '/usr/bin/claude' });
        expect(available.codex).toMatchObject({ available: true, version: '0.153.0', binary: '/usr/bin/codex' });
        expect(available.cursor).toMatchObject({ available: true });
        expect(available.gemini).toMatchObject({ available: true });
        expect(available.agy).toMatchObject({ available: true, version: '1.5.25' });
        expect(available.agy.binary).toMatch(/agy$/);
        expect(available.grok).toMatchObject({ available: true, version: '0.2.111' });
        expect(available.grok.binary).toMatch(/grok$/);
        expect(available['happy-agent']).toMatchObject({ available: true, version: '0.14.0-test' });

        const missing = await detectHarnessAvailability(machineDeps({
            findOnPath: () => null,
            isExecutable: () => false,
        }));
        expect(missing.claude).toMatchObject({ available: false, reasonCode: 'missing-cli' });
        expect(missing.codex.reason).toContain('Codex CLI 0.153.0');
        expect(missing.cursor.reason).toContain('cursor-agent');
        expect(missing.gemini).toMatchObject({ available: false, reasonCode: 'missing-cli' });
        expect(missing.gemini.reason).toContain('Gemini CLI');
        expect(missing.agy.reason).toContain('Antigravity CLI');
        expect(missing.grok).toMatchObject({ available: false, reasonCode: 'missing-cli' });
        expect(missing.grok.reason).toContain('Grok CLI');
    });

    it('rejects an outdated Codex CLI or Antigravity CLI with the required version', async () => {
        const deps = machineDeps({
            runVersion: async (binary) => binary.endsWith('/codex')
                ? { ok: true, stdout: 'codex-cli 0.152.9\n', stderr: '' }
                : binary.endsWith('/grok')
                    ? { ok: true, stdout: 'grok 0.1.9\n', stderr: '' }
                    : { ok: true, stdout: 'agy 1.5.4\n', stderr: '' },
        });
        const result = await detectHarnessAvailability(deps);
        expect(result.codex).toMatchObject({
            available: false,
            reasonCode: 'cli-outdated',
            version: '0.152.9',
            requiredVersion: '0.153.0',
        });
        expect(result.codex.reason).toContain('0.152.9');
        expect(result.codex.reason).toContain('0.153.0');
        expect(result.agy).toMatchObject({
            available: false,
            reasonCode: 'cli-outdated',
            version: '1.5.4',
            requiredVersion: '1.5.5',
        });
        expect(result.grok).toMatchObject({
            available: false,
            reasonCode: 'cli-outdated',
            version: '0.1.9',
            requiredVersion: '0.2.0',
        });
    });

    it('evaluates Happy Agent profile support from provider env and suggests the right harness', async () => {
        resetHarnessSupportCacheForTest();
        const report = await getHarnessSupport({
            profiles: [
                claudeProfile,
                antigravityProfile,
                {
                    profileId: 'grok-profile',
                    name: 'Grok',
                    compatibility: { claude: false, codex: false, cursor: false, gemini: false, agy: false, grok: true },
                    environmentVariables: { XAI_API_KEY: 'xai-key' },
                },
                {
                    profileId: 'compat-missing',
                    name: 'OpenAI-compatible',
                    compatibility: { claude: true, codex: false, cursor: false, gemini: false, agy: false },
                    environmentVariables: { OPENAI_COMPATIBLE_BASE_URL: 'https://llm.example/v1' },
                },
            ],
        }, machineDeps());

        expect(report.profiles['claude-profile']?.claude).toEqual({ supported: true });
        expect(report.profiles['claude-profile']?.['happy-agent']).toEqual({ supported: true });
        expect(report.profiles['claude-profile']?.agy).toMatchObject({
            supported: false,
            reasonCode: 'profile-incompatible',
            suggestedHarness: 'claude',
        });
        expect(report.profiles['claude-profile']?.agy?.reason).toContain('Claude Code');

        expect(report.profiles['agy-profile']?.agy).toEqual({ supported: true });
        expect(report.profiles['agy-profile']?.claude).toMatchObject({
            supported: false,
            reasonCode: 'profile-incompatible',
            suggestedHarness: 'agy',
        });
        expect(report.profiles['agy-profile']?.['happy-agent']).toMatchObject({
            supported: false,
            reasonCode: 'profile-incompatible',
            suggestedHarness: 'agy',
        });
        expect(report.profiles['agy-profile']?.['happy-agent']?.reason).toContain('antigravity harness');

        expect(report.profiles['grok-profile']?.grok).toEqual({ supported: true });
        expect(report.profiles['grok-profile']?.claude).toMatchObject({
            supported: false,
            reasonCode: 'profile-incompatible',
            suggestedHarness: 'grok',
        });

        expect(report.profiles['compat-missing']?.['happy-agent']).toMatchObject({
            supported: false,
            reasonCode: 'profile-missing-credentials',
        });
        expect(report.profiles['compat-missing']?.['happy-agent']?.reason).toContain('OPENAI_COMPATIBLE_API_KEY');
    });

    it('carries a missing/outdated CLI reason into profile support', async () => {
        const report = await getHarnessSupport({
            profiles: [{
                profileId: 'codex-profile',
                name: 'Codex',
                compatibility: { claude: false, codex: true, cursor: false, gemini: false, agy: false },
                environmentVariables: { CODEX_AUTH_ACCOUNT_ID: 'account@example.test' },
            }],
        }, machineDeps({
            runVersion: async (binary) => binary.endsWith('/codex')
                ? { ok: true, stdout: 'codex-cli 0.150.0\n', stderr: '' }
                : { ok: true, stdout: 'agy 1.5.25\n', stderr: '' },
        }));

        expect(report.harnesses.codex).toMatchObject({ available: false, reasonCode: 'cli-outdated' });
        expect(report.profiles['codex-profile']?.codex).toMatchObject({
            supported: false,
            reasonCode: 'cli-outdated',
        });
        expect(report.profiles['codex-profile']?.codex?.reason).toContain('0.153.0');
        expect(report.profiles['codex-profile']?.['happy-agent']).toEqual({ supported: true });
    });


    it('only treats unresolved provider variables as blocking profile feedback', async () => {
        const report = await getHarnessSupport({
            profiles: [{
                profileId: 'custom-env',
                name: 'Claude with custom env',
                compatibility: { claude: true, codex: false, cursor: false, gemini: false, agy: false },
                environmentVariables: {
                    ANTHROPIC_AUTH_TOKEN: 'token',
                    MY_CUSTOM_SETTING: '${CUSTOM_DAEMON_VALUE}',
                },
            }],
        }, machineDeps());
        expect(report.profiles['custom-env']?.claude).toEqual({ supported: true });
        expect(report.profiles['custom-env']?.['happy-agent']).toEqual({ supported: true });
    });

    it('treats built-in profiles by their declared compatibility map and reports unresolved daemon env', async () => {
        const report = await getHarnessSupport({
            profiles: [{
                profileId: 'deepseek',
                name: 'DeepSeek (Reasoner)',
                isBuiltIn: true,
                compatibility: { claude: true, codex: false, cursor: true, gemini: false },
                environmentVariables: {
                    ANTHROPIC_BASE_URL: '${DEEPSEEK_BASE_URL:-https://api.deepseek.com/anthropic}',
                    ANTHROPIC_AUTH_TOKEN: '${DEEPSEEK_AUTH_TOKEN}',
                },
            }],
        }, machineDeps());
        expect(report.profiles.deepseek?.claude).toMatchObject({
            supported: false,
            reasonCode: 'profile-missing-env',
        });
        expect(report.profiles.deepseek?.claude?.reason).toContain('DEEPSEEK_AUTH_TOKEN');
        expect(report.profiles.deepseek?.['happy-agent']).toMatchObject({
            supported: false,
            reasonCode: 'profile-missing-env',
        });
    });
});
