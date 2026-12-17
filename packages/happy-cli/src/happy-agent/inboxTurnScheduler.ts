/**
 * Schedules Happy Agent's A2A inbox turns.
 *
 * The inbox snapshot lives in agentState; a notification wakes the harness, and the turn must
 * run once, settle only after the inbox has been consumed, and back off when the provider does
 * not finish the turn. Keeping that state machine separate from the runner lets the scheduling,
 * backoff and read-marker rules be tested without a provider or an ApiSessionClient.
 */

import { createId } from '@paralleldrive/cuid2';

import type { A2AInboxState } from '@/api/types';
import {
    buildA2AInboxNotificationWithPreview,
    buildA2ATurnPromptForHappy,
    getA2AUnreadCount,
    hasUnreadA2AInboxMessages,
    isA2AInboxTurnConsumed,
    listA2AInboxMessages,
    writeA2AInboxSnapshot,
} from '@/a2a/inbox';
import {
    a2aInboxBackoffDelayMs,
    isA2AInboxBackoffActive,
    resolveA2AInboxBackoffSettings,
} from '@/a2a/inboxBackoff';

export interface InboxTurnSchedulerHost {
    /** Working directory where the inbox snapshot is written. */
    workspace: string;
    getSessionId(): string;
    isAgentReady(): boolean;
    shouldEnqueue(): boolean;
    getInbox(): A2AInboxState;
    markMessagesRead(ids: string[]): void;
    sendInboxTurn(prompt: string): Promise<void>;
    /** Shares the main loop's delivery queue so inbox turns stay ordered with user messages. */
    enqueueDelivery(task: () => Promise<void>, onError: (error: unknown) => void): void;
    logDebug?(message: string): void;
    logWarn?(message: string): void;
}

export interface InboxTurnSchedulerOptions {
    now?: () => number;
    backoff?: { baseMs: number; maxMs: number };
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

export class InboxTurnScheduler {
    private active = false;
    private accepted = false;
    private queued = false;
    private backoffStreak = 0;
    private backoffUntil = 0;
    private backoffTimer: ReturnType<typeof setTimeout> | null = null;
    private readonly now: () => number;
    private readonly backoff: { baseMs: number; maxMs: number };

    constructor(
        private readonly host: InboxTurnSchedulerHost,
        options: InboxTurnSchedulerOptions = {},
    ) {
        this.now = options.now ?? (() => Date.now());
        this.backoff = options.backoff ?? resolveA2AInboxBackoffSettings();
    }

    /** Whether the model tools should consider an inbox turn in progress. */
    isActive(): boolean {
        return this.active;
    }

    /** The harness accepted the queued inbox message. */
    markAccepted(): void {
        this.accepted = true;
    }

    /** Clear timers on shutdown. */
    dispose(): void {
        this.clearInboxBackoffTimer();
    }

    private clearInboxBackoffTimer(): void {
        if (this.backoffTimer !== null) {
            clearTimeout(this.backoffTimer);
            this.backoffTimer = null;
        }
    }

    private scheduleInboxRetry(delayMs: number): void {
        this.clearInboxBackoffTimer();
        if (delayMs <= 0) return;
        this.backoffTimer = setTimeout(() => {
            this.backoffTimer = null;
            this.peekInbox();
        }, delayMs);
        this.backoffTimer.unref?.();
    }

    /**
     * Queue one inbox turn when there is unread work and no turn is already queued or running.
     */
    peekInbox(): void {
        if (this.queued || this.active) return;
        if (isA2AInboxBackoffActive(this.backoffUntil, this.now())) {
            this.scheduleInboxRetry(this.backoffUntil - this.now());
            return;
        }
        if (!this.host.shouldEnqueue()) return;
        this.queued = true;
        this.host.enqueueDelivery(async () => {
            this.queued = false;
            if (!this.host.isAgentReady() || this.active || !this.host.shouldEnqueue()) {
                return;
            }
            const inbox = this.host.getInbox();
            if (!hasUnreadA2AInboxMessages(inbox)) return;
            const snapshotPath = writeA2AInboxSnapshot(this.host.workspace, this.host.getSessionId(), createId(), inbox);
            const notification = buildA2AInboxNotificationWithPreview(inbox);
            const prompt = buildA2ATurnPromptForHappy(notification, snapshotPath, getA2AUnreadCount(inbox));
            this.active = true;
            this.accepted = false;
            await this.host.sendInboxTurn(prompt);
        }, (error) => {
            this.queued = false;
            this.active = false;
            this.accepted = false;
            const log = this.host.logWarn ?? this.host.logDebug;
            log?.(`[happy-agent] A2A inbox turn failed: ${errorMessage(error)}`);
        });
    }

    /**
     * Settle the turn that just ended. A successful turn earns its read markers reset; a turn
     * that failed to consume the inbox backs off exponentially and eventually marks the unread
     * messages read so one stuck message cannot loop forever.
     */
    settleInboxTurn(succeeded: boolean): void {
        if (!this.active) {
            if (succeeded) {
                this.backoffStreak = 0;
                this.backoffUntil = 0;
            }
            this.peekInbox();
            return;
        }
        if (!this.accepted) {
            // The inbox turn is still queued behind this turn; it settles when it actually runs.
            return;
        }
        this.active = false;
        this.accepted = false;
        if (succeeded && isA2AInboxTurnConsumed(this.host.getInbox())) {
            this.backoffStreak = 0;
            this.backoffUntil = 0;
        } else {
            this.backoffStreak += 1;
            this.backoffUntil = this.now() + a2aInboxBackoffDelayMs(this.backoffStreak, this.backoff);
            this.host.logDebug?.(
                `[happy-agent] A2A inbox turn unfinished; backing off ${this.backoffUntil - this.now()}ms (streak ${this.backoffStreak})`,
            );
            if (this.backoffStreak >= 4) {
                const unread = listA2AInboxMessages(this.host.getInbox(), { unreadOnly: true });
                if (unread.length > 0) {
                    this.host.markMessagesRead(unread.map((message) => message.id));
                    this.backoffStreak = 0;
                    this.backoffUntil = 0;
                }
            }
        }
        if (isA2AInboxBackoffActive(this.backoffUntil, this.now())) {
            this.scheduleInboxRetry(this.backoffUntil - this.now());
        }
        this.peekInbox();
    }
}
