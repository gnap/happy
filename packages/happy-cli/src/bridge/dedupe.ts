/**
 * Remembers which bridge messages a session has already queued.
 *
 * Delivery is one POST, but a `msgId` is the correlation the whole protocol runs on: a second copy
 * of the same turn would reach the model twice and could produce a second answer to one message.
 * The set is bounded because a long-lived session would otherwise retain every id it ever saw.
 */

const DEFAULT_LIMIT = 256;

export type BridgeTurnDeduper = {
    /** True the first time this id is seen; false for a repeat. */
    isNew(msgId: string): boolean;
};

export function createBridgeTurnDeduper(limit: number = DEFAULT_LIMIT): BridgeTurnDeduper {
    const seen = new Set<string>();
    const order: string[] = [];

    return {
        isNew(msgId) {
            if (seen.has(msgId)) return false;
            seen.add(msgId);
            order.push(msgId);
            if (order.length > limit) {
                const oldest = order.shift();
                if (oldest !== undefined) seen.delete(oldest);
            }
            return true;
        },
    };
}
