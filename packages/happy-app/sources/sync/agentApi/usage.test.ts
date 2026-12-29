import { describe, expect, it } from 'vitest';
import { agentApiReportedModel } from './usage';
import type { AgentApiSessionState } from './store';

function stateWithRuns(runs: Array<Record<string, unknown>>): AgentApiSessionState {
    return { runs } as unknown as AgentApiSessionState;
}

describe('agentApiReportedModel', () => {
    it('returns the provider-reported model from the newest settled run', () => {
        expect(agentApiReportedModel(stateWithRuns([
            { id: 'one', usage: { model: 'GLM-5.3-FP8', model_key: 'GLM-5.3-FP8' } },
            { id: 'two', usage: { model: 'claude-opus-4-8', model_key: 'claude-opus-4-8' } },
        ]))).toEqual({ model: 'claude-opus-4-8', modelKey: 'claude-opus-4-8' });
    });

    it('skips a running run with no usage yet', () => {
        expect(agentApiReportedModel(stateWithRuns([
            { id: 'one', usage: { model: 'GLM-5.3-FP8' } },
            { id: 'two', status: 'running' },
        ]))).toEqual({ model: 'GLM-5.3-FP8' });
    });

    it('falls back to the provider-derived context model before the first usage lands', () => {
        const state = {
            runs: [{ id: 'running', status: 'running' }],
            bootstrap: { context: { modelId: 'GLM-5.3-FP8' } },
        } as unknown as AgentApiSessionState;
        expect(agentApiReportedModel(state)).toEqual({ model: 'GLM-5.3-FP8' });
    });

    it('handles modelKey spelling and empty states', () => {
        expect(agentApiReportedModel(stateWithRuns([
            { id: 'one', usage: { modelKey: 'GLM-5.3-FP8' } },
        ]))).toEqual({ modelKey: 'GLM-5.3-FP8' });
        expect(agentApiReportedModel(null)).toEqual({});
        expect(agentApiReportedModel(stateWithRuns([]))).toEqual({});
    });
});
