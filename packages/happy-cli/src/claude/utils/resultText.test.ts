import { describe, expect, it } from 'vitest';
import { resultTextToForward } from './resultText';

describe('resultTextToForward', () => {
    it('forwards the result when the turn produced no assistant text', () => {
        expect(resultTextToForward({ turnHadText: false, localCommand: undefined, result: '  the answer  ' }))
            .toBe('the answer');
    });

    it('does not duplicate an answer already sent as assistant text', () => {
        expect(resultTextToForward({ turnHadText: true, localCommand: undefined, result: 'the answer' }))
            .toBeNull();
    });

    it('forwards local command output even when the turn had text', () => {
        expect(resultTextToForward({ turnHadText: true, localCommand: '/cost', result: 'total: $0.01' }))
            .toBe('total: $0.01');
    });

    it('has nothing to forward for an empty or non-string result', () => {
        expect(resultTextToForward({ turnHadText: false, localCommand: undefined, result: '   ' })).toBeNull();
        expect(resultTextToForward({ turnHadText: false, localCommand: undefined, result: null })).toBeNull();
    });
});
