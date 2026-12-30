/**
 * In-memory network event trace for the in-app Developer Tools.
 *
 * Weak-signal failures happen on real devices, not in a dev loop: the useful evidence is what
 * happened in the minute before the user opened Developer Tools — a wake from background, a
 * socket disconnect, reconnect attempts, a health probe, a LAN socket retrying on cellular.
 * Keep a small bounded log of those facts (never credentials) so the device can explain itself.
 */

export type NetworkEventKind =
    | 'app-state'
    | 'network-state'
    | 'native-path'
    | 'lan-network'
    | 'network-change'
    | 'socket-dial'
    | 'socket-connect'
    | 'socket-disconnect'
    | 'socket-connect-error'
    | 'socket-reconnect-attempt'
    | 'socket-reconnect-error'
    | 'socket-reconnect-failed'
    | 'socket-probe'
    | 'socket-resume'
    | 'socket-background'
    | 'socket-maintain'
    | 'socket-forced'
    | 'socket-manual-reconnect'
    | 'relay-hub';

export type NetworkEvent = {
    id: number;
    at: number;
    kind: NetworkEventKind;
    detail: string;
};

const MAX_EVENTS = 200;
let nextId = 1;
let events: NetworkEvent[] = [];
const listeners = new Set<() => void>();

export function recordNetworkEvent(kind: NetworkEventKind, detail: string): void {
    events.push({ id: nextId++, at: Date.now(), kind, detail });
    if (events.length > MAX_EVENTS) {
        events = events.slice(events.length - MAX_EVENTS);
    }
    for (const listener of Array.from(listeners)) {
        try {
            listener();
        } catch {
            /* diagnostics must never break networking */
        }
    }
}

/** Oldest first, as recorded. */
export function getNetworkEvents(): readonly NetworkEvent[] {
    return events;
}

export function clearNetworkEvents(): void {
    events = [];
    for (const listener of Array.from(listeners)) {
        try {
            listener();
        } catch {
            /* ignore */
        }
    }
}

export function subscribeNetworkEvents(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}
