/**
 * The durable creation transaction for a session.
 *
 * A session's identity, key and initial metadata are client-owned facts. The server's
 * `POST /v1/sessions` is a *sink* for them, not their source: it is idempotent by tag, so the
 * same record can be replayed after the server was unreachable without creating a second
 * session. Writing this record before the first network call is what lets the daemon
 * (which has the account credentials) register a session even when the session process has
 * died — the payload below is already ciphertext plus the wrapped key, and needs no plaintext.
 *
 * One record per tag, written once. A later start of the same tag must not overwrite it: the
 * server ignores creation metadata for an existing tag anyway, and replacing the wrapped key
 * would make the record disagree with the key the session actually uses.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { configuration } from '@/configuration';
import { logger } from '@/ui/logger';

export type SessionCreateRecord = {
    v: 1;
    /** The private lineage tag; the server's idempotency key. */
    tag: string;
    /** The public lineage name the App/daemon address the session by. */
    sessionUid: string;
    /** The writer identity, carried for diagnostics and for the LAN summary. */
    site?: string;
    /** Base64 ciphertext exactly as `POST /v1/sessions` expects it. */
    metadata: string;
    metadataVersion: number;
    /** Base64 ciphertext, or null when the session has no agent state yet. */
    agentState: string | null;
    agentStateVersion: number;
    /** Base64 `version || box(sessionKey -> account public key)`, or null for legacy keys. */
    dataEncryptionKey: string | null;
    /** The record's idempotency key; the tag is the only creation identity the server dedupes on. */
    localId: string;
    createdAt: number;
    /** Filled by whichever side (CLI or daemon) successfully registered the tag with the server. */
    serverSessionId?: string;
};

const CREATE_DIR = 'session-create';
const CREATE_FORMAT_VERSION = 1;

export function sessionCreateRecordPath(tag: string): string {
    const name = createHash('sha256').update(tag).digest('hex').slice(0, 32);
    return join(configuration.happyHomeDir, CREATE_DIR, `${name}.json`);
}

function createDir(): string {
    return join(configuration.happyHomeDir, CREATE_DIR);
}

/**
 * Persist the creation transaction if this tag has none.
 *
 * Returns the record that is now on disk (the existing one when a previous run wrote it), so
 * the caller can use the exact wrapped key/metadata that will be replayed later. Filesystem
 * failures are logged and otherwise ignored: losing the durable copy must not stop the session
 * that is already being created; it only narrows who can replay it.
 */
export function writeSessionCreateRecord(record: Omit<SessionCreateRecord, 'v'>): SessionCreateRecord {
    const full: SessionCreateRecord = { v: CREATE_FORMAT_VERSION, ...record };
    const path = sessionCreateRecordPath(record.tag);
    const existing = loadSessionCreateRecord(record.tag);
    if (existing) {
        return existing;
    }
    const dir = createDir();
    const tmp = join(dir, `.${basename(path)}.${process.pid}.${Date.now()}.tmp`);
    try {
        mkdirSync(dir, { recursive: true });
        writeFileSync(tmp, JSON.stringify(full, null, 2), { encoding: 'utf8', mode: 0o600 });
        renameSync(tmp, path);
        return full;
    } catch (error) {
        logger.warn('[session-create] failed to persist the creation record', { tag: record.tag, error: String(error) });
        try {
            if (existsSync(tmp)) {
                // A partial temp file is not a record; leave the path absent for the next try.
                renameSync(tmp, `${tmp}.failed`);
            }
        } catch {
            /* best effort */
        }
        return full;
    }
}

/**
 * Drop a creation transaction that no longer has a future.
 *
 * A deleted or archived session must not be registered by the daemon later: the record exists
 * only to replay a create the process could not deliver, and its owner has now said the session
 * is not wanted. Removing it is also how the retrying registrar stops replaying to a server row
 * that no longer exists.
 */
export function removeSessionCreateRecord(tag: string): void {
    try {
        const path = sessionCreateRecordPath(tag);
        if (existsSync(path)) unlinkSync(path);
    } catch (error) {
        logger.debug('[session-create] failed to remove the creation record', { tag, error: String(error) });
    }
}

export function loadSessionCreateRecord(tag: string): SessionCreateRecord | null {
    const path = sessionCreateRecordPath(tag);
    if (!existsSync(path)) {
        return null;
    }
    try {
        return asRecord(JSON.parse(readFileSync(path, 'utf8')));
    } catch (error) {
        logger.warn('[session-create] failed to read the creation record', { tag, error: String(error) });
        return null;
    }
}

/** Every creation transaction this machine has written. Invalid files are skipped. */
export function listSessionCreateRecords(): SessionCreateRecord[] {
    const dir = createDir();
    if (!existsSync(dir)) {
        return [];
    }
    const records: SessionCreateRecord[] = [];
    let names: string[];
    try {
        names = readdirSync(dir);
    } catch (error) {
        logger.warn('[session-create] failed to list creation records', { error: String(error) });
        return [];
    }
    for (const name of names) {
        if (!name.endsWith('.json') || name.startsWith('.')) {
            continue;
        }
        try {
            const record = asRecord(JSON.parse(readFileSync(join(dir, name), 'utf8')));
            if (record) {
                records.push(record);
            }
        } catch {
            // A truncated or foreign file is not a creation record.
        }
    }
    return records;
}

/**
 * Record the server's name for a tag after a successful create.
 *
 * The rest of the record is immutable; only this attribute is filled in, and only once. A
 * concurrent CLI/daemon registration both write the same server id (the server is idempotent
 * by tag), so a last-writer race is harmless.
 */
export function markSessionCreateRegistered(tag: string, serverSessionId: string): SessionCreateRecord | null {
    const record = loadSessionCreateRecord(tag);
    if (!record) {
        return null;
    }
    if (record.serverSessionId === serverSessionId) {
        return record;
    }
    const next: SessionCreateRecord = { ...record, serverSessionId };
    const path = sessionCreateRecordPath(tag);
    const dir = createDir();
    const tmp = join(dir, `.${basename(path)}.${process.pid}.${Date.now()}.tmp`);
    try {
        writeFileSync(tmp, JSON.stringify(next, null, 2), { encoding: 'utf8', mode: 0o600 });
        renameSync(tmp, path);
        return next;
    } catch (error) {
        logger.warn('[session-create] failed to record the server session id', { tag, error: String(error) });
        return record;
    }
}

function asRecord(raw: unknown): SessionCreateRecord | null {
    if (!raw || typeof raw !== 'object') {
        return null;
    }
    const value = raw as Partial<SessionCreateRecord>;
    if (value.v !== CREATE_FORMAT_VERSION
        || typeof value.tag !== 'string' || value.tag.length === 0
        || typeof value.sessionUid !== 'string' || value.sessionUid.length === 0
        || typeof value.metadata !== 'string' || value.metadata.length === 0
        || typeof value.metadataVersion !== 'number'
        || (value.agentState !== null && typeof value.agentState !== 'string')
        || typeof value.agentStateVersion !== 'number'
        || (value.dataEncryptionKey !== null && typeof value.dataEncryptionKey !== 'string')
        || typeof value.localId !== 'string' || value.localId.length === 0
        || typeof value.createdAt !== 'number') {
        return null;
    }
    return {
        v: CREATE_FORMAT_VERSION,
        tag: value.tag,
        sessionUid: value.sessionUid,
        ...(typeof value.site === 'string' ? { site: value.site } : {}),
        metadata: value.metadata,
        metadataVersion: value.metadataVersion,
        agentState: value.agentState ?? null,
        agentStateVersion: value.agentStateVersion,
        dataEncryptionKey: value.dataEncryptionKey ?? null,
        localId: value.localId,
        createdAt: value.createdAt,
        ...(typeof value.serverSessionId === 'string' ? { serverSessionId: value.serverSessionId } : {}),
    };
}
