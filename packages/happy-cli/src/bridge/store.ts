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
import type { BridgeMessage, BridgeMessageStatus } from './types';

export type BridgeStoreFiles = {
    messages: string;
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

    constructor(private readonly files: BridgeStoreFiles) {}

    /** Reads whatever survived a previous run. A missing file is simply an empty store. */
    load(): void {
        this.messages.clear();

        if (existsSync(this.files.messages)) {
            for (const line of readFileSync(this.files.messages, 'utf8').split('\n')) {
                if (!line.trim()) continue;
                try {
                    const message = asMessage(JSON.parse(line));
                    if (message) this.messages.set(message.msgId, message);
                } catch {
                    // A truncated last line is expected after a crash; it carries no new state.
                }
            }
        }
    }

    createMessage(input: CreateMessageInput): BridgeMessage {
        const now = Date.now();
        const message: BridgeMessage = {
            ...input,
            status: 'accepted',
            createdAt: now,
            updatedAt: now,
        };
        this.messages.set(message.msgId, message);
        this.persistMessage(message);
        return message;
    }

    getMessage(msgId: string): BridgeMessage | null {
        return this.messages.get(msgId) ?? null;
    }

    updateMessage(msgId: string, patch: MessagePatch): BridgeMessage | null {
        const current = this.messages.get(msgId);
        if (!current) return null;
        const next: BridgeMessage = { ...current, ...patch, updatedAt: Date.now() };
        this.messages.set(msgId, next);
        this.persistMessage(next);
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

    private persistMessage(message: BridgeMessage): void {
        try {
            mkdirSync(dirname(this.files.messages), { recursive: true });
            appendFileSync(this.files.messages, `${JSON.stringify(message)}\n`, { encoding: 'utf8', mode: 0o600 });
        } catch (error) {
            logger.warn('[bridge] could not append a message record', { msgId: message.msgId, error: String(error) });
        }
    }
}

const STATUSES: readonly BridgeMessageStatus[] = ['accepted', 'injected', 'running', 'replied', 'failed'];

function isBridgeAgent(value: unknown): value is BridgeMessage['fromAgent'] {
    return value === 'claude' || value === 'codex' || value === 'cursor' || value === 'gemini';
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
