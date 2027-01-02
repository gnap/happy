/**
 * Credential-free integration coverage for the Happy Agent runner orchestration.
 *
 * The runner runs for real with its SQLite store, Agent Base loop, mapper and tools; only the
 * provider, session transport and daemon/HTTP edges are replaced. This covers the orchestration
 * that the live E2E lane exercises with real credentials: profile env switching, image
 * attachment blocks, and an external-harness child agent with its subagent envelope stream.
 */
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { BaseProvider, BaseSession, resolveClaudeCodeExecutablePath } from '@slopus/happy-providers';
import type { SessionEvent, SessionRunRequest } from '@slopus/happy-providers';

const { state } = vi.hoisted(() => ({
    state: {
        happyHome: '',
        workspacePath: '',
        session: null as any,
        api: null as any,
        mainProvider: null as any,
        foreignProvider: null as any,
        foreignHarnesses: [] as any[],
        foreignEnvCalls: [] as NodeJS.ProcessEnv[],
        resolveRuntime: null as ((env: NodeJS.ProcessEnv) => any) | null,
        mainRequests: [] as SessionRunRequest[],
        childRequests: [] as SessionRunRequest[],
        failOnceRequests: 0,
        realForeignHarnesses: false,
        usageObservations: [] as any[],
        providerSessionOptions: [] as any[],
    },
}));

vi.mock('@/configuration', () => ({
    configuration: {
        get happyHomeDir() { return state.happyHome; },
        get logsDir() { return join(state.happyHome, 'logs'); },
        serverUrl: 'http://127.0.0.1:1',
        currentCliVersion: 'test',
    },
    serverHttpsAgent: {},
}));

vi.mock('@/ui/logger', () => ({
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), debugLargeJson: vi.fn() },
}));

vi.mock('@/persistence', () => ({
    readSettings: vi.fn(async () => ({ machineId: 'machine-1' })),
    writeSessionPidFile: vi.fn(),
    removeSessionPidFile: vi.fn(),
}));

vi.mock('@/api/api', () => ({
    ApiClient: {
        create: vi.fn(async () => state.api),
    },
}));

vi.mock('@/daemon/controlClient', () => ({
    getDaemonA2aMessageUri: vi.fn(async () => ''),
    notifyDaemonSessionStarted: vi.fn(async () => undefined),
}));

vi.mock('@/daemon/run', () => ({
    initialMachineMetadata: { host: 'test', platform: 'test' },
}));

vi.mock('@/daemon/unixSocketClient', () => ({
    reportLanDelivery: vi.fn(),
    startUnixSocketClient: vi.fn(() => vi.fn()),
    forwardSessionEventToDaemon: vi.fn(() => false),
    forwardAgentApiEventToDaemon: vi.fn(() => false),
    forwardProviderUsageToDaemon: vi.fn((observation: any) => {
        state.usageObservations.push(observation);
        return false;
    }),
    listDaemonProfiles: vi.fn(async () => []),
    resolveDaemonProfile: vi.fn(async () => null),
    selectDaemonSmartProfileDetailed: vi.fn(async () => null),
}));

vi.mock('@/claude/registerKillSessionHandler', () => ({
    registerKillSessionHandler: (manager: any, kill: () => Promise<void>) => {
        manager.registerHandler('killSession', async () => {
            setImmediate(() => { void kill(); });
            return { success: true, message: '' };
        });
    },
}));

vi.mock('@/claude/utils/startHappyServer', () => ({
    startHappyServer: vi.fn(async () => ({
        url: 'http://127.0.0.1:1',
        a2aUrl: 'http://127.0.0.1:1',
        stop: vi.fn(),
    })),
}));

vi.mock('@/bridge/adapter', () => ({
    BridgeSessionAdapter: class {
        token: string | null = null;
        start(): void {}
        stop(): Promise<void> { return Promise.resolve(); }
    },
}));

vi.mock('@/bridge/protocol', () => ({
    formatBridgeTurnText: vi.fn(() => ''),
}));

vi.mock('@/a2a/inboxTurnController', () => ({
    isA2ATriggerMessage: vi.fn(() => false),
    pruneA2AInboxOnSessionStart: vi.fn(),
}));

vi.mock('@/utils/createSessionMetadata', () => ({
    createSessionMetadata: vi.fn(() => ({
        state: { controlledByUser: false },
        metadata: {
            path: state.workspacePath || '/tmp/happy-agent-integration',
            host: 'test',
            version: 'test',
            os: 'test',
            machineId: 'machine-1',
            flavor: 'happy-agent',
        },
    })),
}));

vi.mock('@/utils/setupOfflineReconnection', () => ({
    setupOfflineReconnection: vi.fn(() => ({
        session: state.session,
        reconnectionHandle: { cancel: vi.fn() },
    })),
}));

vi.mock('@/sandbox/manager', () => ({
    initializeSandbox: vi.fn(),
}));

vi.mock('./harnessEnv', async (importOriginal) => {
    const actual = await importOriginal<typeof import('./harnessEnv')>();
    return {
        ...actual,
        resolveHappyHarnessRuntime: vi.fn(async (env: NodeJS.ProcessEnv = process.env) => state.resolveRuntime!(env)),
    };
});

vi.mock('./foreignHarnesses', async (importOriginal) => {
    const actual = await importOriginal<typeof import('./foreignHarnesses')>();
    return {
        createForeignHarnesses: vi.fn((root: string, env: NodeJS.ProcessEnv, ask?: any, options?: any) => {
            state.foreignEnvCalls.push({ ...env });
            return state.realForeignHarnesses
                ? actual.createForeignHarnesses(root, env, ask, options)
                : state.foreignHarnesses;
        }),
    };
});

import { runHappyAgent } from './runHappyAgent';
import { forwardAgentApiEventToDaemon, listDaemonProfiles, resolveDaemonProfile, selectDaemonSmartProfileDetailed, startUnixSocketClient } from '@/daemon/unixSocketClient';
import { notifyDaemonSessionStarted } from '@/daemon/controlClient';

const PNG_DATA = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

const canRunRealClaudeCode = process.platform !== 'win32' && (() => {
    try {
        resolveClaudeCodeExecutablePath();
        return true;
    } catch {
        return false;
    }
})();

class FakeProvider extends BaseProvider {
    static readonly name = 'fake';
    static readonly inputTypes = ['text', 'image'] as const;
    static readonly outputTypes = ['text'] as const;

    constructor(private readonly onRun: (request: SessionRunRequest, options: any) => SessionEvent[] | Promise<SessionEvent[]>) {
        super();
    }

    async session(id: string, options: any): Promise<BaseSession> {
        state.providerSessionOptions.push(options);
        return new FakeBaseSession(id, options, this.onRun);
    }
}

class FakeBaseSession extends BaseSession {
    constructor(
        id: string,
        private readonly options: any,
        private readonly onRun: (request: SessionRunRequest, options: any) => SessionEvent[] | Promise<SessionEvent[]>,
    ) {
        super(id);
    }

    async *run(_ctx: any, request: SessionRunRequest): AsyncIterable<SessionEvent> {
        const user = lastUserMessage(request);
        if (user && messageText(user).includes('stream very slowly')) {
            yield { type: 'block_start' };
            yield { type: 'text_start' };
            yield { type: 'text_delta', delta: 'Hel' };
            await new Promise((resolve) => setTimeout(resolve, 600));
            yield { type: 'text_delta', delta: 'lo' };
            await new Promise((resolve) => setTimeout(resolve, 600));
            yield { type: 'text_end' };
            yield { type: 'block_stop' };
            yield { type: 'done', state: 'normal', tokens: { input: 10, output: 5 }, endTurn: true };
            return;
        }
        if (user && messageText(user).includes('stream slowly')) {
            yield { type: 'block_start' };
            yield { type: 'text_start' };
            yield { type: 'text_delta', delta: 'Hel' };
            await new Promise((resolve) => setTimeout(resolve, 160));
            yield { type: 'text_delta', delta: 'lo' };
            await new Promise((resolve) => setTimeout(resolve, 160));
            yield { type: 'text_end' };
            yield { type: 'block_stop' };
            yield { type: 'done', state: 'normal', tokens: { input: 10, output: 5 }, endTurn: true };
            return;
        }
        const events = await this.onRun(request, this.options);
        for (const event of events) yield event;
    }

    async compact(_ctx: any, options: any) {
        return {
            status: 'completed',
            summary: 'summary',
            preservedMessages: [],
            usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 110 },
            context: options.context,
        } as any;
    }

    destroy(): void {}
}

class FakeSession extends EventEmitter {
    sessionId = 'session-integration-1';
    id = 'session-integration-1';
    state: any = { requests: {}, completedRequests: {} };
    metadata: any = {};
    subagents: any[] = [];
    subagentUserMessages: Array<{ subagent: string; taskCall?: string; localId: string; message: any }> = [];
    envelopes: any[] = [];
    sessionEvents: any[] = [];
    thinking: boolean[] = [];
    private messageHandler: ((message: any) => void) | null = null;
    private handlers = new Map<string, (params: any) => Promise<any>>();
    rpcHandlerManager = {
        registerHandler: (method: string, handler: (params: any) => Promise<any>) => {
            this.handlers.set(method, handler);
        },
        handleRequest: async ({ method, params }: { method: string; params?: string }) => {
            const name = method.includes(':') ? method.slice(method.lastIndexOf(':') + 1) : method;
            const handler = this.handlers.get(name);
            return handler ? await handler(params ? JSON.parse(params) : undefined) : undefined;
        },
    };

    onUserMessage(handler: (message: any) => void): void {
        this.messageHandler = handler;
    }

    get ready(): boolean {
        return this.messageHandler !== null && this.handlers.has('killSession');
    }

    sendUserMessage(content: any, meta?: any): void {
        if (!this.messageHandler) throw new Error('user message handler not registered');
        this.messageHandler({ role: 'user', content, ...(meta !== undefined ? { meta } : {}) });
    }

    async kill(): Promise<void> {
        const handler = this.handlers.get('killSession');
        if (!handler) return;
        await handler(undefined);
    }

    getAgentState(): any { return this.state; }
    updateAgentState(handler: (state: any) => any): void {
        this.state = handler(this.state);
    }
    getMetadata(): any { return this.metadata; }
    updateMetadata(handler: (metadata: any) => any): Promise<void> {
        this.metadata = handler(this.metadata);
        return Promise.resolve();
    }
    updateSubagent(record: any): void {
        const index = this.subagents.findIndex((item) => item.id === record.id);
        if (index >= 0) this.subagents[index] = { ...this.subagents[index], ...record };
        else this.subagents.push(record);
        this.state = { ...this.state, subagents: [...this.subagents] };
    }
    updateSubagentById(id: string, patch: any): void {
        const index = this.subagents.findIndex((item) => item.id === id);
        if (index >= 0) {
            this.subagents[index] = { ...this.subagents[index], ...patch };
            this.state = { ...this.state, subagents: [...this.subagents] };
        }
    }
    updateSubagentByTaskCall(): void {}
    sendSessionProtocolMessage(envelope: any): void { this.envelopes.push(envelope); }
    sendSessionEvent(event: any): void { this.sessionEvents.push(event); }
    sendSessionDeath(): void {}
    setThinking(value: boolean): void { this.thinking.push(value); }
    flush(): Promise<void> { return Promise.resolve(); }
    close(): Promise<void> { return Promise.resolve(); }
    deliverLanUserMessage(): boolean { return false; }
    deliverApiUserMessage(message: any, localId: string): boolean {
        this.messageHandler?.({ ...message, role: 'user', localKey: localId });
        return true;
    }
    deliverHarnessSubagentUserMessage(subagent: string, taskCall: string | undefined, message: any, localId: string): void {
        this.subagentUserMessages.push({ subagent, taskCall, localId, message });
    }
    getPresence(): any { return { thinking: false }; }
    getA2AInbox(): any { return { messages: [], unreadCount: 0 }; }
    shouldEnqueueA2AInboxTurn(): boolean { return false; }
    markA2AInboxMessageRead(): void {}
    markA2AMessageRead(): void {}
    markA2AMessagesRead(): void {}
}

function lastUserMessage(request: SessionRunRequest) {
    const messages = request.context.messages;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
        if (messages[index]?.role === 'user') return messages[index] as any;
    }
    return undefined;
}

function messageText(message: any): string {
    if (!message || !Array.isArray(message.content)) return '';
    return message.content
        .filter((block: any) => block.type === 'text' && typeof block.text === 'string')
        .map((block: any) => block.text)
        .join('\n');
}

function modelEvent(model: string): SessionEvent {
    return { type: 'session_model', model } as unknown as SessionEvent;
}

function textEvents(text: string, model?: string): SessionEvent[] {
    return [
        ...(model === undefined ? [] : [modelEvent(model)]),
        { type: 'block_start' },
        { type: 'text_start' },
        { type: 'text_delta', delta: text },
        { type: 'text_end' },
        { type: 'block_stop' },
        { type: 'done', state: 'normal', tokens: { input: 10, output: 5 }, endTurn: true },
    ];
}

function toolCallEvents(callId: string, name: string, args: Record<string, unknown>): SessionEvent[] {
    const argumentsJson = JSON.stringify(args);
    return [
        { type: 'block_start' },
        { type: 'toolcall_start', callId, name },
        { type: 'toolcall_delta', callId, delta: argumentsJson },
        { type: 'toolcall_end', callId, arguments: argumentsJson },
        { type: 'block_stop' },
        { type: 'done', state: 'tool_call', tokens: { input: 10, output: 5 } },
    ];
}

async function waitForText(session: FakeSession, text: string, timeoutMs = 10_000): Promise<void> {
    const started = Date.now();
    let last = '';
    while (Date.now() - started < timeoutMs) {
        const texts = session.envelopes
            .filter((envelope) => envelope.role === 'agent' && envelope.ev?.t === 'text')
            .map((envelope) => String(envelope.ev.text ?? ''));
        last = texts.join('\n');
        if (last.includes(text)) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`timed out waiting for agent text "${text}" in ${JSON.stringify(last)}`);
}

async function waitForSubagentStatus(
    session: FakeSession,
    description: string,
    status: string = 'completed',
    timeoutMs = 10_000,
): Promise<any> {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
        const record = session.subagents.find((item) => item.description === description);
        if (record?.status === status) return record;
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`timed out waiting for sub-agent "${description}" to be ${status}`);
}

async function approvePendingPermissions(session: FakeSession): Promise<void> {
    for (const id of Object.keys(session.state.requests ?? {})) {
        if (!session.state.requests[id]) continue;
        await session.rpcHandlerManager.handleRequest({
            method: 'permission',
            params: JSON.stringify({ id, approved: true, decision: 'approved' }),
        }).catch(() => undefined);
    }
}

async function waitForCompactionStatus(
    session: FakeSession,
    status: 'running' | 'completed' | 'failed',
    timeoutMs = 10_000,
): Promise<any[]> {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
        const rows = session.envelopes.filter((envelope) =>
            envelope.role === 'agent'
            && envelope.ev?.t === 'compaction'
            && envelope.ev.status === status);
        if (rows.length > 0) return rows;
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`timed out waiting for compaction ${status} in ${JSON.stringify(session.envelopes.map((envelope) => envelope.ev))}`);
}

function mainResponder(request: SessionRunRequest): SessionEvent[] {
    const user = lastUserMessage(request);
    const text = user ? messageText(user) : '';
    if (text.includes('fail once') && state.failOnceRequests === 0) {
        state.failOnceRequests += 1;
        return [
            { type: 'block_start' },
            { type: 'done', state: 'error', kind: 'unknown', message: 'provider refused the request' },
        ];
    }
    const messages = request.context.messages;
    const lastUserIndex = messages.lastIndexOf(user as any);
    const afterUser = lastUserIndex >= 0 ? messages.slice(lastUserIndex + 1) : [];
    const toolMessage = afterUser.find((message) => message.role === 'tool') as any;
    if (toolMessage) {
        return textEvents(`PARENT:${messageText(toolMessage)}:${request.model}`, request.model);
    }
    if (text.includes('reported model differs')) {
        return textEvents('PARENT:reported-diff', 'GLM-5.3-FP8');
    }
    if (text.includes('spawn slow child')) {
        return toolCallEvents('call-slow-child-1', 'create_agent', {
            prompt: 'stream very slowly',
            harness: 'happy',
            description: 'Slow Child',
        });
    }
    if (text.includes('spawn profile claude child')) {
        return toolCallEvents('call-profile-claude-child-1', 'create_agent', {
            prompt: 'profile claude child thing',
            harness: 'claude-code',
            profile: 'vault-profile',
            description: 'Profile Claude Child',
        });
    }
    if (text.includes('spawn antigravity child')) {
        return toolCallEvents('call-profile-antigravity-child-1', 'create_agent', {
            prompt: 'antigravity child thing',
            harness: 'antigravity',
            profile: 'antigravity-profile',
            description: 'Profile Antigravity Child',
        });
    }
    if (text.includes('spawn real claude steer child')) {
        return toolCallEvents('call-real-claude-steer-child-1', 'create_agent', {
            prompt: 'real steer child thing',
            harness: 'claude-code',
            model: 'sonnet',
            effort: 'high',
            description: 'Real Steer Child',
        });
    }
    if (text.includes('spawn real claude child')) {
        return toolCallEvents('call-real-claude-child-1', 'create_agent', {
            prompt: 'real child thing',
            harness: 'claude-code',
            model: 'sonnet',
            effort: 'high',
            description: 'Real Claude Child',
        });
    }
    if (text.includes('spawn grok child')) {
        return toolCallEvents('call-grok-child-1', 'create_agent', {
            prompt: 'grok child thing',
            harness: 'grok',
            model: 'grok-4.5',
            description: 'Grok Child',
        });
    }
    if (text.includes('spawn astra codex child')) {
        return toolCallEvents('call-astra-codex-child-1', 'create_agent', {
            prompt: 'astra child thing',
            harness: 'codex-cli',
            model: 'astra',
            description: 'Astra Codex Child',
        });
    }
    if (text.includes('spawn invalid claude child')) {
        return toolCallEvents('call-invalid-claude-child-1', 'create_agent', {
            prompt: 'invalid child thing',
            harness: 'claude-code',
            model: 'opus-5.6',
            description: 'Invalid Model Child',
        });
    }
    if (text.includes('spawn smart child')) {
        return toolCallEvents('call-smart-child-1', 'create_agent', {
            prompt: 'smart child thing',
            harness: 'happy',
            description: 'Smart Child',
        });
    }
    if (text.includes('spawn profile child')) {
        return toolCallEvents('call-profile-child-1', 'create_agent', {
            prompt: 'profile child thing',
            harness: 'happy',
            profile: 'vault-profile',
            description: 'Profile Child',
        });
    }
    if (text.includes('spawn downgrade child')) {
        return toolCallEvents('call-downgrade-child-1', 'create_agent', {
            prompt: 'do downgrade child thing',
            harness: 'claude-code',
            model: 'sonnet',
            description: 'Downgrade Child',
        });
    }
    if (text.includes('spawn child')) {
        return toolCallEvents('call-child-1', 'create_agent', {
            prompt: 'do child thing',
            harness: 'claude-code',
            model: 'sonnet',
            description: 'Child Run',
        });
    }
    if (text.includes('run background quick')) {
        return toolCallEvents('call-bg-quick-1', 'Bash', {
            command: 'printf bg-done; sleep 3.5; exit 0',
            run_in_background: true,
        });
    }
    if (text.includes('run slow bash')) {
        return toolCallEvents('call-slow-bash-1', 'Bash', {
            command: 'sleep 30',
            timeout: 60_000,
        });
    }
    if (text.includes('run background claude')) {
        return toolCallEvents('call-bg-claude-1', 'Bash', {
            command: 'printf claude-bg; sleep 30',
            run_in_background: true,
        });
    }
    if (text.includes('run background exec')) {
        return toolCallEvents('call-bg-exec-1', 'exec_command', {
            cmd: 'printf bg-ready; sleep 30',
            yield_time_ms: 200,
        });
    }
    if (text.includes('measure big')) {
        return [
            { type: 'block_start' },
            { type: 'text_start' },
            { type: 'text_delta', delta: `measured:${request.model}` },
            { type: 'text_end' },
            { type: 'block_stop' },
            { type: 'done', state: 'normal', tokens: { input: 400_000, output: 100 }, endTurn: true },
        ];
    }
    const measureMatch = /measure (\d+)k/.exec(text);
    if (measureMatch) {
        return [
            { type: 'block_start' },
            { type: 'text_start' },
            { type: 'text_delta', delta: `measured:${measureMatch[0]}:${request.model}` },
            { type: 'text_end' },
            { type: 'block_stop' },
            { type: 'done', state: 'normal', tokens: { input: Number(measureMatch[1]) * 1000, output: 100 }, endTurn: true },
        ];
    }
    const image = user?.content?.find((block: any) => block.type === 'image');
    if (image) {
        return textEvents(`IMAGE:${image.mimeType}:${image.data.length}:${request.model}`, request.model);
    }
    return textEvents(`${text}:${request.model}`, request.model);
}

function foreignResponder(request: SessionRunRequest): SessionEvent[] {
    const user = lastUserMessage(request);
    const prompt = user ? messageText(user) : '';
    const actualModel = prompt.includes('downgrade child thing')
        ? 'claude-opus-4-8'
        : request.model === 'claude-code/sonnet' || request.model === 'sonnet'
            ? 'claude-sonnet-4-5'
            : request.model;
    return textEvents(`CHILD:${prompt}:${request.model}`, actualModel);
}

type MockAnthropicRequest = {
    path: string;
    body: any;
    headers: http.IncomingHttpHeaders;
};

function claudeSseHeaders(): Record<string, string> {
    const now = Math.floor(Date.now() / 1000);
    return {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        'anthropic-ratelimit-unified-status': 'allowed',
        'anthropic-ratelimit-unified-reset': String(now + 3600),
        'anthropic-ratelimit-unified-5h-status': 'allowed',
        'anthropic-ratelimit-unified-5h-utilization': '0.25',
        'anthropic-ratelimit-unified-5h-reset': String(now + 3600),
        'anthropic-ratelimit-unified-7d-status': 'allowed',
        'anthropic-ratelimit-unified-7d-utilization': '0.4',
        'anthropic-ratelimit-unified-7d-reset': String(now + 86400),
    };
}

function writeClaudeSse(
    res: http.ServerResponse,
    model: string,
    blocks: Array<
        | { type: 'text'; text: string }
        | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
    >,
): void {
    res.writeHead(200, claudeSseHeaders());
    const send = (event: string, data: Record<string, unknown>) => {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    send('message_start', {
        type: 'message_start',
        message: {
            id: `msg_${Date.now()}`,
            type: 'message',
            role: 'assistant',
            model,
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 12, output_tokens: 1 },
        },
    });
    blocks.forEach((block, index) => {
        if (block.type === 'text') {
            send('content_block_start', {
                type: 'content_block_start',
                index,
                content_block: { type: 'text', text: '' },
            });
            send('content_block_delta', {
                type: 'content_block_delta',
                index,
                delta: { type: 'text_delta', text: block.text },
            });
        } else {
            send('content_block_start', {
                type: 'content_block_start',
                index,
                content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} },
            });
            send('content_block_delta', {
                type: 'content_block_delta',
                index,
                delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) },
            });
        }
        send('content_block_stop', { type: 'content_block_stop', index });
    });
    send('message_delta', {
        type: 'message_delta',
        delta: {
            stop_reason: blocks.some((block) => block.type === 'tool_use') ? 'tool_use' : 'end_turn',
            stop_sequence: null,
        },
        usage: { output_tokens: 6 },
    });
    send('message_stop', { type: 'message_stop' });
    res.end();
}

function startClaudeSseText(res: http.ServerResponse, model: string, text: string): void {
    res.writeHead(200, claudeSseHeaders());
    const send = (event: string, data: Record<string, unknown>) => {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    send('message_start', {
        type: 'message_start',
        message: {
            id: `msg_${Date.now()}`,
            type: 'message',
            role: 'assistant',
            model,
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 12, output_tokens: 1 },
        },
    });
    send('content_block_start', {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
    });
    send('content_block_delta', {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text },
    });
}

function finishClaudeSseText(res: http.ServerResponse, text: string): void {
    const send = (event: string, data: Record<string, unknown>) => {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    if (text.length > 0) {
        send('content_block_delta', {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text },
        });
    }
    send('content_block_stop', { type: 'content_block_stop', index: 0 });
    send('message_delta', {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 6 },
    });
    send('message_stop', { type: 'message_stop' });
    res.end();
}

async function startMockAnthropicServer(
    respond: (request: MockAnthropicRequest, res: http.ServerResponse) => void,
): Promise<{
    port: number;
    requests: MockAnthropicRequest[];
    close: () => Promise<void>;
}> {
    const requests: MockAnthropicRequest[] = [];
    const server = http.createServer(async (req, res) => {
        let raw = '';
        for await (const chunk of req) raw += chunk;
        let body: any = {};
        try {
            body = JSON.parse(raw);
        } catch {
            // Leave a non-JSON body empty; only /v1/messages is exercised.
        }
        const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
        const request = { path, body, headers: req.headers };
        requests.push(request);
        if (path !== '/v1/messages') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end('{}');
            return;
        }
        respond(request, res);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    return {
        port,
        requests,
        close: async () => {
            server.closeAllConnections();
            await new Promise<void>((resolve) => server.close(() => resolve()));
        },
    };
}

function hasToolResult(body: any): boolean {
    return Array.isArray(body?.messages)
        && body.messages.some((message: any) =>
            Array.isArray(message?.content)
            && message.content.some((block: any) => block?.type === 'tool_result'));
}

function mockClaudeEnv(baseDir: string, port: number): void {
    for (const key of Object.keys(process.env)) {
        if (key.startsWith('ANTHROPIC_') || key.startsWith('CLAUDE_') || key === 'CLAUDECODE') {
            delete process.env[key];
        }
    }
    process.env.HOME = baseDir;
    process.env.CLAUDE_CONFIG_DIR = join(baseDir, '.claude');
    process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${port}`;
    process.env.ANTHROPIC_AUTH_TOKEN = 'test-token';
    process.env.ANTHROPIC_MODEL = 'claude-haiku-4-5-20251001';
    process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
    process.env.DISABLE_AUTOUPDATER = '1';
    process.env.HAPPY_INITIAL_PROFILE_ID = 'claude-real-profile';
}

describe('runHappyAgent integration', () => {
    let originalEnv: NodeJS.ProcessEnv;
    let runPromise: Promise<void>;
    let session: FakeSession;
    let tempDir: string;

    beforeEach(() => {
        originalEnv = { ...process.env };
        tempDir = mkdtempSync(join(tmpdir(), 'happy-agent-integration-'));
        state.happyHome = tempDir;
        state.workspacePath = join(tempDir, 'workspace');
        mkdirSync(state.workspacePath, { recursive: true });
        state.mainRequests = [];
        state.childRequests = [];
        state.failOnceRequests = 0;
        state.foreignEnvCalls = [];
        state.realForeignHarnesses = false;
        state.usageObservations = [];
        state.providerSessionOptions = [];
        vi.mocked(resolveDaemonProfile).mockReset();
        vi.mocked(resolveDaemonProfile).mockResolvedValue(null);
        vi.mocked(selectDaemonSmartProfileDetailed).mockReset();
        vi.mocked(selectDaemonSmartProfileDetailed).mockResolvedValue(null);
        state.foreignHarnesses = [];
        session = new FakeSession();
        state.session = session;
        state.api = {
            getOrCreateSession: vi.fn(async () => ({
                id: session.sessionId,
                sessionUid: 'uid-integration-1',
                metadata: {},
                metadataVersion: 0,
                agentState: {},
                agentStateVersion: 0,
                encryptionKey: new Uint8Array(32),
                encryptionVariant: 'legacy',
                localFirst: false,
            })),
            getOrCreateMachine: vi.fn(async () => ({})),
            resolveSessionEncryption: vi.fn(() => ({
                encryptionKey: new Uint8Array(32),
                encryptionVariant: 'legacy',
            })),
        };
        const mainProvider = new FakeProvider((request) => {
            state.mainRequests.push(request);
            return mainResponder(request);
        });
        const foreignProvider = new FakeProvider((request) => {
            state.childRequests.push(request);
            return foreignResponder(request);
        });
        state.mainProvider = mainProvider;
        state.foreignProvider = foreignProvider;
        state.foreignHarnesses = [{
            id: 'claude-code',
            type: 'claude-code',
            label: 'Claude Code',
            description: 'test foreign harness',
            models: [{
                providerId: 'claude-code',
                id: 'claude-code/sonnet',
                name: 'Claude Code · Sonnet',
                effortLevels: ['medium'],
                defaultEffort: 'medium',
            }],
            defaultModel: 'claude-code/sonnet',
            createProvider: () => foreignProvider,
        }];
        state.resolveRuntime = (env: NodeJS.ProcessEnv) => {
            const model = env.ANTHROPIC_MODEL?.trim() || 'model-a';
            return {
                kind: 'claude',
                provider: mainProvider,
                model,
                modelName: model,
                models: [{
                    providerId: 'happy',
                    id: model,
                    name: model,
                    effortLevels: ['medium'],
                    defaultEffort: 'medium',
                }],
                modelOptions: [
                    { code: 'default', name: 'Default', description: 'Use CLI settings' },
                    { code: 'adaptiveUsage', name: 'Adaptive Usage', description: 'Balanced model routing' },
                    { code: 'sonnet', name: 'Sonnet', description: 'Fast and capable' },
                    { code: 'opus', name: 'Opus', description: 'Most capable' },
                    { code: 'fable', name: 'Fable', description: 'Next-gen superfast model' },
                ],
                defaultModelCode: 'default',
                env,
                defaultEffort: 'medium',
            };
        };
        delete process.env.ANTHROPIC_DEFAULT_MODEL;
        delete process.env.ANTHROPIC_DEFAULT_OPUS_MODEL;
        delete process.env.ANTHROPIC_DEFAULT_SONNET_MODEL;
        delete process.env.ANTHROPIC_DEFAULT_FABLE_MODEL;
        delete process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
        delete process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS;
        process.env.ANTHROPIC_MODEL = 'model-a';
        process.env.ANTHROPIC_AUTH_TOKEN = 'token-a';
        process.env.ANTHROPIC_BASE_URL = 'https://example.test';
    });

    afterEach(async () => {
        await session.kill();
        await runPromise.catch(() => undefined);
        process.env = originalEnv;
        rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    });

    function startAgent(startedBy: 'daemon' | 'terminal' = 'terminal', resumeSessionTag?: string): void {
        if (startedBy === 'daemon') process.env.HAPPY_LOCAL_FIRST = '1';
        else delete process.env.HAPPY_LOCAL_FIRST;
        runPromise = runHappyAgent({
            credentials: { token: 't', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
            startedBy,
            noSandbox: true,
            verbose: true,
            ...(resumeSessionTag ? { resumeSessionTag } : {}),
        });
    }

    async function waitForReady(): Promise<void> {
        const started = Date.now();
        while (!session.ready) {
            if (Date.now() - started > 10_000) throw new Error('runner did not register session handlers');
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
    }

    it('runs the Grok surface with the captured prompt, native tools and server search', async () => {
        const { grokModelOptions } = await vi.importActual<typeof import('./modelTiers')>('./modelTiers');
        state.resolveRuntime = (env: NodeJS.ProcessEnv) => ({
            kind: 'grok',
            provider: state.mainProvider,
            model: 'grok-4.6',
            modelName: 'Grok 4.6',
            models: [
                { providerId: 'happy', id: 'grok-4.6', name: 'Grok 4.6', effortLevels: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'medium' },
                { providerId: 'happy', id: 'grok-4.5', name: 'Grok 4.5', effortLevels: ['low', 'medium', 'high'], defaultEffort: 'high' },
            ],
            modelOptions: grokModelOptions('grok-4.6'),
            defaultModelCode: 'grok-4.6',
            defaultEffort: 'medium',
            env,
        });
        startAgent();
        await waitForReady();
        session.sendUserMessage({ type: 'text', text: 'hello grok' }, { permissionMode: 'auto' });
        await waitForText(session, 'hello grok:grok-4.6');

        const options = state.providerSessionOptions.at(-1);
        expect(options.instructions).toContain('You are Grok 4.5 released by xAI.');
        const names = options.tools.map((tool: any) => tool.name);
        expect(names).toEqual(expect.arrayContaining([
            'run_terminal_command',
            'read_file',
            'search_replace',
            'list_dir',
            'grep',
            'write',
            'get_command_or_subagent_output',
            'kill_command_or_subagent',
            'web_search',
            'x_search',
            'spawn_subagent',
            'todo_write',
            'ask_user_question',
        ]));
        expect(names.filter((name: string) => name === 'web_search')).toHaveLength(1);
        expect(names).not.toContain('TodoWrite');
        expect(names).not.toContain('AskUserQuestion');
        expect(options.tools.find((tool: any) => tool.name === 'web_search')).toMatchObject({
            server: { type: 'web_search' },
        });
    });

    it('rebuilds the provider and metadata when a message switches profile env, and delivers image blocks', async () => {
        startAgent();
        await waitForReady();
        session.sendUserMessage({ type: 'text', text: 'first' }, { permissionMode: 'bypassPermissions' });
        await waitForText(session, 'first:model-a');
        expect(state.mainRequests[0]?.model).toBe('model-a');

        session.sendUserMessage({ type: 'text', text: 'second' }, {
            permissionMode: 'bypassPermissions',
            environmentVariables: {
                ANTHROPIC_AUTH_TOKEN: 'token-b',
                ANTHROPIC_BASE_URL: 'https://example.test',
                ANTHROPIC_MODEL: 'model-b',
            },
        });
        await waitForText(session, 'second:model-b');
        expect(state.mainRequests.at(-1)?.model).toBe('model-b');
        expect(session.metadata.currentModelCode).toBe('default');

        session.sendUserMessage({
            type: 'content',
            blocks: [
                { type: 'text', text: 'look at this' },
                { type: 'file', name: 'pixel.png', size: 68, mimeType: 'image/png', data: PNG_DATA },
            ],
        }, { permissionMode: 'bypassPermissions' });
        await waitForText(session, `IMAGE:image/png:${PNG_DATA.length}:model-b`);
        const imageRun = state.mainRequests.at(-1)!;
        const imageUser = lastUserMessage(imageRun);
        expect(imageUser.content).toEqual(expect.arrayContaining([
            expect.objectContaining({ type: 'image', mimeType: 'image/png', data: PNG_DATA }),
            expect.objectContaining({ type: 'text', text: 'look at this' }),
        ]));
    });

    it('streams assistant text chunks with one stream id before the turn ends', async () => {
        startAgent();
        await waitForReady();
        session.sendUserMessage({ type: 'text', text: 'stream slowly' }, { permissionMode: 'bypassPermissions' });
        await waitForText(session, 'lo');
        const endedAt = Date.now();
        while (!session.envelopes.some((envelope) => envelope.role === 'agent' && envelope.ev?.t === 'turn-end')) {
            if (Date.now() - endedAt > 5_000) throw new Error('turn did not end');
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
        const textEnvelopes = session.envelopes
            .filter((envelope) => envelope.role === 'agent' && envelope.ev?.t === 'text')
            .map((envelope) => envelope.ev as { text: string; stream?: string; reset?: boolean });
        expect(textEnvelopes.length).toBeGreaterThanOrEqual(2);
        const stream = textEnvelopes[0]?.stream;
        expect(stream).toEqual(expect.any(String));
        expect(textEnvelopes.every((event) => event.stream === stream)).toBe(true);
        expect(textEnvelopes.map((event) => event.text).join('')).toBe('Hello');
        expect(textEnvelopes.some((event) => event.reset === true)).toBe(false);
    });

    it('accepts a mid-turn steering prompt into the running Agent API run instead of leaving it pending', async () => {
        vi.mocked(forwardAgentApiEventToDaemon).mockClear();
        startAgent();
        await waitForReady();
        session.sendUserMessage({ type: 'text', text: 'stream very slowly' }, { permissionMode: 'bypassPermissions' });
        await waitForText(session, 'Hel');
        session.sendUserMessage(
            { type: 'text', text: 'steer now' },
            { permissionMode: 'bypassPermissions', steering: true },
        );
        await waitForText(session, 'steer now:model-a');

        const events = vi.mocked(forwardAgentApiEventToDaemon).mock.calls
            .map(([event]) => event as any);
        const pending = events.find((event) =>
            event?.type === 'message.created'
            && event.payload?.message?.role === 'user'
            && event.payload.message.content?.[0]?.text === 'steer now');
        expect(pending).toBeDefined();
        const accepted = events.find((event) =>
            event?.type === 'message.updated'
            && event.payload?.message?.id === pending.payload.message.id
            && event.payload?.message?.status === 'accepted');
        const started = events.find((event) => event?.type === 'run.started');
        expect(accepted?.payload).toMatchObject({
            runId: started.payload.run.id,
            message: { delivery: 'steer', status: 'accepted', runId: started.payload.run.id },
        });
        expect(events.filter((event) => event?.type === 'run.started')).toHaveLength(1);
        const assistantCreates = events.filter((event) =>
            event?.type === 'message.created' && event.payload?.message?.role === 'agent');
        expect(assistantCreates.length).toBeGreaterThanOrEqual(2);
    });

    it('lets mid-turn steering interrupt a slow Bash tool without waiting for it to finish', async () => {
        startAgent();
        await waitForReady();
        const startedAt = Date.now();
        session.sendUserMessage(
            { type: 'text', text: 'run slow bash' },
            { permissionMode: 'bypassPermissions' },
        );
        const toolStarted = Date.now();
        while (!session.envelopes.some((envelope) =>
            envelope.role === 'agent'
            && envelope.ev?.t === 'tool-call-start'
            && envelope.ev?.name === 'Bash')) {
            if (Date.now() - toolStarted > 5_000) throw new Error('slow Bash tool did not start');
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
        session.sendUserMessage(
            { type: 'text', text: 'steer during slow bash' },
            { permissionMode: 'bypassPermissions', steering: true },
        );
        await waitForText(session, 'steer during slow bash:model-a', 5_000);
        expect(Date.now() - startedAt).toBeLessThan(5_000);
    });

    it('returns create_agent immediately and completes the child asynchronously', async () => {
        startAgent();
        await waitForReady();
        const startedAt = Date.now();
        session.sendUserMessage(
            { type: 'text', text: 'spawn slow child' },
            { permissionMode: 'bypassPermissions' },
        );
        await waitForText(session, 'PARENT:Sub-agent', 5_000);
        expect(Date.now() - startedAt).toBeLessThan(1_000);
        expect(session.subagents.find((item) => item.description === 'Slow Child')?.status).toBe('running');

        const completed = await waitForSubagentStatus(session, 'Slow Child', 'completed', 5_000);
        expect(completed.status).toBe('completed');
        await waitForText(session, 'Hello', 5_000);
    });

    it('emits configuration changes before the reply when a message changes mode', async () => {
        process.env.ANTHROPIC_DEFAULT_SONNET_MODEL = 'model-sonnet';
        startAgent();
        await waitForReady();
        session.sendUserMessage({ type: 'text', text: 'switch modes' }, {
            model: 'sonnet',
            effort: 'high',
            permissionMode: 'bypassPermissions',
            profileId: 'vault-profile',
        });
        await waitForText(session, 'switch modes:model-sonnet');
        const configuration = session.envelopes.find((envelope) => envelope.role === 'agent' && envelope.ev?.t === 'configuration');
        expect(configuration?.ev.changes).toEqual([
            { field: 'profile', before: '', after: 'vault-profile' },
            { field: 'model', before: 'model-a', after: 'model-sonnet' },
            { field: 'effort', before: 'Medium', after: 'High' },
            { field: 'permissions', before: 'default', after: 'bypassPermissions' },
        ]);
        const configIndex = session.envelopes.indexOf(configuration);
        const textIndex = session.envelopes.findIndex((envelope) => envelope.ev?.t === 'text');
        expect(configIndex).toBeGreaterThanOrEqual(0);
        expect(configIndex).toBeLessThan(textIndex);
    });

    it('records failure-card actions in shared session metadata while still sending the retry prompt', async () => {
        startAgent();
        await waitForReady();
        session.sendUserMessage({ type: 'text', text: 'retry this turn' }, {
            permissionMode: 'bypassPermissions',
            failureResolution: { messageId: 'failure-env-1', action: 'retried' },
        });
        await waitForText(session, 'retry this turn:model-a');
        expect(session.metadata.failureResolutions?.['failure-env-1']).toMatchObject({
            action: 'retried',
            at: expect.any(Number),
        });
        session.sendUserMessage({ type: 'text', text: 'switch this turn' }, {
            permissionMode: 'bypassPermissions',
            failureResolution: { messageId: 'failure-env-2', action: 'switched', model: 'Astra' },
        });
        await waitForText(session, 'switch this turn:model-a');
        expect(session.metadata.failureResolutions?.['failure-env-2']).toMatchObject({
            action: 'switched',
            model: 'Astra',
        });
    });

    it('updates shared failure metadata through the failureResolution RPC without a user message', async () => {
        startAgent();
        await waitForReady();
        const method = `${session.sessionId}:failureResolution`;
        const result = await session.rpcHandlerManager.handleRequest({
            method,
            params: JSON.stringify({ messageId: 'failure-rpc-1', action: 'handled' }),
        });
        expect(result).toEqual({ success: true });
        expect(session.metadata.failureResolutions?.['failure-rpc-1']).toMatchObject({
            action: 'handled',
            at: expect.any(Number),
        });
        await expect(session.rpcHandlerManager.handleRequest({
            method,
            params: JSON.stringify({ messageId: '', action: 'handled' }),
        })).rejects.toThrow('Invalid failure resolution');
        expect(state.mainRequests).toHaveLength(0);
    });

    it('retries a failed turn through session RPC without appending another user message', async () => {
        startAgent();
        await waitForReady();
        session.sendUserMessage({ type: 'text', text: 'fail once' }, { permissionMode: 'bypassPermissions' });
        const started = Date.now();
        while (!session.envelopes.some((envelope) =>
            envelope.role === 'agent' && envelope.ev?.t === 'service' && envelope.ev.text.includes('provider refused'))) {
            if (Date.now() - started > 5_000) throw new Error('failure service event did not arrive');
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
        const result = await session.rpcHandlerManager.handleRequest({
            method: `${session.sessionId}:retryFailedTurn`,
            params: JSON.stringify({ messageId: 'failure-retry-rpc-1', action: 'retried' }),
        });
        expect(result).toEqual({ success: true });
        await waitForText(session, 'fail once:model-a');
        expect(session.metadata.failureResolutions?.['failure-retry-rpc-1']).toMatchObject({
            action: 'retried',
            at: expect.any(Number),
        });
        expect(state.mainRequests).toHaveLength(2);
        const retryMessages = state.mainRequests[1]!.context.messages;
        expect(retryMessages.filter((message) => message.role === 'user')).toHaveLength(1);
        expect(retryMessages.at(-1)?.role).toBe('system');
    });

    it('switches models and continues a failed turn through session RPC without another prompt', async () => {
        process.env.ANTHROPIC_DEFAULT_OPUS_MODEL = 'model-opus';
        startAgent();
        await waitForReady();
        session.sendUserMessage({ type: 'text', text: 'fail once' }, { permissionMode: 'bypassPermissions' });
        const started = Date.now();
        while (!session.envelopes.some((envelope) =>
            envelope.role === 'agent' && envelope.ev?.t === 'service' && envelope.ev.text.includes('provider refused'))) {
            if (Date.now() - started > 5_000) throw new Error('failure service event did not arrive');
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
        const result = await session.rpcHandlerManager.handleRequest({
            method: `${session.sessionId}:switchAndContinue`,
            params: JSON.stringify({
                messageId: 'failure-switch-rpc-1',
                action: 'switched',
                model: 'Opus',
                modelCode: 'opus',
            }),
        });
        expect(result).toEqual({ success: true });
        await waitForText(session, 'fail once:model-opus');
        expect(session.metadata.currentModelCode).toBe('opus');
        expect(session.metadata.sessionModel).toBe('model-opus');
        expect(session.metadata.failureResolutions?.['failure-switch-rpc-1']).toMatchObject({
            action: 'switched',
            model: 'Opus',
            at: expect.any(Number),
        });
        expect(state.mainRequests).toHaveLength(2);
        expect(state.mainRequests[1]?.model).toBe('model-opus');
        expect(state.mainRequests[1]!.context.messages.filter((message) => message.role === 'user')).toHaveLength(1);
    });

    it('keeps the selected abstract tier across profile switches and maps it through the new env', async () => {
        startAgent();
        await waitForReady();
        session.sendUserMessage({ type: 'text', text: 'tier one' }, {
            permissionMode: 'bypassPermissions',
            model: 'opus',
        });
        await waitForText(session, 'tier one:model-a');
        expect(session.metadata.currentModelCode).toBe('opus');

        session.sendUserMessage({ type: 'text', text: 'tier two' }, {
            permissionMode: 'bypassPermissions',
            model: 'opus',
            environmentVariables: {
                ANTHROPIC_AUTH_TOKEN: 'token-b',
                ANTHROPIC_BASE_URL: 'https://example.test',
                ANTHROPIC_MODEL: 'model-b',
                ANTHROPIC_DEFAULT_OPUS_MODEL: 'model-b-opus',
            },
        });
        await waitForText(session, 'tier two:model-b-opus');
        expect(state.mainRequests.at(-1)?.model).toBe('model-b-opus');
        expect(session.metadata.currentModelCode).toBe('opus');
    });

    it('prefers daemon vault profiles for the main harness and falls back to message env', async () => {
        startAgent();
        await waitForReady();

        const vaultProfile = (model: string) => ({
            id: 'vault-main',
            name: 'Vault Main',
            environmentVariables: {
                ANTHROPIC_MODEL: model,
                ANTHROPIC_AUTH_TOKEN: 'token-vault',
                ANTHROPIC_BASE_URL: 'https://vault.example.test',
            },
        });
        vi.mocked(resolveDaemonProfile).mockResolvedValue(vaultProfile('model-vault-a'));
        session.sendUserMessage({ type: 'text', text: 'vault first' }, {
            permissionMode: 'bypassPermissions',
            profileId: 'vault-main',
            environmentVariables: {
                ANTHROPIC_MODEL: 'model-meta',
                ANTHROPIC_AUTH_TOKEN: 'token-meta',
                ANTHROPIC_BASE_URL: 'https://meta.example.test',
            },
        });
        await waitForText(session, 'vault first:model-vault-a');
        expect(vi.mocked(resolveDaemonProfile)).toHaveBeenCalledWith('vault-main');
        expect(session.metadata.profileId).toBe('vault-main');
        expect(process.env.ANTHROPIC_AUTH_TOKEN).toBe('token-vault');
        expect(process.env.HAPPY_INITIAL_PROFILE_ID).toBe('vault-main');
        expect(vi.mocked(notifyDaemonSessionStarted).mock.calls.at(-1)?.[1]).toMatchObject({ profileId: 'vault-main' });

        // A profile edit reaches the same session on the next message, without a new profile id.
        vi.mocked(resolveDaemonProfile).mockResolvedValue(vaultProfile('model-vault-b'));
        session.sendUserMessage({ type: 'text', text: 'vault changed' }, {
            permissionMode: 'bypassPermissions',
            profileId: 'vault-main',
            environmentVariables: {
                ANTHROPIC_MODEL: 'model-meta',
                ANTHROPIC_AUTH_TOKEN: 'token-meta',
                ANTHROPIC_BASE_URL: 'https://meta.example.test',
            },
        });
        await waitForText(session, 'vault changed:model-vault-b');

        // Vault unavailable: the App's per-message env remains the backward-compatible path.
        vi.mocked(resolveDaemonProfile).mockResolvedValue(null);
        session.sendUserMessage({ type: 'text', text: 'fallback env' }, {
            permissionMode: 'bypassPermissions',
            profileId: 'legacy-profile',
            environmentVariables: {
                ANTHROPIC_MODEL: 'model-fallback',
                ANTHROPIC_AUTH_TOKEN: 'token-fallback',
                ANTHROPIC_BASE_URL: 'https://fallback.example.test',
            },
        });
        await waitForText(session, 'fallback env:model-fallback');
        expect(session.metadata.profileId).toBe('legacy-profile');
        expect(process.env.ANTHROPIC_AUTH_TOKEN).toBe('token-fallback');
        expect(process.env.HAPPY_INITIAL_PROFILE_ID).toBe('legacy-profile');
        expect(vi.mocked(notifyDaemonSessionStarted).mock.calls.at(-1)?.[1]).toMatchObject({ profileId: 'legacy-profile' });

        // The App explicitly marks an env fallback (vault could not answer / unpublished edit):
        // the daemon must use the carried env rather than an older vault snapshot.
        vi.mocked(resolveDaemonProfile).mockClear();
        vi.mocked(resolveDaemonProfile).mockResolvedValue(vaultProfile('model-vault-stale'));
        session.sendUserMessage({ type: 'text', text: 'explicit fallback' }, {
            permissionMode: 'bypassPermissions',
            profileId: 'vault-main',
            profileEnvFallback: true,
            environmentVariables: {
                ANTHROPIC_MODEL: 'model-explicit-fallback',
                ANTHROPIC_AUTH_TOKEN: 'token-explicit-fallback',
                ANTHROPIC_BASE_URL: 'https://fallback.example.test',
            },
        });
        await waitForText(session, 'explicit fallback:model-explicit-fallback');
        expect(vi.mocked(resolveDaemonProfile)).not.toHaveBeenCalled();
        expect(process.env.ANTHROPIC_AUTH_TOKEN).toBe('token-explicit-fallback');
        expect(process.env.HAPPY_INITIAL_PROFILE_ID).toBe('vault-main');
        expect(vi.mocked(notifyDaemonSessionStarted).mock.calls.at(-1)?.[1]).toMatchObject({ profileId: 'vault-main' });
    });

    it('refreshes daemon vault profile names before building the create_agent tool description', async () => {
        let profileName = 'Renamed Profile';
        vi.mocked(listDaemonProfiles).mockImplementation(async () => {
            await new Promise((resolve) => setTimeout(resolve, 20));
            return [{ id: 'profile-name-new', name: profileName }];
        });
        startAgent();
        await waitForReady();

        session.sendUserMessage({ type: 'text', text: 'list profiles now' }, { permissionMode: 'bypassPermissions' });
        await waitForText(session, 'list profiles now:model-a');

        const options = state.providerSessionOptions.at(-1);
        const createAgent = options?.tools?.find((tool: any) => tool.name === 'create_agent');
        expect(createAgent?.description).toContain('profile-name-new (Renamed Profile)');
        const firstRequest = state.mainRequests.at(-1)!;
        const noticeText = firstRequest.context.messages
            .filter((message: any) => message.role === 'system')
            .flatMap((message: any) => message.content)
            .map((block: any) => block.text ?? '')
            .join('\n');
        expect(noticeText).toContain('profile-name-new (Renamed Profile)');

        profileName = 'Renamed Again';
        session.sendUserMessage({ type: 'text', text: 'list profiles again' }, { permissionMode: 'bypassPermissions' });
        await waitForText(session, 'list profiles again:model-a');

        const nextOptions = state.providerSessionOptions.at(-1);
        const nextCreateAgent = nextOptions?.tools?.find((tool: any) => tool.name === 'create_agent');
        expect(nextCreateAgent?.description).toContain('profile-name-new (Renamed Again)');
    });

    it('runs create_agent with a daemon vault profile without changing the main provider env', async () => {
        vi.mocked(resolveDaemonProfile).mockResolvedValue({
            id: 'vault-profile',
            name: 'Vault Profile',
            environmentVariables: {
                ANTHROPIC_MODEL: 'model-p',
                ANTHROPIC_AUTH_TOKEN: 'token-p',
                ANTHROPIC_BASE_URL: 'https://profile.example.test',
            },
        });
        startAgent();
        await waitForReady();
        session.sendUserMessage({ type: 'text', text: 'spawn profile child' }, { permissionMode: 'bypassPermissions' });
        await waitForSubagentStatus(session, 'Profile Child');

        expect(vi.mocked(resolveDaemonProfile)).toHaveBeenCalledWith('vault-profile');
        expect(state.mainRequests.some((request) => request.model === 'model-p')).toBe(true);
        expect(process.env.ANTHROPIC_MODEL).toBe('model-a');
        expect(process.env.ANTHROPIC_AUTH_TOKEN).toBe('token-a');
        const record = session.subagents.find((item) => item.description === 'Profile Child');
        expect(record).toMatchObject({ status: 'completed', model: 'model-p' });

        session.sendUserMessage({ type: 'text', text: 'spawn profile claude child' }, { permissionMode: 'bypassPermissions' });
        await waitForText(session, 'CHILD:profile claude child thing:claude-code/sonnet');
        expect(state.foreignEnvCalls.some((env) => env.ANTHROPIC_MODEL === 'model-p' && env.ANTHROPIC_AUTH_TOKEN === 'token-p')).toBe(true);
        expect(process.env.ANTHROPIC_MODEL).toBe('model-a');
    });

    it('lets Smart Profile choose the create_agent profile when none is passed', async () => {
        vi.mocked(selectDaemonSmartProfileDetailed).mockResolvedValue({
            ok: true,
            selection: {
                groupId: 'happy-smart:claude',
                harness: 'claude',
                tier: null,
                profile: {
                    id: 'smart-profile',
                    name: 'Smart Pick',
                    environmentVariables: { ANTHROPIC_MODEL: 'model-s' },
                },
                reason: 'usage',
                blocked: [],
            },
        });
        vi.mocked(resolveDaemonProfile).mockImplementation(async (id: string) => id === 'smart-profile'
            ? {
                id: 'smart-profile',
                name: 'Smart Pick',
                environmentVariables: {
                    ANTHROPIC_MODEL: 'model-s',
                    ANTHROPIC_AUTH_TOKEN: 'token-s',
                    ANTHROPIC_BASE_URL: 'https://smart.example.test',
                },
            }
            : null);
        startAgent();
        await waitForReady();
        session.sendUserMessage({ type: 'text', text: 'spawn smart child' }, { permissionMode: 'bypassPermissions' });
        await waitForSubagentStatus(session, 'Smart Child');

        expect(vi.mocked(selectDaemonSmartProfileDetailed)).toHaveBeenCalledWith(expect.objectContaining({
            groupId: 'happy-smart:claude',
            harness: 'claude',
            mode: 'human',
        }));
        expect(vi.mocked(resolveDaemonProfile)).toHaveBeenCalledWith('smart-profile');
        expect(process.env.ANTHROPIC_MODEL).toBe('model-a');
        expect(session.subagents.find((item) => item.description === 'Smart Child'))
            .toMatchObject({ status: 'completed', model: 'model-s' });
    });

    it('inherits the session credentials when Smart Profile has no member for create_agent', async () => {
        vi.mocked(selectDaemonSmartProfileDetailed).mockResolvedValue({
            ok: false,
            error: 'no available member',
            blocked: [],
        });
        startAgent();
        await waitForReady();
        session.sendUserMessage({ type: 'text', text: 'spawn smart child' }, { permissionMode: 'bypassPermissions' });
        await waitForSubagentStatus(session, 'Smart Child');
        expect(vi.mocked(resolveDaemonProfile)).not.toHaveBeenCalledWith('smart-profile');
    });

    it('runs an Antigravity profile through create_agent without resolving the Happy harness provider', async () => {
        state.foreignHarnesses = [{
            id: 'antigravity',
            type: 'antigravity',
            label: 'Antigravity',
            description: 'test antigravity harness',
            models: [{
                providerId: 'antigravity',
                id: 'antigravity/gemini-4-carbon',
                name: 'Antigravity · Gemini 4 Carbon',
                effortLevels: ['medium', 'high'],
                defaultEffort: 'high',
                contextWindow: 1_048_576,
            }],
            defaultModel: 'antigravity/gemini-4-carbon',
            createProvider: () => state.foreignProvider,
        }];
        vi.mocked(resolveDaemonProfile).mockResolvedValue({
            id: 'antigravity-profile',
            name: 'Antigravity (Luo Yang)',
            environmentVariables: {
                AGY_AUTH_ACCOUNT_ID: 'luo@example.test',
            },
        });
        startAgent();
        await waitForReady();
        const resolveMainRuntime = state.resolveRuntime!;
        state.resolveRuntime = (env: NodeJS.ProcessEnv) => {
            if (env.AGY_AUTH_ACCOUNT_ID) {
                throw new Error('Happy runtime must not resolve a foreign-only profile');
            }
            return resolveMainRuntime(env);
        };
        session.sendUserMessage({ type: 'text', text: 'spawn antigravity child' }, { permissionMode: 'bypassPermissions' });
        await waitForText(session, 'CHILD:antigravity child thing:antigravity/gemini-4-carbon');

        expect(vi.mocked(resolveDaemonProfile)).toHaveBeenCalledWith('antigravity-profile');
        expect(state.childRequests).toHaveLength(1);
        expect(state.childRequests[0]?.model).toBe('antigravity/gemini-4-carbon');
        expect(state.childRequests[0]?.effort).toBe('high');
        const childEnv = state.foreignEnvCalls.at(-1)!;
        expect(childEnv.AGY_AUTH_ACCOUNT_ID).toBe('luo@example.test');
        expect(process.env.AGY_AUTH_ACCOUNT_ID).toBeUndefined();
        const record = session.subagents.find((item) => item.description === 'Profile Antigravity Child');
        expect(record).toMatchObject({
            status: 'completed',
            agentType: 'Antigravity',
            model: 'antigravity/gemini-4-carbon',
        });
    });

    it('records the provider-reported sub-agent model separately from the launch preset', async () => {
        startAgent();
        await waitForReady();
        session.sendUserMessage({ type: 'text', text: 'spawn downgrade child' }, { permissionMode: 'bypassPermissions' });
        const record = await waitForSubagentStatus(session, 'Downgrade Child');
        expect(record).toMatchObject({
            startModel: 'sonnet',
            model: 'claude-opus-4-8',
        });
        const stop = session.envelopes.find((envelope) =>
            envelope.subagent === record.id && envelope.ev?.t === 'text' && String(envelope.ev.text).includes('CHILD:do downgrade'));
        expect(stop).toBeTruthy();
    });

    it('isolates a profile-backed create_agent child from the main session provider env', async () => {
        process.env.ANTHROPIC_DEFAULT_OPUS_MODEL = 'glm-5.3-mb[1m]';
        process.env.ANTHROPIC_DEFAULT_SONNET_MODEL = 'glm-5.3-mb[1m]';
        process.env.HAPPY_PROXY_ROUTE = 'Llm Center';
        process.env.HTTPS_PROXY = 'http://main-proxy.example:8080';
        delete process.env.HAPPY_HOME_DIR;
        writeFileSync(join(tempDir, 'proxy-routes.json'), JSON.stringify({
            'Luo Yang Anthropic': { port: 57316, only: ['api.anthropic.com', 'api.deepseek.com'] },
        }));
        vi.mocked(resolveDaemonProfile).mockResolvedValue({
            id: 'claude-profile',
            name: 'Claude',
            environmentVariables: {
                CLAUDE_CODE_OAUTH_TOKEN: 'profile-oauth',
                HAPPY_PROXY_ROUTE: 'Luo Yang Anthropic',
            },
        });
        startAgent();
        await waitForReady();
        session.sendUserMessage({ type: 'text', text: 'spawn profile claude child' }, { permissionMode: 'bypassPermissions' });
        await waitForText(session, 'CHILD:profile claude child thing:claude-code/sonnet');

        const childEnv = state.foreignEnvCalls.at(-1)!;
        expect(childEnv.CLAUDE_CODE_OAUTH_TOKEN).toBe('profile-oauth');
        expect(childEnv.HTTP_PROXY).toBe('http://127.0.0.1:57316');
        expect(childEnv.HTTPS_PROXY).toBe('http://127.0.0.1:57316');
        expect(childEnv.ALL_PROXY).toBe('http://127.0.0.1:57316');
        expect(childEnv.https_proxy).toBe('http://127.0.0.1:57316');
        expect(childEnv.NO_PROXY).toContain('127.0.0.1');
        expect(Object.prototype.hasOwnProperty.call(childEnv, 'HAPPY_PROXY_ROUTE')).toBe(true);
        expect(childEnv.HAPPY_PROXY_ROUTE).toBeUndefined();
        for (const key of [
            'ANTHROPIC_BASE_URL',
            'ANTHROPIC_AUTH_TOKEN',
            'ANTHROPIC_MODEL',
            'ANTHROPIC_DEFAULT_OPUS_MODEL',
            'ANTHROPIC_DEFAULT_SONNET_MODEL',
        ]) {
            expect(Object.prototype.hasOwnProperty.call(childEnv, key)).toBe(true);
            expect(childEnv[key]).toBeUndefined();
        }
        expect(process.env.ANTHROPIC_BASE_URL).toBe('https://example.test');
        expect(process.env.ANTHROPIC_AUTH_TOKEN).toBe('token-a');
        expect(process.env.HTTPS_PROXY).toBe('http://main-proxy.example:8080');
    });

    it('resolves a Codex tier name through the harness alias to its current build', async () => {
        const { codexCliModelAlias, codexCliModels } = await vi.importActual<typeof import('./foreignHarnesses')>('./foreignHarnesses');
        const shipped = [{
            providerId: 'codex-cli',
            id: 'codex-cli/gpt-6.2-astra',
            name: 'Codex · GPT-6.2 Astra',
            effortLevels: ['low', 'medium', 'high'] as const,
            defaultEffort: 'high' as const,
        }];
        state.foreignHarnesses.push({
            id: 'codex-cli',
            type: 'codex-cli',
            label: 'Codex CLI',
            description: 'test foreign harness',
            models: codexCliModels(shipped as any, {}),
            defaultModel: 'codex-cli/gpt-6.2-sol',
            resolveModelAlias: (requested: string) => codexCliModelAlias(requested, {}),
            createProvider: () => state.foreignProvider,
        });
        startAgent();
        await waitForReady();
        session.sendUserMessage({ type: 'text', text: 'spawn astra codex child' }, { permissionMode: 'bypassPermissions' });
        await waitForText(session, 'CHILD:astra child thing:codex-cli/gpt-6.3-astra');
    });

    it('resolves a Grok model id through the generic ACP prefix', async () => {
        const { grokCliModels } = await vi.importActual<typeof import('./foreignHarnesses')>('./foreignHarnesses');
        state.foreignHarnesses.push({
            id: 'grok',
            type: 'acp',
            label: 'Grok',
            description: 'test Grok harness',
            modelPrefix: 'acp/grok',
            models: grokCliModels({ XAI_API_KEY: 'xai-key' }),
            defaultModel: 'acp/grok/grok-4.5',
            createProvider: () => state.foreignProvider,
        });
        startAgent();
        await waitForReady();
        session.sendUserMessage({ type: 'text', text: 'spawn grok child' }, { permissionMode: 'bypassPermissions' });
        await waitForText(session, 'CHILD:grok child thing:acp/grok/grok-4.5');
        expect(state.childRequests.at(-1)?.model).toBe('acp/grok/grok-4.5');
    });

    it('rejects an unknown foreign-harness model alias instead of letting it silently fall back', async () => {
        startAgent();
        await waitForReady();
        session.sendUserMessage({ type: 'text', text: 'spawn invalid claude child' }, { permissionMode: 'bypassPermissions' });
        await waitForText(session, 'Unknown model');
        expect(state.childRequests).toHaveLength(0);
        const toolMessage = state.mainRequests.at(-1)?.context.messages.find((message: any) => message.role === 'tool') as any;
        expect(messageText(toolMessage)).toContain('Unknown model "opus-5.6"');
        expect(messageText(toolMessage)).toContain('claude-code/sonnet');
    });

    it('runs an external-harness child through create_agent and emits its subagent stream and metadata', async () => {
        startAgent();
        await waitForReady();
        session.sendUserMessage({ type: 'text', text: 'spawn child' }, { permissionMode: 'bypassPermissions' });
        await waitForText(session, 'PARENT:Sub-agent');
        await waitForText(session, 'CHILD:do child thing:claude-code/sonnet');

        expect(state.childRequests).toHaveLength(1);
        expect(lastUserMessage(state.childRequests[0]!)).toMatchObject({
            role: 'user',
            content: [{ type: 'text', text: 'do child thing' }],
        });
        expect(state.childRequests[0]?.model).toBe('claude-code/sonnet');

        const mainInstructions = state.mainRequests[0]!.context.instructions;
        const childInstructions = state.childRequests[0]!.context.instructions;
        expect(mainInstructions).toContain('Happy memory');
        expect(childInstructions).toContain('Happy memory');
        const mainScope = mainInstructions.split('\n').find((line) => line.startsWith('Current memory scope:')) ?? '';
        const childScope = childInstructions.split('\n').find((line) => line.startsWith('Current memory scope:')) ?? '';
        expect(mainScope).toContain('session:');
        expect(childScope).not.toContain('session:');
        expect(childScope).toContain('repository:');

        const record = session.subagents.find((item) => item.description === 'Child Run');
        expect(record).toMatchObject({
            agentType: 'Claude Code',
            prompt: 'do child thing',
            startModel: 'sonnet',
            model: 'claude-sonnet-4-5',
        });
        expect(session.subagents.some((item) => item.id === record.id)).toBe(true);
        expect(session.envelopes.some((envelope) =>
            envelope.subagent === record.id && envelope.ev?.t === 'text' && envelope.ev.text.includes('CHILD:do child thing')))
            .toBe(true);

        const agentApi = vi.mocked(startUnixSocketClient).mock.calls.at(-1)?.[6] as
            | ((request: any) => Promise<any>)
            | undefined;
        expect(agentApi).toBeTypeOf('function');
        const childBootstrap = await agentApi!({ op: 'bootstrap', subagent: record.id });
        expect(childBootstrap).toMatchObject({
            ok: true,
            result: { agent: { id: record.id, canSendMessages: true } },
        });
        const followUp = await agentApi!({
            op: 'send',
            subagent: record.id,
            body: {
                id: 'child-follow-1',
                text: 'follow up',
                delivery: 'steer',
                mode: {
                    providerId: 'claude-code',
                    modelId: 'sonnet',
                    effort: 'medium',
                    serviceTier: null,
                    permissionMode: 'auto',
                },
            },
        });
        expect(followUp.ok).toBe(true);
        await waitForText(session, 'CHILD:follow up:claude-code/sonnet');
        expect(session.subagentUserMessages).toHaveLength(1);
        expect(session.subagentUserMessages[0]).toMatchObject({
            subagent: record.id,
            localId: 'child-follow-1',
            message: { role: 'user', content: { type: 'text', text: 'follow up' } },
        });
        expect(session.subagents.find((item) => item.id === record.id)?.status).toBe('completed');
    });

    it.skipIf(!canRunRealClaudeCode)('runs a real claude-code child through the Claude Agent SDK with an MCP Happy tool and reported model', async () => {
        const mock = await startMockAnthropicServer((request, res) => {
            const model = 'claude-sonnet-4-5-20250929';
            const messages = JSON.stringify(request.body.messages ?? []);
            if (messages.includes('SWITCH-MODEL-TURN')) {
                writeClaudeSse(res, 'claude-opus-5-5', [{ type: 'text', text: 'SWITCH-DONE' }]);
                return;
            }
            if (!hasToolResult(request.body)) {
                writeClaudeSse(res, model, [{
                    type: 'tool_use',
                    id: 'toolu_real_claude_1',
                    name: 'mcp__happy__bash',
                    input: { command: 'printf REAL-CLAUDE-MCP-OK', description: 'print marker' },
                }]);
            } else {
                writeClaudeSse(res, model, [{ type: 'text', text: 'REAL-CLAUDE-DONE' }]);
            }
        });
        try {
            const claudeHome = join(tempDir, 'claude-home');
            mkdirSync(claudeHome, { recursive: true });
            mockClaudeEnv(claudeHome, mock.port);
            state.realForeignHarnesses = true;
            startAgent();
            await waitForReady();

            session.sendUserMessage(
                { type: 'text', text: 'spawn real claude child' },
                { permissionMode: 'bypassPermissions' },
            );
            await waitForText(session, 'REAL-CLAUDE-DONE', 20_000);
            const record = await waitForSubagentStatus(session, 'Real Claude Child', 'completed', 20_000);
            expect(record).toMatchObject({ agentType: 'Claude Code', startModel: 'sonnet' });
            expect(record.model).toBe('claude-sonnet-4-5-20250929');

            const initialRequest = mock.requests.find((request) => !hasToolResult(request.body));
            expect(initialRequest?.body.model).toContain('sonnet');
            expect(initialRequest?.body.output_config).toMatchObject({ effort: 'high' });
            const toolResultRequest = mock.requests.find((request) => hasToolResult(request.body));
            expect(JSON.stringify(toolResultRequest?.body.messages)).toContain('REAL-CLAUDE-MCP-OK');

            const agentApi = vi.mocked(startUnixSocketClient).mock.calls.at(-1)?.[6] as
                | ((request: any) => Promise<any>)
                | undefined;
            expect(agentApi).toBeTypeOf('function');
            const initialBootstrap = await agentApi!({ op: 'bootstrap', subagent: record!.id });
            expect(initialBootstrap.result.context).toMatchObject({ contextWindow: 1_000_000 });
            const followUp = await agentApi!({
                op: 'send',
                subagent: record!.id,
                body: {
                    id: 'real-switch-1',
                    text: 'SWITCH-MODEL-TURN',
                    delivery: 'queue',
                    mode: {
                        providerId: 'claude-code',
                        modelId: 'claude-code/opus',
                        effort: 'low',
                        serviceTier: null,
                        permissionMode: 'full_access',
                    },
                },
            });
            expect(followUp.ok).toBe(true);
            await waitForText(session, 'SWITCH-DONE', 10_000);
            const switchRequest = mock.requests.find((request) =>
                JSON.stringify(request.body.messages ?? []).includes('SWITCH-MODEL-TURN'));
            expect(switchRequest?.body.model).toContain('opus');
            expect(switchRequest?.body.output_config).toMatchObject({ effort: 'low' });
            const switchedBootstrap = await agentApi!({ op: 'bootstrap', subagent: record!.id });
            expect(switchedBootstrap.result.mode).toMatchObject({
                providerId: 'claude-code',
                modelId: 'claude-code/opus',
                effort: 'low',
            });
        } finally {
            await mock.close();
        }
    });

    it.skipIf(!canRunRealClaudeCode)('steers a running real claude-code child mid-turn through the Agent SDK', async () => {
        const held: { response: http.ServerResponse | null } = { response: null };
        const mock = await startMockAnthropicServer((request, res) => {
            const model = 'claude-sonnet-4-5-20250929';
            const messages = JSON.stringify(request.body.messages ?? []);
            if (messages.includes('STEER-MID-TURN')) {
                writeClaudeSse(res, model, [{ type: 'text', text: 'AFTER-STEER' }]);
                return;
            }
            if (held.response === null) {
                held.response = res;
                startClaudeSseText(res, model, 'FIRST-PART');
                return;
            }
            writeClaudeSse(res, model, [{ type: 'text', text: 'FIRST-DONE' }]);
        });
        try {
            const claudeHome = join(tempDir, 'claude-steer-home');
            mkdirSync(claudeHome, { recursive: true });
            mockClaudeEnv(claudeHome, mock.port);
            state.realForeignHarnesses = true;
            startAgent();
            await waitForReady();

            session.sendUserMessage(
                { type: 'text', text: 'spawn real claude steer child' },
                { permissionMode: 'bypassPermissions' },
            );
            for (let attempt = 0; attempt < 400; attempt += 1) {
                if (mock.requests.length > 0 && session.subagents.some((item) => item.description === 'Real Steer Child')) {
                    break;
                }
                await new Promise((resolve) => setTimeout(resolve, 10));
            }
            const record = session.subagents.find((item) => item.description === 'Real Steer Child');
            expect(record).toBeDefined();
            const agentApi = vi.mocked(startUnixSocketClient).mock.calls.at(-1)?.[6] as
                | ((request: any) => Promise<any>)
                | undefined;
            expect(agentApi).toBeTypeOf('function');

            const steered = await agentApi!({
                op: 'send',
                subagent: record!.id,
                body: {
                    id: 'real-steer-mid-turn-1',
                    text: 'STEER-MID-TURN',
                    delivery: 'steer',
                    mode: {
                        providerId: 'claude-code',
                        modelId: 'claude-code/sonnet',
                        effort: 'high',
                        serviceTier: null,
                        permissionMode: 'full_access',
                    },
                },
            });
            expect(steered.ok).toBe(true);
            await new Promise((resolve) => setTimeout(resolve, 100));
            if (held.response && !held.response.destroyed && !held.response.writableEnded) {
                finishClaudeSseText(held.response, '-DONE');
            }
            await waitForText(session, 'AFTER-STEER', 10_000);
            await waitForSubagentStatus(session, 'Real Steer Child', 'completed', 10_000);
            expect(mock.requests.some((request) => JSON.stringify(request.body.messages ?? []).includes('STEER-MID-TURN'))).toBe(true);
            expect(session.subagentUserMessages).toHaveLength(1);
            expect(session.subagentUserMessages[0]).toMatchObject({
                subagent: record!.id,
                localId: 'real-steer-mid-turn-1',
            });
            expect(session.subagents.find((item) => item.id === record!.id)?.status).toBe('completed');
        } finally {
            await mock.close();
        }
    }, 20_000);

    it.skipIf(!canRunRealClaudeCode)('maps auto permission mode onto a real claude-code child and surfaces its asks', async () => {
        const mock = await startMockAnthropicServer((request, res) => {
            const model = 'claude-sonnet-4-5-20250929';
            if (!hasToolResult(request.body)) {
                writeClaudeSse(res, model, [{
                    type: 'tool_use',
                    id: 'toolu_permission_1',
                    name: 'mcp__happy__bash',
                    input: { command: 'printf REAL-PERMISSION-OK', description: 'print permission marker' },
                }]);
            } else {
                writeClaudeSse(res, model, [{ type: 'text', text: 'REAL-PERMISSION-DONE' }]);
            }
        });
        const approveTimer = setInterval(() => {
            void approvePendingPermissions(session);
        }, 10);
        try {
            const claudeHome = join(tempDir, 'claude-permission-home');
            mkdirSync(claudeHome, { recursive: true });
            mockClaudeEnv(claudeHome, mock.port);
            state.realForeignHarnesses = true;
            startAgent();
            await waitForReady();

            session.sendUserMessage(
                { type: 'text', text: 'spawn real claude child' },
                { permissionMode: 'default' },
            );
            await waitForText(session, 'REAL-PERMISSION-DONE', 10_000);
            await waitForSubagentStatus(session, 'Real Claude Child');
            const permissionTools = session.envelopes
                .filter((envelope) => envelope.role === 'agent' && envelope.ev?.t === 'permission-request')
                .map((envelope) => envelope.ev.tool);
            expect(permissionTools).toEqual(expect.arrayContaining(['create_agent', 'claude-code:permission', 'bash']));
            const completed = Object.values(session.state.completedRequests ?? {}).map((request: any) => request.tool);
            expect(completed).toEqual(expect.arrayContaining(['create_agent', 'claude-code:permission', 'bash']));
            const toolResultRequest = mock.requests.find((request) => hasToolResult(request.body));
            expect(JSON.stringify(toolResultRequest?.body.messages)).toContain('REAL-PERMISSION-OK');
        } finally {
            clearInterval(approveTimer);
            await mock.close();
        }
    }, 20_000);

    it('runs /compact as a standalone compaction turn without calling the model', async () => {
        vi.mocked(forwardAgentApiEventToDaemon).mockClear();
        startAgent();
        await waitForReady();
        session.sendUserMessage({ type: 'text', text: 'measure tiny' }, { permissionMode: 'bypassPermissions' });
        await waitForText(session, 'measure tiny:model-a');
        const modelCalls = state.mainRequests.length;

        session.sendUserMessage({ type: 'text', text: '/compact' }, { permissionMode: 'bypassPermissions' });
        await waitForCompactionStatus(session, 'completed');
        const compactions = session.envelopes.filter((envelope) =>
            envelope.role === 'agent' && envelope.ev?.t === 'compaction');
        expect(compactions).toHaveLength(2);
        const [running, completed] = compactions.map((envelope) => envelope.ev);
        expect(running).toMatchObject({
            t: 'compaction',
            status: 'running',
            trigger: 'manual',
            startedAt: expect.any(Number),
        });
        expect(completed).toMatchObject({
            t: 'compaction',
            compactionId: running.compactionId,
            status: 'completed',
            trigger: 'manual',
            startedAt: running.startedAt,
            completedAt: expect.any(Number),
            tokensAfter: expect.any(Number),
        });
        expect(completed.tokensBefore).toBe(15);
        expect(state.mainRequests).toHaveLength(modelCalls);

        const turnEnd = session.envelopes
            .filter((envelope) => envelope.role === 'agent' && envelope.ev?.t === 'turn-end')
            .at(-1);
        expect(turnEnd?.ev).toMatchObject({ status: 'completed', reason: 'compaction' });

        const apiEvents = vi.mocked(forwardAgentApiEventToDaemon).mock.calls
            .map(([event]) => event as any);
        const userMessage = apiEvents.find((event) =>
            event?.type === 'message.created'
            && event.payload?.message?.role === 'user'
            && event.payload.message.content?.[0]?.text === '/compact');
        expect(userMessage).toBeDefined();
        const accepted = apiEvents.find((event) =>
            event?.type === 'run.started'
            && event.payload?.acceptedMessageIds?.includes(userMessage.payload.message.id));
        expect(accepted).toBeDefined();
        const compactionService = apiEvents.find((event) =>
            event?.type === 'message.created'
            && event.payload?.message?.role === 'service'
            && event.payload.message.content?.[0]?.type === 'compaction');
        expect(compactionService?.payload.message.content[0]).toMatchObject({
            type: 'compaction',
            status: 'running',
            trigger: 'manual',
        });
        expect(apiEvents.some((event) =>
            event?.type === 'run.finished' && event.payload?.run?.reason === 'compaction')).toBe(true);
    });

    it('exposes installed skills as slash commands and runs read_skill for a skill message', async () => {
        const skillDir = join(state.workspacePath, '.claude', 'skills', 'code-review');
        mkdirSync(skillDir, { recursive: true });
        writeFileSync(
            join(skillDir, 'SKILL.md'),
            '---\nname: code-review\ndescription: Review changes carefully\n---\n# Code review\nCheck correctness first.\n',
        );
        // The runner's agent environment is the process working directory (the daemon starts a
        // session inside its workspace); point this test process at the temp workspace too.
        const previousCwd = process.cwd();
        process.chdir(state.workspacePath);
        try {
            startAgent();
            await waitForReady();
            expect(session.metadata.slashCommands).toEqual(expect.arrayContaining(['compact', 'goal', 'code-review']));

            session.sendUserMessage({ type: 'text', text: '/code-review' }, { permissionMode: 'bypassPermissions' });
            await waitForText(session, 'Check correctness first.');
            expect(session.envelopes.some((envelope) =>
                envelope.role === 'agent'
                && envelope.ev?.t === 'tool-call-start'
                && envelope.ev?.name === 'read_skill')).toBe(true);
        } finally {
            process.chdir(previousCwd);
        }
    });

    it('handles /goal locally, exposes the goal to the model, and resolves it', async () => {
        startAgent();
        await waitForReady();
        expect(session.metadata.slashCommands).toEqual(expect.arrayContaining(['compact', 'goal']));

        session.sendUserMessage({ type: 'text', text: '/goal ship the fixture' }, { permissionMode: 'bypassPermissions' });
        await waitForText(session, 'The user set a session goal: "ship the fixture".');
        expect(session.state.activeGoal).toMatchObject({ condition: 'ship the fixture', status: 'pending' });
        const sentinel = session.envelopes.find((envelope) => envelope.ev?.t === 'goal-status');
        expect(sentinel?.ev).toMatchObject({ condition: 'ship the fixture', met: false, sentinel: true });
        expect(state.mainRequests.at(-1)?.context.instructions).toContain('Active goal (pending): ship the fixture');

        session.sendUserMessage({ type: 'text', text: '/goal done' }, { permissionMode: 'bypassPermissions' });
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(session.state.activeGoal).toMatchObject({ condition: 'ship the fixture', status: 'met' });
        const resolved = session.envelopes.filter((envelope) => envelope.ev?.t === 'goal-status').at(-1);
        expect(resolved?.ev).toMatchObject({ condition: 'ship the fixture', met: true, iterations: expect.any(Number) });
        expect(session.envelopes.some((envelope) => envelope.ev?.t === 'service' && String(envelope.ev.text).includes('Goal marked met'))).toBe(true);

        session.sendUserMessage({ type: 'text', text: '/goal clear' }, { permissionMode: 'bypassPermissions' });
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(session.state.activeGoal).toBeNull();
    });

    it('compacts automatically before inference when the measured context crosses the model window', async () => {
        process.env.ANTHROPIC_MODEL = 'anthropic/opus-5';
        startAgent();
        await waitForReady();
        session.sendUserMessage({ type: 'text', text: 'measure big' }, { permissionMode: 'bypassPermissions' });
        await waitForText(session, 'measured:anthropic/opus-5');

        session.sendUserMessage({ type: 'text', text: 'after compact' }, { permissionMode: 'bypassPermissions' });
        await waitForText(session, 'after compact:anthropic/opus-5');
        await waitForCompactionStatus(session, 'completed');
        const compactions = session.envelopes
            .filter((envelope) => envelope.role === 'agent' && envelope.ev?.t === 'compaction')
            .map((envelope) => envelope.ev);
        expect(compactions[0]).toMatchObject({
            status: 'running',
            trigger: 'automatic',
            tokensBefore: 400_100,
        });
        expect(compactions[1]).toMatchObject({
            compactionId: compactions[0].compactionId,
            status: 'completed',
            trigger: 'automatic',
            tokensBefore: 400_100,
            tokensAfter: expect.any(Number),
        });
        expect(compactions[1].tokensAfter).toBeLessThan(400_100);
        const completedIndex = session.envelopes.findIndex((envelope) =>
            envelope.ev?.t === 'compaction' && envelope.ev.status === 'completed');
        const replyIndex = session.envelopes.findIndex((envelope) =>
            envelope.ev?.t === 'text' && envelope.ev.text.includes('after compact'));
        expect(completedIndex).toBeGreaterThanOrEqual(0);
        expect(completedIndex).toBeLessThan(replyIndex);
    });

    it('publishes the model [1m] context window in metadata, turn usage and Agent API context', async () => {
        process.env.ANTHROPIC_MODEL = 'deepseek-flash[1m]';
        process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = '900000';
        vi.mocked(startUnixSocketClient).mockClear();
        startAgent();
        await waitForReady();
        session.sendUserMessage({ type: 'text', text: 'hello' }, { permissionMode: 'bypassPermissions' });
        await waitForText(session, 'hello:deepseek-flash[1m]');

        const defaultModel = session.metadata.models.find((model: any) => model.code === 'default');
        expect(defaultModel?.contextTokens).toBe(1_000_000);
        const turnEnd = session.envelopes
            .filter((envelope) => envelope.role === 'agent' && envelope.ev?.t === 'turn-end')
            .at(-1);
        expect(turnEnd?.ev).toMatchObject({
            status: 'completed',
            usage: {
                context_size: 15,
                context_window_tokens: 1_000_000,
                model: 'deepseek-flash[1m]',
            },
        });

        const agentApi = vi.mocked(startUnixSocketClient).mock.calls.at(-1)?.[6] as
            | ((request: any) => Promise<any>)
            | undefined;
        expect(agentApi).toBeTypeOf('function');
        const bootstrap = await agentApi!({ op: 'bootstrap' });
        expect(bootstrap.ok).toBe(true);
        expect(bootstrap.result.context).toMatchObject({
            approximate: true,
            contextTokens: 15,
            contextWindow: 1_000_000,
            modelId: 'deepseek-flash[1m]',
        });
    });

    it('resolves an opus profile alias to its real GLM 5.3 model before publishing model and context', async () => {
        process.env.ANTHROPIC_MODEL = 'opus';
        process.env.ANTHROPIC_DEFAULT_OPUS_MODEL = 'glm-5.3-mb[1m]';
        process.env.ANTHROPIC_DEFAULT_SONNET_MODEL = 'glm-5.3-mb[1m]';
        vi.mocked(startUnixSocketClient).mockClear();
        startAgent();
        await waitForReady();
        session.sendUserMessage({ type: 'text', text: 'hello' }, { permissionMode: 'bypassPermissions' });
        await waitForText(session, 'hello:glm-5.3-mb[1m]');
        expect(state.mainRequests.at(-1)?.model).toBe('glm-5.3-mb[1m]');
        const defaultModel = session.metadata.models.find((model: any) => model.code === 'default');
        expect(defaultModel?.contextTokens).toBe(1_000_000);
        const getUsage = await (startUnixSocketClient as any).mock.calls.at(-1)?.[6]?.({
            op: 'getUsage',
        });
        expect(getUsage?.result?.context?.contextWindow).toBe(1_000_000);
    });

    it('publishes the serving model in Agent API context while the configured mode stays selected', async () => {
        startAgent();
        await waitForReady();
        session.sendUserMessage({ type: 'text', text: 'reported model differs' }, { permissionMode: 'bypassPermissions' });
        await waitForText(session, 'PARENT:reported-diff');

        const agentApi = vi.mocked(startUnixSocketClient).mock.calls.at(-1)?.[6] as
            | ((request: any) => Promise<any>)
            | undefined;
        expect(agentApi).toBeTypeOf('function');
        const bootstrap = await agentApi!({ op: 'bootstrap' });
        expect(bootstrap.ok).toBe(true);
        // The configured selection is the profile's launch model; the context reports what the
        // provider actually served, so the App's header/composer cannot show an alias as fact.
        expect(bootstrap.result.mode.modelId).toBe('model-a');
        expect(bootstrap.result.context).toMatchObject({
            approximate: true,
            contextTokens: 15,
            modelId: 'GLM-5.3-FP8',
        });
    });

    it('uses the profile auto-compact window override ahead of the default 75% threshold', async () => {
        process.env.ANTHROPIC_MODEL = 'deepseek-flash[1m]';
        process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = '900000';
        startAgent();
        await waitForReady();

        session.sendUserMessage({ type: 'text', text: 'measure 850k' }, { permissionMode: 'bypassPermissions' });
        await waitForText(session, 'measured:measure 850k:deepseek-flash[1m]');
        session.sendUserMessage({ type: 'text', text: 'after 850k' }, { permissionMode: 'bypassPermissions' });
        await waitForText(session, 'after 850k:deepseek-flash[1m]');
        expect(session.envelopes.filter((envelope) =>
            envelope.role === 'agent' && envelope.ev?.t === 'compaction')).toHaveLength(0);

        session.sendUserMessage({ type: 'text', text: 'measure 950k' }, { permissionMode: 'bypassPermissions' });
        await waitForText(session, 'measured:measure 950k:deepseek-flash[1m]');
        session.sendUserMessage({ type: 'text', text: 'after 950k' }, { permissionMode: 'bypassPermissions' });
        await waitForText(session, 'after 950k:deepseek-flash[1m]');
        await waitForCompactionStatus(session, 'completed');
        const compactions = session.envelopes
            .filter((envelope) => envelope.role === 'agent' && envelope.ev?.t === 'compaction')
            .map((envelope) => envelope.ev);
        expect(compactions[0]).toMatchObject({
            status: 'running',
            trigger: 'automatic',
            tokensBefore: 950_100,
        });
        expect(compactions[1]).toMatchObject({
            compactionId: compactions[0].compactionId,
            status: 'completed',
            trigger: 'automatic',
            tokensBefore: 950_100,
        });
    });

    it('runs compaction through the direct slash-command API without a user echo', async () => {
        vi.mocked(startUnixSocketClient).mockClear();
        vi.mocked(forwardAgentApiEventToDaemon).mockClear();
        startAgent();
        await waitForReady();
        const agentApi = vi.mocked(startUnixSocketClient).mock.calls.at(-1)?.[6] as
            | ((request: any) => Promise<any>)
            | undefined;
        expect(agentApi).toBeTypeOf('function');

        const response = await agentApi!({
            op: 'invokeSlashCommand',
            name: 'compact',
            body: {
                mode: {
                    providerId: 'happy',
                    modelId: 'model-a',
                    effort: 'medium',
                    serviceTier: null,
                    permissionMode: 'auto',
                },
            },
        });
        expect(response.ok).toBe(true);
        await waitForCompactionStatus(session, 'completed');
        const events = vi.mocked(forwardAgentApiEventToDaemon).mock.calls
            .map(([event]) => event as any);
        expect(events.some((event) =>
            event?.type === 'message.created' && event.payload?.message?.role === 'user')).toBe(false);
        expect(events.some((event) =>
            event?.type === 'message.created'
            && event.payload?.message?.content?.[0]?.type === 'compaction'
            && event.payload.message.content[0].trigger === 'manual')).toBe(true);
        expect(events.some((event) =>
            event?.type === 'message.updated'
            && event.payload?.message?.content?.[0]?.type === 'compaction'
            && event.payload.message.content[0].status === 'completed')).toBe(true);
        expect(events.some((event) =>
            event?.type === 'run.finished' && event.payload?.run?.reason === 'compaction')).toBe(true);
    });

    it('tracks Codex exec sessions in Agent API activity and stops them by process id', async () => {
        const baseResolveRuntime = state.resolveRuntime!;
        state.resolveRuntime = (env: NodeJS.ProcessEnv) => {
            const base = baseResolveRuntime(env);
            return {
                ...base,
                kind: 'codex',
                model: 'model-a',
                modelName: 'model-a',
                models: [{ ...base.models[0], id: 'model-a', name: 'model-a' }],
                resolveModel: () => 'model-a',
            };
        };
        startAgent();
        await waitForReady();
        const agentApi = vi.mocked(startUnixSocketClient).mock.calls.at(-1)?.[6] as
            | ((request: any) => Promise<any>)
            | undefined;
        expect(agentApi).toBeTypeOf('function');

        session.sendUserMessage(
            { type: 'text', text: 'run background exec' },
            { permissionMode: 'bypassPermissions' },
        );
        let runningActivity: any;
        for (let attempt = 0; attempt < 400; attempt += 1) {
            const answer = await agentApi!({ op: 'getActivity' });
            if (answer?.result?.processes?.length > 0) {
                runningActivity = answer;
                break;
            }
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
        expect(runningActivity).toMatchObject({
            ok: true,
            result: {
                processes: [{
                    id: '1',
                    agentId: session.sessionId,
                    command: 'printf bg-ready; sleep 30',
                    status: 'running',
                    exitCode: null,
                    endedAt: null,
                    startedAt: expect.any(Number),
                    version: expect.any(String),
                }],
            },
        });
        expect((await agentApi!({ op: 'getAgent' })).result.agent.processes).toEqual({ running: 1 });

        const stopped = await agentApi!({ op: 'stopProcess', processId: '1' });
        expect(stopped).toMatchObject({
            ok: true,
            result: {
                process: {
                    id: '1',
                    status: 'exited',
                    endedAt: expect.any(Number),
                },
            },
        });
        const settled = await agentApi!({ op: 'getActivity' });
        expect(settled).toMatchObject({
            ok: true,
            result: {
                processes: [{ id: '1', status: 'exited', endedAt: expect.any(Number) }],
            },
        });
        expect((await agentApi!({ op: 'getAgent' })).result.agent.processes).toEqual({ running: 0 });
    });

    it('notifies the owning agent with output when a Claude background process exits', async () => {
        startAgent();
        await waitForReady();
        const agentApi = vi.mocked(startUnixSocketClient).mock.calls.at(-1)?.[6] as
            | ((request: any) => Promise<any>)
            | undefined;
        expect(agentApi).toBeTypeOf('function');

        session.sendUserMessage(
            { type: 'text', text: 'run background quick' },
            { permissionMode: 'bypassPermissions' },
        );
        let noticeRequest: SessionRunRequest | undefined;
        for (let attempt = 0; attempt < 600; attempt += 1) {
            noticeRequest = state.mainRequests.find((request) => {
                const user = lastUserMessage(request);
                const text = user ? messageText(user) : '';
                return text.includes('Background process ')
                    && text.includes('exited with code 0')
                    && text.includes('printf bg-done; sleep 3.5; exit 0')
                    && text.includes('bg-done');
            });
            if (noticeRequest) break;
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
        expect(noticeRequest).toBeDefined();
        const noticeUser = lastUserMessage(noticeRequest!);
        expect(noticeUser ? messageText(noticeUser) : '').toContain('TaskOutput');

        let exited: any = null;
        for (let attempt = 0; attempt < 200; attempt += 1) {
            const activity = await agentApi!({ op: 'getActivity' });
            exited = activity?.result?.processes?.find((entry: any) => entry.command === 'printf bg-done; sleep 3.5; exit 0') ?? null;
            if (exited?.status === 'exited') break;
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
        expect(exited).toMatchObject({
            command: 'printf bg-done; sleep 3.5; exit 0',
            status: 'exited',
            exitCode: 0,
        });
    }, 10_000);

    it('tracks Claude Bash background tasks in Agent API activity and stops them by process id', async () => {
        startAgent();
        await waitForReady();
        const agentApi = vi.mocked(startUnixSocketClient).mock.calls.at(-1)?.[6] as
            | ((request: any) => Promise<any>)
            | undefined;
        expect(agentApi).toBeTypeOf('function');

        session.sendUserMessage(
            { type: 'text', text: 'run background claude' },
            { permissionMode: 'bypassPermissions' },
        );
        let running: any = null;
        for (let attempt = 0; attempt < 400; attempt += 1) {
            const answer = await agentApi!({ op: 'getActivity' });
            running = answer?.result?.processes?.find((entry: any) => entry.status === 'running') ?? null;
            if (running) break;
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
        expect(running).toMatchObject({
            agentId: session.sessionId,
            command: 'printf claude-bg; sleep 30',
            status: 'running',
            exitCode: null,
            endedAt: null,
            startedAt: expect.any(Number),
            version: expect.any(String),
        });
        expect(typeof running.id).toBe('string');
        expect((await agentApi!({ op: 'getAgent' })).result.agent.processes).toEqual({ running: 1 });

        const stopped = await agentApi!({ op: 'stopProcess', processId: running.id });
        expect(stopped).toMatchObject({
            ok: true,
            result: { process: { id: running.id, status: 'exited', endedAt: expect.any(Number) } },
        });
        const settled = await agentApi!({ op: 'getActivity' });
        expect(settled.result.processes).toMatchObject([{ id: running.id, status: 'exited' }]);
        expect((await agentApi!({ op: 'getAgent' })).result.agent.processes).toEqual({ running: 0 });
    });

    it('serves /v0/config and returns the official compact response through Agent API ops', async () => {
        vi.mocked(startUnixSocketClient).mockClear();
        vi.mocked(forwardAgentApiEventToDaemon).mockClear();
        startAgent();
        await waitForReady();
        const agentApi = vi.mocked(startUnixSocketClient).mock.calls.at(-1)?.[6] as
            | ((request: any) => Promise<any>)
            | undefined;
        expect(agentApi).toBeTypeOf('function');

        const config = await agentApi!({ op: 'config' });
        expect(config).toMatchObject({
            ok: true,
            result: {
                config: {
                    defaults: {
                        providerId: 'happy',
                        modelId: 'model-a',
                        effort: 'medium',
                        permissionMode: 'auto',
                    },
                    models: {
                        'model-a': {
                            contextWindow: 200_000,
                            autoCompactWindow: 150_000,
                            defaultEffort: 'medium',
                            efforts: ['medium'],
                            name: 'model-a',
                        },
                    },
                    providers: {
                        happy: {
                            enabled: true,
                            type: 'claude',
                            models: [{ enabled: true, id: 'model-a' }],
                        },
                    },
                },
            },
        });

        const patched = await agentApi!({
            op: 'patchConfig',
            body: {
                defaults: { permissionMode: 'workspace_write' },
                node: { name: 'Harness Node' },
                providers: { happy: { enabled: false } },
                settings: { showReasoning: false },
                theme: { accent: '#123456' },
            },
        });
        expect(patched).toMatchObject({
            ok: true,
            result: {
                config: {
                    defaults: { permissionMode: 'workspace_write' },
                    node: { avatar: null, name: 'Harness Node' },
                    providers: { happy: { enabled: false } },
                    settings: { showReasoning: false },
                    theme: { accent: '#123456' },
                },
            },
        });
        expect(await agentApi!({ op: 'config' })).toMatchObject({
            ok: true,
            result: {
                config: {
                    node: { name: 'Harness Node' },
                    providers: { happy: { enabled: false } },
                    settings: { showReasoning: false },
                },
            },
        });
        expect(await agentApi!({ op: 'patchConfig', body: { voice: {} } }))
            .toMatchObject({ ok: false, reason: 'conflict' });
        expect(await agentApi!({ op: 'patchConfig', body: { defaults: { modelId: 'missing' } } }))
            .toMatchObject({ ok: false, reason: 'invalid' });

        const readAgent = await agentApi!({ op: 'getAgent' });
        expect(readAgent).toMatchObject({
            ok: true,
            result: {
                agent: {
                    id: session.sessionId,
                    archivedAt: null,
                    unread: null,
                    version: expect.any(String),
                },
                profiles: [],
            },
        });
        expect(await agentApi!({ op: 'readAgent', body: { mutationId: 'm-read' } }))
            .toMatchObject({ ok: true, result: { agent: { id: session.sessionId, unread: null } } });
        expect(await agentApi!({ op: 'reorderAgent', body: { afterId: null, mutationId: 'm-order' } }))
            .toMatchObject({ ok: true, result: { agent: { orderKey: expect.any(String) } } });
        expect(await agentApi!({ op: 'getActivity' }))
            .toMatchObject({ ok: true, result: { subagents: [], processes: [] } });

        const compacted = await agentApi!({ op: 'compact' });
        expect(compacted.ok).toBe(true);
        const result = compacted.result as any;
        expect(result.agent).toMatchObject({ id: session.sessionId });
        expect(result.run).toMatchObject({
            status: 'running',
            reason: null,
            endedAt: null,
            usage: {},
            costUsd: null,
        });
        expect(result.message).toMatchObject({
            role: 'service',
            runId: result.run.id,
            content: [{
                type: 'compaction',
                status: 'running',
                trigger: 'manual',
            }],
        });
        expect(result.profiles).toEqual([]);
        expect(result.slashCommands).toEqual(expect.arrayContaining([
            expect.objectContaining({ name: 'compact', kind: 'compaction' }),
        ]));

        const events = vi.mocked(forwardAgentApiEventToDaemon).mock.calls
            .map(([event]) => event as any);
        const created = events.find((event) =>
            event?.type === 'message.created'
            && event.payload?.message?.content?.[0]?.type === 'compaction');
        expect(created?.payload.message.id).toBe(result.message.id);
        expect(created?.payload.runId).toBe(result.run.id);
        await waitForCompactionStatus(session, 'completed');
    });

    it('starts local-first when the daemon allows it and answers without waiting for server create', async () => {
        state.api.loadLocalSession = vi.fn(() => ({
            id: 'uid-local-1',
            sessionUid: 'uid-local-1',
            tag: 'tag-local-1',
            site: 'machine-1',
            localFirst: true,
            metadata: {},
            metadataVersion: 0,
            agentState: {},
            agentStateVersion: 0,
            encryptionKey: new Uint8Array(32),
            encryptionVariant: 'legacy' as const,
        }));
        state.api.getOrCreateSession = vi.fn(() => new Promise(() => {}));
        vi.mocked(notifyDaemonSessionStarted).mockClear();
        vi.mocked(startUnixSocketClient).mockClear();

        startAgent('daemon');
        await waitForReady();

        expect(state.api.loadLocalSession).toHaveBeenCalledWith(expect.objectContaining({
            tag: expect.any(String),
            site: 'machine-1',
        }));
        const hello = vi.mocked(startUnixSocketClient).mock.calls.at(-1)?.[0];
        expect(hello).toMatchObject({
            sessionUid: 'uid-local-1',
            localFirst: true,
        });
        expect(hello?.adopted).toBeUndefined();
        expect(vi.mocked(notifyDaemonSessionStarted).mock.calls.at(-1)?.[2]).toMatchObject({
            sessionUid: 'uid-local-1',
            localFirst: true,
        });

        session.sendUserMessage({ type: 'text', text: 'offline' }, { permissionMode: 'bypassPermissions' });
        await waitForText(session, 'offline:model-a');
    });

    it('persists shared drafts through the Agent API with last-write-wins timestamps', async () => {
        startAgent();
        await waitForReady();
        const agentApi = vi.mocked(startUnixSocketClient).mock.calls.at(-1)?.[6] as (request: any) => Promise<any>;
        const mode = {
            providerId: 'happy',
            modelId: 'model-a',
            effort: 'medium',
            serviceTier: null,
            permissionMode: 'auto',
        };
        const initial = await agentApi({ op: 'getDraft' });
        expect(initial).toEqual({ ok: true, result: { draft: null } });
        const saved = await agentApi({ op: 'saveDraft', body: { draft: { text: 'shared text', ...mode }, updatedAt: 120 } });
        expect(saved).toMatchObject({ ok: true, result: { draft: { value: { text: 'shared text' }, updatedAt: 120 } } });
        const stale = await agentApi({ op: 'saveDraft', body: { draft: { text: 'older', ...mode }, updatedAt: 100 } });
        expect(stale).toMatchObject({ ok: true, result: { draft: { value: { text: 'shared text' }, updatedAt: 120 } } });
        const bootstrap = await agentApi({ op: 'bootstrap' });
        expect(bootstrap).toMatchObject({ ok: true, result: { draft: { value: { text: 'shared text' }, updatedAt: 120 } } });
    });

    it('switches canonical providers through Agent API, keeps compatible history and hands off across families', async () => {
        process.env.HAPPY_HARNESS_MULTI_PROVIDER = '1';
        const claudeEnv = (token: string, baseUrl = 'https://example.test') => ({
            ANTHROPIC_MODEL: 'model-a',
            ANTHROPIC_AUTH_TOKEN: token,
            ANTHROPIC_BASE_URL: baseUrl,
        });
        const codexEnv = {
            OPENAI_API_KEY: 'codex-token',
            OPENAI_BASE_URL: 'https://codex.example.test',
            OPENAI_MODEL: 'gpt-5.5',
        };
        const resolvedById: Record<string, any> = {
            'claude-a': { id: 'claude-a', name: 'Claude A', compatibility: { claude: true }, environmentVariables: claudeEnv('token-a') },
            'claude-b': { id: 'claude-b', name: 'Claude B', compatibility: { claude: true }, environmentVariables: claudeEnv('token-b') },
            'claude-c': { id: 'claude-c', name: 'Claude C', compatibility: { claude: true }, environmentVariables: claudeEnv('token-c', 'https://gateway.example.test') },
            'codex-c': { id: 'codex-c', name: 'Codex C', compatibility: { codex: true }, environmentVariables: codexEnv },
            'unavailable-d': {
                id: 'unavailable-d',
                name: 'Unavailable D',
                compatibility: { 'happy-agent': true },
                environmentVariables: { ANTHROPIC_BASE_URL: 'https://unavailable.example.test' },
            },
        };
        vi.mocked(listDaemonProfiles).mockResolvedValue([
            { id: 'claude-a', name: 'Claude A', compatibility: { claude: true } },
            { id: 'claude-b', name: 'Claude B', compatibility: { claude: true } },
            { id: 'claude-c', name: 'Claude C', compatibility: { claude: true } },
            { id: 'codex-c', name: 'Codex C', compatibility: { codex: true } },
            { id: 'unavailable-d', name: 'Unavailable D', compatibility: { 'happy-agent': true } },
        ]);
        vi.mocked(resolveDaemonProfile).mockImplementation(async (id: string) => resolvedById[id] ?? null);
        const baseResolve = state.resolveRuntime!;
        state.resolveRuntime = (env: NodeJS.ProcessEnv) => {
            if (env.OPENAI_API_KEY) {
                const model = env.OPENAI_MODEL?.trim() || 'gpt-5.5';
                return {
                    kind: 'codex',
                    provider: state.mainProvider,
                    model,
                    modelName: model,
                    models: [{
                        providerId: 'happy',
                        id: model,
                        name: model,
                        effortLevels: ['medium'],
                        defaultEffort: 'medium',
                    }],
                    modelOptions: [{ code: 'sol', name: 'Sol', description: null }],
                    defaultModelCode: 'sol',
                    resolveModel: () => model,
                    env,
                    defaultEffort: 'medium',
                };
            }
            return baseResolve(env);
        };
        const mode = (providerId: string) => ({
            providerId,
            modelId: 'default',
            effort: 'medium',
            serviceTier: null,
            permissionMode: 'auto',
        });

        startAgent();
        await waitForReady();
        const agentApi = vi.mocked(startUnixSocketClient).mock.calls.at(-1)?.[6] as (request: any) => Promise<any>;
        expect(agentApi).toBeTypeOf('function');

        const sendViaApi = async (id: string, providerId: string, text: string) => {
            const response = await agentApi({
                op: 'send',
                body: { id, text, delivery: 'queue', mode: mode(providerId) },
            });
            expect(response.ok).toBe(true);
        };

        await sendViaApi('mp-1', 'happy-profile:claude-a', 'provider one');
        await waitForText(session, 'provider one:model-a');
        expect(process.env.ANTHROPIC_AUTH_TOKEN).toBe('token-a');
        expect(session.metadata.currentModelProviderId).toBe('happy-profile:claude-a');

        let config: any;
        await vi.waitFor(async () => {
            const answer = await agentApi({ op: 'config' });
            expect(answer.ok).toBe(true);
            config = answer.result.config;
            expect(Object.keys(config.providers)).toEqual(expect.arrayContaining([
                'happy',
                'happy-profile:claude-a',
                'happy-profile:claude-b',
                'happy-profile:claude-c',
                'happy-profile:codex-c',
                'happy-profile:unavailable-d',
                'happy-smart:claude',
            ]));
        }, { timeout: 5_000 });
        expect(config.capabilities).toEqual(['route-switch', 'context-handoff', 'read-history']);
        expect(config.providers['happy-profile:claude-a']).toMatchObject({
            kind: 'profile',
            profileId: 'claude-a',
            availability: { available: true },
            capabilities: ['route-switch', 'context-handoff', 'read-history'],
        });
        expect(config.providers['happy-profile:unavailable-d']).toMatchObject({
            kind: 'profile',
            profileId: 'unavailable-d',
            availability: { available: false },
        });
        expect(config.providers['happy-profile:unavailable-d'].availability.reason).toContain('credential');
        expect(config.providers['happy-smart:claude']).toMatchObject({
            kind: 'smart_profile',
            memberProfileIds: ['claude-a', 'claude-b', 'claude-c'],
            compatibility: 'claude',
        });
        expect(JSON.stringify(config)).not.toContain('token-a');
        expect(JSON.stringify(config)).not.toContain('token-b');
        expect(JSON.stringify(config)).not.toContain('codex-token');

        // Same-family provider switch: fresh provider session, durable history preserved.
        const sessionsBeforeCompatible = state.providerSessionOptions.length;
        await sendViaApi('mp-2', 'happy-profile:claude-b', 'provider two');
        await waitForText(session, 'provider two:model-a');
        expect(process.env.ANTHROPIC_AUTH_TOKEN).toBe('token-b');
        expect(state.providerSessionOptions.length).toBeGreaterThan(sessionsBeforeCompatible);
        expect(session.metadata.currentModelProviderId).toBe('happy-profile:claude-b');
        expect(session.metadata.profileId).toBe('claude-b');
        const compatibleRequest = state.mainRequests.at(-1)!;
        expect(compatibleRequest.context.messages.some((message: any) =>
            message.role === 'user' && messageText(message).includes('provider one'))).toBe(true);
        const compatibleSystemText = compatibleRequest.context.messages
            .filter((message: any) => message.role === 'system')
            .flatMap((message: any) => message.content.map((block: any) => block.text ?? ''))
            .join('\n');
        expect(compatibleSystemText).not.toContain('<model-switch-history-context>');
        expect(session.envelopes.filter((envelope) =>
            envelope.role === 'agent' && envelope.ev?.t === 'configuration').at(-1)?.ev.changes)
            .toEqual(expect.arrayContaining([
                { field: 'provider', before: 'happy-profile:claude-a', after: 'happy-profile:claude-b' },
                { field: 'profile', before: 'claude-a', after: 'claude-b' },
            ]));

        // Same-family account on another endpoint also keeps context (native transcript family),
        // while the route still updates to the new account.
        const sessionsBeforeEndpointMove = state.providerSessionOptions.length;
        await sendViaApi('mp-2b', 'happy-profile:claude-c', 'provider two b');
        await waitForText(session, 'provider two b:model-a');
        expect(process.env.ANTHROPIC_AUTH_TOKEN).toBe('token-c');
        expect(process.env.ANTHROPIC_BASE_URL).toBe('https://gateway.example.test');
        expect(state.providerSessionOptions.length).toBeGreaterThan(sessionsBeforeEndpointMove);
        const movedRequest = state.mainRequests.at(-1)!;
        expect(movedRequest.context.messages.some((message: any) =>
            message.role === 'user' && messageText(message).includes('provider two'))).toBe(true);
        const movedSystemText = movedRequest.context.messages
            .filter((message: any) => message.role === 'system')
            .flatMap((message: any) => message.content.map((block: any) => block.text ?? ''))
            .join('\n');
        expect(movedSystemText).not.toContain('<model-switch-history-context>');

        // Cross-family switch: durable history is cleared, handoff injected, notice emitted.
        const sessionsBeforeReset = state.providerSessionOptions.length;
        await sendViaApi('mp-3', 'happy-profile:codex-c', 'provider three');
        await waitForText(session, 'provider three:gpt-5.5');
        expect(process.env.OPENAI_API_KEY).toBe('codex-token');
        expect(state.providerSessionOptions.length).toBeGreaterThan(sessionsBeforeReset);
        expect(session.metadata.currentModelProviderId).toBe('happy-profile:codex-c');
        const resetRequest = state.mainRequests.at(-1)!;
        const resetSystemText = resetRequest.context.messages
            .filter((message: any) => message.role === 'system')
            .flatMap((message: any) => message.content.map((block: any) => block.text ?? ''))
            .join('\n');
        expect(resetSystemText).toContain('<model-switch-history-context>');
        expect(resetSystemText).toContain('read_agent_history');
        expect(resetRequest.context.messages
            .filter((message: any) => message.role === 'user')
            .map((message: any) => messageText(message)))
            .toEqual(['provider three']);
        expect(state.providerSessionOptions.at(-1)?.tools?.some((tool: any) => tool.name === 'read_agent_history'))
            .toBe(true);
        const resetNotice = session.envelopes.find((envelope) =>
            envelope.role === 'agent'
            && envelope.ev?.t === 'service'
            && /Provider context was reset/.test(String(envelope.ev.text)));
        expect(resetNotice).toBeDefined();
        expect(resetNotice?.turn).toBeTruthy();
        const resetTurnEnd = session.envelopes.find((envelope) =>
            envelope.role === 'agent'
            && envelope.ev?.t === 'turn-end'
            && envelope.turn === resetNotice?.turn);
        expect(resetTurnEnd).toBeDefined();
        expect(session.envelopes.indexOf(resetNotice!)).toBeLessThan(session.envelopes.indexOf(resetTurnEnd!));

        // An unavailable provider is rejected before the message enters the session log and
        // leaves the active route untouched.
        const deliverSpy = vi.spyOn(session, 'deliverApiUserMessage');
        const requestsBeforeUnavailable = state.mainRequests.length;
        const unavailableResponse = await agentApi({
            op: 'send',
            body: {
                id: 'mp-unavailable',
                text: 'must not be delivered',
                delivery: 'queue',
                mode: mode('happy-profile:unavailable-d'),
            },
        });
        expect(unavailableResponse).toMatchObject({ ok: false, reason: 'invalid' });
        expect(unavailableResponse.error).toMatch(/Provider "Unavailable D" is unavailable/);
        expect(deliverSpy).not.toHaveBeenCalled();
        deliverSpy.mockRestore();
        expect(state.mainRequests).toHaveLength(requestsBeforeUnavailable);
        expect(session.metadata.currentModelProviderId).toBe('happy-profile:codex-c');
        expect(await agentApi({ op: 'getMode' })).toMatchObject({
            ok: true,
            result: { mode: { providerId: 'happy-profile:codex-c' } },
        });
    });

    it('rejects a Smart Profile with no available member before delivery', async () => {
        process.env.HAPPY_HARNESS_MULTI_PROVIDER = '1';
        delete process.env.HAPPY_INITIAL_PROFILE_ID;
        delete process.env.HAPPY_PROFILE_ENV_KEYS;
        vi.mocked(listDaemonProfiles).mockResolvedValue([
            { id: 'claude-missing-a', name: 'Claude Missing A', compatibility: { claude: true } },
            { id: 'claude-missing-b', name: 'Claude Missing B', compatibility: { claude: true } },
        ]);
        vi.mocked(resolveDaemonProfile).mockImplementation(async (id: string) => ({
            id,
            name: id === 'claude-missing-a' ? 'Claude Missing A' : 'Claude Missing B',
            compatibility: { claude: true },
            environmentVariables: { ANTHROPIC_BASE_URL: 'https://missing.example.test' },
        }));

        startAgent();
        await waitForReady();
        // One successful legacy turn builds the provider catalog from the vault above.
        session.sendUserMessage(
            { type: 'text', text: 'warm smart catalog' },
            { permissionMode: 'full_access' },
        );
        await waitForText(session, 'warm smart catalog:model-a');

        const agentApi = vi.mocked(startUnixSocketClient).mock.calls.at(-1)?.[6] as
            | ((request: any) => Promise<any>)
            | undefined;
        expect(agentApi).toBeTypeOf('function');
        let config: any;
        await vi.waitFor(async () => {
            const answer = await agentApi!({ op: 'config' });
            expect(answer.ok).toBe(true);
            config = answer.result.config;
            expect(config.providers['happy-smart:claude']?.availability?.available).toBe(false);
        }, { timeout: 5_000 });
        expect(config.providers['happy-smart:claude'].availability.reason)
            .toBe('No available profile in this Smart Profile.');

        const deliverSpy = vi.spyOn(session, 'deliverApiUserMessage');
        const requestsBefore = state.mainRequests.length;
        const modeBefore = await agentApi!({ op: 'getMode' });
        const rejected = await agentApi!({
            op: 'send',
            body: {
                id: 'smart-unavailable-1',
                text: 'must not be delivered',
                delivery: 'queue',
                mode: {
                    providerId: 'happy-smart:claude',
                    modelId: 'opus',
                    effort: 'medium',
                    serviceTier: null,
                    permissionMode: 'full_access',
                },
            },
        });
        expect(rejected).toMatchObject({ ok: false, reason: 'invalid' });
        expect(rejected.error).toContain('No available profile in this Smart Profile.');
        expect(deliverSpy).not.toHaveBeenCalled();
        deliverSpy.mockRestore();
        expect(state.mainRequests).toHaveLength(requestsBefore);
        expect(await agentApi!({ op: 'getMode' })).toEqual(modeBefore);
    });

    it('switches provider on a failed turn through Agent API and ignores duplicate mutations', async () => {
        const claudeEnv = (token: string) => ({
            ANTHROPIC_MODEL: 'model-a',
            ANTHROPIC_AUTH_TOKEN: token,
            ANTHROPIC_BASE_URL: 'https://example.test',
        });
        vi.mocked(listDaemonProfiles).mockResolvedValue([
            { id: 'claude-a', name: 'Claude A', compatibility: { claude: true } },
            { id: 'claude-b', name: 'Claude B', compatibility: { claude: true } },
        ]);
        vi.mocked(resolveDaemonProfile).mockImplementation(async (id: string) => id === 'claude-a'
            ? { id, name: 'Claude A', compatibility: { claude: true }, environmentVariables: claudeEnv('token-a') }
            : id === 'claude-b'
                ? { id, name: 'Claude B', compatibility: { claude: true }, environmentVariables: claudeEnv('token-b') }
                : null);
        startAgent();
        await waitForReady();
        const agentApi = vi.mocked(startUnixSocketClient).mock.calls.at(-1)?.[6] as (request: any) => Promise<any>;
        const mode = {
            providerId: 'happy-profile:claude-a',
            modelId: 'default',
            effort: 'medium',
            serviceTier: null,
            permissionMode: 'auto',
        };
        await agentApi({
            op: 'send',
            body: { id: 'fail-switch-1', text: 'fail once', delivery: 'queue', mode },
        });
        const started = Date.now();
        while (!session.envelopes.some((envelope) =>
            envelope.role === 'agent' && envelope.ev?.t === 'service' && envelope.ev.text.includes('provider refused'))) {
            if (Date.now() - started > 5_000) throw new Error('failure service event did not arrive');
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
        const previousRequests = state.mainRequests.length;
        const switched = await agentApi({
            op: 'switchAndContinue',
            messageId: 'failure-switch-api-1',
            body: {
                providerId: 'happy-profile:claude-b',
                modelId: 'default',
                model: 'Default',
                mutationId: 'mutation-switch-1',
            },
        });
        expect(switched.ok).toBe(true);
        await waitForText(session, 'fail once:model-a');
        expect(process.env.ANTHROPIC_AUTH_TOKEN).toBe('token-b');
        expect(session.metadata).toMatchObject({
            currentModelProviderId: 'happy-profile:claude-b',
            profileId: 'claude-b',
        });
        expect(session.metadata.failureResolutions?.['failure-switch-api-1']).toMatchObject({
            action: 'switched',
            model: 'Default',
        });
        await vi.waitFor(() => expect(state.mainRequests.length).toBe(previousRequests + 1));
        const duplicate = await agentApi({
            op: 'switchAndContinue',
            messageId: 'failure-switch-api-1',
            body: {
                providerId: 'happy-profile:claude-b',
                modelId: 'default',
                model: 'Default',
                mutationId: 'mutation-switch-1',
            },
        });
        expect(duplicate.ok).toBe(true);
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(state.mainRequests.length).toBe(previousRequests + 1);
    });

    it('restores the selected provider and Smart Profile tier after a session restart', async () => {
        const claudeEnv = (token: string) => ({
            ANTHROPIC_MODEL: 'model-a',
            ANTHROPIC_AUTH_TOKEN: token,
            ANTHROPIC_BASE_URL: 'https://example.test',
        });
        vi.mocked(listDaemonProfiles).mockResolvedValue([
            { id: 'claude-a', name: 'Claude A', compatibility: { claude: true } },
            { id: 'claude-b', name: 'Claude B', compatibility: { claude: true } },
        ]);
        vi.mocked(resolveDaemonProfile).mockImplementation(async (id: string) => id === 'claude-a'
            ? { id, name: 'Claude A', compatibility: { claude: true }, environmentVariables: claudeEnv('token-a') }
            : id === 'claude-b'
                ? { id, name: 'Claude B', compatibility: { claude: true }, environmentVariables: claudeEnv('token-b') }
                : null);
        vi.mocked(selectDaemonSmartProfileDetailed).mockResolvedValue({
            ok: true,
            selection: {
                groupId: 'happy-smart:claude',
                harness: 'claude',
                tier: 'opus',
                profile: { id: 'claude-a', name: 'Claude A', environmentVariables: claudeEnv('token-a') },
                reason: 'usage',
                blocked: [],
            },
        });
        const resumeTag = 'restore-mode-tag';
        startAgent('terminal', resumeTag);
        await waitForReady();
        const agentApi = vi.mocked(startUnixSocketClient).mock.calls.at(-1)?.[6] as (request: any) => Promise<any>;
        await agentApi({
            op: 'send',
            body: {
                id: 'restore-1',
                text: 'persist my mode',
                delivery: 'queue',
                mode: {
                    providerId: 'happy-smart:claude',
                    modelId: 'opus',
                    effort: 'high',
                    serviceTier: null,
                    permissionMode: 'full_access',
                },
            },
        });
        await waitForText(session, 'persist my mode:model-a');
        // Locate the persisted mode under the generated session tag state directory.
        const stateRoot = join(state.happyHome, 'happy-agent');
        await vi.waitFor(async () => {
            const { readdir } = await import('node:fs/promises');
            const tags = await readdir(stateRoot);
            const candidates = tags.filter((name) => name !== 'main-agent-id');
            expect(candidates.length).toBeGreaterThan(0);
            const found = await Promise.all(candidates.map(async (tag) => {
                try {
                    const raw = JSON.parse(await (await import('node:fs/promises')).readFile(join(stateRoot, tag, 'main-mode.json'), 'utf8'));
                    return raw?.providerId === 'happy-smart:claude' ? raw : null;
                } catch {
                    return null;
                }
            }));
            expect(found.some(Boolean)).toBe(true);
        });
        await session.kill();
        await runPromise.catch(() => undefined);

        state.mainRequests = [];
        state.providerSessionOptions = [];
        state.session = session = new FakeSession();
        delete process.env.HAPPY_INITIAL_SMART_PROFILE_ID;
        delete process.env.HAPPY_INITIAL_PROFILE_ID;
        startAgent('terminal', resumeTag);
        await waitForReady();
        const restartedApi = vi.mocked(startUnixSocketClient).mock.calls.at(-1)?.[6] as (request: any) => Promise<any>;
        expect(await restartedApi({ op: 'getMode' })).toMatchObject({
            ok: true,
            result: {
                mode: {
                    providerId: 'happy-smart:claude',
                    modelId: 'opus',
                    effort: 'high',
                    permissionMode: 'full_access',
                },
            },
        });
        // The onConnect path resolves the restored profile runtime before projecting config.
        const onConnect = vi.mocked(startUnixSocketClient).mock.calls.at(-1)?.[5] as (() => void) | undefined;
        onConnect?.();
        await vi.waitFor(async () => {
            const answer = await restartedApi({ op: 'config' });
            expect(answer.result.config.providers['happy-profile:claude-a']).toMatchObject({
                type: 'claude',
                compatibility: 'claude',
                availability: { available: true },
            });
            expect(answer.result.config.providers.happy).toMatchObject({ type: 'claude' });
            expect(answer.result.config.providers['happy-profile:claude-a'].models?.[0]?.id).toBe('model-a');
        });
    });

    it('routes Smart Profile turns per member while keeping the virtual provider active', async () => {
        process.env.HAPPY_HARNESS_MULTI_PROVIDER = '1';
        const claudeEnv = (token: string) => ({
            ANTHROPIC_MODEL: 'model-a',
            ANTHROPIC_AUTH_TOKEN: token,
            ANTHROPIC_BASE_URL: 'https://example.test',
        });
        const profiles: Record<string, any> = {
            'claude-a': { id: 'claude-a', name: 'Claude A', compatibility: { claude: true }, environmentVariables: claudeEnv('token-a') },
            'claude-b': { id: 'claude-b', name: 'Claude B', compatibility: { claude: true }, environmentVariables: claudeEnv('token-b') },
        };
        vi.mocked(listDaemonProfiles).mockResolvedValue([
            { id: 'claude-a', name: 'Claude A', compatibility: { claude: true } },
            { id: 'claude-b', name: 'Claude B', compatibility: { claude: true } },
        ]);
        vi.mocked(resolveDaemonProfile).mockImplementation(async (id: string) => profiles[id] ?? null);
        vi.mocked(selectDaemonSmartProfileDetailed).mockImplementation(async (request: any) => ({
            ok: true,
            selection: {
                groupId: 'happy-smart:claude',
                harness: 'claude',
                tier: request.tier ?? null,
                profile: {
                    id: request.currentProfileId === 'claude-b' ? 'claude-a' : 'claude-b',
                    name: request.currentProfileId === 'claude-b' ? 'Claude A' : 'Claude B',
                    environmentVariables: claudeEnv(
                        request.currentProfileId === 'claude-b' ? 'token-a' : 'token-b',
                    ),
                },
                reason: 'usage',
                blocked: [],
            },
        }));
        const mode = {
            providerId: 'happy-smart:claude',
            modelId: 'opus',
            effort: 'medium',
            serviceTier: null,
            permissionMode: 'auto',
        };
        startAgent();
        await waitForReady();
        const agentApi = vi.mocked(startUnixSocketClient).mock.calls.at(-1)?.[6] as (request: any) => Promise<any>;

        await agentApi({
            op: 'send',
            body: { id: 'sp-1', text: 'smart one', delivery: 'queue', mode },
        });
        await waitForText(session, 'smart one:model-a');
        expect(vi.mocked(selectDaemonSmartProfileDetailed)).toHaveBeenCalledWith(expect.objectContaining({
            groupId: 'happy-smart:claude',
            harness: 'claude',
            tier: 'opus',
            mode: 'human',
        }));
        expect(process.env.ANTHROPIC_AUTH_TOKEN).toBe('token-b');
        expect(session.metadata).toMatchObject({
            currentModelProviderId: 'happy-smart:claude',
            currentModelCode: 'opus',
            currentSmartProfileId: 'happy-smart:claude',
            profileId: 'claude-b',
        });
        expect(await agentApi({ op: 'getMode' })).toMatchObject({
            ok: true,
            result: {
                mode: {
                    providerId: 'happy-smart:claude',
                    modelId: 'opus',
                },
            },
        });

        await agentApi({
            op: 'send',
            body: { id: 'sp-2', text: 'smart two', delivery: 'queue', mode },
        });
        await waitForText(session, 'smart two:model-a');
        expect(process.env.ANTHROPIC_AUTH_TOKEN).toBe('token-a');
        expect(session.metadata).toMatchObject({
            currentModelProviderId: 'happy-smart:claude',
            currentModelCode: 'opus',
            currentSmartProfileId: 'happy-smart:claude',
            profileId: 'claude-a',
        });
        const secondRequest = state.mainRequests.at(-1)!;
        expect(secondRequest.context.messages.some((message: any) =>
            message.role === 'user' && messageText(message).includes('smart one'))).toBe(true);
        const secondSystemText = secondRequest.context.messages
            .filter((message: any) => message.role === 'system')
            .flatMap((message: any) => message.content.map((block: any) => block.text ?? ''))
            .join('\n');
        expect(secondSystemText).not.toContain('<model-switch-history-context>');
    });
});
