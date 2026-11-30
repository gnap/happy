/**
 * Codex Permission Handler
 *
 * Handles tool permission requests and responses for Codex sessions.
 * Extends BasePermissionHandler with Codex-specific configuration.
 */

import { createEnvelope } from '@slopus/happy-wire';
import { logger } from "@/ui/logger";
import { ApiSessionClient } from "@/api/apiSession";
import {
    BasePermissionHandler,
    PermissionResult,
    PendingRequest
} from '@/utils/BasePermissionHandler';

// Re-export types for backwards compatibility
export type { PermissionResult, PendingRequest };

/**
 * Codex-specific permission handler.
 */
export class CodexPermissionHandler extends BasePermissionHandler {
    constructor(session: ApiSessionClient) {
        super(session);
    }

    protected getLogPrefix(): string {
        return '[Codex]';
    }

    /**
     * Handle a tool permission request
     * @param toolCallId - The unique ID of the tool call
     * @param toolName - The name of the tool being called
     * @param input - The input parameters for the tool
     * @returns Promise resolving to permission result
     */
    async handleToolCall(
        toolCallId: string,
        toolName: string,
        input: unknown
    ): Promise<PermissionResult> {
        return new Promise<PermissionResult>((resolve, reject) => {
            // Store the pending request
            this.pendingRequests.set(toolCallId, {
                resolve,
                reject,
                toolName,
                input
            });

            // Update agent state with pending request
            this.addPendingRequestToState(toolCallId, toolName, input);

            logger.debug(`${this.getLogPrefix()} Permission request sent for tool: ${toolName} (${toolCallId})`);
        });
    }

    /**
     * Settles every pending request as approved.
     *
     * A mode change can make an already-blocked request moot: the same call would have been
     * auto-approved if it started now. Leaving it pending is what made switching to yolo look like
     * it did nothing — the turn stayed blocked on the old question until it was answered by hand
     * or the turn was aborted. Claude's handler has always settled on a mode change; Codex's did
     * not, so a yolo switch only applied to the *next* turn and never to the one already waiting.
     *
     * Returns the ids that were settled, for logging.
     */
    approvePending(reason = 'Auto-approved by permission mode change'): string[] {
        const settled: string[] = [];
        for (const [toolCallId, pending] of this.pendingRequests) {
            this.pendingRequests.delete(toolCallId);
            pending.resolve({ decision: 'approved' });
            // Close the lifecycle in the message stream as well, so replay readers drop the
            // prompt exactly like they do after a manual answer.
            this.session.sendSessionProtocolMessage(
                createEnvelope('agent', {
                    t: 'permission-result',
                    call: toolCallId,
                    status: 'approved',
                    decision: 'approved',
                    reason,
                }),
            );
            settled.push(toolCallId);
        }

        if (settled.length === 0) {
            return settled;
        }

        this.session.updateAgentState((currentState) => {
            const requests = { ...(currentState.requests ?? {}) };
            const completed = { ...(currentState.completedRequests ?? {}) };
            for (const id of settled) {
                const request = requests[id];
                if (!request) continue;
                delete requests[id];
                completed[id] = {
                    ...request,
                    completedAt: Date.now(),
                    status: 'approved',
                    decision: 'approved',
                    reason,
                };
            }
            return {
                ...currentState,
                requests,
                completedRequests: Object.fromEntries(Object.entries(completed).slice(-20)),
            };
        });

        logger.debug(`${this.getLogPrefix()} Auto-approved ${settled.length} pending permission request(s): ${reason}`);
        return settled;
    }
}