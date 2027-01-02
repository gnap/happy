import { describe, expect, it, vi } from 'vitest';
import type { SandboxConfig } from '@/persistence';

vi.mock('@/api/sessionUid', () => ({
    resolveSessionUid: (tag: string) => `uid-for-${tag}`,
}));

import { createSessionMetadata } from './createSessionMetadata';

function createSandboxConfig(overrides: Partial<SandboxConfig> = {}): SandboxConfig {
    return {
        enabled: true,
        workspaceRoot: '~/Developer',
        sessionIsolation: 'workspace',
        customWritePaths: [],
        denyReadPaths: ['~/.ssh', '~/.aws', '~/.gnupg'],
        extraWritePaths: ['/tmp'],
        denyWritePaths: ['.env'],
        networkMode: 'allowed',
        allowedDomains: [],
        deniedDomains: [],
        allowLocalBinding: true,
        ...overrides,
    };
}

describe('createSessionMetadata', () => {
    it('sets metadata.sandbox to the config when enabled', () => {
        const sandbox = createSandboxConfig();
        const { metadata } = createSessionMetadata({
            flavor: 'codex',
            machineId: 'machine-1',
            startedBy: 'terminal',
            sandbox,
        });

        expect(metadata.sandbox).toEqual(sandbox);
    });

    it('sets metadata.sandbox to null when sandbox is disabled', () => {
        const sandbox = createSandboxConfig({ enabled: false });
        const { metadata } = createSessionMetadata({
            flavor: 'gemini',
            machineId: 'machine-2',
            startedBy: 'daemon',
            sandbox,
        });

        expect(metadata.sandbox).toBeNull();
    });

    it('sets metadata.sandbox to null when sandbox is not provided', () => {
        const { metadata } = createSessionMetadata({
            flavor: 'claude',
            machineId: 'machine-3',
        });

        expect(metadata.sandbox).toBeNull();
    });

    it('sets metadata.dangerouslySkipPermissions to null when not provided', () => {
        const { metadata } = createSessionMetadata({
            flavor: 'codex',
            machineId: 'machine-4',
        });

        expect(metadata.dangerouslySkipPermissions).toBeNull();
    });

    it('sets metadata.dangerouslySkipPermissions when provided', () => {
        const { metadata } = createSessionMetadata({
            flavor: 'claude',
            machineId: 'machine-5',
            dangerouslySkipPermissions: true,
        });

        expect(metadata.dangerouslySkipPermissions).toBe(true);
    });

    it("carries the lineage's uid, resolved from the tag so a resume keeps it", () => {
        const { metadata } = createSessionMetadata({
            flavor: 'codex',
            machineId: 'machine-6',
            sessionTag: 'tag-6',
        });

        expect(metadata.sessionUid).toBe('uid-for-tag-6');
        expect(metadata.sessionTag).toBeUndefined();
    });

    it('leaves the uid out when the caller has no tag', () => {
        const { metadata } = createSessionMetadata({ flavor: 'gemini', machineId: 'machine-7' });

        expect(metadata.sessionUid).toBeUndefined();
    });

    it('carries the profile the App spawned with, before any message names one', () => {
        const previous = process.env.HAPPY_INITIAL_PROFILE_ID;
        process.env.HAPPY_INITIAL_PROFILE_ID = 'profile-1';
        try {
            const { metadata } = createSessionMetadata({ flavor: 'codex', machineId: 'machine-8' });
            expect(metadata.profileId).toBe('profile-1');
        } finally {
            if (previous === undefined) delete process.env.HAPPY_INITIAL_PROFILE_ID;
            else process.env.HAPPY_INITIAL_PROFILE_ID = previous;
        }
    });

    it('has no profile when the spawn named none', () => {
        const previous = process.env.HAPPY_INITIAL_PROFILE_ID;
        delete process.env.HAPPY_INITIAL_PROFILE_ID;
        try {
            const { metadata } = createSessionMetadata({ flavor: 'codex', machineId: 'machine-9' });
            expect(metadata.profileId).toBeUndefined();
        } finally {
            if (previous !== undefined) process.env.HAPPY_INITIAL_PROFILE_ID = previous;
        }
    });

    it('carries the Smart Profile group the daemon selected at spawn', () => {
        const previous = process.env.HAPPY_INITIAL_SMART_PROFILE_ID;
        process.env.HAPPY_INITIAL_SMART_PROFILE_ID = 'group-1';
        try {
            const { metadata } = createSessionMetadata({ flavor: 'claude', machineId: 'machine-smart' });
            expect(metadata.currentSmartProfileId).toBe('group-1');
        } finally {
            if (previous === undefined) delete process.env.HAPPY_INITIAL_SMART_PROFILE_ID;
            else process.env.HAPPY_INITIAL_SMART_PROFILE_ID = previous;
        }
    });

    it('publishes the desktop requirement from the spawn environment', () => {
        const previous = process.env.HAPPY_REQUIRES_DESKTOP;
        process.env.HAPPY_REQUIRES_DESKTOP = '1';
        try {
            const { metadata } = createSessionMetadata({ flavor: 'happy-agent', machineId: 'machine-10' });
            expect(metadata.requiresDesktop).toBe(true);
        } finally {
            if (previous === undefined) delete process.env.HAPPY_REQUIRES_DESKTOP;
            else process.env.HAPPY_REQUIRES_DESKTOP = previous;
        }
        const beforeRegular = process.env.HAPPY_REQUIRES_DESKTOP;
        delete process.env.HAPPY_REQUIRES_DESKTOP;
        try {
            const { metadata: regular } = createSessionMetadata({ flavor: 'happy-agent', machineId: 'machine-11' });
            expect(regular.requiresDesktop).toBe(false);
        } finally {
            if (beforeRegular === undefined) delete process.env.HAPPY_REQUIRES_DESKTOP;
            else process.env.HAPPY_REQUIRES_DESKTOP = beforeRegular;
        }
    });
});
