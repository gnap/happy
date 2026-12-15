import type { AgentState, RigCommunication, RigCommunicationQuestion } from './storageTypes';

/**
 * Happy Agent publishes its pending questions on `agentState.communications`, keyed by request id.
 * This is a separate channel from the CLI permission requests (`agentState.requests`): a question
 * is answered by sending its per-question options/custom text back over the session's
 * `communication` RPC, not by approving a tool permission.
 */
export type PendingRigCommunication = {
    id: string;
    title: string;
    questions: RigCommunicationQuestion[];
    permissionRequestSource?: string;
    createdAt: number;
    communication: RigCommunication;
};

export type RigCommunicationDraftAnswer = {
    choices: string[];
    custom?: string;
};

function questionsOf(communication: RigCommunication | PendingRigCommunication): RigCommunicationQuestion[] {
    if ('questions' in communication && Array.isArray(communication.questions)) {
        return communication.questions;
    }
    const form = (communication as RigCommunication).form;
    return Array.isArray(form?.questions) ? form.questions : [];
}

export function getPendingRigCommunications(
    agentState: Pick<AgentState, 'communications'> | null | undefined,
): PendingRigCommunication[] {
    const communications = agentState?.communications ?? {};
    return Object.entries(communications)
        .map(([id, communication]) => {
            const permissionRequestSource = communication.form?.permissionRequest?.source;
            return {
                id,
                title: communication.title?.trim() ?? '',
                questions: communication.form?.questions ?? [],
                ...(permissionRequestSource ? { permissionRequestSource } : {}),
                createdAt: communication.createdAt,
                communication,
            };
        })
        .sort((left, right) => left.createdAt - right.createdAt);
}

export function hasPendingRigCommunications(
    agentState: Pick<AgentState, 'communications'> | null | undefined,
): boolean {
    return Object.keys(agentState?.communications ?? {}).length > 0;
}

export function isRigCommunicationAnswerComplete(
    communication: RigCommunication | PendingRigCommunication,
    draft: Readonly<Record<string, RigCommunicationDraftAnswer>>,
): boolean {
    const questions = questionsOf(communication);
    if (questions.length === 0) {
        return Object.values(draft).some((answer) =>
            (answer.choices?.some((choice) => choice.trim() !== '') ?? false)
            || (answer.custom?.trim().length ?? 0) > 0);
    }
    return questions.every((question) => {
        if (question.required === false) {
            return true;
        }
        const answer = draft[question.id];
        return (answer?.choices.some((choice) => choice.trim() !== '') ?? false)
            || (answer?.custom?.trim().length ?? 0) > 0;
    });
}

/**
 * Builds the `answers` object Happy Agent's `communication` RPC expects: keyed by question id,
 * each value `{ options?: string[], custom?: string }`. Labels stay labels; anything the person
 * typed travels separately in `custom`.
 */
export function buildRigCommunicationAnswers(
    communication: RigCommunication | PendingRigCommunication,
    draft: Readonly<Record<string, RigCommunicationDraftAnswer>>,
): Record<string, { options?: string[]; custom?: string }> {
    const questions = questionsOf(communication);
    const answers: Record<string, { options?: string[]; custom?: string }> = {};
    if (questions.length === 0) {
        const request = 'communication' in communication
            ? (communication as PendingRigCommunication).communication
            : (communication as RigCommunication);
        const fallbackKey = request.toolUseId;
        const answer = draft[fallbackKey] ?? Object.values(draft)[0];
        if (answer) {
            const options = cleanChoices(answer.choices, false);
            const custom = answer.custom?.trim() ?? '';
            if (options.length > 0 || custom.length > 0) {
                answers[fallbackKey] = {
                    ...(options.length > 0 ? { options } : {}),
                    ...(custom.length > 0 ? { custom } : {}),
                };
            }
        }
        return answers;
    }
    for (const question of questions) {
        const answer = draft[question.id];
        if (!answer) {
            continue;
        }
        const options = cleanChoices(answer.choices, question.multiSelect === true);
        const custom = answer.custom?.trim() ?? '';
        if (options.length === 0 && custom.length === 0) {
            continue;
        }
        answers[question.id] = {
            ...(options.length > 0 ? { options } : {}),
            ...(custom.length > 0 ? { custom } : {}),
        };
    }
    return answers;
}

function cleanChoices(choices: readonly string[] | undefined, multiSelect: boolean): string[] {
    const unique: string[] = [];
    for (const raw of choices ?? []) {
        const choice = raw.trim();
        if (choice.length === 0 || unique.includes(choice)) {
            continue;
        }
        unique.push(choice);
        if (!multiSelect) {
            break;
        }
    }
    return unique;
}
