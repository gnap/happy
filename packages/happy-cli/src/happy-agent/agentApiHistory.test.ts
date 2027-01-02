/**
 * The Agent API projects the legacy session log. A running sub-agent writes thousands of log
 * entries into that same file, so the main-thread reader must not let them consume its history
 * window and hide earlier runs.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const configState = vi.hoisted(() => ({ happyHome: '/tmp/happy-agent-api-history-home' }));

vi.mock('@/configuration', () => ({
    configuration: {
        get happyHomeDir() {
            return configState.happyHome;
        },
    },
}));

vi.mock('@/ui/logger', () => ({
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
}));

import { appendSessionLog } from '@/api/sessionLog';
import { encodeBase64, encrypt } from '@/api/encryption';
import { readLegacyAgentProjectionEntries } from './agentApi';

const SITE = 'machine-1';
const KEY = new Uint8Array(32).fill(7);

function bodyEntry(tag: string, id: string, at: number, body: unknown, subagent?: string): void {
    appendSessionLog(tag, SITE, {
        id,
        localId: id,
        dir: 'out',
        at,
        c: encodeBase64(encrypt(KEY, 'dataKey', body)),
        ...(subagent !== undefined ? { subagent } : {}),
    });
}

let home: string;

beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'happy-agent-api-history-'));
    configState.happyHome = home;
});

afterEach(() => {
    rmSync(home, { recursive: true, force: true });
});

describe('readLegacyAgentProjectionEntries', () => {
    it('keeps earlier main-thread turns when a sub-agent fills the log tail', async () => {
        const tag = 'tag-main-history-flood';
        const sessionEvent = (id: string, at: number, turn: string, ev: Record<string, unknown>, subagent?: string) => ({
            role: 'session',
            content: {
                id,
                time: at,
                role: 'agent',
                turn,
                ...(subagent ? { subagent } : {}),
                ev,
            },
        });

        bodyEntry(tag, 'old-u', 100, { role: 'user', content: { type: 'text', text: 'old question' } });
        bodyEntry(tag, 'old-s', 101, sessionEvent('old-s', 101, 'old', { t: 'turn-start' }));
        bodyEntry(tag, 'old-t', 102, sessionEvent('old-t', 102, 'old', { t: 'text', text: 'old answer' }));
        bodyEntry(tag, 'old-e', 103, sessionEvent('old-e', 103, 'old', { t: 'turn-end', status: 'completed' }));

        // More than the old 20 pages * 500 entries window, all belonging to one background child.
        for (let index = 0; index < 10_500; index += 1) {
            appendSessionLog(tag, SITE, {
                id: `child-${index}`,
                localId: `child-${index}`,
                dir: 'out',
                at: 1_000 + index,
                c: 'AA==',
                subagent: 'child-1',
                taskCall: 'task-1',
            });
        }

        bodyEntry(tag, 'new-u', 200_000, { role: 'user', content: { type: 'text', text: 'new question' } });

        const entries = await readLegacyAgentProjectionEntries({
            tag,
            site: SITE,
            encryptionKey: KEY,
            encryptionVariant: 'dataKey',
        });
        expect(entries.map((entry) => entry.id)).toEqual(['old-u', 'old-s', 'old-t', 'old-e', 'new-u']);
        expect(entries.every((entry) => entry.subagent === undefined)).toBe(true);
    });
});
