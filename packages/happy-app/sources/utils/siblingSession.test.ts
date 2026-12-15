import { describe, expect, it } from 'vitest';
import type { Metadata, Session } from '@/sync/storageTypes';
import type { AIBackendProfile } from '@/sync/settings';
import { buildComposerDataFromSession, buildSiblingSpawnOptions, sessionSiblingSnapshot } from './siblingSession';

const profile: AIBackendProfile = {
    id: 'test-profile',
    name: 'Test Profile',
    version: '1.0.0',
    environmentVariables: [
        { name: 'ANTHROPIC_BASE_URL', value: 'https://llm.example/llm' },
    ],
    compatibility: { claude: true, codex: false, cursor: false, gemini: false },
    proxyViaRelay: true,
    isBuiltIn: false,
    createdAt: 0,
    updatedAt: 0,
};

function makeSession(metadata: Partial<Metadata>, extra: Partial<Session> = {}): Session {
    return {
        id: 'source',
        seq: 1,
        createdAt: 1,
        updatedAt: 1,
        active: true,
        activeAt: 1,
        metadata: {
            path: '/tmp/repo',
            host: 'dev',
            machineId: 'machine-1',
            homeDir: '/tmp',
            ...metadata,
        } as Metadata,
        metadataVersion: 1,
        agentState: null,
        agentStateVersion: 0,
        thinking: false,
        thinkingAt: 0,
        presence: 'online',
        ...extra,
    };
}

describe('siblingSession', () => {
    it('carries CLI profile, mode, sandbox and directory into the sibling spawn', () => {
        const session = makeSession(
            {
                path: '/tmp/repo',
                flavor: 'claude',
            },
            {
                permissionMode: 'acceptEdits',
                modelMode: 'claude-sonnet-5',
                sandboxIsolation: 'strict',
                profileId: 'test-profile',
            },
        );
        const options = buildSiblingSpawnOptions(session, [profile]);
        expect(options).toMatchObject({
            machineId: 'machine-1',
            directory: '/tmp/repo',
            agent: 'claude',
            proxyViaRelay: true,
            sandboxConfig: { enabled: true, sessionIsolation: 'strict' },
        });
        expect(options.environmentVariables).toEqual({
            ANTHROPIC_BASE_URL: 'https://llm.example/llm',
            HAPPY_INITIAL_PROFILE_ID: 'test-profile',
        });
        expect(sessionSiblingSnapshot(session)).toMatchObject({
            permissionMode: 'acceptEdits',
            model: 'claude-sonnet-5',
            modelModeKey: 'claude-sonnet-5',
            sandboxIsolation: 'strict',
            profileId: 'test-profile',
        });
    });

    it('resolves a home-relative path and carries cursor initial modes', () => {
        const session = makeSession(
            {
                path: '~/Projects/app',
                homeDir: '/Users/me',
                flavor: 'cursor-acp',
            },
            {
                permissionMode: 'plan',
                modelMode: 'auto',
                maxMode: true,
            },
        );
        const options = buildSiblingSpawnOptions(session, []);
        expect(options.directory).toBe('/Users/me/Projects/app');
        expect(options.agent).toBe('cursor-acp');
        expect(options.environmentVariables).toMatchObject({
            HAPPY_CURSOR_INITIAL_PERMISSION_MODE: 'plan',
            HAPPY_CURSOR_INITIAL_MODEL: 'auto',
            HAPPY_CURSOR_INITIAL_MAX_MODE: '1',
        });
    });

    it('carries Happy Agent provider, model, effort and permission selection', () => {
        const session = makeSession(
            {
                flavor: 'claude',
                client: { id: 'rig' },
                path: '/tmp/agent-workspace',
                models: [
                    {
                        code: 'anthropic:claude-sonnet',
                        value: 'Sonnet',
                        id: 'claude-sonnet',
                        name: 'Sonnet',
                        providerId: 'anthropic',
                        providerName: 'Anthropic',
                        thinkingLevels: ['low', 'high'],
                        defaultThinkingLevel: 'high',
                    },
                ],
                model: { providerId: 'anthropic', id: 'claude-sonnet' },
                operatingModes: [{ code: 'auto', value: 'Auto' }],
                reasoning: { current: 'low', levels: ['low', 'high'] },
            },
            {
                permissionMode: 'auto',
            },
        );
        const options = buildSiblingSpawnOptions(session, [profile]);
        expect(options).toEqual({
            machineId: 'machine-1',
            directory: '/tmp/agent-workspace',
            agent: 'rig',
            providerId: 'anthropic',
            modelId: 'claude-sonnet',
            effort: 'low',
            permissionMode: 'auto',
        });
        expect(options.environmentVariables).toBeUndefined();
        expect(sessionSiblingSnapshot(session).modelModeKey).toBe('anthropic:claude-sonnet');
    });

    it('builds the long-press composer payload from the same configuration', () => {
        const session = makeSession(
            { flavor: 'codex', path: '/tmp/repo' },
            { permissionMode: 'default', modelMode: 'gpt-5', profileId: null },
        );
        expect(buildComposerDataFromSession(session)).toEqual({
            machineId: 'machine-1',
            path: '/tmp/repo',
            agentType: 'codex',
            sessionType: 'simple',
            permissionMode: 'default',
            modelMode: 'gpt-5',
            sandboxIsolation: 'off',
            profileId: null,
        });
    });

    it('refuses a session without a machine or directory', () => {
        const noMachine = makeSession({ machineId: undefined });
        expect(() => buildSiblingSpawnOptions(noMachine, [])).toThrow('machine');
        const noDirectory = makeSession({ path: '' });
        expect(() => buildSiblingSpawnOptions(noDirectory, [])).toThrow('directory');
    });
});
