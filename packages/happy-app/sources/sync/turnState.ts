/**
 * The conversation's prompt/turn state, derived from the persisted message log.
 *
 * This is deliberately not UI state. turn-start, turn-end and prompt-state are messages that
 * every device receives and every cache keeps; deriving the same answer from them is what makes
 * a queued prompt, a steered prompt and a new turn survive a window shrink, a cold start or a
 * channel switch without the screen guessing from `thinking` or from send times.
 *
 * Messages are newest-first, as the store and the transcript keep them.
 */

import type { Message } from './typesMessage';

export type PromptState = 'queued' | 'steered' | 'started';
export type PromptDisposition = 'steer' | 'pending' | 'turn';

export type ConversationTurnState = {
    /** The latest protocol state for each canonical prompt id. */
    promptStates: Map<string, PromptState>;
    /** Prompts named by a turn-start. */
    turnStartPrompts: Set<string>;
    /** Prompt id → the turn it opened. */
    turnByPrompt: Map<string, string>;
    /** Turn id → why it ended (from the ready boundary's meta). */
    turnEndReasons: Map<string, string>;
    /** Latest producer-reported queue depth, if any. */
    reportedQueueSize: number | null;
    /** Whether a turn-start named this prompt as its opener. */
    prompted: (prompt: Pick<Message, 'id' | 'localId'>) => boolean;
    /**
     * How a user prompt should be drawn relative to the turns around it.
     *
     * `turnOpen` is only used by the legacy `meta.steering` flag: that flag is trusted only
     * while a turn is open. The protocol's `prompt-state` and `turn-start.prompt` always win.
     */
    dispositionFor: (prompt: Message & { kind: 'user-text' }, turnOpen: boolean) => PromptDisposition;
};

function promptIds(prompt: Pick<Message, 'id' | 'localId'>): string[] {
    const ids = [prompt.id];
    if (prompt.localId && prompt.localId !== prompt.id) ids.push(prompt.localId);
    return ids;
}

export function deriveTurnState(messages: readonly Message[]): ConversationTurnState {
    const promptStates = new Map<string, PromptState>();
    const turnStartPrompts = new Set<string>();
    const turnByPrompt = new Map<string, string>();
    const turnEndReasons = new Map<string, string>();
    let reportedQueueSize: number | null = null;

    // Oldest → newest, so later events overwrite earlier ones. The input is newest-first.
    for (let i = messages.length - 1; i >= 0; i -= 1) {
        const message = messages[i];
        if (message.kind !== 'agent-event') continue;
        if (message.event.type === 'queue') {
            reportedQueueSize = message.event.size;
            if (message.event.size === 0) {
                // A new run with an empty queue invalidates queued marks from the previous run.
                // A queued state newer than this event is processed later and survives.
                for (const [prompt, state] of promptStates) {
                    if (state === 'queued') promptStates.delete(prompt);
                }
            }
        } else if (message.event.type === 'prompt-state') {
            promptStates.set(message.event.prompt, message.event.state);
        } else if (message.event.type === 'turn-start' && message.event.prompt) {
            turnStartPrompts.add(message.event.prompt);
            turnByPrompt.set(message.event.prompt, message.event.turn);
        } else if (message.event.type === 'ready') {
            if (message.meta?.turn && message.meta.turnReason) {
                turnEndReasons.set(message.meta.turn, message.meta.turnReason);
            }
            // `ready` is the producer saying it will accept work, which it only does with an empty
            // queue. A queued mark older than this boundary therefore describes a message the
            // producer has already taken (or cleared); keeping it drew a permanent Queued badge
            // when the matching `queue: 0` frame was missed. A queued state newer than the ready
            // is processed later and survives.
            for (const [prompt, state] of promptStates) {
                if (state === 'queued') promptStates.delete(prompt);
            }
        }
    }

    const prompted = (prompt: Pick<Message, 'id' | 'localId'>): boolean =>
        promptIds(prompt).some((id) => turnStartPrompts.has(id));

    const dispositionFor = (
        prompt: Message & { kind: 'user-text' },
        turnOpen: boolean,
    ): PromptDisposition => {
        const state = promptIds(prompt)
            .map((id) => promptStates.get(id))
            .find((value): value is PromptState => value !== undefined);
        // A steer can only land inside a turn that is still open. When a durable turn-end already
        // closed the previous turn, a late `steered` echo is stale: treating it as a steer hid the
        // prompt from the turn anchors, so the earlier turn's closing line was drawn after this
        // new bubble — between it and the new turn's identity row.
        if (state === 'steered') return turnOpen ? 'steer' : 'turn';
        if (state === 'queued') return prompted(prompt) ? 'turn' : 'pending';
        if (state === 'started') return 'turn';

        if (prompt.meta?.delivery === 'steer') return turnOpen ? 'steer' : 'turn';
        if (prompt.meta?.delivery === 'pending' || prompt.meta?.delivery === 'queue') {
            // A pending mark without a producer event is only the optimistic send; if the
            // machine never names it, treating it as queued forever is what made a prompt
            // disappear behind a turn that had already ended. The producer's prompt-state is
            // the only evidence strong enough to keep it out of a turn.
            return 'turn';
        }
        // Older producers only have the send-time mark. It is trusted while a turn is open;
        // after a durable end it is stale and the prompt opens a normal turn.
        if (prompt.meta?.steering === true && turnOpen) return 'steer';
        return 'turn';
    };

    return {
        promptStates,
        turnStartPrompts,
        turnByPrompt,
        turnEndReasons,
        reportedQueueSize,
        prompted,
        dispositionFor,
    };
}
