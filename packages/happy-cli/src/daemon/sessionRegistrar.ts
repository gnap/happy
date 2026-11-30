/**
 * The daemon's server sink for sessions that were created without it.
 *
 * A session's creation transaction is written locally before any network call
 * (`api/sessionCreateRecord.ts`). The server is a *sink* for that transaction: its create route
 * is idempotent by tag, and its message route is idempotent by `(sessionId, localId)`. So the
 * daemon can replay the same record and the same encrypted outbox later, from its own process,
 * even when the session process that wrote them has exited — the payload is already ciphertext
 * plus the account-wrapped key, and the daemon holds the account credentials.
 *
 * This is deliberately independent of the server socket and of the session process. It is a
 * small retrying HTTP loop with its own cursor (`serverSessionId` on the record and the set of
 * localIds already replayed), so a down server only makes it idle; it never blocks a channel.
 */

import axios from 'axios';
import { configuration, serverHttpsAgent } from '@/configuration';
import { logger } from '@/ui/logger';
import {
    listSessionCreateRecords,
    markSessionCreateRegistered,
    type SessionCreateRecord,
} from '@/api/sessionCreateRecord';
import { loadOutbox, type OutboxState } from '@/api/outboxPersistence';

const DEFAULT_INTERVAL_MS = 30_000;
const CREATE_TIMEOUT_MS = 60_000;
const MESSAGES_TIMEOUT_MS = 120_000;

type HttpResponse = { data: unknown };
type HttpPost = (url: string, body: unknown, config: Record<string, unknown>) => Promise<HttpResponse>;

export type SessionRegistrarOptions = {
    /** The account token the daemon already holds from `authAndSetupMachineIfNeeded`. */
    token: string;
    serverUrl?: string;
    intervalMs?: number;
    /** Called after the server names a locally created session. */
    onRegistered?: (record: SessionCreateRecord, serverSessionId: string, seq: number) => void;
    // Test seams.
    http?: { post: HttpPost };
    listRecords?: () => SessionCreateRecord[];
    loadOutbox?: (tag: string) => OutboxState;
    markRegistered?: (tag: string, serverSessionId: string) => unknown;
};

type CreateAnswer = { sessionId: string; seq: number };

export class SessionRegistrar {
    private readonly token: string;
    private readonly serverUrl: string;
    private readonly intervalMs: number;
    private readonly http: { post: HttpPost };
    private readonly listRecords: () => SessionCreateRecord[];
    private readonly loadOutbox: (tag: string) => OutboxState;
    private readonly markRegistered: (tag: string, serverSessionId: string) => unknown;
    private readonly onRegistered?: SessionRegistrarOptions['onRegistered'];

    private timer: ReturnType<typeof setInterval> | null = null;
    private inFlight = false;
    private stopped = false;
    /** localIds this process already replayed, per tag. The outbox itself is the session's. */
    private readonly replayed = new Map<string, Set<string>>();

    constructor(options: SessionRegistrarOptions) {
        this.token = options.token;
        this.serverUrl = (options.serverUrl ?? configuration.serverUrl).replace(/\/+$/, '');
        this.intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
        this.http = options.http ?? { post: axios.post as unknown as HttpPost };
        this.listRecords = options.listRecords ?? listSessionCreateRecords;
        this.loadOutbox = options.loadOutbox ?? loadOutbox;
        this.markRegistered = options.markRegistered ?? markSessionCreateRegistered;
        this.onRegistered = options.onRegistered;
    }

    start(): void {
        if (this.timer || this.stopped) return;
        void this.tick();
        this.timer = setInterval(() => void this.tick(), this.intervalMs);
        this.timer.unref?.();
    }

    stop(): void {
        this.stopped = true;
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
    }

    /** One reconciliation pass. Safe to call directly in tests. */
    async tick(): Promise<void> {
        if (this.inFlight || this.stopped) return;
        this.inFlight = true;
        try {
            for (const record of this.listRecords()) {
                if (this.stopped) break;
                await this.reconcile(record);
            }
        } finally {
            this.inFlight = false;
        }
    }

    private async reconcile(record: SessionCreateRecord): Promise<void> {
        let serverSessionId = record.serverSessionId;
        if (!serverSessionId) {
            const answer = await this.create(record);
            if (!answer) return;
            serverSessionId = answer.sessionId;
            this.markRegistered(record.tag, serverSessionId);
            this.onRegistered?.(record, serverSessionId, answer.seq);
        }
        await this.replayMessages(record.tag, serverSessionId);
    }

    private async create(record: SessionCreateRecord): Promise<CreateAnswer | null> {
        try {
            const response = await this.http.post(
                `${this.serverUrl}/v1/sessions`,
                {
                    tag: record.tag,
                    metadata: record.metadata,
                    agentState: record.agentState,
                    dataEncryptionKey: record.dataEncryptionKey,
                },
                {
                    headers: {
                        Authorization: `Bearer ${this.token}`,
                        'Content-Type': 'application/json',
                    },
                    timeout: CREATE_TIMEOUT_MS,
                    signal: AbortSignal.timeout(CREATE_TIMEOUT_MS),
                    httpsAgent: serverHttpsAgent,
                },
            );
            const body = response.data as { session?: { id?: unknown; seq?: unknown } } | null;
            const sessionId = body?.session?.id;
            if (typeof sessionId !== 'string' || sessionId.length === 0) {
                logger.warn('[registrar] server create answered without a session id', { tag: record.tag });
                return null;
            }
            const seq = typeof body?.session?.seq === 'number' ? body.session.seq : 0;
            logger.debug(`[registrar] registered ${record.tag.slice(0, 8)}… as ${sessionId}`);
            return { sessionId, seq };
        } catch (error) {
            // A down server is the normal case this exists for; retry on the next tick. A 401/403
            // is not transient, but keeping it at debug prevents a noisy loop while the token is
            // being refreshed by the rest of the daemon.
            logger.debug('[registrar] create not applied; will retry', {
                tag: record.tag,
                error: error instanceof Error ? error.message : String(error),
            });
            return null;
        }
    }

    private async replayMessages(tag: string, serverSessionId: string): Promise<void> {
        let outbox: OutboxState;
        try {
            outbox = this.loadOutbox(tag);
        } catch (error) {
            logger.debug('[registrar] could not read the outbox', { tag, error: String(error) });
            return;
        }
        const already = this.replayed.get(tag) ?? new Set<string>();
        const unsent = outbox.entries.filter((entry) => !already.has(entry.localId));
        if (unsent.length === 0) {
            return;
        }
        try {
            await this.http.post(
                `${this.serverUrl}/v3/sessions/${encodeURIComponent(serverSessionId)}/messages`,
                { messages: unsent.map((entry) => ({ localId: entry.localId, content: entry.content })) },
                {
                    headers: {
                        Authorization: `Bearer ${this.token}`,
                        'Content-Type': 'application/json',
                    },
                    timeout: MESSAGES_TIMEOUT_MS,
                    signal: AbortSignal.timeout(MESSAGES_TIMEOUT_MS),
                    httpsAgent: serverHttpsAgent,
                },
            );
            for (const entry of unsent) {
                already.add(entry.localId);
            }
            this.replayed.set(tag, already);
            logger.debug(`[registrar] replayed ${unsent.length} message(s) for ${tag.slice(0, 8)}…`);
        } catch (error) {
            logger.debug('[registrar] message replay not applied; will retry', {
                tag,
                error: error instanceof Error ? error.message : String(error),
            });
        }
    }
}
