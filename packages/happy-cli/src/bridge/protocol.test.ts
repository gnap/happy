import { describe, expect, it } from 'vitest';
import { formatBridgeTurnText, parseBridgeInboundTurn, readBridgeTurnMeta } from './protocol';
import type { BridgeInboundTurn } from './types';

const TURN: BridgeInboundTurn = {
    msgId: 'm-1',
    from: { peerId: 'claude-1', agent: 'claude' },
    text: 'hello there',
};

describe('formatBridgeTurnText', () => {
    it('puts the sender, the message id and the reply instruction in the user turn', () => {
        const text = formatBridgeTurnText(TURN);

        expect(text).toContain('[Happy bridge] message m-1 from claude (peer claude-1).');
        expect(text).toContain('send_to_peer(text, reply_to="m-1")');
        expect(text).toContain('list_peers');
        expect(text).toContain('another of your user\'s local agent sessions');
        expect(text.endsWith('hello there')).toBe(true);
    });

    it('names the sender directory when the bus knows it', () => {
        const text = formatBridgeTurnText({
            ...TURN,
            from: { ...TURN.from, directory: '/work/repo' },
        });
        expect(text).toContain('from claude at /work/repo (peer claude-1).');
    });

    it('names the message it answers', () => {
        const text = formatBridgeTurnText({ ...TURN, replyTo: 'm-0' });
        expect(text).toContain('This message answers m-0.');
    });
});

describe('parseBridgeInboundTurn', () => {
    it('accepts a well-formed turn', () => {
        expect(parseBridgeInboundTurn({ ...TURN, replyTo: 'm-0' })).toEqual({ ...TURN, replyTo: 'm-0' });
    });

    it('accepts a happy-agent peer', () => {
        const happy = { ...TURN, from: { peerId: 'happy-1', agent: 'happy-agent' } };
        expect(parseBridgeInboundTurn(happy)).toEqual(happy);
    });

    it('accepts an Antigravity peer', () => {
        const agy = { ...TURN, from: { peerId: 'agy-1', agent: 'agy' } };
        expect(parseBridgeInboundTurn(agy)).toEqual(agy);
    });

    it('rejects a turn without an id, a sender or text', () => {
        expect(parseBridgeInboundTurn({ from: TURN.from, text: 'x' })).toBeNull();
        expect(parseBridgeInboundTurn({ msgId: 'm-1', text: 'x' })).toBeNull();
        expect(parseBridgeInboundTurn({ msgId: 'm-1', from: TURN.from })).toBeNull();
        expect(parseBridgeInboundTurn({ msgId: 'm-1', from: { peerId: 'c', agent: 'unknown' }, text: 'x' })).toBeNull();
    });
});

describe('readBridgeTurnMeta', () => {
    it('reads the turn back out of queue metadata', () => {
        expect(readBridgeTurnMeta({ bridgeTurn: TURN })).toEqual(TURN);
    });

    it('ignores queue items that are not bridge turns', () => {
        expect(readBridgeTurnMeta(undefined)).toBeNull();
        expect(readBridgeTurnMeta({})).toBeNull();
        expect(readBridgeTurnMeta({ a2aInboxTurn: true })).toBeNull();
    });
});
