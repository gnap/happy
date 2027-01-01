import {
    agentWireBootstrapSchema,
    agentWireDraftSchema,
    agentWireEventEnvelopeSchema,
    agentWireHealthSchema,
    agentWireMessagesResponseSchema,
    agentWireModeSchema,
    agentWireQuestionSchema,
    agentWireSendResponseSchema,
    type AgentWireBootstrap,
    type AgentWireDraft,
    type AgentWireDraftValue,
    type AgentWireEventEnvelope,
    type AgentWireHealth,
    type AgentWireMessagesResponse,
    type AgentWireMode,
    type AgentWireSendResponse,
} from '@slopus/happy-wire';
import { z } from 'zod';
import { isAgentWireUnsupportedStatus } from '../lan/agentwire';
import {
    agentHarnessConfigResponseSchema,
    type AgentHarnessConfigResponse,
} from './config';

/**
 * App client for the Happy Harness-only Agent API (`/v0`).
 *
 * The path is served by the daemon beside the legacy LAN protocol, and through the relay under
 * the same `/r/<tag>` base URL. Only callers that already decided a session is `happy-agent`
 * should construct this client: non-happy sessions never touch these routes.
 */
export const AGENT_API_PROTOCOL = 'v0';
export const AGENT_API_SSE_PROTOCOL = 'agent-api-sse-v1';

export type AgentApiFetch = (input: string, init?: RequestInit) => Promise<Response>;

export type AgentApiClientOptions = {
    baseUrl: string;
    machineKey: Uint8Array;
    /** When set, bootstrap/messages read this child agent's stream under the parent session path. */
    subagentId?: string;
    fetchImpl: AgentApiFetch;
    getToken: (baseUrl: string, machineKey: Uint8Array) => Promise<{ token: string }>;
    invalidateToken: (baseUrl: string) => void;
    clientVersion?: string;
    /** Resolved daemon route (lan/relay), included in transport error diagnostics. */
    route?: string;
    timeoutMs?: number;
};

export type AgentApiErrorCode = 'http' | 'invalid' | 'network' | 'unsupported';

export class AgentApiError extends Error {
    constructor(
        message: string,
        readonly code: AgentApiErrorCode,
        readonly status: number | null = null,
        readonly detail?: unknown,
    ) {
        super(message);
        this.name = 'AgentApiError';
    }
}

export type AgentApiMessagesQuery = {
    before?: string;
    after?: string;
    limit?: number;
    omitToolData?: boolean;
};

export type AgentApiSendBody = {
    id?: string;
    text?: string;
    delivery?: 'queue' | 'steer';
    content?: unknown[];
    mode?: unknown;
    clientMetadata?: unknown;
    [key: string]: unknown;
};

export type AgentApiSlashCommandBody = {
    arguments?: string;
    mode: unknown;
    mutationId?: string;
};

const okObjectSchema = z.object({}).passthrough();
const agentApiQuestionResponseSchema = z.object({
    question: agentWireQuestionSchema.optional(),
}).passthrough();
const agentApiDraftResponseSchema = z.object({
    draft: agentWireDraftSchema.nullable(),
}).passthrough();
const agentApiModeResponseSchema = z.object({
    mode: agentWireModeSchema.nullable(),
}).passthrough();
const agentApiPendingQuestionResponseSchema = z.object({
    question: agentWireQuestionSchema.nullable(),
}).passthrough();

export function agentApiUrl(baseUrl: string, path: string): string {
    return `${baseUrl.replace(/\/+$/, '')}${path.startsWith('/') ? path : `/${path}`}`;
}

export function agentApiAgentPath(agentId: string, suffix: string): string {
    return `/v0/agents/${encodeURIComponent(agentId)}/${suffix}`;
}

export function agentApiEventsUrl(baseUrl: string): string {
    return agentApiUrl(baseUrl, '/v0/events/stream');
}

export function isAgentApiUnsupportedStatus(status: number): boolean {
    return isAgentWireUnsupportedStatus(status);
}

async function readErrorDetail(response: Response): Promise<unknown> {
    const text = await response.text().catch(() => '');
    if (!text) return undefined;
    try {
        return JSON.parse(text);
    } catch {
        return text.slice(0, 300);
    }
}

/**
 * One authenticated JSON call. A 401 is the daemon restarting since a token was minted, so it
 * is retried once with a fresh handshake; every other failure keeps its status so the caller can
 * distinguish an old daemon (fallback to legacy) from a real request failure.
 */
async function requestJson<T>(
    options: AgentApiClientOptions,
    path: string,
    init: RequestInit,
    schema: z.ZodType<T>,
): Promise<T> {
    const url = agentApiUrl(options.baseUrl, path);
    const timeoutMs = options.timeoutMs ?? 20_000;
    const context = [
        `${init.method ?? 'GET'} ${path.split('?')[0]}`,
        ...(options.route ? [`route=${options.route}`] : []),
    ].join(', ');
    for (let attempt = 0; attempt < 2; attempt += 1) {
        let credential: { token: string };
        try {
            credential = await options.getToken(options.baseUrl, options.machineKey);
        } catch (error) {
            throw new AgentApiError(
                `auth: ${error instanceof Error ? error.message : String(error)} (${context})`,
                'network',
            );
        }
        const headers = new Headers(init.headers);
        headers.set('accept', 'application/json');
        headers.set('authorization', `Bearer ${credential.token}`);
        if (options.clientVersion) {
            headers.set('x-happy-client-version', options.clientVersion);
        }
        if (init.body !== undefined && !headers.has('content-type')) {
            headers.set('content-type', 'application/json');
        }

        const controller = new AbortController();
        let timedOut = false;
        const timer = setTimeout(() => {
            timedOut = true;
            controller.abort();
        }, timeoutMs);
        (timer as unknown as { unref?: () => void }).unref?.();
        let response: Response;
        try {
            response = await options.fetchImpl(url, {
                ...init,
                headers,
                signal: controller.signal,
            });
        } catch (error) {
            const reason = timedOut
                ? `timeout after ${timeoutMs}ms`
                : error instanceof Error
                    ? `${error.name === 'AbortError' ? 'aborted' : 'network'}: ${error.message}`
                    : 'network failure';
            throw new AgentApiError(`${reason} (${context})`, 'network');
        } finally {
            clearTimeout(timer);
        }

        if (response.status === 401 && attempt === 0) {
            await response.text().catch(() => '');
            options.invalidateToken(options.baseUrl);
            continue;
        }
        if (!response.ok) {
            const detail = await readErrorDetail(response);
            const detailMessage = detail && typeof detail === 'object' && 'error' in detail
                ? String((detail as { error?: unknown }).error)
                : null;
            const message = detailMessage
                ? `${detailMessage} (HTTP ${response.status})`
                : `Agent API answered ${response.status}`;
            throw new AgentApiError(
                message,
                isAgentApiUnsupportedStatus(response.status) ? 'unsupported' : 'http',
                response.status,
                detail,
            );
        }

        let payload: unknown;
        try {
            payload = await response.json();
        } catch (error) {
            throw new AgentApiError(
                error instanceof Error ? error.message : 'Agent API returned invalid JSON',
                'invalid',
                response.status,
            );
        }
        const parsed = schema.safeParse(payload);
        if (!parsed.success) {
            throw new AgentApiError(
                `Agent API response did not match the contract: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
                'invalid',
                response.status,
                parsed.error.issues,
            );
        }
        return parsed.data;
    }
    throw new AgentApiError('Agent API refused the credential', 'http', 401);
}

/**
 * Happy Harness Agent API client. Every method is explicit and capability errors surface as
 * `AgentApiError(code: 'unsupported')`, which is the signal to stay on the legacy session path.
 */
export class HappyAgentApiClient {
    constructor(private readonly options: AgentApiClientOptions) {}

    health(): Promise<AgentWireHealth> {
        return requestJson(this.options, '/v0/health', { method: 'GET' }, agentWireHealthSchema as unknown as z.ZodType<AgentWireHealth>);
    }

    private withSubagent(path: string): string {
        if (!this.options.subagentId) return path;
        const separator = path.includes('?') ? '&' : '?';
        return `${path}${separator}subagent=${encodeURIComponent(this.options.subagentId)}`;
    }

    bootstrap(agentId: string): Promise<AgentWireBootstrap> {
        return requestJson(
            this.options,
            this.withSubagent(agentApiAgentPath(agentId, 'bootstrap')),
            { method: 'GET' },
            agentWireBootstrapSchema as unknown as z.ZodType<AgentWireBootstrap>,
        );
    }

    messages(agentId: string, query: AgentApiMessagesQuery = {}): Promise<AgentWireMessagesResponse> {
        const params = new URLSearchParams();
        if (query.before !== undefined) params.set('before', query.before);
        if (query.after !== undefined) params.set('after', query.after);
        if (query.limit !== undefined) params.set('limit', String(query.limit));
        if (query.omitToolData !== undefined) params.set('omitToolData', String(query.omitToolData));
        const queryString = params.toString();
        const suffix = queryString.length > 0 ? `messages?${queryString}` : 'messages';
        return requestJson(
            this.options,
            this.withSubagent(agentApiAgentPath(agentId, suffix)),
            { method: 'GET' },
            agentWireMessagesResponseSchema as unknown as z.ZodType<AgentWireMessagesResponse>,
        );
    }

    async send(agentId: string, body: AgentApiSendBody): Promise<AgentWireSendResponse> {
        return await requestJson(
            this.options,
            this.withSubagent(agentApiAgentPath(agentId, 'send')),
            { method: 'POST', body: JSON.stringify(body) },
            agentWireSendResponseSchema as unknown as z.ZodType<AgentWireSendResponse>,
        );
    }

    /**
     * Answers a question through the official nested route. A daemon from before that route
     * (404/405 on this path) is retried once on the flat compatibility route the previous App
     * builds used; a real resolved-away question fails both and surfaces its own error.
     */
    async answerQuestion(
        agentId: string,
        questionId: string,
        answers: Record<string, string[]>,
    ): Promise<z.infer<typeof agentApiQuestionResponseSchema>> {
        try {
            return await requestJson(
                this.options,
                this.withSubagent(agentApiAgentPath(agentId, `question/${encodeURIComponent(questionId)}/answer`)),
                {
                    method: 'POST',
                    body: JSON.stringify({ answers }),
                },
                agentApiQuestionResponseSchema,
            );
        } catch (error) {
            if (!(error instanceof AgentApiError) || (error.status !== 404 && error.status !== 405)) {
                throw error;
            }
            return await requestJson(
                this.options,
                this.withSubagent(agentApiAgentPath(agentId, 'question')),
                {
                    method: 'POST',
                    body: JSON.stringify({ questionId, answers }),
                },
                agentApiQuestionResponseSchema,
            );
        }
    }

    async getPendingQuestion(agentId: string): Promise<z.infer<typeof agentApiPendingQuestionResponseSchema>> {
        return await requestJson(
            this.options,
            this.withSubagent(agentApiAgentPath(agentId, 'question')),
            { method: 'GET' },
            agentApiPendingQuestionResponseSchema,
        );
    }

    async abort(agentId: string, options: { expectedRunId?: string } = {}): Promise<Record<string, unknown>> {
        return await requestJson(
            this.options,
            this.withSubagent(agentApiAgentPath(agentId, 'abort')),
            {
                method: 'POST',
                body: JSON.stringify(options.expectedRunId ? { expectedRunId: options.expectedRunId } : {}),
            },
            okObjectSchema,
        );
    }

    async getDraft(agentId: string): Promise<{ draft: AgentWireDraft | null }> {
        return await requestJson(
            this.options,
            this.withSubagent(agentApiAgentPath(agentId, 'draft')),
            { method: 'GET' },
            agentApiDraftResponseSchema as unknown as z.ZodType<{ draft: AgentWireDraft | null }>,
        );
    }

    async saveDraft(
        agentId: string,
        draft: AgentWireDraftValue | null,
        updatedAt?: number,
    ): Promise<{ draft: AgentWireDraft | null }> {
        return await requestJson(
            this.options,
            this.withSubagent(agentApiAgentPath(agentId, 'draft')),
            {
                method: 'PUT',
                body: JSON.stringify({
                    draft,
                    ...(updatedAt !== undefined ? { updatedAt } : {}),
                }),
            },
            agentApiDraftResponseSchema as unknown as z.ZodType<{ draft: AgentWireDraft | null }>,
        );
    }

    async getMode(agentId: string): Promise<{ mode: AgentWireMode | null }> {
        return await requestJson(
            this.options,
            this.withSubagent(agentApiAgentPath(agentId, 'mode')),
            { method: 'GET' },
            agentApiModeResponseSchema as unknown as z.ZodType<{ mode: AgentWireMode | null }>,
        );
    }

    /** Provider directory/config for this session's Happy Harness runtime. */
    async config(agentId: string): Promise<AgentHarnessConfigResponse> {
        return await requestJson(
            this.options,
            `/v0/config?agentId=${encodeURIComponent(agentId)}`,
            { method: 'GET' },
            agentHarnessConfigResponseSchema as unknown as z.ZodType<AgentHarnessConfigResponse>,
        );
    }

    async retryFailedTurn(agentId: string, messageId: string): Promise<Record<string, unknown>> {
        return await requestJson(
            this.options,
            this.withSubagent(agentApiAgentPath(agentId, `messages/${encodeURIComponent(messageId)}/retry`)),
            { method: 'POST', body: JSON.stringify({}) },
            okObjectSchema,
        );
    }

    async switchAndContinue(
        agentId: string,
        messageId: string,
        switchTo: { providerId: string; modelId: string; model?: string; mutationId?: string },
    ): Promise<Record<string, unknown>> {
        return await requestJson(
            this.options,
            this.withSubagent(agentApiAgentPath(agentId, `messages/${encodeURIComponent(messageId)}/switch`)),
            { method: 'POST', body: JSON.stringify(switchTo) },
            okObjectSchema,
        );
    }

    async compact(agentId: string): Promise<Record<string, unknown>> {
        return await requestJson(
            this.options,
            this.withSubagent(agentApiAgentPath(agentId, 'compact')),
            { method: 'POST', body: JSON.stringify({}) },
            okObjectSchema,
        );
    }

    /** `POST /v0/agents/:agentId/slash-commands/:name` — run one provided command. */
    async invokeSlashCommand(
        agentId: string,
        name: string,
        body: AgentApiSlashCommandBody,
    ): Promise<Record<string, unknown>> {
        return await requestJson(
            this.options,
            this.withSubagent(agentApiAgentPath(agentId, `slash-commands/${encodeURIComponent(name)}`)),
            { method: 'POST', body: JSON.stringify(body) },
            okObjectSchema,
        );
    }

    /** Parse one SSE `data:` payload from `/v0/events/stream`. */
    parseEvent(data: string): AgentWireEventEnvelope | null {
        let payload: unknown;
        try {
            payload = JSON.parse(data);
        } catch {
            return null;
        }
        const parsed = agentWireEventEnvelopeSchema.safeParse(payload);
        return parsed.success ? parsed.data : null;
    }
}
