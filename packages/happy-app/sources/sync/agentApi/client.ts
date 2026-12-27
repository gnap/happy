import {
    agentWireBootstrapSchema,
    agentWireEventEnvelopeSchema,
    agentWireHealthSchema,
    agentWireMessagesResponseSchema,
    agentWireQuestionSchema,
    type AgentWireBootstrap,
    type AgentWireEventEnvelope,
    type AgentWireHealth,
    type AgentWireMessagesResponse,
} from '@slopus/happy-wire';
import { z } from 'zod';
import { isAgentWireUnsupportedStatus } from '../lan/agentwire';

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

const okObjectSchema = z.object({}).passthrough();
const agentApiSendResponseSchema = z.object({
    message: z.unknown().optional(),
}).passthrough();
const agentApiQuestionResponseSchema = z.object({
    question: agentWireQuestionSchema.optional(),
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
    for (let attempt = 0; attempt < 2; attempt += 1) {
        const credential = await options.getToken(options.baseUrl, options.machineKey);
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
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        (timer as unknown as { unref?: () => void }).unref?.();
        let response: Response;
        try {
            response = await options.fetchImpl(url, {
                ...init,
                headers,
                signal: controller.signal,
            });
        } catch (error) {
            throw new AgentApiError(
                error instanceof Error ? error.message : 'Agent API request failed',
                'network',
            );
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
            const message = detail && typeof detail === 'object' && 'error' in detail
                ? String((detail as { error?: unknown }).error)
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

    async send(agentId: string, body: AgentApiSendBody): Promise<z.infer<typeof agentApiSendResponseSchema>> {
        return await requestJson(
            this.options,
            agentApiAgentPath(agentId, 'send'),
            { method: 'POST', body: JSON.stringify(body) },
            agentApiSendResponseSchema,
        );
    }

    async answerQuestion(
        agentId: string,
        questionId: string,
        answers: Record<string, string[]>,
    ): Promise<z.infer<typeof agentApiQuestionResponseSchema>> {
        return await requestJson(
            this.options,
            agentApiAgentPath(agentId, 'question'),
            {
                method: 'POST',
                body: JSON.stringify({ questionId, answers }),
            },
            agentApiQuestionResponseSchema,
        );
    }

    async abort(agentId: string): Promise<Record<string, unknown>> {
        return await requestJson(
            this.options,
            agentApiAgentPath(agentId, 'abort'),
            { method: 'POST', body: JSON.stringify({}) },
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
