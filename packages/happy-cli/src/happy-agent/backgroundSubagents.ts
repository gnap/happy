/**
 * Tracks asynchronous sub-agents launched by the Happy Agent harness.
 *
 * `create_agent` returns before the child finishes (matching upstream Happy Agent). This tracker
 * keeps the latest status/output per child id, owns the abort callbacks so a session abort can
 * stop every running child, and runs the completion path in a fixed order: report the outcome to
 * the parent, clean up the child agent, and only then notify the main agent (unless the session
 * is shutting down). Those ordering and cap rules are unit-tested here instead of being buried
 * in the runner's tool closure.
 */

export type BackgroundSubagentStatus = 'running' | 'completed' | 'failed' | 'interrupted';

export type BackgroundSubagentRecord = {
    id: string;
    harness: string;
    model: string;
    description: string;
    status: BackgroundSubagentStatus;
    output?: string;
    error?: string;
    startedAt: number;
    updatedAt: number;
};

export type BackgroundSubagentNotification = {
    id: string;
    harness: string;
    status: BackgroundSubagentStatus;
    output?: string;
    error?: string;
};

export interface BackgroundSubagentTask {
    /** The initial record; its status and timestamps are updated as the task runs. */
    record: BackgroundSubagentRecord;
    run: () => Promise<string>;
    succeed: (output: string) => void;
    fail: (error: unknown, aborted: boolean) => Error;
    cleanup: () => Promise<void>;
    wasAbortedByCaller: () => boolean;
    shouldNotify: () => boolean;
    notify: (notification: BackgroundSubagentNotification) => void;
}

export class BackgroundSubagents {
    private readonly records = new Map<string, BackgroundSubagentRecord>();
    private readonly aborters = new Map<string, () => void>();

    constructor(
        private readonly maxRecords = 100,
        private readonly now: () => number = () => Date.now(),
    ) {}

    registerAborter(id: string, abort: () => void): void {
        this.aborters.set(id, abort);
    }

    abortAll(): void {
        for (const abort of this.aborters.values()) {
            abort();
        }
    }

    get(id: string): BackgroundSubagentRecord | undefined {
        return this.records.get(id);
    }

    list(): BackgroundSubagentRecord[] {
        return [...this.records.values()];
    }

    /** Start the async completion path and return immediately. */
    start(task: BackgroundSubagentTask): void {
        const record = task.record;
        this.records.set(record.id, record);
        if (this.records.size > this.maxRecords) {
            const oldest = this.records.values().next().value;
            if (oldest) this.records.delete(oldest.id);
        }
        void (async () => {
            let status: BackgroundSubagentStatus = 'completed';
            let output: string | undefined;
            let errorText: string | undefined;
            try {
                output = await task.run();
                task.succeed(output);
                record.output = output;
            } catch (error) {
                const aborted = task.wasAbortedByCaller();
                const normalized = task.fail(error, aborted);
                status = aborted ? 'interrupted' : 'failed';
                errorText = normalized.message;
                record.error = errorText;
            } finally {
                record.status = status;
                record.updatedAt = this.now();
                this.aborters.delete(record.id);
                await task.cleanup();
                if (task.shouldNotify()) {
                    task.notify({
                        id: record.id,
                        harness: record.harness,
                        status,
                        ...(output !== undefined ? { output } : {}),
                        ...(errorText !== undefined ? { error: errorText } : {}),
                    });
                }
            }
        })();
    }
}
