import type { ApiSessionClient } from '@/api/apiSession';
import { BasePermissionHandler, type PermissionResponse, type PermissionResult } from '@/utils/BasePermissionHandler';
import type { AgentWireQuestion } from '@slopus/happy-wire';

export type HappyQuestionUpdate = {
    status: string;
    answers: Record<string, string[]> | null;
};

export type HappyAgentPermissionHandlerOptions = {
    onQuestion?: (question: AgentWireQuestion) => void;
    onQuestionUpdated?: (questionId: string, changes: HappyQuestionUpdate) => void;
};

function asRecord(value: unknown): Record<string, unknown> | null {
    return value && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown>
        : null;
}

function questionFromPermission(callId: string, toolName: string, input: unknown): AgentWireQuestion | null {
    if (toolName !== 'AskUserQuestion' && toolName !== 'request_user_input' && toolName !== 'ask_user_question') {
        return null;
    }
    const record = asRecord(input);
    if (!record || !Array.isArray(record.questions)) return null;
    const questions = record.questions.flatMap((raw, index) => {
        const question = asRecord(raw);
        if (!question) return [];
        const prompt = typeof question.question === 'string' ? question.question : '';
        if (!prompt) return [];
        const options = Array.isArray(question.options)
            ? question.options.flatMap((rawOption) => {
                const option = asRecord(rawOption);
                const label = option && typeof option.label === 'string' ? option.label : null;
                if (!label) return [];
                return [{
                    label,
                    ...(option && typeof option.description === 'string' ? { description: option.description } : {}),
                }];
            })
            : [];
        return [{
            id: typeof question.id === 'string' && question.id.length > 0 ? question.id : `q${index}`,
            ...(typeof question.header === 'string' && question.header.length > 0 ? { header: question.header } : {}),
            question: prompt,
            multiSelect: question.multiSelect === true,
            options,
        }];
    });
    if (questions.length === 0) return null;
    return {
        id: callId,
        status: 'pending',
        questions,
        answers: null,
    };
}

function answerValues(value: unknown): string[] {
    if (Array.isArray(value)) {
        return value.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0);
    }
    if (typeof value === 'string' && value.length > 0) {
        return value.split(', ').map((entry) => entry.trim()).filter(Boolean);
    }
    return [];
}

function answersByPromptId(
    question: AgentWireQuestion,
    legacyAnswers: unknown,
): Record<string, string[]> {
    const answers = asRecord(legacyAnswers);
    if (!answers) return {};
    const result: Record<string, string[]> = {};
    for (const prompt of question.questions) {
        const values = answerValues(answers[prompt.question] ?? answers[prompt.id] ?? answers[prompt.header ?? '']);
        if (values.length > 0) result[prompt.id] = values;
    }
    return result;
}

/**
 * Bridges Happy harness tool approvals and questions onto the standard Happy permission RPC and
 * envelopes, while exposing AskUserQuestion prompts through the Agent API question model.
 */
export class HappyAgentPermissionHandler extends BasePermissionHandler {
    private readonly questions = new Map<string, AgentWireQuestion>();
    private readonly options: HappyAgentPermissionHandlerOptions;

    protected getLogPrefix(): string {
        return '[HappyAgent]';
    }

    constructor(session: ApiSessionClient, options: HappyAgentPermissionHandlerOptions = {}) {
        super(session);
        this.options = options;
    }

    requestPermission(callId: string, toolName: string, input: unknown): Promise<PermissionResult> {
        this.addPendingRequestToState(callId, toolName, input);
        const pending = new Promise<PermissionResult>((resolve, reject) => {
            this.pendingRequests.set(callId, { resolve, reject, toolName, input });
        });
        const question = questionFromPermission(callId, toolName, input);
        if (question) {
            this.questions.set(callId, question);
            this.options.onQuestion?.(question);
        }
        return pending;
    }

    getPendingQuestions(): AgentWireQuestion[] {
        return [...this.questions.values()].filter((question) => this.pendingRequests.has(question.id));
    }

    async answerQuestion(
        questionId: string,
        answers: Record<string, string[]>,
    ): Promise<AgentWireQuestion> {
        const pending = this.pendingRequests.get(questionId);
        const question = this.questions.get(questionId);
        if (!pending || !question) {
            throw new Error('Question not found or already resolved');
        }
        const legacyAnswers: Record<string, string> = {};
        for (const prompt of question.questions) {
            const values = answers[prompt.id] ?? answers[prompt.question] ?? answers[prompt.header ?? ''] ?? [];
            if (values.length > 0) legacyAnswers[prompt.question] = values.join(', ');
        }
        const input = asRecord(pending.input);
        const response: PermissionResponse = {
            id: questionId,
            approved: true,
            decision: 'approved',
            updatedInput: {
                ...(input && Array.isArray(input.questions) ? { questions: input.questions } : {}),
                answers: legacyAnswers,
            },
        };
        const resolved = await this.handlePermissionResponse(response);
        if (!resolved) throw new Error('Question not found or already resolved');
        return this.updatedQuestion(question, response);
    }

    private updatedQuestion(question: AgentWireQuestion, response: PermissionResponse): AgentWireQuestion {
        if (!response.approved) {
            return { ...question, status: 'cancelled', answers: null };
        }
        const updatedInput = asRecord(response.updatedInput);
        return {
            ...question,
            status: 'answered',
            answers: answersByPromptId(question, updatedInput?.answers),
        };
    }

    protected onPermissionResolved(response: PermissionResponse): void {
        const question = this.questions.get(response.id);
        if (!question) return;
        this.questions.delete(response.id);
        const updated = this.updatedQuestion(question, response);
        this.options.onQuestionUpdated?.(response.id, {
            status: updated.status ?? 'answered',
            answers: updated.answers ?? null,
        });
    }

    reset(): void {
        const questionIds = [...this.questions.keys()];
        super.reset();
        for (const id of questionIds) {
            this.questions.delete(id);
            this.options.onQuestionUpdated?.(id, { status: 'cancelled', answers: null });
        }
    }
}
