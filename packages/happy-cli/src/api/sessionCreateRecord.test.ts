import { afterAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { home } = vi.hoisted(() => {
    const fs = require('node:fs') as typeof import('node:fs');
    const os = require('node:os') as typeof import('node:os');
    const path = require('node:path') as typeof import('node:path');
    return { home: fs.mkdtempSync(path.join(os.tmpdir(), 'happy-create-')) };
});

vi.mock('@/configuration', () => ({ configuration: { happyHomeDir: home } }));
vi.mock('@/ui/logger', () => ({
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

import {
    listSessionCreateRecords,
    loadSessionCreateRecord,
    markSessionCreateRegistered,
    removeSessionCreateRecord,
    sessionCreateRecordPath,
    writeSessionCreateRecord,
} from './sessionCreateRecord';

const record = (tag: string) => ({
    tag,
    sessionUid: `uid-${tag}`,
    site: 'machine-1',
    metadata: 'cipher-metadata',
    metadataVersion: 0,
    agentState: null,
    agentStateVersion: 0,
    dataEncryptionKey: 'wrapped-key',
    localId: tag,
    createdAt: 1,
});

afterAll(() => {
    rmSync(home, { recursive: true, force: true });
});

describe('sessionCreateRecord', () => {
    it('writes, loads and lists a creation record', () => {
        const written = writeSessionCreateRecord(record('tag-a'));
        expect(written.v).toBe(1);
        expect(loadSessionCreateRecord('tag-a')).toMatchObject({
            tag: 'tag-a',
            sessionUid: 'uid-tag-a',
            metadata: 'cipher-metadata',
            dataEncryptionKey: 'wrapped-key',
        });
        expect(listSessionCreateRecords().map((entry) => entry.tag)).toContain('tag-a');
    });

    it('keeps the first record for a tag, so the wrapped key cannot be replaced', () => {
        writeSessionCreateRecord(record('tag-b'));
        const second = writeSessionCreateRecord({
            ...record('tag-b'),
            metadata: 'different',
            dataEncryptionKey: 'different-key',
        });
        expect(second.metadata).toBe('cipher-metadata');
        expect(second.dataEncryptionKey).toBe('wrapped-key');
    });

    it('records the server id without changing the create payload', () => {
        writeSessionCreateRecord(record('tag-c'));
        const marked = markSessionCreateRegistered('tag-c', 'server-c');
        expect(marked?.serverSessionId).toBe('server-c');
        expect(loadSessionCreateRecord('tag-c')).toMatchObject({
            serverSessionId: 'server-c',
            metadata: 'cipher-metadata',
        });
    });

    it('removes a record so a deleted session cannot be resurrected', () => {
        writeSessionCreateRecord(record('tag-remove'));
        expect(loadSessionCreateRecord('tag-remove')).not.toBeNull();

        removeSessionCreateRecord('tag-remove');

        expect(loadSessionCreateRecord('tag-remove')).toBeNull();
        expect(listSessionCreateRecords().map((entry) => entry.tag)).not.toContain('tag-remove');
    });

    it('skips invalid files instead of failing the whole list', () => {
        writeSessionCreateRecord(record('tag-d'));
        writeFileSync(join(sessionCreateRecordPath('tag-d'), '..', 'broken.json'), '{not json');
        expect(listSessionCreateRecords().map((entry) => entry.tag)).toContain('tag-d');
    });
});
