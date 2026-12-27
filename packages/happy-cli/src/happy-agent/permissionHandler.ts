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

const PERMISSION_ALLOW = 'Allow';
const PERMISSION_ALLOW_SESSION = 'Allow for session';
const PERMISSION_ALLOW_EDITS = 'Allow all edits';
const PERMISSION_ALLOW_EVERYTHING = 'Allow everything';
const PERMISSION_DENY = 'Deny';

function permissionSummary(toolName: string, input: unknown): string {
    const record = asRecord(input);
    if (record) {
        for (const key of ['description', 'command', 'cmd', 'file_path', 'filePath', 'path', 'pattern', 'query', 'prompt', 'url']) {
            const value = record[key];
            if (typeof value === 'string' && value.trim().length > 0) {
                const oneLine = value.trim().replace(/\s+/g, ' ');
                return oneLine.length > 240 ? `${oneLine.slice(0, 239)}…` : oneLine;
            }
        }
        try {
            const serialized = JSON.stringify(record);
            if (serialized) return serialized.length > 240 ? `${serialized.slice(0, 239)}…` : serialized;
        } catch {
            // fall through
        }
    }
    return toolName;
}

function permissionQuestion(callId: string, toolName: string, input: unknown): AgentWireQuestion {
    const lower = toolName.toLowerCase();
    const isPlan = lower === 'exitplanmode' || lower === 'exit_plan_mode';
    const isEdit = /^(edit|multiedit|write|notebookedit|edit_file|edit_files|write_file|apply_patch|str_replace_editor|write_artifact_file|edit_artifact_file|edit_artifact_files)$/.test(lower);
    const options = [
        { label: PERMISSION_ALLOW },
        ...(isPlan
            ? [{ label: PERMISSION_ALLOW_EDITS }, { label: PERMISSION_ALLOW_EVERYTHING }]
            : isEdit
                ? [{ label: PERMISSION_ALLOW_EDITS }]
                : [{ label: PERMISSION_ALLOW_SESSION }]),
        { label: PERMISSION_DENY },
    ];
    return {
        id: callId,
        status: 'pending',
        permission: { toolName, ...(input !== undefined ? { input } : {}) },
        questions: [{
            id: 'permission',
            header: toolName,
            question: permissionSummary(toolName, input),
            multiSelect: false,
            options,
        }],
        answers: null,
    };
}

function permissionResponseForChoice(questionId: string, choice: string): PermissionResponse {
    const normalized = choice.trim().toLowerCase();
    if (normalized === PERMISSION_ALLOW.toLowerCase() || normalized === 'yes') {
        return { id: questionId, approved: true, decision: 'approved' };
    }
    if (normalized === PERMISSION_ALLOW_SESSION.toLowerCase() || normalized === 'allow_for_session') {
        return { id: questionId, approved: true, decision: 'approved_for_session' };
    }
    if (normalized === PERMISSION_ALLOW_EDITS.toLowerCase() || normalized === 'acceptededits') {
        return { id: questionId, approved: true, decision: 'approved', mode: 'acceptEdits' };
    }
    if (normalized === PERMISSION_ALLOW_EVERYTHING.toLowerCase() || normalized === 'bypasspermissions') {
        return { id: questionId, approved: true, decision: 'approved', mode: 'bypassPermissions' };
    }
    if (normalized === PERMISSION_DENY.toLowerCase() || normalized === 'no') {
        return { id: questionId, approved: false, decision: 'denied' };
    }
    throw new Error('Unknown permission choice');
}

function questionFromPermission(callId: string, toolName: string, input: unknown): AgentWireQuestion | null {
    if (toolName !== 'AskUserQuestion' && toolName !== 'request_user_input' && toolName !== 'ask_user_question') {
        return permissionQuestion(callId, toolName, input);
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
        ...(typeof record.context === 'string' && record.context.trim().length > 0 ? { context: record.context } : {}),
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

    requestPermission(
        callId: string,
        toolName: string,
        input: unknown,
        ownerAgentId?: string,
    ): Promise<PermissionResult> {
        this.addPendingRequestToState(callId, toolName, input);
        const pending = new Promise<PermissionResult>((resolve, reject) => {
            this.pendingRequests.set(callId, { resolve, reject, toolName, input });
        });
        const base = questionFromPermission(callId, toolName, input);
        if (base) {
            const question: AgentWireQuestion = ownerAgentId
                ? { ...base, agentId: ownerAgentId, createdAt: Date.now() }
                : base;
            this.questions.set(callId, question);
            this.options.onQuestion?.(question);
        }
        return pending;
    }

    /**
     * Pending questions belonging to the main agent (no argument) or one child agent.
     * The parent transcript never receives a child's open question, and a child view sees
     * only its own prompt.
     */
    getPendingQuestions(ownerAgentId?: string): AgentWireQuestion[] {
        return [...this.questions.values()].filter((question) =>
            this.pendingRequests.has(question.id)
            && (ownerAgentId === undefined
                ? question.agentId === undefined || question.agentId === null
                : question.agentId === ownerAgentId),
        );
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
        if (question.permission) {
            const prompt = question.questions[0];
            const values = (prompt
                ? answers[prompt.id] ?? answers.permission ?? answers[prompt.question] ?? answers[prompt.header ?? '']
                : undefined) ?? Object.values(answers).flat();
            const choice = values.find((entry) => typeof entry === 'string' && entry.length > 0);
            if (!choice) throw new Error('Permission choice is required');
            const response = permissionResponseForChoice(questionId, choice);
            const resolved = await this.handlePermissionResponse(response);
            if (!resolved) throw new Error('Question not found or already resolved');
            return this.updatedQuestion(question, response);
        }
        const legacyAnswers: Record<string, string> = {};
        for (const prompt of question.questions) {
            const values = answers[prompt.id] ?? answers[prompt.question] ?? answers[prompt.header ?? ''] ?? [];
            if (values.length === 0) {
                throw new Error(`Question "${prompt.id}" requires an answer`);
            }
            legacyAnswers[prompt.question] = values.join(', ');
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
        if (question.permission) {
            const choice = response.mode === 'acceptEdits'
                ? PERMISSION_ALLOW_EDITS
                : response.mode === 'bypassPermissions'
                    ? PERMISSION_ALLOW_EVERYTHING
                    : response.decision === 'approved_for_session'
                        ? PERMISSION_ALLOW_SESSION
                        : PERMISSION_ALLOW;
            return { ...question, status: 'answered', answers: { permission: [choice] } };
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

    /** Cancel every open question belonging to one child agent, leaving the main prompt alone. */
    async cancelQuestionsForAgent(ownerAgentId: string): Promise<void> {
        const ids = [...this.questions.values()]
            .filter((question) => question.agentId === ownerAgentId && this.pendingRequests.has(question.id))
            .map((question) => question.id);
        await Promise.all(ids.map(async (id) => {
            await this.handlePermissionResponse({
                id,
                approved: false,
                decision: 'abort',
                reason: 'Sub-agent aborted',
            }).catch(() => undefined);
        }));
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
