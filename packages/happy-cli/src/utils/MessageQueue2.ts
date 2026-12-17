import { logger } from "@/ui/logger";

function isA2AInboxTurnMeta(meta: unknown): boolean {
    if (!meta || typeof meta !== 'object') {
        return false;
    }
    return (meta as { a2aInboxTurn?: boolean }).a2aInboxTurn === true;
}

/**
 * The App's id for a prompt, wherever the queue wrapped it.
 *
 * Every App prompt is its own turn and its own bubble; batching two of them into one turn drops
 * the second prompt's metadata and leaves its queued state behind. A prompt that carries this id
 * is therefore never coalesced with another message.
 */
function queueAppMessageIdOf(meta: unknown): string | undefined {
    if (!meta || typeof meta !== 'object') {
        return undefined;
    }
    const wrapper = meta as { appMessageId?: unknown; meta?: unknown };
    const direct = wrapper.appMessageId;
    if (typeof direct === 'string' && direct.length > 0) return direct;
    if (wrapper.meta && typeof wrapper.meta === 'object') {
        const nested = (wrapper.meta as { appMessageId?: unknown }).appMessageId;
        if (typeof nested === 'string' && nested.length > 0) return nested;
    }
    return undefined;
}

interface QueueItem<T> {
    message: string;
    mode: T;
    modeHash: string;
    isolate?: boolean; // If true, this message must be processed alone
    /** Control turns only: higher runs first, equal values keep their arrival order. */
    priority?: number;
    meta?: unknown;
}

/**
 * A mode-aware message queue that stores messages with their modes.
 * Returns consistent batches of messages with the same mode.
 */
export class MessageQueue2<T> {
    public queue: QueueItem<T>[] = []; // Made public for testing
    private waiters = new Set<(hasMessages: boolean) => void>();
    private closed = false;
    private onMessageHandler: ((message: string, mode: T) => void) | null = null;
    private onSizeChange: ((size: number) => void) | null = null;
    modeHasher: (mode: T) => string;

    constructor(
        modeHasher: (mode: T) => string,
        onMessageHandler: ((message: string, mode: T) => void) | null = null
    ) {
        this.modeHasher = modeHasher;
        this.onMessageHandler = onMessageHandler;
        logger.debug(`[MessageQueue2] Initialized`);
    }

    /**
     * Set a handler that will be called when a message arrives
     */
    setOnMessage(handler: ((message: string, mode: T) => void) | null): void {
        this.onMessageHandler = handler;
    }

    /**
     * Observe the queue depth. The App uses it as the authoritative pending count while a
     * turn runs: the messages it can draw are only the ones in its window, while the queue
     * also holds commands and turns this device has not received yet.
     */
    setOnSizeChange(handler: ((size: number) => void) | null): void {
        this.onSizeChange = handler;
    }

    private notifySizeChange(): void {
        if (!this.onSizeChange) return;
        try {
            this.onSizeChange(this.queue.length);
        } catch (error) {
            logger.debug('[MessageQueue2] size-change handler failed:', error);
        }
    }

    /**
     * Push a message to the queue with a mode.
     */
    push(message: string, mode: T, meta?: unknown): void {
        if (this.closed) {
            throw new Error('Cannot push to closed queue');
        }

        const modeHash = this.modeHasher(mode);
        logger.debug(`[MessageQueue2] push() called with mode hash: ${modeHash}`);

        this.queue.push({
            message,
            mode,
            modeHash,
            isolate: false,
            meta,
        });

        // Trigger message handler if set
        if (this.onMessageHandler) {
            this.onMessageHandler(message, mode);
        }

        // Notify waiter if any
        this.notifyWaiters(true);

        logger.debug(`[MessageQueue2] push() completed. Queue size: ${this.queue.length}`);
        this.notifySizeChange();
    }

    /**
     * Push a message immediately without batching delay.
     * Does not clear the queue or enforce isolation.
     */
    pushImmediate(message: string, mode: T, meta?: unknown): void {
        if (this.closed) {
            throw new Error('Cannot push to closed queue');
        }

        const modeHash = this.modeHasher(mode);
        logger.debug(`[MessageQueue2] pushImmediate() called with mode hash: ${modeHash}`);

        this.queue.push({
            message,
            mode,
            modeHash,
            isolate: false,
            meta,
        });

        // Trigger message handler if set
        if (this.onMessageHandler) {
            this.onMessageHandler(message, mode);
        }

        // Notify waiter if any
        this.notifyWaiters(true);

        logger.debug(`[MessageQueue2] pushImmediate() completed. Queue size: ${this.queue.length}`);
        this.notifySizeChange();
    }

    /**
     * Push a message that must be processed on its own turn, but keep any queued
     * messages that are already waiting.
     */
    pushIsolated(message: string, mode: T, meta?: unknown): void {
        if (this.closed) {
            throw new Error('Cannot push to closed queue');
        }

        const modeHash = this.modeHasher(mode);
        logger.debug(`[MessageQueue2] pushIsolated() called with mode hash: ${modeHash}`);

        this.queue.push({
            message,
            mode,
            modeHash,
            isolate: true,
            meta,
        });

        if (this.onMessageHandler) {
            this.onMessageHandler(message, mode);
        }

        this.notifyWaiters(true);

        logger.debug(`[MessageQueue2] pushIsolated() completed. Queue size: ${this.queue.length}`);
        this.notifySizeChange();
    }

    /**
     * Push a control command ahead of the pending messages without discarding them.
     *
     * `/compact` and `/clear` must not wait behind queued turns, but the messages already
     * queued are still owed an answer — a bridge turn that vanished from the queue would
     * stay `injected` on the bus forever. The command is isolated so it runs alone; the
     * pending items keep their order and are picked up after it.
     *
     * Higher `priority` runs first (compact=2, clear=1, ordinary queued messages=0); equal
     * priorities keep their arrival order, so repeated commands do not reorder each other.
     */
    pushIsolatedPriority(message: string, mode: T, meta?: unknown, priority = 1): void {
        if (this.closed) {
            throw new Error('Cannot push to closed queue');
        }

        const modeHash = this.modeHasher(mode);
        logger.debug(`[MessageQueue2] pushIsolatedPriority() called with mode hash: ${modeHash} priority: ${priority}`);

        const item: QueueItem<T> = {
            message,
            mode,
            modeHash,
            isolate: true,
            priority,
            meta,
        };
        // Ahead of everything that matters less, behind anything that matters at least as
        // much; ordinary (and bridge) items have no priority and therefore sort last.
        const at = this.queue.findIndex((queued) => (queued.priority ?? 0) < priority);
        if (at === -1) {
            this.queue.push(item);
        } else {
            this.queue.splice(at, 0, item);
        }

        if (this.onMessageHandler) {
            this.onMessageHandler(message, mode);
        }

        this.notifyWaiters(true);

        logger.debug(`[MessageQueue2] pushIsolatedPriority() completed. Queue size: ${this.queue.length}`);
        this.notifySizeChange();
    }

    /**
     * Push a message that must be processed in complete isolation.
     * Clears any pending messages and ensures this message is never batched with others.
     * Used for special commands that require dedicated processing.
     */
    pushIsolateAndClear(message: string, mode: T, meta?: unknown): void {
        if (this.closed) {
            throw new Error('Cannot push to closed queue');
        }

        const modeHash = this.modeHasher(mode);
        logger.debug(`[MessageQueue2] pushIsolateAndClear() called with mode hash: ${modeHash} - clearing ${this.queue.length} pending messages`);

        // Clear any pending messages to ensure this message is processed in complete isolation
        this.queue = [];

        this.queue.push({
            message,
            mode,
            modeHash,
            isolate: true,
            meta,
        });

        // Trigger message handler if set
        if (this.onMessageHandler) {
            this.onMessageHandler(message, mode);
        }

        // Notify waiter if any
        this.notifyWaiters(true);

        logger.debug(`[MessageQueue2] pushIsolateAndClear() completed. Queue size: ${this.queue.length}`);
        this.notifySizeChange();
    }

    /**
     * Push a message to the beginning of the queue with a mode.
     */
    unshift(message: string, mode: T, meta?: unknown): void {
        if (this.closed) {
            throw new Error('Cannot unshift to closed queue');
        }

        const modeHash = this.modeHasher(mode);
        logger.debug(`[MessageQueue2] unshift() called with mode hash: ${modeHash}`);

        this.queue.unshift({
            message,
            mode,
            modeHash,
            isolate: false,
            meta,
        });

        // Trigger message handler if set
        if (this.onMessageHandler) {
            this.onMessageHandler(message, mode);
        }

        // Notify waiter if any
        this.notifyWaiters(true);

        logger.debug(`[MessageQueue2] unshift() completed. Queue size: ${this.queue.length}`);
        this.notifySizeChange();
    }

    /**
     * Reset the queue - clears all messages and resets to empty state
     */
    reset(): void {
        logger.debug(`[MessageQueue2] reset() called. Clearing ${this.queue.length} messages`);
        this.queue = [];
        this.notifySizeChange();
        this.closed = false;

        // Clear waiters without calling them since we're not closing
        this.waiters.clear();
    }

    /**
     * Close the queue - no more messages can be pushed
     */
    close(): void {
        logger.debug(`[MessageQueue2] close() called`);
        this.closed = true;

        // Notify any waiting caller
        this.notifyWaiters(false);
    }

    /**
     * Check if the queue is closed
     */
    isClosed(): boolean {
        return this.closed;
    }

    /**
     * Get the current queue size
     */
    size(): number {
        return this.queue.length;
    }

    /** Wake a blocked waitForMessages without enqueueing work (e.g. new A2A inbox rows). */
    poke(): void {
        if (this.closed) {
            return;
        }
        this.notifyWaiters(true);
    }

    /**
     * Wait for messages and return all messages with the same mode as a single string
     * Returns { message: string, mode: T } or null if aborted/closed
     */
    async waitForMessagesAndGetAsString(abortSignal?: AbortSignal): Promise<{ message: string, mode: T, isolate: boolean, hash: string, meta?: unknown } | null> {
        // If we have messages, return them immediately
        if (this.queue.length > 0) {
            return this.collectBatch();
        }

        // If closed or already aborted, return null
        if (this.closed || abortSignal?.aborted) {
            return null;
        }

        // Wait for messages to arrive
        const hasMessages = await this.waitForMessages(abortSignal);

        if (!hasMessages) {
            return null;
        }

        return this.collectBatch();
    }

    /**
     * Collect a batch of messages with the same mode, respecting isolation requirements
     */
    private collectBatch(): { message: string, mode: T, hash: string, isolate: boolean, meta?: unknown } | null {
        if (this.queue.length === 0) {
            return null;
        }

        const firstItem = this.queue[0];
        const sameModeMessages: string[] = [];
        let mode = firstItem.mode;
        let isolate = firstItem.isolate ?? false;
        const meta = firstItem.meta;
        const targetModeHash = firstItem.modeHash;

        const firstAppMessageId = queueAppMessageIdOf(firstItem.meta);
        // If the first message requires isolation, only process it alone
        if (firstItem.isolate) {
            const item = this.queue.shift()!;
            sameModeMessages.push(item.message);
            if (isA2AInboxTurnMeta(item.meta)) {
                while (this.queue.length > 0
                    && this.queue[0].isolate
                    && this.queue[0].modeHash === targetModeHash
                    && isA2AInboxTurnMeta(this.queue[0].meta)) {
                    sameModeMessages.push(this.queue.shift()!.message);
                }
                logger.debug(`[MessageQueue2] Collected ${sameModeMessages.length} coalesced A2A inbox turn(s) with mode hash: ${targetModeHash}`);
            } else {
                logger.debug(`[MessageQueue2] Collected isolated message with mode hash: ${targetModeHash}`);
            }
        } else if (firstAppMessageId !== undefined) {
            // An App prompt opens its own turn; keep its metadata and queued/started state intact.
            const item = this.queue.shift()!;
            sameModeMessages.push(item.message);
            logger.debug(`[MessageQueue2] Collected App prompt ${firstAppMessageId} alone with mode hash: ${targetModeHash}`);
        } else {
            // Collect all messages with the same mode until we hit an isolated message
            while (this.queue.length > 0 &&
                this.queue[0].modeHash === targetModeHash &&
                !this.queue[0].isolate &&
                queueAppMessageIdOf(this.queue[0].meta) === undefined) {
                const item = this.queue.shift()!;
                sameModeMessages.push(item.message);
            }
            logger.debug(`[MessageQueue2] Collected batch of ${sameModeMessages.length} messages with mode hash: ${targetModeHash}`);
        }

        // Join all messages with newlines
        const combinedMessage = sameModeMessages.join('\n');
        this.notifySizeChange();

        return {
            message: combinedMessage,
            mode,
            hash: targetModeHash,
            isolate,
            meta,
        };
    }

    /**
     * Synchronously consume the front of the queue only when it is an A2A inbox turn.
     * Returns null without consuming anything if the queue is empty, the front is not
     * isolated, or it is some other isolated item (a bridge turn, `/compact`, `/clear`)
     * — those belong to the normal message loop, and shifting them here would drop them.
     * Used by outputLoop to claim a pending inbox turn immediately after a result so
     * it can be fed to the SDK in-process rather than requiring a new --resume spawn.
     */
    tryConsumeIsolated(): { message: string; mode: T; hash: string; meta?: unknown } | null {
        if (this.queue.length === 0 || !this.queue[0].isolate || !isA2AInboxTurnMeta(this.queue[0].meta)) {
            return null;
        }
        const first = this.queue[0];
        const item = this.queue.shift()!;
        const messages = [item.message];
        // Coalesce consecutive isolated inbox turns (same pattern as collectBatch)
        while (this.queue.length > 0
            && this.queue[0].isolate
            && this.queue[0].modeHash === first.modeHash
            && isA2AInboxTurnMeta(this.queue[0].meta)) {
            messages.push(this.queue.shift()!.message);
        }
        logger.debug(`[MessageQueue2] tryConsumeIsolated: consumed ${messages.length} inbox turn(s)`);
        // Shifting here is a dequeue like any other; without this the producer's last reported
        // depth survives the message it counted, and every reader keeps drawing a backlog that no
        // longer exists.
        this.notifySizeChange();
        return { message: messages.join('\n'), mode: item.mode, hash: item.modeHash, meta: item.meta };
    }

    /**
     * Wait for messages to arrive
     */
    /**
     * Wakes every blocked reader. Each re-checks the queue for itself, so a reader that finds
     * nothing — because another took the message — is free to go back to waiting.
     *
     * A set rather than a single slot: a reader that is abandoned clears its own entry, and one
     * that dies must not be able to strand the next one, or take the wake-up meant for it.
     */
    private notifyWaiters(hasMessages: boolean): void {
        const waiters = [...this.waiters];
        this.waiters.clear();
        logger.debug(`[MessageQueue2] Notifying ${waiters.length} waiter(s)`);
        for (const waiter of waiters) waiter(hasMessages);
    }

    private waitForMessages(abortSignal?: AbortSignal): Promise<boolean> {
        return new Promise((resolve) => {
            let abortHandler: (() => void) | null = null;

            // Set up abort handler
            if (abortSignal) {
                abortHandler = () => {
                    logger.debug('[MessageQueue2] Wait aborted');
                    this.waiters.delete(waiterFunc);
                    resolve(false);
                };
                abortSignal.addEventListener('abort', abortHandler);
            }

            const waiterFunc = (hasMessages: boolean) => {
                // Clean up abort handler
                if (abortHandler && abortSignal) {
                    abortSignal.removeEventListener('abort', abortHandler);
                }
                this.waiters.delete(waiterFunc);
                resolve(hasMessages);
            };

            // Check again in case messages arrived or queue closed while setting up
            if (this.queue.length > 0) {
                if (abortHandler && abortSignal) {
                    abortSignal.removeEventListener('abort', abortHandler);
                }
                resolve(true);
                return;
            }

            if (this.closed || abortSignal?.aborted) {
                if (abortHandler && abortSignal) {
                    abortSignal.removeEventListener('abort', abortHandler);
                }
                resolve(false);
                return;
            }

            // Set the waiter
            this.waiters.add(waiterFunc);
            logger.debug('[MessageQueue2] Waiting for messages...');
        });
    }
}