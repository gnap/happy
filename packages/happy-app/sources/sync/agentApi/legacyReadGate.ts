/**
 * Whether the legacy message read should wait for a cold Happy Harness Agent API snapshot.
 *
 * A Happy Harness open starts two readers: the Agent API controller (the transcript actually on
 * screen) and the legacy history reader that feeds the fallback transcript and older features.
 * On a long session the legacy daemon page is hundreds of encrypted entries — decrypting it on
 * the JS thread while the Agent API request is still in flight competes with the bytes and render
 * that the user is waiting for. Defer that secondary read briefly while the primary snapshot is
 * still unknown.
 *
 * The fallback transcript can already draw the cached legacy window, so when that cache exists it
 * is safe to wait for the Agent API to settle (with a long safety cap beyond its own request
 * timeouts). With no cached messages the 2s transcript fallback timeout is the cap: by then the
 * legacy screen needs its live read.
 */
export const HAPPY_HARNESS_LEGACY_READ_UNREADY_TIMEOUT_MS = 2_000;
export const HAPPY_HARNESS_LEGACY_READ_CACHED_TIMEOUT_MS = 60_000;

export type HappyHarnessLegacyReadGateDecision =
    | { kind: 'read' }
    | {
        kind: 'defer';
        reason: 'legacy-cached' | 'no-legacy-cache';
        timeoutMs: number;
    };

export function happyHarnessLegacyReadGate(input: {
    flavor: string | null | undefined;
    hasAgentApiTarget: boolean;
    hasAgentApiSnapshot: boolean;
    agentApiAvailability: string | null | undefined;
    hasLegacyMessages: boolean;
    hasLegacyInteraction: boolean;
}): HappyHarnessLegacyReadGateDecision {
    if (input.flavor !== 'happy-agent') return { kind: 'read' };
    if (!input.hasAgentApiTarget) return { kind: 'read' };
    if (input.hasLegacyInteraction) return { kind: 'read' };
    if (input.hasAgentApiSnapshot) return { kind: 'read' };
    if (input.agentApiAvailability === 'unsupported' || input.agentApiAvailability === 'unavailable') {
        return { kind: 'read' };
    }
    return {
        kind: 'defer',
        reason: input.hasLegacyMessages ? 'legacy-cached' : 'no-legacy-cache',
        timeoutMs: input.hasLegacyMessages
            ? HAPPY_HARNESS_LEGACY_READ_CACHED_TIMEOUT_MS
            : HAPPY_HARNESS_LEGACY_READ_UNREADY_TIMEOUT_MS,
    };
}


/**
 * The per-session deferral timers for the gate above. Kept separate from Sync so the release,
 * timeout, and no-restart behaviour can be tested without constructing the whole sync engine.
 */
export class HappyHarnessLegacyReadDeferrals {
    private deferrals = new Map<string, { until: number; timer: ReturnType<typeof setTimeout> | null }>();

    constructor(
        private readonly onRead: (sessionId: string) => void,
        private readonly log: (message: string) => void = () => {},
        private readonly now: () => number = Date.now,
    ) {}

    shouldDefer(
        sessionId: string,
        decision: {
            reason: 'legacy-cached' | 'no-legacy-cache';
            timeoutMs: number;
        },
    ): boolean {
        const existing = this.deferrals.get(sessionId);
        if (existing) {
            // A fired timer keeps its entry with `timer: null` so later invalidations do not
            // restart the same deferral while the Agent API is still unsettled.
            if (existing.timer === null) return false;
            if (this.now() < existing.until) return true;
            clearTimeout(existing.timer);
            existing.timer = null;
            return false;
        }
        const until = this.now() + decision.timeoutMs;
        const timer = setTimeout(() => {
            const current = this.deferrals.get(sessionId);
            if (!current || current.timer !== timer) return;
            current.timer = null;
            this.log(`📡 legacy history read deferred timeout for ${sessionId} (${decision.reason}); reading now`);
            this.onRead(sessionId);
        }, decision.timeoutMs);
        (timer as unknown as { unref?: () => void }).unref?.();
        this.deferrals.set(sessionId, { until, timer });
        this.log(`📡 legacy history read deferred for ${sessionId} (${decision.reason}, ${decision.timeoutMs}ms)`);
        return true;
    }

    release(sessionId: string, reason: string): void {
        const deferral = this.deferrals.get(sessionId);
        if (!deferral) return;
        if (deferral.timer !== null) clearTimeout(deferral.timer);
        this.deferrals.delete(sessionId);
        this.log(`📡 legacy history read released for ${sessionId} (${reason})`);
        this.onRead(sessionId);
    }

    cancel(sessionId: string): void {
        const deferral = this.deferrals.get(sessionId);
        if (!deferral) return;
        if (deferral.timer !== null) clearTimeout(deferral.timer);
        this.deferrals.delete(sessionId);
    }

    clear(): void {
        for (const deferral of this.deferrals.values()) {
            if (deferral.timer !== null) clearTimeout(deferral.timer);
        }
        this.deferrals.clear();
    }
}
