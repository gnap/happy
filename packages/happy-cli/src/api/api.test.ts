import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ApiClient } from './api';
import axios from 'axios';
import { connectionState } from '@/utils/serverConnectionErrors';
import { logger } from '@/ui/logger';
import { buildSyncedSessionMetadata, sanitizeSessionMetadataForApp, shouldSyncSessionMetadata } from './types';

// Use vi.hoisted to ensure mock functions are available when vi.mock factory runs
const { mockPost, mockIsAxiosError } = vi.hoisted(() => ({
    mockPost: vi.fn(),
    mockIsAxiosError: vi.fn(() => true)
}));

vi.mock('axios', () => ({
    default: {
        post: mockPost,
        isAxiosError: mockIsAxiosError
    },
    isAxiosError: mockIsAxiosError
}));

// Keep the create record out of the real happy home in unit tests; the record module has its
// own tests with a temp home.
vi.mock('./sessionCreateRecord', () => ({
    writeSessionCreateRecord: vi.fn((record: Record<string, unknown>) => ({ v: 1, ...record })),
    markSessionCreateRegistered: vi.fn(),
}));

vi.mock('@/ui/logger', () => ({
    // The whole method set, not just `debug`. A mock missing one a code path reaches throws
    // `logger.warn is not a function` from inside that path, which reads as the path being broken
    // when it is only the stand-in that is incomplete — and the throw lands before the handling
    // being tested, so the assertions see a crash rather than the outcome.
    logger: {
        debug: vi.fn(),
        debugLargeJson: vi.fn(),
        info: vi.fn(),
        infoDeveloper: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
    }
}));

// Mock encryption utilities
vi.mock('./encryption', () => ({
    decodeBase64: vi.fn((data: string) => data),
    encodeBase64: vi.fn((data: any) => data),
    decrypt: vi.fn((data: any) => data),
    encrypt: vi.fn((data: any) => data)
}));

// Mock configuration
vi.mock('./configuration', () => ({
    configuration: {
        serverUrl: 'https://api.example.com'
    }
}));

// Mock libsodium encryption
vi.mock('./libsodiumEncryption', () => ({
    libsodiumEncryptForPublicKey: vi.fn((data: any) => new Uint8Array(32))
}));

// Global test metadata
const testMetadata = {
    path: '/tmp',
    host: 'localhost',
    homeDir: '/home/user',
    happyHomeDir: '/home/user/.happy',
    happyLibDir: '/home/user/.happy/lib',
    happyToolsDir: '/home/user/.happy/tools'
};

const testMachineMetadata = {
    host: 'localhost',
    platform: 'darwin',
    happyCliVersion: '1.0.0',
    homeDir: '/home/user',
    happyHomeDir: '/home/user/.happy',
    happyLibDir: '/home/user/.happy/lib'
};

describe('Api server error handling', () => {
    let api: ApiClient;

    beforeEach(async () => {
        vi.clearAllMocks();
        connectionState.reset(); // Reset offline state between tests

        // Create a mock credential
        const mockCredential = {
            token: 'fake-token',
            encryption: {
                type: 'legacy' as const,
                secret: new Uint8Array(32)
            }
        };

        api = await ApiClient.create(mockCredential);
    });

    describe('getOrCreateSession', () => {
        it('should return null when Happy server is unreachable (ECONNREFUSED)', async () => {
            // The offline notice is emitted through `logger.warn`, and `@/ui/logger` is mocked in
            // this file — so a spy on `console` watches a channel nothing writes to any more. Spy
            // the logger's own method, which is what the code actually calls.
            const consoleSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});

            // Mock axios to throw connection refused error
            mockPost.mockRejectedValue({ code: 'ECONNREFUSED' });

            const result = await api.getOrCreateSession({
                tag: 'test-tag',
                metadata: testMetadata,
                state: null
            });

            expect(result).toBeNull();
            expect(consoleSpy).toHaveBeenCalledWith(
                expect.stringContaining('⚠️  Happy server unreachable')
            );

            consoleSpy.mockRestore();
        });

        it('should return null when Happy server cannot be found (ENOTFOUND)', async () => {
            connectionState.reset();
            // The offline notice is emitted through `logger.warn`, and `@/ui/logger` is mocked in
            // this file — so a spy on `console` watches a channel nothing writes to any more. Spy
            // the logger's own method, which is what the code actually calls.
            const consoleSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});

            // Mock axios to throw DNS resolution error
            mockPost.mockRejectedValue({ code: 'ENOTFOUND' });

            const result = await api.getOrCreateSession({
                tag: 'test-tag',
                metadata: testMetadata,
                state: null
            });

            expect(result).toBeNull();
            expect(consoleSpy).toHaveBeenCalledWith(
                expect.stringContaining('⚠️  Happy server unreachable')
            );

            consoleSpy.mockRestore();
        });

        it('should return null when Happy server times out (ETIMEDOUT)', async () => {
            connectionState.reset();
            // The offline notice is emitted through `logger.warn`, and `@/ui/logger` is mocked in
            // this file — so a spy on `console` watches a channel nothing writes to any more. Spy
            // the logger's own method, which is what the code actually calls.
            const consoleSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});

            // Mock axios to throw timeout error
            mockPost.mockRejectedValue({ code: 'ETIMEDOUT' });

            const result = await api.getOrCreateSession({
                tag: 'test-tag',
                metadata: testMetadata,
                state: null
            });

            expect(result).toBeNull();
            expect(consoleSpy).toHaveBeenCalledWith(
                expect.stringContaining('⚠️  Happy server unreachable')
            );

            consoleSpy.mockRestore();
        });

        it('should return null when the DNS lookup times out with a nested cause (ETIMEOUT)', async () => {
            connectionState.reset();
            const consoleSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});

            // Bun/libc surface a stalled resolver as ETIMEOUT; a fetch/axios wrapper may leave the
            // code only on `cause`, which is the shape that used to be thrown instead of retried.
            mockPost.mockRejectedValue({
                message: 'getaddrinfo ETIMEOUT api.cluster-fluster.com',
                cause: { code: 'ETIMEOUT' },
            });

            const result = await api.getOrCreateSession({
                tag: 'test-tag',
                metadata: testMetadata,
                state: null
            });

            expect(result).toBeNull();
            expect(consoleSpy).toHaveBeenCalledWith(
                expect.stringContaining('⚠️  Happy server unreachable')
            );

            consoleSpy.mockRestore();
        });

        it('should return null when session endpoint returns 404', async () => {
            connectionState.reset();
            // The offline notice is emitted through `logger.warn`, and `@/ui/logger` is mocked in
            // this file — so a spy on `console` watches a channel nothing writes to any more. Spy
            // the logger's own method, which is what the code actually calls.
            const consoleSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});

            // Mock axios to return 404
            mockPost.mockRejectedValue({
                response: { status: 404 },
                isAxiosError: true
            });

            const result = await api.getOrCreateSession({
                tag: 'test-tag',
                metadata: testMetadata,
                state: null
            });

            expect(result).toBeNull();
            // New unified format via connectionState.fail()
            expect(consoleSpy).toHaveBeenCalledWith(
                expect.stringContaining('⚠️  Happy server unreachable')
            );
            expect(consoleSpy).toHaveBeenCalledWith(
                expect.stringContaining('Session creation failed: 404')
            );

            consoleSpy.mockRestore();
        });

        it('should return null when server returns 500 Internal Server Error', async () => {
            connectionState.reset();
            // The offline notice is emitted through `logger.warn`, and `@/ui/logger` is mocked in
            // this file — so a spy on `console` watches a channel nothing writes to any more. Spy
            // the logger's own method, which is what the code actually calls.
            const consoleSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});

            // Mock axios to return 500 error
            mockPost.mockRejectedValue({
                response: { status: 500 },
                isAxiosError: true
            });

            const result = await api.getOrCreateSession({
                tag: 'test-tag',
                metadata: testMetadata,
                state: null
            });

            expect(result).toBeNull();
            expect(consoleSpy).toHaveBeenCalledWith(
                expect.stringContaining('⚠️  Happy server unreachable')
            );
            consoleSpy.mockRestore();
        });

        it('should return null when server returns 503 Service Unavailable', async () => {
            connectionState.reset();
            // The offline notice is emitted through `logger.warn`, and `@/ui/logger` is mocked in
            // this file — so a spy on `console` watches a channel nothing writes to any more. Spy
            // the logger's own method, which is what the code actually calls.
            const consoleSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});

            // Mock axios to return 503 error
            mockPost.mockRejectedValue({
                response: { status: 503 },
                isAxiosError: true
            });

            const result = await api.getOrCreateSession({
                tag: 'test-tag',
                metadata: testMetadata,
                state: null
            });

            expect(result).toBeNull();
            expect(consoleSpy).toHaveBeenCalledWith(
                expect.stringContaining('⚠️  Happy server unreachable')
            );
            consoleSpy.mockRestore();
        });

        it('should re-throw non-connection errors', async () => {
            // Mock axios to throw a different type of error (e.g., authentication error)
            const authError = new Error('Invalid API key');
            (authError as any).code = 'UNAUTHORIZED';
            mockPost.mockRejectedValue(authError);

            await expect(
                api.getOrCreateSession({ tag: 'test-tag', metadata: testMetadata, state: null })
            ).rejects.toThrow('Failed to get or create session: Invalid API key');

            // Should not show the offline mode message
            // The offline notice is emitted through `logger.warn`, and `@/ui/logger` is mocked in
            // this file — so a spy on `console` watches a channel nothing writes to any more. Spy
            // the logger's own method, which is what the code actually calls.
            const consoleSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
            expect(consoleSpy).not.toHaveBeenCalledWith(
                expect.stringContaining('⚠️  Happy server unreachable')
            );
            consoleSpy.mockRestore();
        });
    });

    describe('getOrCreateMachine', () => {
        it('should return minimal machine object when server is unreachable (ECONNREFUSED)', async () => {
            connectionState.reset();
            // The offline notice is emitted through `logger.warn`, and `@/ui/logger` is mocked in
            // this file — so a spy on `console` watches a channel nothing writes to any more. Spy
            // the logger's own method, which is what the code actually calls.
            const consoleSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});

            // Mock axios to throw connection refused error
            mockPost.mockRejectedValue({ code: 'ECONNREFUSED' });

            const result = await api.getOrCreateMachine({
                machineId: 'test-machine',
                metadata: testMachineMetadata,
                daemonState: {
                    status: 'running',
                    pid: 1234
                }
            });

            expect(result).toEqual({
                id: 'test-machine',
                encryptionKey: expect.any(Uint8Array),
                encryptionVariant: 'legacy',
                metadata: testMachineMetadata,
                metadataVersion: 0,
                daemonState: {
                    status: 'running',
                    pid: 1234
                },
                daemonStateVersion: 0,
            });

            expect(consoleSpy).toHaveBeenCalledWith(
                expect.stringContaining('⚠️  Happy server unreachable')
            );

            consoleSpy.mockRestore();
        });

        it('should return minimal machine object when server endpoint returns 404', async () => {
            connectionState.reset();
            // The offline notice is emitted through `logger.warn`, and `@/ui/logger` is mocked in
            // this file — so a spy on `console` watches a channel nothing writes to any more. Spy
            // the logger's own method, which is what the code actually calls.
            const consoleSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});

            // Mock axios to return 404
            mockPost.mockRejectedValue({
                response: { status: 404 },
                isAxiosError: true
            });

            const result = await api.getOrCreateMachine({
                machineId: 'test-machine',
                metadata: testMachineMetadata
            });

            expect(result).toEqual({
                id: 'test-machine',
                encryptionKey: expect.any(Uint8Array),
                encryptionVariant: 'legacy',
                metadata: testMachineMetadata,
                metadataVersion: 0,
                daemonState: null,
                daemonStateVersion: 0,
            });

            // New unified format via connectionState.fail()
            expect(consoleSpy).toHaveBeenCalledWith(
                expect.stringContaining('⚠️  Happy server unreachable')
            );
            expect(consoleSpy).toHaveBeenCalledWith(
                expect.stringContaining('Machine registration failed: 404')
            );

            consoleSpy.mockRestore();
        });
    });

    describe('sanitizeSessionMetadataForApp', () => {
        it('strips app-incompatible fields but preserves flavor and core metadata', () => {
            const sanitized = sanitizeSessionMetadataForApp({
                ...testMetadata,
                flavor: 'cursor',
                happyLibDir: '/home/user/.happy/lib',
                happyToolsDir: '/home/user/.happy/tools',
                startedFromDaemon: true,
                startedBy: 'daemon',
                lifecycleState: 'running',
                lifecycleStateSince: 123,
                archivedBy: 'cli',
                archiveReason: 'test',
            });

            expect(sanitized).toMatchObject({
                path: testMetadata.path,
                host: testMetadata.host,
                homeDir: testMetadata.homeDir,
                happyHomeDir: testMetadata.happyHomeDir,
                flavor: 'cursor',
            });
            expect((sanitized as Record<string, unknown>).happyLibDir).toBeUndefined();
            expect((sanitized as Record<string, unknown>).happyToolsDir).toBeUndefined();
            expect((sanitized as Record<string, unknown>).startedBy).toBeUndefined();
            expect((sanitized as Record<string, unknown>).lifecycleState).toBeUndefined();
        });

        it('publishes the current Smart Profile group to the App', () => {
            const sanitized = sanitizeSessionMetadataForApp({
                ...testMetadata,
                currentSmartProfileId: 'smart-group-1',
            });
            expect(sanitized.currentSmartProfileId).toBe('smart-group-1');
        });

        it('publishes the lineage uid but never the CLI tag', () => {
            // Two names for one session, and only one of them is the App's to hold: the tag stays
            // CLI-private, the uid is the identity the App persists beside the server id.
            const sanitized = sanitizeSessionMetadataForApp({
                ...testMetadata,
                sessionTag: 'tag-private',
                sessionUid: 'uid-public',
            });

            expect(sanitized.sessionUid).toBe('uid-public');
            expect((sanitized as Record<string, unknown>).sessionTag).toBeUndefined();
        });

        it('publishes the end of the latest turn', () => {
            // Every metadata write is sanitized before it is encrypted; a field missing here is
            // dropped on the way out, and the App can never label the session.
            const sanitized = sanitizeSessionMetadataForApp({ ...testMetadata, lastTurnEndAt: 1_700_000_000_000 });
            expect(sanitized.lastTurnEndAt).toBe(1_700_000_000_000);
        });

        it('publishes the safeguard fallback pair', () => {
            // The App compares the answering model with the refused one; the sanitizer is the
            // last place either direction can lose that pair.
            const sanitized = sanitizeSessionMetadataForApp({
                ...testMetadata,
                modelFallback: {
                    originalModel: 'claude-opus-5-5',
                    fallbackModel: 'claude-opus-4-8',
                    at: 1_700_000_000_000,
                    scope: 'session',
                },
            });
            expect(sanitized.modelFallback).toEqual({
                originalModel: 'claude-opus-5-5',
                fallbackModel: 'claude-opus-4-8',
                at: 1_700_000_000_000,
                scope: 'session',
            });
        });

        it('publishes the desktop session requirement', () => {
            expect(sanitizeSessionMetadataForApp({ ...testMetadata, requiresDesktop: true }).requiresDesktop).toBe(true);
        });

        it('syncs a changed desktop requirement in both directions', () => {
            const current = { ...testMetadata, requiresDesktop: true };
            const regular = { ...testMetadata, requiresDesktop: false };
            expect(shouldSyncSessionMetadata(current, regular)).toBe(true);
            expect(buildSyncedSessionMetadata(current, regular).requiresDesktop).toBe(false);
            expect(buildSyncedSessionMetadata(regular, current).requiresDesktop).toBe(true);
        });

        it('does not churn metadata when an older process says nothing about the desktop mode', () => {
            const current = { ...testMetadata, requiresDesktop: true };
            expect(shouldSyncSessionMetadata(current, testMetadata)).toBe(false);
            expect(buildSyncedSessionMetadata(current, testMetadata).requiresDesktop).toBe(true);
        });

        it('publishes the expected session status', () => {
            const sanitized = sanitizeSessionMetadataForApp({
                ...testMetadata,
                expectedStatus: 'offline',
                expectedStatusSince: 1_700_000_000_000,
            });
            expect(sanitized.expectedStatus).toBe('offline');
            expect(sanitized.expectedStatusSince).toBe(1_700_000_000_000);
        });

        it('keeps the working tree the session publishes', () => {
            // The sanitizer is a whitelist applied on every write *and* on every received push: a
            // field missing from it is silently dropped in both directions, which is exactly the
            // trap this test exists for.
            const gitStatus = {
                branch: 'main', isDirty: true, modifiedCount: 1, untrackedCount: 0, stagedCount: 0,
                lastUpdatedAt: 42, stagedLinesAdded: 0, stagedLinesRemoved: 0,
                unstagedLinesAdded: 3, unstagedLinesRemoved: 1,
                linesAdded: 3, linesRemoved: 1, linesChanged: 4,
                upstreamBranch: 'origin/main', aheadCount: 1, behindCount: 0, stashCount: 0,
            };

            const sanitized = sanitizeSessionMetadataForApp({ ...testMetadata, gitStatus });

            expect(sanitized.gitStatus).toEqual(gitStatus);
        });
    });

    describe('session metadata sync helpers', () => {
        it('detects stale static metadata', () => {
            expect(shouldSyncSessionMetadata(null, testMetadata)).toBe(true);
            expect(shouldSyncSessionMetadata(testMetadata, testMetadata)).toBe(false);
            expect(shouldSyncSessionMetadata(
                { ...testMetadata, host: 'old-host' },
                testMetadata
            )).toBe(true);
        });

        it('preserves dynamic metadata while refreshing static fields', () => {
            const current = {
                ...testMetadata,
                summary: { text: 'keep me', updatedAt: 1 },
                currentModelCode: 'gpt-4o',
            };
            const next = {
                ...testMetadata,
                host: 'new-host',
                flavor: 'cursor',
            };
            const synced = buildSyncedSessionMetadata(current, next);

            expect(synced.host).toBe('new-host');
            expect(synced.flavor).toBe('cursor');
            expect(synced.summary).toEqual({ text: 'keep me', updatedAt: 1 });
            expect(synced.currentModelCode).toBe('gpt-4o');
        });

        it('pushes a uid onto a session that predates uids', () => {
            // The session was created before this build, so the server's metadata has none. The
            // resumed process knows the lineage's uid and is the one that can write it down.
            expect(shouldSyncSessionMetadata(testMetadata, { ...testMetadata, sessionUid: 'uid-1' })).toBe(true);
            expect(buildSyncedSessionMetadata(testMetadata, { ...testMetadata, sessionUid: 'uid-1' }).sessionUid).toBe('uid-1');
        });

        it('never erases a uid when the caller has nothing to say about it', () => {
            // Write-once: a build that does not publish a uid must not be read as "this session has
            // none". The absence is silence, and silence is not a change.
            const current = { ...testMetadata, sessionUid: 'uid-1' };
            expect(shouldSyncSessionMetadata(current, testMetadata)).toBe(false);
            expect(buildSyncedSessionMetadata(current, testMetadata).sessionUid).toBe('uid-1');
        });

        it('resumes a paused session with the new process expected online', () => {
            const current = { ...testMetadata, expectedStatus: 'offline' as const, expectedStatusSince: 10 };
            const next = { ...testMetadata, expectedStatus: 'online' as const, expectedStatusSince: 20 };
            expect(shouldSyncSessionMetadata(current, next)).toBe(true);
            expect(buildSyncedSessionMetadata(current, next).expectedStatus).toBe('online');
            expect(buildSyncedSessionMetadata(current, next).expectedStatusSince).toBe(20);
            // Once the process itself reports offline, a reconnect does not undo that.
            expect(shouldSyncSessionMetadata(
                { ...current, expectedStatus: 'offline' },
                { ...next, expectedStatus: 'offline', expectedStatusSince: 30 },
            )).toBe(false);
            expect(buildSyncedSessionMetadata(
                { ...current, expectedStatus: 'offline' },
                { ...next, expectedStatus: 'offline', expectedStatusSince: 30 },
            ).expectedStatus).toBe('offline');
        });

        it('does not rename a lineage when the process carries a different uid', () => {
            // The local file can be lost and the uid re-minted. The record's uid was written first,
            // and a second name is not an update; it is a different lineage's name.
            const current = { ...testMetadata, sessionUid: 'uid-1' };
            const next = { ...testMetadata, sessionUid: 'uid-2' };

            expect(shouldSyncSessionMetadata(current, next)).toBe(false);
            expect(buildSyncedSessionMetadata(current, next).sessionUid).toBe('uid-1');
        });
    });
});