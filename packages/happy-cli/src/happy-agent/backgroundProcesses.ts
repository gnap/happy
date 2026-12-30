/**
 * Background process registry for one Happy Harness session process.
 *
 * A tool call can yield while its command is still running (the Codex `exec_command` surface
 * returns a session id). Those commands are the agent's background processes: clients list them
 * through `GET /v0/agents/:id/activity`, observe `process.started` / `process.exited`, and stop
 * one through `DELETE /v0/agents/:id/processes/:processId`. The registry keeps finished rows as
 * bounded history, mirroring the official Agent API's `BackgroundProcess` shape.
 */

export type AgentApiBackgroundProcess = {
    id: string;
    agentId: string;
    command: string;
    status: 'running' | 'exited';
    exitCode: number | null;
    version: string;
    startedAt: number;
    endedAt: number | null;
};

export type HappyHarnessProcessOutputDetail = {
    stdout?: string;
    stderr?: string;
};

export type HappyHarnessProcessStartInput = {
    id: string;
    /** The Agent Base id from the tool context; the registry maps it to an Agent API id. */
    agentIdRaw?: string;
    command: string;
    startedAt: number;
    stop?: () => Promise<{ exitCode: number | null; endedAt?: number }>;
    /** Captures the process output at exit for the agent's completion notice. */
    readOutput?: () => HappyHarnessProcessOutputDetail;
};

export type HappyHarnessProcessExitInput = {
    id: string;
    exitCode: number | null;
    endedAt: number;
};

/** The narrow surface the tool layer sees; the registry owns everything else. */
export type HappyHarnessBackgroundProcesses = {
    started(input: HappyHarnessProcessStartInput): void;
    exited(input: HappyHarnessProcessExitInput): void;
};

export type HappyHarnessProcessRegistryOptions = {
    now?: () => number;
    /** Map Agent Base's internal main-agent id to the Agent API's session id. */
    resolveAgentId?: (rawAgentId: string | undefined) => string;
    maxProcesses?: number;
    onStarted?: (process: AgentApiBackgroundProcess) => void;
    onExited?: (
        process: AgentApiBackgroundProcess,
        previousVersion: string,
        changes: Partial<AgentApiBackgroundProcess>,
        output?: HappyHarnessProcessOutputDetail,
    ) => void;
};

type ProcessRecord = {
    process: AgentApiBackgroundProcess;
    stop?: () => Promise<{ exitCode: number | null; endedAt?: number }>;
    readOutput?: () => HappyHarnessProcessOutputDetail;
};

export class HappyHarnessProcessRegistry implements HappyHarnessBackgroundProcesses {
    private readonly records = new Map<string, ProcessRecord>();
    private readonly now: () => number;
    private readonly maxProcesses: number;
    private versionCounter = 0;

    constructor(private readonly options: HappyHarnessProcessRegistryOptions = {}) {
        this.now = options.now ?? Date.now;
        this.maxProcesses = Math.max(1, options.maxProcesses ?? 200);
    }

    private nextVersion(at = this.now()): string {
        return `${String(at).padStart(13, '0')}-${String(++this.versionCounter).padStart(4, '0')}`;
    }

    private enforceCap(): void {
        if (this.records.size <= this.maxProcesses) return;
        for (const [id, record] of this.records) {
            if (this.records.size <= this.maxProcesses) break;
            if (record.process.status !== 'running') this.records.delete(id);
        }
    }

    started(input: HappyHarnessProcessStartInput): void {
        const existing = this.records.get(input.id);
        if (existing?.process.status === 'running') return;
        const agentId = this.options.resolveAgentId?.(input.agentIdRaw)
            ?? input.agentIdRaw
            ?? 'unknown';
        const process: AgentApiBackgroundProcess = {
            id: input.id,
            agentId,
            command: input.command,
            status: 'running',
            exitCode: null,
            version: this.nextVersion(input.startedAt),
            startedAt: input.startedAt,
            endedAt: null,
        };
        this.records.set(input.id, {
            process,
            ...(input.stop ? { stop: input.stop } : {}),
            ...(input.readOutput ? { readOutput: input.readOutput } : {}),
        });
        this.enforceCap();
        this.options.onStarted?.(process);
    }

    exited(input: HappyHarnessProcessExitInput): void {
        const record = this.records.get(input.id);
        if (!record || record.process.status === 'exited') return;
        const previousVersion = record.process.version;
        const endedAt = input.endedAt ?? this.now();
        const output = record.readOutput?.();
        const next: AgentApiBackgroundProcess = {
            ...record.process,
            status: 'exited',
            exitCode: input.exitCode,
            version: this.nextVersion(endedAt),
            endedAt,
        };
        this.records.set(input.id, { process: next });
        this.options.onExited?.(next, previousVersion, {
            status: 'exited',
            exitCode: next.exitCode,
            endedAt,
        }, output);
    }

    get(id: string): AgentApiBackgroundProcess | undefined {
        return this.records.get(id)?.process;
    }

    /** Newest first. Without an agent filter this returns the whole session's processes. */
    list(agentId?: string): AgentApiBackgroundProcess[] {
        return [...this.records.values()]
            .map((record) => record.process)
            .filter((process) => agentId === undefined || process.agentId === agentId)
            .sort((left, right) => right.startedAt - left.startedAt || right.id.localeCompare(left.id));
    }

    runningCount(agentId?: string): number {
        return this.list(agentId).filter((process) => process.status === 'running').length;
    }

    async stop(id: string, agentId?: string): Promise<AgentApiBackgroundProcess> {
        const record = this.records.get(id);
        if (!record || (agentId !== undefined && record.process.agentId !== agentId)) {
            throw new Error(`Unknown process ${id}.`);
        }
        if (record.process.status !== 'running') return record.process;
        if (!record.stop) throw new Error(`Process ${id} cannot be stopped.`);
        const outcome = await record.stop();
        if (this.records.get(id)?.process.status === 'running') {
            this.exited({
                id,
                exitCode: outcome.exitCode,
                endedAt: outcome.endedAt ?? this.now(),
            });
        }
        return this.records.get(id)?.process ?? record.process;
    }
}
