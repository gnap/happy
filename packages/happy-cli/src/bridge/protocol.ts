/**
 * The shape of one bridge turn, on the wire and inside the target's queue.
 *
 * The inbound body is validated at the session's HTTP edge, and the same object travels into the
 * agent's message queue as queue metadata. The text the model sees names the sender and the message
 * id, and says how to answer; that header is the only place the correlation is visible to a model
 * that has to choose whether to reply.
 */

import { z } from 'zod';
import type { BridgeInboundTurn } from './types';

export const BRIDGE_TURN_PATH = '/bridge/turn';

const inboundTurnSchema = z.object({
    msgId: z.string().min(1),
    from: z.object({
        peerId: z.string().min(1),
        agent: z.enum(['claude', 'codex', 'cursor', 'gemini']),
        directory: z.string().min(1).optional(),
    }),
    replyTo: z.string().min(1).optional(),
    text: z.string().min(1),
});

/** Null for anything that is not a well-formed turn; the route answers 400. */
export function parseBridgeInboundTurn(raw: unknown): BridgeInboundTurn | null {
    const parsed = inboundTurnSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
}

/** The user-turn text a bridge message becomes in the target. */
export function formatBridgeTurnText(turn: BridgeInboundTurn): string {
    const from = turn.from.directory
        ? `${turn.from.agent} at ${turn.from.directory} (peer ${turn.from.peerId})`
        : `${turn.from.agent} (peer ${turn.from.peerId})`;
    const header = [
        `[Happy bridge] message ${turn.msgId} from ${from}.`,
        // Factual, and the only claim that belongs in peer-controlled text: a cautious model is
        // right not to trust "the user authorized this" when it arrives from the peer. The
        // authorization itself is a developer instruction from this session's own CLI.
        'This is another of your user\'s local agent sessions on this machine.',
        ...(turn.replyTo ? [`This message answers ${turn.replyTo}.`] : []),
        `Answer with send_to_peer(text, reply_to="${turn.msgId}") if a reply is needed; `
        + 'list_peers shows the other sessions on this machine.',
        '',
        '',
    ].join('\n');
    return header + turn.text;
}

/** Reads the turn back out of the queue metadata it was pushed with. */
export function readBridgeTurnMeta(meta: unknown): BridgeInboundTurn | null {
    if (!meta || typeof meta !== 'object') return null;
    return parseBridgeInboundTurn((meta as { bridgeTurn?: unknown }).bridgeTurn);
}
