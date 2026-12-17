/**
 * Keeps the owner's expected session status honest across the daemon and the server.
 *
 * A CLI process writes `expectedStatus: 'online'` when it starts and `'offline'` before any
 * graceful pause, archive or exit. A process that is killed or crashes never gets to write the
 * second half. The daemon sees that exit, so it is the party that can carry the owner's intent
 * to the server on the dead process's behalf: decrypt the session's last metadata ciphertext
 * (the daemon holds the account credentials and, for dataKey sessions, the persisted per-tag
 * key), flip `expectedStatus` to `offline` with the exit time, and CAS it onto the server.
 *
 * The write is not the daemon taking ownership of session metadata. It only ever changes one
 * field, and only while the stored expectation is the dead process's `online`; a newer process's
 * `online` (with a later timestamp) is left alone, and any other field of the metadata is kept
 * as the server has it. Failures retry on a capped backoff ladder, and the same `expectedStatus`
 * metadata path the CLI uses is what the App reads, so no new transport or protocol is needed.
 */

import axios from 'axios';
import { io } from 'socket.io-client';
import { configuration, serverHttpsAgent } from '@/configuration';
import { isNode } from '@/utils/runtime';
import { logger } from '@/ui/logger';
import { decodeBase64, decrypt, encodeBase64, encrypt } from '@/api/encryption';
import { readSessionKey } from '@/api/sessionKeyPersistence';
import type { Metadata } from '@/api/types';
import type { Credentials } from '@/persistence';

export type SessionMetadataMirror = { version: number; value: string };

export type ExpectedStatusSocket = {
    connected: boolean;
    on(event: 'connect' | 'connect_error', handler: (...args: unknown[]) => void): void;
    timeout(ms: number): {
        emit(event: 'update-metadata', payload: unknown, callback: (error: unknown, answer: unknown) => void): void;
    };
    close(): void;
};

type Ack = {
    result?: string;
    version?: number;
    metadata?: string | null;
} | null | undefined;

export type ExpectedStatusTarget = {
    sessionId: string;
    tag: string;
    /** When the process exited; used to tell the dead process's intent from a newer one. */
    exitAt: number;
    /** Last metadata ciphertext the session forwarded, when the daemon has it. */
    mirror?: SessionMetadataMirror;
};

export type ExpectedStatusReconcilerOptions = {
    credentials: Credentials;
    serverUrl?: string;
    /** Test seam: fetch a session's current ciphertext and version from the server. */
    fetchCurrent?: (sessionId: string) => Promise<SessionMetadataMirror | undefined>;
    /** Test seam: open a session-scoped socket. */
    connect?: (url: string, options: Record<string, unknown>) => ExpectedStatusSocket;
    /** Test seam: the retry ladder. */
    delays?: readonly number[];
};

type Pending = ExpectedStatusTarget & {
    kind: 'offline' | 'archived';
    attempts: number;
    cancelled: boolean;
    timer?: ReturnType<typeof setTimeout>;
};

/** Capped retry ladder; a server outage gets quieter, not forgotten. */
const DEFAULT_DELAYS = [2_000, 5_000, 15_000, 60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000] as const;
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_CAS_WRITES = 4;

/**
 * The metadata this daemon should write for a process that exited.
 *
 * Returns null when there is nothing to do: the session never opted into expected status,
 * the CLI already said offline, or another process has already said online more recently than
 * this exit. The new timestamp is the exit time, not the time of the write, so a delayed retry
 * cannot look newer than a replacement process.
 */
export function markExpectedOfflineMetadata(metadata: Metadata, exitAt: number): Metadata | null {
    if (metadata.expectedStatus !== 'online') return null;
    if (typeof metadata.expectedStatusSince === 'number' && metadata.expectedStatusSince > exitAt) {
        return null;
    }
    return {
        ...metadata,
        expectedStatus: 'offline',
        expectedStatusSince: exitAt,
    };
}

/**
 * The metadata an archive leaves on the server so every client sees the same lifecycle, not only
 * the channel that happened to carry the archive request.
 */
export function markArchivedMetadata(metadata: Metadata, archivedAt: number): Metadata | null {
    if (metadata.lifecycleState === 'archived'
        && metadata.expectedStatus === 'offline'
        && typeof metadata.expectedStatusSince === 'number') {
        return null;
    }
    return {
        ...metadata,
        expectedStatus: 'offline',
        expectedStatusSince: archivedAt,
        lifecycleState: 'archived',
        lifecycleStateSince: archivedAt,
        archivedBy: metadata.archivedBy ?? 'cli',
        archiveReason: metadata.archiveReason ?? 'User terminated',
    };
}

function encryptionFor(credentials: Credentials, tag: string): { key: Uint8Array; variant: 'legacy' | 'dataKey' } | null {
    if (credentials.encryption.type === 'legacy') {
        return { key: credentials.encryption.secret, variant: 'legacy' };
    }
    const key = readSessionKey(tag);
    return key ? { key, variant: 'dataKey' } : null;
}

export class SessionExpectedStatusReconciler {
    private readonly credentials: Credentials;
    private readonly serverUrl: string;
    private readonly fetchCurrent: (sessionId: string) => Promise<SessionMetadataMirror | undefined>;
    private readonly connect: (url: string, options: Record<string, unknown>) => ExpectedStatusSocket;
    private readonly delays: readonly number[];
    private readonly pending = new Map<string, Pending>();

    constructor(options: ExpectedStatusReconcilerOptions) {
        this.credentials = options.credentials;
        this.serverUrl = (options.serverUrl ?? configuration.serverUrl).replace(/\/+$/, '');
        this.fetchCurrent = options.fetchCurrent ?? ((sessionId) => this.defaultFetchCurrent(sessionId));
        this.connect = options.connect
            ?? ((url, options) => io(url, options) as unknown as ExpectedStatusSocket);
        this.delays = options.delays ?? DEFAULT_DELAYS;
    }

    /** Schedule the daemon's offline write for a session whose process just exited. */
    markOffline(target: ExpectedStatusTarget): void {
        this.schedule(target, 'offline');
    }

    /** Schedule the durable archived lifecycle write for an archived session. */
    markArchived(target: ExpectedStatusTarget): void {
        this.schedule(target, 'archived');
    }

    private schedule(target: ExpectedStatusTarget, kind: 'offline' | 'archived'): void {
        const existing = this.pending.get(target.sessionId);
        if (existing) {
            if (kind === 'archived') existing.kind = 'archived';
            if (target.mirror && (!existing.mirror || target.mirror.version > existing.mirror.version)) {
                existing.mirror = target.mirror;
            }
            return;
        }
        const entry: Pending = {
            ...target,
            kind,
            attempts: 0,
            cancelled: false,
        };
        this.pending.set(target.sessionId, entry);
        void this.attempt(entry);
    }

    /** Stop trying for a session that was deleted, archived, or replaced by a new process. */
    cancel(sessionId: string, tag?: string): void {
        for (const [key, entry] of [...this.pending.entries()]) {
            if (entry.sessionId !== sessionId && (tag === undefined || entry.tag !== tag)) continue;
            this.clear(entry);
            this.pending.delete(key);
        }
    }

    /** Stop everything; used when the daemon shuts down. */
    dispose(): void {
        for (const entry of [...this.pending.values()]) {
            this.clear(entry);
        }
        this.pending.clear();
    }

    private clear(entry: Pending): void {
        entry.cancelled = true;
        if (entry.timer !== undefined) {
            clearTimeout(entry.timer);
            entry.timer = undefined;
        }
    }

    private async attempt(entry: Pending): Promise<void> {
        if (entry.cancelled) return;
        try {
            const encryption = encryptionFor(this.credentials, entry.tag);
            if (!encryption) {
                logger.debug(`[expected-status] no session key for ${entry.sessionId}; cannot reconcile offline`);
                this.finish(entry);
                return;
            }
            const mirror = entry.mirror ?? await this.fetchCurrent(entry.sessionId);
            if (!mirror) {
                throw new Error('no session metadata is available');
            }
            const accepted = await this.writeOffline(entry, encryption, mirror);

            if (accepted) {
                this.finish(entry);
                return;
            }
            // The session or its expectation is no longer ours to change; stop retrying.
            this.finish(entry);
        } catch (error) {
            if (entry.cancelled) return;
            const delay = this.delays[Math.min(entry.attempts, this.delays.length - 1)] ?? 60_000;
            entry.attempts += 1;
            logger.debug(`[expected-status] offline write for ${entry.sessionId} failed; retry ${entry.attempts} in ~${delay}ms`, {
                error: error instanceof Error ? error.message : String(error),
            });
            entry.timer = setTimeout(() => {
                entry.timer = undefined;
                void this.attempt(entry);
            }, delay);
            entry.timer.unref?.();
        }
    }

    private finish(entry: Pending): void {
        if (entry.timer !== undefined) {
            clearTimeout(entry.timer);
            entry.timer = undefined;
        }
        this.pending.delete(entry.sessionId);
    }

    /**
     * Send the expected-offline metadata with compare-and-swap.
     *
     * A version mismatch answers with the server's current ciphertext, which is decrypted and
     * merged in the same way; the loop stops as soon as the server's copy says the expectation
     * is already offline or belongs to a newer process.
     */
    private async writeOffline(
        entry: Pending,
        encryption: { key: Uint8Array; variant: 'legacy' | 'dataKey' },
        initial: SessionMetadataMirror,
    ): Promise<boolean> {
        const socket = await this.openSocket(entry.sessionId);
        try {
            let mirror = initial;
            for (let attempt = 0; attempt < MAX_CAS_WRITES; attempt += 1) {
                const decoded = decrypt(encryption.key, encryption.variant, decodeBase64(mirror.value));
                if (!decoded || typeof decoded !== 'object') {
                    logger.debug(`[expected-status] metadata for ${entry.sessionId} did not decrypt`);
                    return false;
                }
                const updated = entry.kind === 'archived'
                    ? markArchivedMetadata(decoded as Metadata, entry.exitAt)
                    : markExpectedOfflineMetadata(decoded as Metadata, entry.exitAt);
                if (updated === null) {
                    return true;
                }
                const ciphertext = encodeBase64(encrypt(encryption.key, encryption.variant, updated));
                const answer = await this.emitUpdate(socket, {
                    sid: entry.sessionId,
                    expectedVersion: mirror.version,
                    metadata: ciphertext,
                });
                if (answer?.result === 'success') return true;
                if (
                    answer?.result === 'version-mismatch'
                    && typeof answer.version === 'number'
                    && typeof answer.metadata === 'string'
                ) {
                    mirror = { version: answer.version, value: answer.metadata };
                    entry.mirror = mirror;
                    continue;
                }
                throw new Error(`update-metadata refused with ${String(answer?.result ?? 'no answer')}`);
            }
            throw new Error('update-metadata kept conflicting');
        } finally {
            socket.close();
        }
    }

    private async openSocket(sessionId: string): Promise<ExpectedStatusSocket> {
        const socket = this.connect(this.serverUrl, {
            auth: {
                token: this.credentials.token,
                clientType: 'session-scoped',
                sessionId,
            },
            path: '/v1/updates',
            reconnection: false,
            timeout: REQUEST_TIMEOUT_MS,
            transports: ['websocket'],
            withCredentials: true,
            ...(isNode() ? { agent: serverHttpsAgent } : {}),
        });
        if (socket.connected) return socket;
        return await new Promise<ExpectedStatusSocket>((resolve, reject) => {
            let settled = false;
            const finish = (error?: Error) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                if (error) {
                    socket.close();
                    reject(error);
                } else {
                    resolve(socket);
                }
            };
            const timer = setTimeout(() => finish(new Error('session socket did not connect')), REQUEST_TIMEOUT_MS);
            timer.unref?.();
            socket.on('connect', () => finish());
            socket.on('connect_error', (error) => finish(
                new Error(error instanceof Error ? error.message : String(error)),
            ));
        });
    }

    private async emitUpdate(socket: ExpectedStatusSocket, payload: Record<string, unknown>): Promise<Ack> {
        return await new Promise<Ack>((resolve, reject) => {
            socket.timeout(REQUEST_TIMEOUT_MS).emit('update-metadata', payload, (error, answer) => {
                if (error) {
                    reject(new Error(error instanceof Error ? error.message : String(error)));
                    return;
                }
                resolve(answer as Ack);
            });
        });
    }

    private async defaultFetchCurrent(sessionId: string): Promise<SessionMetadataMirror | undefined> {
        const response = await axios.get(`${this.serverUrl}/v1/sessions`, {
            headers: { Authorization: `Bearer ${this.credentials.token}` },
            httpsAgent: serverHttpsAgent,
            timeout: REQUEST_TIMEOUT_MS,
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        const sessions = Array.isArray(response.data?.sessions)
            ? response.data.sessions as Array<Record<string, unknown>>
            : [];
        const found = sessions.find((session) => String(session.id ?? '') === sessionId);
        if (
            !found
            || typeof found.metadata !== 'string'
            || typeof found.metadataVersion !== 'number'
        ) {
            return undefined;
        }
        return { version: found.metadataVersion, value: found.metadata };
    }
}
