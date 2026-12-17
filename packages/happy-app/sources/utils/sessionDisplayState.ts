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

export type SessionState = 'disconnected' | 'restarting' | 'applying' | 'blocked' | 'thinking' | 'background' | 'waiting' | 'permission_required';

/** Whether a `thinking` flag still describes a running turn. */
function sessionThinkingIsFresh(session: Session): boolean {
    return isThinkingFresh(session.thinking === true, session.thinkingAt);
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
    if (sessionThinkingIsFresh(session)) {
        return 'thinking';
    }
    if (hasLiveBackgroundWork(
        session.agentState?.backgroundTasks,
        session.agentState?.subagents,
    )) {
        return 'background';
    }
    return 'waiting';
}
