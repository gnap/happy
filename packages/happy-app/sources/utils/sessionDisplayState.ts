/**
 * Session status precedence, kept pure so it can be tested without the store hooks.
 *
 * A foreground turn always wins over background work: its title keeps the live sheen while the
 * tools or sub-agents are also running. Background-only work is its own state once no turn is open.
 */
import type { Session } from '@/sync/storageTypes';
import type { SessionRuntimeDisplay } from '@/utils/sessionRuntimeStatus';
import { sessionIsRestarting } from '@/utils/sessionRestart';
import { hasLiveBackgroundWork } from '@/utils/activityTasks';
import { isThinkingFresh } from '@/utils/sessionThinking';

export type SessionState = 'disconnected' | 'restarting' | 'applying' | 'blocked' | 'working' | 'background' | 'idle' | 'permission_required';

/** Whether a `thinking` flag still describes an open foreground turn. */
function sessionThinkingIsFresh(session: Session): boolean {
    return isThinkingFresh(session.thinking === true, session.thinkingAt);
}

/** Whether the session has a foreground turn open. Interaction logic asks this, not "thinking". */
export function sessionIsWorking(session: Session): boolean {
    return sessionThinkingIsFresh(session);
}

/**
 * Whether the session has anything pending while no turn is open: background tasks, unfinished
 * sub-agents (including background children), scheduled wakeups, or scheduled triggers.
 */
export function sessionHasBackgroundWork(session: Session, now: number = Date.now()): boolean {
    const state = session.agentState;
    return hasLiveBackgroundWork(state?.backgroundTasks, state?.subagents, now)
        || Object.keys(state?.crons ?? {}).length > 0;
}

export function resolveSessionState(args: {
    session: Session;
    isOnline: boolean;
    hasPermissions: boolean;
    runtimeDisplay: SessionRuntimeDisplay | undefined;
}): SessionState {
    const { session, isOnline, hasPermissions, runtimeDisplay } = args;
    if (sessionIsRestarting(session) && !isOnline) {
        return 'restarting';
    }
    if (runtimeDisplay !== undefined) {
        return runtimeDisplay.kind === 'blocked' ? 'blocked' : 'applying';
    }
    if (!isOnline) {
        return 'disconnected';
    }
    if (hasPermissions) {
        return 'permission_required';
    }
    if (sessionIsWorking(session)) {
        return 'working';
    }
    if (sessionHasBackgroundWork(session)) {
        return 'background';
    }
    return 'idle';
}
