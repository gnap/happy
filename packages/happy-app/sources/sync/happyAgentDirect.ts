/**
 * Kept local rather than imported from `utils/platform`: that module pulls in a native device
 * module at load time, which the node test environment cannot parse. This check is only about
 * the WebView's Tauri bridge.
 */
function isTauriRuntime(): boolean {
    return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

/**
 * A direct path to Happy Agent's own `/v0` API.
 *
 * This is deliberately separate from the App's channel stack. The legacy Happy sync asks a
 * session to carry a conversation; Happy Agent's API carries projects, workspaces, agents,
 * runs, modes and usage natively. The exploration surface under `/dev/agent-direct` uses this
 * module to see what the daemon can do before deciding what to port into the product.
 *
 * The socket and bearer token stay in Rust (`src-tauri/src/happy_agent.rs`); the WebView only
 * names a path.
 */

export type HappyAgentLocalStatus = {
    available: boolean;
    socketPath: string;
    tokenPresent: boolean;
};

export type HappyAgentApiResponse<T> = {
    status: number;
    body: T;
};

export type HappyAgentMode = {
    providerId?: string;
    modelId?: string;
    effort?: string;
    serviceTier?: string | null;
    permissionMode?: string;
};

export type HappyAgentAgent = {
    id: string;
    workspaceId?: string | null;
    parentAgentId?: string | null;
    subtask?: boolean;
    userVisible?: boolean;
    canSendMessages?: boolean;
    title?: string | null;
    titleStatus?: string;
    status?: string;
    statusLine?: string | null;
    lastActivityAt?: number;
    wait?: unknown;
    retrying?: unknown;
    subagents?: { total?: number; running?: number };
    processes?: { running?: number };
    pendingQuestionId?: string | null;
    unread?: number | null;
    subtasks?: HappyAgentAgent[];
    [key: string]: unknown;
};

export type HappyAgentProject = {
    id: string;
    name?: string;
    nameSource?: string;
    compute?: { type?: string; path?: string };
    git?: { branch?: string | null; ahead?: number; behind?: number; detached?: boolean };
    status?: string;
    agents?: HappyAgentAgent[];
    [key: string]: unknown;
};

export type HappyAgentWorkspace = {
    id: string;
    projectId?: string | null;
    parentId?: string | null;
    name?: string;
    kind?: string;
    status?: string;
    compute?: { type?: string; path?: string };
    git?: { branch?: string | null; ahead?: number; behind?: number };
    agents?: HappyAgentAgent[];
    [key: string]: unknown;
};

export type HappyAgentBot = {
    id: string;
    name?: string;
    username?: string;
    status?: string;
    agent?: HappyAgentAgent;
    [key: string]: unknown;
};

export type HappyAgentTask = {
    id: string;
    name?: string;
    status?: string;
    agent?: HappyAgentAgent;
    [key: string]: unknown;
};

export type HappyAgentHealth = {
    healthy?: boolean;
    ready?: boolean;
    status?: string;
    instanceId?: string;
    version?: { protocol?: number; daemon?: string };
    capabilities?: Record<string, unknown>;
    [key: string]: unknown;
};

export type HappyAgentDesktopBootstrap = {
    health?: HappyAgentHealth;
    projects?: HappyAgentProject[];
    workspaces?: HappyAgentWorkspace[];
    bots?: HappyAgentBot[];
    tasks?: HappyAgentTask[];
    archivedAgents?: HappyAgentAgent[];
    cursor?: string;
    [key: string]: unknown;
};

export type HappyAgentConversationMode = {
    providerId?: string;
    modelId?: string;
    effort?: string;
    serviceTier?: string | null;
    permissionMode?: string;
};

export type HappyAgentConversationBootstrap = {
    agent?: HappyAgentAgent;
    mode?: HappyAgentConversationMode;
    context?: {
        contextTokens?: number;
        contextWindow?: number;
        providerId?: string;
        modelId?: string;
        approximate?: boolean;
    };
    usage?: Record<string, unknown>;
    draft?: { value?: string | null; updatedAt?: number | null };
    pending?: Array<Record<string, unknown>>;
    profiles?: unknown[];
    slashCommands?: Array<{ name?: string; description?: string }>;
    subagents?: unknown[];
    processes?: unknown[];
    cursor?: string;
    [key: string]: unknown;
};

export type HappyAgentMessageBlock = {
    type: string;
    text?: string;
    name?: string;
    status?: string;
    arguments?: unknown;
    result?: unknown;
    presentation?: Record<string, unknown>;
    [key: string]: unknown;
};

export type HappyAgentMessage = {
    id: string;
    role: string;
    createdAt?: number;
    content?: HappyAgentMessageBlock[];
    mode?: HappyAgentMode;
    [key: string]: unknown;
};

export type HappyAgentRun = {
    id: string;
    status?: string;
    reason?: string | null;
    startedAt?: number;
    endedAt?: number | null;
    messages?: HappyAgentMessage[];
    [key: string]: unknown;
};

export type HappyAgentMessagesPage = {
    runs?: HappyAgentRun[];
    hasMore?: boolean;
    cursor?: string;
};

export type HappyAgentSendResult = {
    message?: HappyAgentMessage;
    cursor?: string;
};

export class HappyAgentDirectUnavailable extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'HappyAgentDirectUnavailable';
    }
}

export class HappyAgentDirectError extends Error {
    readonly status?: number;
    readonly body?: unknown;

    constructor(message: string, options?: { status?: number; body?: unknown }) {
        super(message);
        this.name = 'HappyAgentDirectError';
        this.status = options?.status;
        this.body = options?.body;
    }
}

export function isHappyAgentDirectAvailable(): boolean {
    return isTauriRuntime();
}

export async function getHappyAgentLocalStatus(): Promise<HappyAgentLocalStatus> {
    if (!isTauriRuntime()) {
        throw new HappyAgentDirectUnavailable('The direct Happy Agent path is available in the Tauri desktop app.');
    }
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<HappyAgentLocalStatus>('happy_agent_local_status');
}

/** One `/v0` request. A non-2xx answer is returned, not thrown: the explorer shows it. */
export async function requestHappyAgent<T = unknown>(
    path: string,
    options?: { method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'; body?: unknown },
): Promise<HappyAgentApiResponse<T>> {
    if (!isTauriRuntime()) {
        throw new HappyAgentDirectUnavailable('The direct Happy Agent path is available in the Tauri desktop app.');
    }
    const { invoke } = await import('@tauri-apps/api/core');
    try {
        return await invoke<HappyAgentApiResponse<T>>('happy_agent_local_request', {
            method: options?.method ?? 'GET',
            path,
            body: options?.body ?? null,
        });
    } catch (error) {
        throw new HappyAgentDirectError(
            typeof error === 'string' ? error : error instanceof Error ? error.message : 'Happy Agent request failed',
        );
    }
}

function bodyError(response: HappyAgentApiResponse<unknown>): string {
    const body = response.body;
    if (body && typeof body === 'object') {
        const record = body as Record<string, unknown>;
        if (typeof record.error === 'string') {
            return record.error;
        }
        if (typeof record.message === 'string') {
            return record.message;
        }
    }
    return JSON.stringify(body);
}

async function getBody<T>(path: string, label: string): Promise<T> {
    const response = await requestHappyAgent<T>(path);
    if (response.status < 200 || response.status >= 300) {
        throw new HappyAgentDirectError(
            `${label} answered ${response.status}: ${bodyError(response)}`,
            { status: response.status, body: response.body },
        );
    }
    return response.body;
}

export async function fetchHappyAgentDesktopBootstrap(): Promise<HappyAgentDesktopBootstrap> {
    return await getBody<HappyAgentDesktopBootstrap>('/v0/bootstrap/desktop', 'Desktop bootstrap');
}

export async function fetchHappyAgentConversationBootstrap(agentId: string): Promise<HappyAgentConversationBootstrap> {
    return await getBody<HappyAgentConversationBootstrap>(
        `/v0/agents/${encodeURIComponent(agentId)}/bootstrap`,
        'Agent bootstrap',
    );
}

export async function fetchHappyAgentMessages(
    agentId: string,
    options?: { limit?: number; omitToolData?: boolean },
): Promise<HappyAgentMessagesPage> {
    const limit = options?.limit ?? 20;
    const omit = options?.omitToolData ?? true;
    return await getBody<HappyAgentMessagesPage>(
        `/v0/agents/${encodeURIComponent(agentId)}/messages?limit=${limit}&omitToolData=${omit}`,
        'Agent messages',
    );
}

/**
 * Sends through Happy Agent's own endpoint. The mode must be the one the daemon publishes for
 * this agent (or another catalog selection); the API validates it against the live catalog.
 */
export async function sendHappyAgentMessage(
    agentId: string,
    text: string,
    mode: HappyAgentConversationMode,
): Promise<HappyAgentSendResult> {
    if (!mode.providerId || !mode.modelId || !mode.effort || !mode.permissionMode) {
        throw new HappyAgentDirectError('The agent bootstrap did not publish a complete mode for this message.');
    }
    const response = await requestHappyAgent<HappyAgentSendResult>(
        `/v0/agents/${encodeURIComponent(agentId)}/send`,
        {
            method: 'POST',
            body: {
                text,
                clientMetadata: { composer: 'happy-app-direct' },
                delivery: 'queue',
                profile: null,
                mode: {
                    providerId: mode.providerId,
                    modelId: mode.modelId,
                    effort: mode.effort,
                    serviceTier: mode.serviceTier ?? null,
                    permissionMode: mode.permissionMode,
                },
            },
        },
    );
    if (response.status < 200 || response.status >= 300) {
        throw new HappyAgentDirectError(
            `Send answered ${response.status}: ${bodyError(response)}`,
            { status: response.status, body: response.body },
        );
    }
    return response.body;
}

export type HappyAgentAgentSource = {
    agent: HappyAgentAgent;
    project?: HappyAgentProject;
    workspace?: HappyAgentWorkspace;
    source: 'project' | 'workspace' | 'bot' | 'task';
};

/**
 * Every active agent the desktop bootstrap names, once, with the container that owns it.
 * A root agent appears in both its project and root workspace; the project wins for the label.
 */
export function collectHappyAgentSources(bootstrap: HappyAgentDesktopBootstrap | null): HappyAgentAgentSource[] {
    if (!bootstrap) {
        return [];
    }
    const found = new Map<string, HappyAgentAgentSource>();
    const add = (source: HappyAgentAgentSource) => {
        if (!found.has(source.agent.id)) {
            found.set(source.agent.id, source);
        }
    };
    for (const project of bootstrap.projects ?? []) {
        for (const agent of project.agents ?? []) {
            add({ agent, project, source: 'project' });
        }
    }
    const projects = new Map((bootstrap.projects ?? []).map((project) => [project.id, project]));
    for (const workspace of bootstrap.workspaces ?? []) {
        const project = workspace.projectId ? projects.get(workspace.projectId) : undefined;
        for (const agent of workspace.agents ?? []) {
            add({ agent, project, workspace, source: 'workspace' });
        }
    }
    for (const bot of bootstrap.bots ?? []) {
        if (bot.agent) {
            add({ agent: bot.agent, source: 'bot' });
        }
    }
    for (const task of bootstrap.tasks ?? []) {
        if (task.agent) {
            add({ agent: task.agent, source: 'task' });
        }
    }
    return [...found.values()];
}
