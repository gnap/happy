/**
 * The last encrypted metadata/agentState a session mirrored to the daemon, on disk.
 *
 * The LAN mirror lives in memory: it is a cache for readers, and a process restart used to lose
 * it. The server sink needs one more guarantee — a session that died while the server was away
 * should still be caught up after the daemon restarts — so the ciphertext is written beside the
 * other per-tag files. Nothing here is secret to the daemon: it is the same encrypted payload the
 * server stores, and the tag is a private address rather than a credential.
 *
 * Files are keyed by a hash of the tag so no tag has to be a valid path component. Writes are
 * small and debounced by the caller; a missing or corrupt file is simply no mirror, never a
 * reason to fail a session.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { configuration } from '@/configuration';
import { logger } from '@/ui/logger';

const mirrorSchema = z.object({
    v: z.literal(1),
    tag: z.string(),
    /** The address the daemon mirrors this row under (uid for a local-first session). */
    wireId: z.string().optional(),
    sessionUid: z.string().optional(),
    /**
     * Why this file exists: a local-first lineage whose real client has not taken over yet. A
     * mirror written without it (older daemons wrote one for every session that had a uid) is not
     * evidence that the daemon should speak for the session after a restart.
     */
    localFirst: z.boolean().optional(),
    metadata: z.object({ version: z.number(), value: z.string() }).optional(),
    agentState: z.object({ version: z.number(), value: z.string().nullable() }).optional(),
    updatedAt: z.number(),
});

export type SessionMirrorRecord = z.infer<typeof mirrorSchema>;

function mirrorDir(): string {
    return join(configuration.happyHomeDir, 'session-mirrors');
}

function mirrorPath(tag: string): string {
    const name = createHash('sha256').update(tag).digest('hex').slice(0, 32);
    return join(mirrorDir(), `${name}.json`);
}

export function writeSessionMirror(record: SessionMirrorRecord): void {
    try {
        mkdirSync(mirrorDir(), { recursive: true });
        const target = mirrorPath(record.tag);
        const temporary = `${target}.${process.pid}.tmp`;
        writeFileSync(temporary, JSON.stringify(record), { encoding: 'utf8', mode: 0o600 });
        renameSync(temporary, target);
    } catch (error) {
        logger.debug('[session-mirror] write failed', { tag: record.tag, error: String(error) });
    }
}

export function readSessionMirror(tag: string): SessionMirrorRecord | null {
    const path = mirrorPath(tag);
    if (!existsSync(path)) return null;
    try {
        const parsed = mirrorSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')));
        return parsed.success ? parsed.data : null;
    } catch {
        return null;
    }
}

export function listSessionMirrors(): SessionMirrorRecord[] {
    let names: string[];
    try {
        names = readdirSync(mirrorDir()).filter((name) => name.endsWith('.json'));
    } catch {
        return [];
    }
    const records: SessionMirrorRecord[] = [];
    for (const name of names) {
        try {
            const parsed = mirrorSchema.safeParse(JSON.parse(readFileSync(join(mirrorDir(), name), 'utf8')));
            if (parsed.success) {
                records.push(parsed.data);
            }
        } catch {
            // A half-written or foreign file is not a session; the next mirror write replaces it.
        }
    }
    return records;
}

export function removeSessionMirror(tag: string | undefined): void {
    if (!tag) return;
    try {
        const path = mirrorPath(tag);
        if (existsSync(path)) unlinkSync(path);
    } catch {
        /* removing a file that is already gone is not a failure */
    }
}
