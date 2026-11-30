/**
 * The sessions currently attached to the bus.
 *
 * Registrations live in memory only: a session re-registers when it starts and retries while the
 * bridge is away, so a bridge restart costs one retry interval and never a session restart. The
 * pid in each entry is also its liveness check — a session that died without unregistering must
 * not keep receiving turns.
 */

import { randomBytes } from 'node:crypto';
import type { BridgeRegistration, RegisteredSession } from './types';

export class SessionRegistry {
    private readonly byPeer = new Map<string, RegisteredSession>();

    /**
     * Adds or replaces a registration.
     *
     * A restart of the same session replaces its token as well: the old process is gone, and a
     * stale token must not keep working against the new one.
     */
    register(registration: BridgeRegistration): RegisteredSession {
        const session: RegisteredSession = {
            ...registration,
            token: randomBytes(24).toString('base64url'),
            registeredAt: Date.now(),
        };
        this.byPeer.set(session.peerId, session);
        return session;
    }

    /** Removes the session only when the caller proves it with that session's token. */
    unregister(peerId: string, token: string): boolean {
        const session = this.byPeer.get(peerId);
        if (!session || session.token !== token) return false;
        this.byPeer.delete(peerId);
        return true;
    }

    get(peerId: string): RegisteredSession | null {
        return this.byPeer.get(peerId) ?? null;
    }

    /** The token's owner, when its process is still running; used by the loopback peer list. */
    getLiveByToken(token: string): RegisteredSession | null {
        for (const session of this.byPeer.values()) {
            if (session.token !== token) continue;
            if (isPidAlive(session.pid)) return session;
            this.drop(session);
            return null;
        }
        return null;
    }

    /** The entry when its process is still running; a dead entry is dropped. */
    getLive(peerId: string): RegisteredSession | null {
        const session = this.byPeer.get(peerId);
        if (!session) return null;
        if (isPidAlive(session.pid)) return session;
        this.drop(session);
        return null;
    }

    list(): RegisteredSession[] {
        return [...this.byPeer.values()].sort((a, b) => a.registeredAt - b.registeredAt);
    }

    /** Attached sessions whose process is still running, in registration order. */
    listLive(): RegisteredSession[] {
        return this.list().filter((session) => {
            if (isPidAlive(session.pid)) return true;
            this.drop(session);
            return false;
        });
    }

    isAlive(pid: number): boolean {
        return isPidAlive(pid);
    }

    private drop(session: RegisteredSession): void {
        if (this.byPeer.get(session.peerId) === session) {
            this.byPeer.delete(session.peerId);
        }
    }
}

/** `kill(pid, 0)` is the portable liveness probe; EPERM still means the process exists. */
export function isPidAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return (error as NodeJS.ErrnoException)?.code === 'EPERM';
    }
}
