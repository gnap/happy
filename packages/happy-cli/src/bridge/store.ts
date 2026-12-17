/**
 * Durable state for the bridge: the messages it has carried.
 *
 * Messages are append-only JSONL with one full snapshot per change: an interrupted write can lose
 * the tail, never what came before it, and loading keeps the last snapshot of each message. The
 * volume is a handful of messages per conversation, so rewriting a snapshot is cheaper than a
 * second file format. The bus itself needs no durable state: a session that is attached is
 * registered in memory and re-registers on its own after a bridge restart.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { logger } from '@/ui/logger';
import { BRIDGE_AGENTS, type BridgeMessage, type BridgeMessageStatus } from './types';

/** How long a bridge message (and its plaintext body) may live on disk. */
export const BRIDGE_MESSAGE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Hard cap on retained message records, so a busy bus stays bounded even inside the TTL. */
export const BRIDGE_MAX_MESSAGES = 2_000;
/** Rewrite the append-only file once it carries this many snapshots beyond its live set. */
const COMPACT_LINE_FLOOR = 1_000;

export type BridgeStoreFiles = {
    messages: string;
    /** Message retention window; 0 disables TTL pruning. */
    ttlMs?: number;
    /** Maximum retained messages; 0 disables the count cap. */
    maxMessages?: number;
    /** Clock seam for tests. */
    now?: () => number;
};

/** Write a file through a sibling temporary so a reader never sees a half-written JSON body. */
export function writeFileAtomic(path: string, body: string): void {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, body, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, path);
}

export type CreateMessageInput = {
    msgId: string;
    fromPeerId: string;
    fromAgent: BridgeMessage['fromAgent'];
    toPeerId: string;
    toAgent: BridgeMessage['toAgent'];
    text: string;
    replyTo?: string;
    threadId?: string;
    remoteDaemon?: string;
};

/** The fields a state transition or an adapter event may change. */
export type MessagePatch = Partial<Pick<
    BridgeMessage,
    'status' | 'threadId' | 'turnId' | 'turnCompletedAt' | 'error'
>>;

export class BridgeStore {
    private readonly messages = new Map<string, BridgeMessage>();
    private readonly ttlMs: number;
    private readonly maxMessages: number;
    private readonly now: () => number;
    /** Snapshots currently in the append-only file, including superseded ones. */
    private persistedLines = 0;

    constructor(private readonly files: BridgeStoreFiles) {
        this.ttlMs = files.ttlMs ?? BRIDGE_MESSAGE_TTL_MS;
        this.maxMessages = files.maxMessages ?? BRIDGE_MAX_MESSAGES;
        this.now = files.now ?? Date.now;
    }

    /** Reads whatever survived a previous run, pruning expired records and compacting the file. */
    load(): void {
        this.messages.clear();
        let storedLines = 0;

        if (existsSync(this.files.messages)) {
            for (const line of readFileSync(this.files.messages, 'utf8').split('\n')) {
                if (!line.trim()) continue;
                storedLines += 1;
                try {
                    const message = asMessage(JSON.parse(line));
                    if (message) this.messages.set(message.msgId, message);
                } catch {
                    // A truncated last line is expected after a crash; it carries no new state.
                }
            }
        }
        const pruned = this.pruneUnlocked(this.now());
        if (pruned > 0 || storedLines > this.messages.size) {
            this.persistAll();
        } else {
            this.persistedLines = storedLines;
        }
    }

    /**
     * Drops messages past their TTL and trims to the newest records.
     *
     * Called on load and before every write, and periodically by the bridge process, so an idle
     * bridge does not keep old plaintext bodies forever. Returns how many records were removed.
     */
    prune(now: number = this.now()): number {
        const removed = this.pruneUnlocked(now);
        if (removed > 0) {
            this.persistAll();
        }
        return removed;
    }

    createMessage(input: CreateMessageInput): BridgeMessage {
        const now = this.now();
        const message: BridgeMessage = {
            ...input,
            status: 'accepted',
            createdAt: now,
            updatedAt: now,
        };
        this.messages.set(message.msgId, message);
        const pruned = this.pruneUnlocked(now);
        if (pruned > 0) {
            this.persistAll();
        } else {
            this.persistMessage(message);
        }
        return message;
    }

    getMessage(msgId: string): BridgeMessage | null {
        return this.messages.get(msgId) ?? null;
    }

    updateMessage(msgId: string, patch: MessagePatch): BridgeMessage | null {
        const current = this.messages.get(msgId);
        if (!current) return null;
        const now = this.now();
        const next: BridgeMessage = { ...current, ...patch, updatedAt: now };
        this.messages.set(msgId, next);
        const pruned = this.pruneUnlocked(now);
        if (pruned > 0) {
            this.persistAll();
        } else {
            this.persistMessage(next);
        }
        return next;
    }

    /** Newest first; messages created in the same millisecond keep their reverse insertion order. */
    listMessages(limit: number): BridgeMessage[] {
        return [...this.messages.values()]
            .map((message, index) => ({ message, index }))
            .sort((a, b) => (b.message.createdAt - a.message.createdAt) || (b.index - a.index))
            .slice(0, limit)
            .map((entry) => entry.message);
    }

    messageCount(): number {
        return this.messages.size;
    }

    private pruneUnlocked(now: number): number {
        let removed = 0;
        if (this.ttlMs > 0) {
            const cutoff = now - this.ttlMs;
            for (const [msgId, message] of this.messages) {
                if (message.updatedAt < cutoff) {
                    this.messages.delete(msgId);
                    removed += 1;
                }
            }
        }
        if (this.maxMessages > 0 && this.messages.size > this.maxMessages) {
            const keep = new Set(
                [...this.messages.values()]
                    .sort((a, b) => (
                        b.updatedAt - a.updatedAt
                        || b.createdAt - a.createdAt
                        || a.msgId.localeCompare(b.msgId)
                    ))
                    .slice(0, this.maxMessages)
                    .map((message) => message.msgId),
            );
            for (const msgId of [...this.messages.keys()]) {
                if (!keep.has(msgId)) {
                    this.messages.delete(msgId);
                    removed += 1;
                }
            }
        }
        return removed;
    }

    private persistMessage(message: BridgeMessage): void {
        try {
            mkdirSync(dirname(this.files.messages), { recursive: true });
            appendFileSync(this.files.messages, `${JSON.stringify(message)}\n`, { encoding: 'utf8', mode: 0o600 });
            this.persistedLines += 1;
            if (this.persistedLines > Math.max(COMPACT_LINE_FLOOR, this.messages.size * 4)) {
                this.persistAll();
            }
        } catch (error) {
            logger.warn('[bridge] could not append a message record', { msgId: message.msgId, error: String(error) });
        }
    }

    /** Writes one snapshot per live message and replaces the append-only file atomically. */
    private persistAll(): void {
        try {
            mkdirSync(dirname(this.files.messages), { recursive: true });
            const lines = [...this.messages.values()].map((message) => JSON.stringify(message));
            writeFileAtomic(this.files.messages, lines.length > 0 ? `${lines.join('\n')}\n` : '');
            this.persistedLines = lines.length;
        } catch (error) {
            logger.warn('[bridge] could not compact the message store', { error: String(error) });
        }
    }
}

const STATUSES: readonly BridgeMessageStatus[] = ['accepted', 'injected', 'running', 'replied', 'failed'];

function isBridgeAgent(value: unknown): value is BridgeMessage['fromAgent'] {
    return typeof value === 'string' && (BRIDGE_AGENTS as readonly string[]).includes(value);
}

function asMessage(raw: unknown): BridgeMessage | null {
    if (!raw || typeof raw !== 'object') return null;
    const value = raw as Partial<BridgeMessage>;
    if (typeof value.msgId !== 'string' || value.msgId.length === 0) return null;
    if (typeof value.fromPeerId !== 'string' || typeof value.toPeerId !== 'string') return null;
    if (!isBridgeAgent(value.fromAgent) || !isBridgeAgent(value.toAgent)) return null;
    if (typeof value.text !== 'string') return null;
    const status = value.status && STATUSES.includes(value.status) ? value.status : 'accepted';
    const createdAt = typeof value.createdAt === 'number' ? value.createdAt : Date.now();
    return {
        msgId: value.msgId,
        fromPeerId: value.fromPeerId,
        fromAgent: value.fromAgent,
        toPeerId: value.toPeerId,
        toAgent: value.toAgent,
        ...(typeof value.replyTo === 'string' ? { replyTo: value.replyTo } : {}),
        text: value.text,
        status,
        ...(typeof value.threadId === 'string' ? { threadId: value.threadId } : {}),
        ...(typeof value.turnId === 'string' ? { turnId: value.turnId } : {}),
        ...(typeof value.turnCompletedAt === 'number' ? { turnCompletedAt: value.turnCompletedAt } : {}),
        ...(typeof value.error === 'string' ? { error: value.error } : {}),
        ...(typeof value.remoteDaemon === 'string' ? { remoteDaemon: value.remoteDaemon } : {}),
        createdAt,
        updatedAt: typeof value.updatedAt === 'number' ? value.updatedAt : createdAt,
    };
}
