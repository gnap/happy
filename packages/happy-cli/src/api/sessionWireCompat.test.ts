import { describe, expect, it } from 'vitest';
import { createEnvelope } from '@slopus/happy-wire';
import { isSessionWireCompatEnabled, sessionEnvelopeForWire } from './sessionWireCompat';

describe('sessionEnvelopeForWire', () => {
    it('fills the token counts a strict reader requires', () => {
        const envelope = createEnvelope('agent', { t: 'text', text: 'hi' }, {
            turn: 'turn-1',
            usage: { input_tokens: 12 },
        });

        const out = sessionEnvelopeForWire(envelope, true);

        expect(out.usage).toMatchObject({ input_tokens: 12, output_tokens: 0 });
    });

    it('keeps a present output count', () => {
        const envelope = createEnvelope('agent', { t: 'text', text: 'hi' }, {
            turn: 'turn-1',
            usage: { input_tokens: 12, output_tokens: 3 },
        });

        expect(sessionEnvelopeForWire(envelope, true).usage?.output_tokens).toBe(3);
    });

    it('JSON-encodes an object result and marks it', () => {
        const envelope = createEnvelope('agent', {
            t: 'tool-call-end',
            call: 'call-1',
            result: { stdout: 'file.txt', exitCode: 0 },
        }, { turn: 'turn-1' });

        const out = sessionEnvelopeForWire(envelope, true);

        expect(out.ev).toMatchObject({
            t: 'tool-call-end',
            call: 'call-1',
            resultEncoding: 'json',
            result: JSON.stringify({ stdout: 'file.txt', exitCode: 0 }),
        });
        expect(JSON.parse((out.ev as { result: string }).result)).toEqual({
            stdout: 'file.txt',
            exitCode: 0,
        });
    });

    it('JSON-encodes an array and a null result', () => {
        const arrayEnvelope = createEnvelope('agent', {
            t: 'tool-call-end',
            call: 'call-1',
            result: [{ type: 'text', text: 'file.txt' }],
        }, { turn: 'turn-1' });
        expect((sessionEnvelopeForWire(arrayEnvelope, true).ev as { result: string }).result)
            .toBe(JSON.stringify([{ type: 'text', text: 'file.txt' }]));

        const nullEnvelope = createEnvelope('agent', {
            t: 'tool-call-end',
            call: 'call-1',
            result: null,
        }, { turn: 'turn-1' });
        expect((sessionEnvelopeForWire(nullEnvelope, true).ev as { result: string }).result).toBe('null');
    });

    it('leaves a string result and an absent result untouched', () => {
        const stringEnvelope = createEnvelope('agent', {
            t: 'tool-call-end',
            call: 'call-1',
            result: 'plain output',
        }, { turn: 'turn-1' });
        expect(sessionEnvelopeForWire(stringEnvelope, true).ev).toMatchObject({
            result: 'plain output',
        });
        expect((sessionEnvelopeForWire(stringEnvelope, true).ev as { resultEncoding?: string }).resultEncoding)
            .toBeUndefined();

        const absentEnvelope = createEnvelope('agent', {
            t: 'tool-call-end',
            call: 'call-1',
        }, { turn: 'turn-1' });
        expect(sessionEnvelopeForWire(absentEnvelope, true).ev).not.toHaveProperty('result');
        expect(sessionEnvelopeForWire(absentEnvelope, true).ev).not.toHaveProperty('resultEncoding');
    });

    it('does nothing when the mode is off', () => {
        const envelope = createEnvelope('agent', {
            t: 'tool-call-end',
            call: 'call-1',
            result: { stdout: 'file.txt' },
        }, { turn: 'turn-1', usage: { input_tokens: 12 } });

        expect(sessionEnvelopeForWire(envelope, false)).toBe(envelope);
    });

    it('reads the kill switch', () => {
        expect(isSessionWireCompatEnabled({} as NodeJS.ProcessEnv)).toBe(true);
        expect(isSessionWireCompatEnabled({ HAPPY_SESSION_WIRE_COMPAT: 'off' } as NodeJS.ProcessEnv)).toBe(false);
        expect(isSessionWireCompatEnabled({ HAPPY_SESSION_WIRE_COMPAT: '0' } as NodeJS.ProcessEnv)).toBe(false);
        expect(isSessionWireCompatEnabled({ HAPPY_SESSION_WIRE_COMPAT: 'native' } as NodeJS.ProcessEnv)).toBe(true);
    });
});
