import { describe, expect, it } from 'vitest';
import type { Metadata, Session } from '@/sync/storageTypes';
import type { AIBackendProfile } from '@/sync/settings';
import {
    buildComposerDataFromSession,
    buildSiblingSpawnOptions,
    findSpawnedSiblingSession,
    pendingSiblingResolved,
    sessionMatchesSiblingTargets,
    sessionSiblingSnapshot,
} from './siblingSession';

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
        expect(options.seed).toMatchObject({
            permissionMode: 'acceptEdits',
            modelMode: 'claude-sonnet-5',
            profileId: 'test-profile',
            sandboxIsolation: 'strict',
            metadata: { profileId: 'test-profile' },
        });
        expect(sessionSiblingSnapshot(session)).toMatchObject({
            permissionMode: 'acceptEdits',
            model: 'claude-sonnet-5',
            modelModeKey: 'claude-sonnet-5',
            sandboxIsolation: 'strict',
            profileId: 'test-profile',
        });
    });

    it('copies the checkout grouping facts and metadata-only mode into the sibling seed', () => {
        const session = makeSession(
            {
                path: '/Users/me/Worktrees/app',
                homeDir: '/Users/me',
                flavor: 'claude',
                projectPath: '/Users/me/Projects/app',
                branchName: 'feature/x',
                isWorktree: true,
                currentModelCode: 'claude-opus-5',
                currentOperatingModeCode: 'plan',
                currentEffort: 'high',
                models: [{ code: 'claude-opus-5', value: 'Opus' }],
        },
            { permissionMode: undefined, profileId: undefined },
        );
        const options = buildSiblingSpawnOptions(session, []);
        expect(options.seed?.metadata).toMatchObject({
            projectPath: '/Users/me/Projects/app',
            branchName: 'feature/x',
            isWorktree: true,
            homeDir: '/Users/me',
            models: [{ code: 'claude-opus-5', value: 'Opus' }],
        });
        expect(options.seed).toMatchObject({
            permissionMode: 'plan',
            modelMode: 'claude-opus-5',
            thinkingLevel: 'high',
        });
    });

    it('resolves a home-relative path and carries cursor initial modes for a historical ACP Cursor chat', () => {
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
        // The incomplete Cursor ACP branch was removed; its chats continue as native Cursor.
        expect(options.agent).toBe('cursor');
        expect(options.environmentVariables).toMatchObject({
            HAPPY_CURSOR_INITIAL_PERMISSION_MODE: 'plan',
            HAPPY_CURSOR_INITIAL_MODEL: 'auto',
            HAPPY_CURSOR_INITIAL_MAX_MODE: '1',
        });
    });

    it('carries the profile env for a happy-agent sibling spawn', () => {
        const session = makeSession(
            { flavor: 'happy-agent', path: '/tmp/agent-workspace' },
            { permissionMode: 'default', modelMode: 'default', profileId: 'test-profile' },
        );
        const options = buildSiblingSpawnOptions(session, [profile]);
        expect(options).toMatchObject({
            machineId: 'machine-1',
            directory: '/tmp/agent-workspace',
            agent: 'happy-agent',
            environmentVariables: {
                ANTHROPIC_BASE_URL: 'https://llm.example/llm',
                HAPPY_INITIAL_PROFILE_ID: 'test-profile',
            },
        });
        expect(sessionSiblingSnapshot(session)).toMatchObject({ agentType: 'happy-agent' });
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
            smartProfileId: null,
        });
    });


    it('falls back to the metadata profile when the row has no local override yet', () => {
        const session = makeSession(
            { path: '/tmp/repo', flavor: 'claude', profileId: 'test-profile' },
            { profileId: undefined },
        );
        expect(sessionSiblingSnapshot(session).profileId).toBe('test-profile');
    });

    it('keeps an explicit happy-agent default model tier', () => {
        const session = makeSession(
            { path: '/tmp/repo', flavor: 'happy-agent', currentModelCode: 'default' },
            { modelMode: 'default', profileId: 'test-profile' },
        );
        expect(sessionSiblingSnapshot(session).modelModeKey).toBe('default');
    });

    it('matches a spawned row by any identity the daemon may use', () => {
        const row = makeSession({}, {
            id: 'local-uid',
            sessionUid: 'local-uid',
            daemonTag: 'daemon-tag',
            serverSessionId: 'server-id',
        });
        expect(sessionMatchesSiblingTargets(row, ['server-id'])).toBe(true);
        expect(sessionMatchesSiblingTargets(row, ['daemon-tag'])).toBe(true);
        expect(sessionMatchesSiblingTargets(row, ['other'])).toBe(false);
    });

    it('retires the pending placeholder once the real tab is listed', () => {
        const pending = { baseline: ['source'], targets: ['new-uid'] };
        const source = makeSession({});
        expect(pendingSiblingResolved(pending, [source])).toBe(false);
        // A row under the announced uid, even before the answer's target matched it.
        expect(pendingSiblingResolved({ baseline: ['source'], targets: [] }, [
            source,
            makeSession({}, { id: 'new-uid' }),
        ])).toBe(true);
        // A row already present under its server id.
        expect(pendingSiblingResolved(pending, [
            source,
            makeSession({}, { id: 'server-id', serverSessionId: 'new-uid' }),
        ])).toBe(true);
    });

    it('finds the spawned row by identity or as the new row in the same checkout', () => {
        const source = makeSession({ path: '/tmp/repo', machineId: 'machine-1' }, { id: 'source' });
        const pending = { baseline: ['source'], targets: ['new-uid'] };
        const byUid = makeSession({}, { id: 'alias-id', sessionUid: 'new-uid' });
        expect(findSpawnedSiblingSession([source, byUid], pending, source)?.id).toBe('alias-id');

        const newRow = makeSession({ path: '/tmp/repo', machineId: 'machine-1' }, {
            id: 'server-id',
            createdAt: 1000,
        });
        expect(findSpawnedSiblingSession([source, newRow], { baseline: ['source'], targets: [] }, source, 500)?.id).toBe('server-id');
        expect(findSpawnedSiblingSession([source, newRow], { baseline: ['source'], targets: [] }, source, 2000)).toBeUndefined();
        const elsewhere = makeSession({ path: '/tmp/other', machineId: 'machine-1' }, { id: 'elsewhere' });
        expect(findSpawnedSiblingSession([source, elsewhere], { baseline: ['source'], targets: [] }, source)).toBeUndefined();
    });

    it('refuses a session without a machine or directory', () => {
        const noMachine = makeSession({ machineId: undefined });
        expect(() => buildSiblingSpawnOptions(noMachine, [])).toThrow('machine');
        const noDirectory = makeSession({ path: '' });
        expect(() => buildSiblingSpawnOptions(noDirectory, [])).toThrow('directory');
    });
});
