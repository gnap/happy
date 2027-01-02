import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { clearAcpSessionRef, readAcpSessionRef, writeAcpSessionRef } from './sessionRef';

describe('ACP session ref', () => {
    it('persists and reads a session id for the same agent', () => {
        const home = mkdtempSync(join(tmpdir(), 'happy-acp-ref-'));
        expect(readAcpSessionRef(home, 'tag a/b', 'agy')).toBeNull();
        writeAcpSessionRef(home, 'tag a/b', 'agy', 'session-123');
        expect(readAcpSessionRef(home, 'tag a/b', 'agy')).toBe('session-123');
        expect(readAcpSessionRef(home, 'tag a/b', 'cursor')).toBeNull();
        clearAcpSessionRef(home, 'tag a/b');
        expect(readAcpSessionRef(home, 'tag a/b', 'agy')).toBeNull();
    });
});
