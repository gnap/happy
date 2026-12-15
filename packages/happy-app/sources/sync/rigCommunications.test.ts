import { describe, expect, it } from 'vitest';
import {
    buildRigCommunicationAnswers,
    getPendingRigCommunications,
    hasPendingRigCommunications,
    isRigCommunicationAnswerComplete,
} from './rigCommunications';
import type { RigCommunication } from './storageTypes';

const communication = (overrides: Partial<RigCommunication> = {}): RigCommunication => ({
    createdAt: 100,
    kind: 'form',
    title: 'Deploy?',
    toolUseId: 'tool-1',
    form: {
        questions: [
            {
                allowCustom: true,
                header: 'Target',
                id: 'q-target',
                multiSelect: false,
                options: [{ label: 'Staging', description: 'Staging env' }, { label: 'Production', description: 'Prod' }],
                question: 'Where should this go?',
                required: true,
            },
            {
                allowCustom: true,
                header: 'Features',
                id: 'q-features',
                multiSelect: true,
                options: [{ label: 'Docs' }, { label: 'API' }],
                question: 'Which parts?',
                required: true,
            },
        ],
    },
    ...overrides,
});

describe('rig communications', () => {
    it('lists pending communications oldest first and detects their presence', () => {
        expect(hasPendingRigCommunications(null)).toBe(false);
        expect(hasPendingRigCommunications({ communications: {} })).toBe(false);
        expect(hasPendingRigCommunications({ communications: { a: communication() } })).toBe(true);
        const pending = getPendingRigCommunications({
            communications: {
                later: communication({ createdAt: 200, title: 'Later' }),
                earlier: communication({ createdAt: 50, title: 'Earlier' }),
            },
        });
        expect(pending.map((item) => item.id)).toEqual(['earlier', 'later']);
        expect(pending[0].questions).toHaveLength(2);
    });

    it('builds per-question answers with selected labels and separate custom text', () => {
        const draft = {
            'q-target': { choices: ['Staging'], custom: '  us-east-1  ' },
            'q-features': { choices: ['Docs', 'API', 'Docs'] },
        };
        expect(isRigCommunicationAnswerComplete(communication(), draft)).toBe(true);
        expect(buildRigCommunicationAnswers(communication(), draft)).toEqual({
            'q-target': { options: ['Staging'], custom: 'us-east-1' },
            'q-features': { options: ['Docs', 'API'] },
        });
    });

    it('requires every required question to have a choice or custom text', () => {
        expect(isRigCommunicationAnswerComplete(communication(), {
            'q-target': { choices: ['Staging'] },
            'q-features': { choices: [] },
        })).toBe(false);
        expect(isRigCommunicationAnswerComplete(communication(), {
            'q-target': { choices: ['Staging'] },
            'q-features': { choices: [], custom: 'Only API' },
        })).toBe(true);
        expect(isRigCommunicationAnswerComplete(communication({ form: { questions: [] } }), {})).toBe(false);
    });

    it('returns only answered questions and keeps a single-select answer to one label', () => {
        expect(buildRigCommunicationAnswers(communication(), {
            'q-target': { choices: ['Staging', 'Production'] },
        })).toEqual({
            'q-target': { options: ['Staging'] },
        });
    });
});
