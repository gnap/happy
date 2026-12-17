/**
 * Tracks bridge turns injected into the Happy Agent main loop.
 *
 * A bridge turn is accepted before the agent has started it: the inbound HTTP route returns
 * immediately and the message joins the delivery queue. Once accepted, each message id is
 * reported to the bridge as started, then as completed or failed when the agent settles. The
 * tracker owns the dedupe set and the active id list so settlement and duplicate delivery are
 * testable without a real bridge process.
 */

export interface BridgeTurnSink {
    turnStarted(msgId: string): void;
    turnCompleted(msgId: string): void;
    turnFailed(msgId: string, error: string): void;
}

export class BridgeTurnTracker {
    private readonly seen = new Set<string>();
    private readonly active: string[] = [];

    constructor(
        private readonly getSink: () => BridgeTurnSink | null,
        private readonly maxSeen = 1000,
    ) {}

    /** Claim a message id for delivery; false means it was already queued or processed. */
    claim(msgId: string): boolean {
        if (this.seen.has(msgId)) return false;
        this.seen.add(msgId);
        if (this.seen.size > this.maxSeen) {
            const first = this.seen.values().next().value;
            if (first !== undefined) this.seen.delete(first);
        }
        return true;
    }

    /** Report that the agent accepted a message carrying this bridge turn id. */
    accepted(msgId: string | undefined): void {
        if (!msgId) return;
        this.active.push(msgId);
        this.getSink()?.turnStarted(msgId);
    }

    /** Finish every accepted, not-yet-settled bridge turn after the main agent settles. */
    settle(error: string | undefined): void {
        const ids = this.active.splice(0);
        const sink = this.getSink();
        for (const msgId of ids) {
            if (error) {
                sink?.turnFailed(msgId, error);
            } else {
                sink?.turnCompleted(msgId);
            }
        }
    }
}
