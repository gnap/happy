import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const state = vi.hoisted(() => ({ home: '' }));

vi.mock('@/configuration', () => ({
    configuration: {
        get happyHomeDir() {
            return state.home;
        },
    },
}));

vi.mock('@/ui/logger', () => ({
    logger: { debug: vi.fn(), warn: vi.fn() },
}));

import {
    listSessionMirrors,
    readSessionMirror,
    removeSessionMirror,
    writeSessionMirror,
    type SessionMirrorRecord,
} from './sessionMirrorPersistence';

const record = (tag: string): SessionMirrorRecord => ({
    v: 1,
    tag,
    wireId: `uid-${tag}`,
    sessionUid: `uid-${tag}`,
    metadata: { version: 3, value: 'metadata-ciphertext' },
    agentState: { version: 4, value: null },
    updatedAt: 123,
});

describe('session mirror persistence', () => {
    let home: string;

    beforeEach(() => {
        home = mkdtempSync(join(tmpdir(), 'happy-mirror-'));
        state.home = home;
    });

    afterEach(() => {
        rmSync(home, { recursive: true, force: true });
    });

    it('round-trips the ciphertext and its address', () => {
        writeSessionMirror(record('tag-a'));
        expect(readSessionMirror('tag-a')).toEqual(record('tag-a'));

        // A null agentState is a real value, not "no state".
        expect(readSessionMirror('tag-a')?.agentState).toEqual({ version: 4, value: null });
    });

    it('lists what a restart would find and removes one without touching the rest', () => {
        writeSessionMirror(record('tag-a'));
        writeSessionMirror(record('tag-b'));

        expect(listSessionMirrors().map((mirror) => mirror.tag).sort()).toEqual(['tag-a', 'tag-b']);

        removeSessionMirror('tag-a');
        expect(readSessionMirror('tag-a')).toBeNull();
        expect(readSessionMirror('tag-b')).toEqual(record('tag-b'));
    });

    it('ignores a corrupt file instead of failing the daemon', () => {
        mkdirSync(join(home, 'session-mirrors'), { recursive: true });
        writeFileSync(join(home, 'session-mirrors', 'junk.json'), '{not json');
        expect(listSessionMirrors()).toEqual([]);
    });
});
