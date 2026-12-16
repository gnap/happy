import type { ApiSessionClient } from '@/api/apiSession';
import { BasePermissionHandler, type PermissionResult } from '@/utils/BasePermissionHandler';

/**
 * Bridges Happy harness tool approvals onto the standard Happy permission RPC and envelopes.
 *
 * Base's `beforeToolCall` hook decides when a call needs the person; this handler raises the
 * request in `agentState.requests` / the permission-request envelope and resolves when the App
 * answers through the `permission` RPC.
 */
export class HappyAgentPermissionHandler extends BasePermissionHandler {
    protected getLogPrefix(): string {
        return '[HappyAgent]';
    }

    constructor(session: ApiSessionClient) {
        super(session);
    }

    requestPermission(callId: string, toolName: string, input: unknown): Promise<PermissionResult> {
        this.addPendingRequestToState(callId, toolName, input);
        return new Promise<PermissionResult>((resolve, reject) => {
            this.pendingRequests.set(callId, { resolve, reject, toolName, input });
        });
    }
}
