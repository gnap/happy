import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { applyProfileEnvToProcess, isolatedProfileEnv, mergeProfileIntoEnv, stripProfileManagedEnv } from './profileEnv';

describe('profileEnv', () => {
    it('stripProfileManagedEnv removes all provider-family profile keys', () => {
        const result = stripProfileManagedEnv({
            PATH: '/bin',
            ANTHROPIC_MODEL: 'deepseek',
            ANTHROPIC_BASE_URL: 'https://deepseek.example',
            CLAUDE_CODE_OAUTH_TOKEN: 'oauth',
            OPENAI_API_KEY: 'sk-openai',
            OPENAI_BASE_URL: 'https://openai.example/v1',
            CODEX_MODEL: 'gpt-6.2-sol',
            AZURE_OPENAI_API_KEY: 'azure',
            GEMINI_API_KEY: 'gemini',
            GOOGLE_GEMINI_BASE_URL: 'https://gemini.example',
            AGY_AUTH_JSON: 'auth',
            TOGETHER_API_KEY: 'together',
            TOGETHER_MODEL: 'model',
            XAI_API_KEY: 'xai',
            GROK_MODEL: 'grok-4.5',
            HAPPY_HOME_DIR: '/home/user/.happy',
        });
        expect(result).toEqual({
            PATH: '/bin',
            HAPPY_HOME_DIR: '/home/user/.happy',
        });
    });

    it('mergeProfileIntoEnv replaces managed keys from profile', () => {
        const result = mergeProfileIntoEnv(
            {
                ANTHROPIC_MODEL: 'deepseek-v4-pro',
                ANTHROPIC_DEFAULT_SONNET_MODEL: 'deepseek-v4-pro',
                PATH: '/bin',
            },
            {
                ANTHROPIC_BASE_URL: 'https://llm-center.example/llm',
                ANTHROPIC_AUTH_TOKEN: 'sk-profile',
                ANTHROPIC_DEFAULT_OPUS_MODEL: 'CLAUDE_test',
            },
        );
        expect(result.ANTHROPIC_MODEL).toBeUndefined();
        expect(result.ANTHROPIC_DEFAULT_SONNET_MODEL).toBeUndefined();
        expect(result.ANTHROPIC_BASE_URL).toBe('https://llm-center.example/llm');
        expect(result.ANTHROPIC_AUTH_TOKEN).toBe('sk-profile');
        expect(result.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe('CLAUDE_test');
        expect(result.PATH).toBe('/bin');
    });

    it('isolatedProfileEnv unsets inherited provider keys that the profile does not define', () => {
        const isolated = isolatedProfileEnv(
            {
                PATH: '/bin',
                HAPPY_HOME_DIR: '/home/user/.happy',
                ANTHROPIC_BASE_URL: 'https://llm-center.example/llm',
                ANTHROPIC_AUTH_TOKEN: 'main-token',
                ANTHROPIC_DEFAULT_OPUS_MODEL: 'glm-5.3-mb[1m]',
                ANTHROPIC_DEFAULT_SONNET_MODEL: 'glm-5.3-mb[1m]',
                CLAUDE_CODE_OAUTH_TOKEN: 'main-oauth',
                HAPPY_PROXY_ROUTE: 'Llm Center',
                HAPPY_PROXY_VIA_RELAY: '1',
                OPENAI_API_KEY: 'sk-main',
            },
            {
                CLAUDE_CODE_OAUTH_TOKEN: 'profile-oauth',
                HAPPY_PROXY_ROUTE: 'Luo Yang Anthropic',
            },
        );
        expect(isolated).toMatchObject({
            PATH: '/bin',
            HAPPY_HOME_DIR: '/home/user/.happy',
            CLAUDE_CODE_OAUTH_TOKEN: 'profile-oauth',
            HAPPY_PROXY_ROUTE: 'Luo Yang Anthropic',
        });
        for (const key of [
            'ANTHROPIC_BASE_URL',
            'ANTHROPIC_AUTH_TOKEN',
            'ANTHROPIC_DEFAULT_OPUS_MODEL',
            'ANTHROPIC_DEFAULT_SONNET_MODEL',
            'HAPPY_PROXY_VIA_RELAY',
            'OPENAI_API_KEY',
        ]) {
            expect(Object.prototype.hasOwnProperty.call(isolated, key)).toBe(true);
            expect(isolated[key]).toBeUndefined();
        }
        // Node drops undefined environment entries when spawning, so the child cannot inherit
        // the main session's endpoint/auth from process.env.
        const child = spawnSync(process.execPath, ['-e',
            'console.log(JSON.stringify({base:process.env.ANTHROPIC_BASE_URL??null,auth:process.env.ANTHROPIC_AUTH_TOKEN??null,oauth:process.env.CLAUDE_CODE_OAUTH_TOKEN??null,path:process.env.PATH?"yes":null,proxy:process.env.HAPPY_PROXY_ROUTE??null}))',
        ], { env: isolated, encoding: 'utf8' });
        expect(JSON.parse(child.stdout.trim())).toEqual({
            base: null,
            auth: null,
            oauth: 'profile-oauth',
            path: 'yes',
            proxy: 'Luo Yang Anthropic',
        });
    });

    it('isolatedProfileEnv keeps managed keys the profile defines explicitly', () => {
        const isolated = isolatedProfileEnv(
            { PATH: '/bin', ANTHROPIC_AUTH_TOKEN: 'main', ANTHROPIC_DEFAULT_OPUS_MODEL: 'glm', HAPPY_PROXY_ROUTE: 'main' },
            { ANTHROPIC_BASE_URL: 'https://profile.example', ANTHROPIC_AUTH_TOKEN: 'profile' },
        );
        expect(isolated.ANTHROPIC_BASE_URL).toBe('https://profile.example');
        expect(isolated.ANTHROPIC_AUTH_TOKEN).toBe('profile');
        expect(Object.prototype.hasOwnProperty.call(isolated, 'ANTHROPIC_DEFAULT_OPUS_MODEL')).toBe(true);
        expect(isolated.ANTHROPIC_DEFAULT_OPUS_MODEL).toBeUndefined();
        expect(Object.prototype.hasOwnProperty.call(isolated, 'HAPPY_PROXY_ROUTE')).toBe(true);
        expect(isolated.HAPPY_PROXY_ROUTE).toBeUndefined();
    });

    it('applyProfileEnvToProcess leaves daemon-expanded vault values untouched', () => {
        const previous = process.env.ANTHROPIC_AUTH_TOKEN;
        try {
            process.env.ANTHROPIC_AUTH_TOKEN = 'old';
            applyProfileEnvToProcess({ ANTHROPIC_AUTH_TOKEN: 'literal-${KEEP}' }, { expanded: true });
            expect(process.env.ANTHROPIC_AUTH_TOKEN).toBe('literal-${KEEP}');
        } finally {
            if (previous === undefined) delete process.env.ANTHROPIC_AUTH_TOKEN;
            else process.env.ANTHROPIC_AUTH_TOKEN = previous;
        }
    });

    it('applyProfileEnvToProcess clears stale managed keys across provider families', () => {
        const keys = ['ANTHROPIC_MODEL', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY', 'CODEX_MODEL'];
        const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
        try {
            process.env.ANTHROPIC_MODEL = 'deepseek-v4-pro';
            process.env.ANTHROPIC_BASE_URL = 'https://deepseek.example';
            process.env.OPENAI_API_KEY = 'sk-old-openai';
            process.env.CODEX_MODEL = 'old-codex';
            applyProfileEnvToProcess({
                ANTHROPIC_BASE_URL: 'https://llm-center.example/llm',
                ANTHROPIC_AUTH_TOKEN: 'sk-profile',
            });
            expect(process.env.ANTHROPIC_MODEL).toBeUndefined();
            expect(process.env.ANTHROPIC_BASE_URL).toBe('https://llm-center.example/llm');
            expect(process.env.ANTHROPIC_AUTH_TOKEN).toBe('sk-profile');
            expect(process.env.OPENAI_API_KEY).toBeUndefined();
            expect(process.env.CODEX_MODEL).toBeUndefined();

            // Switching from Claude to Codex must not leave the old Claude profile behind.
            applyProfileEnvToProcess({
                OPENAI_API_KEY: 'sk-codex',
                OPENAI_MODEL: 'gpt-6.2-sol',
            });
            expect(process.env.ANTHROPIC_BASE_URL).toBeUndefined();
            expect(process.env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
            expect(process.env.OPENAI_API_KEY).toBe('sk-codex');
            expect(process.env.OPENAI_MODEL).toBe('gpt-6.2-sol');
        } finally {
            for (const key of keys) {
                const value = previous[key];
                if (value === undefined) delete process.env[key];
                else process.env[key] = value;
            }
            delete process.env.OPENAI_MODEL;
        }
    });
});
