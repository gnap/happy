import { describe, expect, it } from 'vitest';

import { BridgeTurnTracker } from './bridgeTurnTracker';

function recordingSink() {
    const events: string[] = [];
    return {
        events,
        sink: {
            turnStarted: (msgId: string) => events.push(`started:${msgId}`),
            turnCompleted: (msgId: string) => events.push(`completed:${msgId}`),
            turnFailed: (msgId: string, error: string) => events.push(`failed:${msgId}:${error}`),
        },
    };
}

describe('BridgeTurnTracker', () => {
    it('dedupes message ids and bounds the remembered set', () => {
        const tracker = new BridgeTurnTracker(() => null, 2);
        expect(tracker.claim('m1')).toBe(true);
        expect(tracker.claim('m1')).toBe(false);
        expect(tracker.claim('m2')).toBe(true);
        expect(tracker.claim('m3')).toBe(true);
        // The oldest claim is forgotten once the cap is exceeded; m3 stays remembered.
        expect(tracker.claim('m1')).toBe(true);
        expect(tracker.claim('m3')).toBe(false);
        expect(tracker.claim('m2')).toBe(true);
    });

    it('reports accepted turns as started and settles them as completed or failed', () => {
        const { events, sink } = recordingSink();
        const tracker = new BridgeTurnTracker(() => sink);

        tracker.accepted(undefined);
        tracker.accepted('m1');
        expect(events).toEqual(['started:m1']);

        // Nothing has settled yet; duplicate settlement calls are harmless.
        tracker.settle(undefined);
        tracker.settle(undefined);
        expect(events).toEqual(['started:m1', 'completed:m1']);

        tracker.accepted('m2');
        tracker.accepted('m3');
        tracker.settle('provider failed');
        expect(events).toEqual([
            'started:m1',
            'completed:m1',
            'started:m2',
            'started:m3',
            'failed:m2:provider failed',
            'failed:m3:provider failed',
        ]);
    });

    it('tolerates a missing bridge sink', () => {
        const tracker = new BridgeTurnTracker(() => null);
        expect(() => {
            tracker.accepted('m1');
            tracker.settle(undefined);
            tracker.settle('down');
        }).not.toThrow();
    });
});
