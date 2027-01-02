/**
 * Antigravity runs shell commands asynchronously when they outlive `WaitMsBeforeAsync`.
 *
 * ACP keeps the tool call open until the command finishes, so the only structured field that
 * distinguishes a background command from a synchronous one is the raw input's wait threshold.
 * The App draws background work from `agentState.backgroundTasks`; this tracker publishes a
 * shell task once execution actually starts and outlives that threshold, and removes it when
 * the tool call finishes. A call waiting for permission (`pending`) is not running and must not
 * be counted as background work.
 */

export type AntigravityBackgroundTask = {
  id: string;
  type: 'shell';
  status: 'running';
  description: string;
  command?: string;
  startedAt: number;
};

type Entry = {
  id: string;
  description: string;
  command: string;
  waitMs: number;
  pending: boolean;
  startedAt?: number;
  timer?: ReturnType<typeof setTimeout>;
  published: boolean;
};

export class AntigravityBackgroundTasks {
  private readonly entries = new Map<string, Entry>();
  private publishedJson = '[]';

  constructor(
    private readonly publish: (tasks: AntigravityBackgroundTask[]) => void,
    private readonly now: () => number = Date.now,
  ) {}

  noteToolCall(callId: string, args: Record<string, unknown>, status?: string): void {
    const command = typeof args['CommandLine'] === 'string' ? args['CommandLine'].trim() : '';
    const waitMs = args['WaitMsBeforeAsync'];
    if (!command || typeof waitMs !== 'number' || !Number.isFinite(waitMs) || waitMs < 0) {
      return;
    }
    const summary = typeof args['toolSummary'] === 'string' ? args['toolSummary'].trim() : '';
    const entry: Entry = {
      id: `tool:${callId}`,
      description: summary || command,
      command,
      waitMs,
      pending: status === 'pending',
      published: false,
    };
    this.entries.set(callId, entry);
    if (status !== 'pending') {
      this.start(callId);
    }
  }

  noteStatus(callId: string, status: string): void {
    const entry = this.entries.get(callId);
    if (!entry) return;
    if (status === 'pending') {
      entry.pending = true;
      this.cancelTimer(entry);
      if (!entry.published) {
        entry.startedAt = undefined;
      }
      return;
    }
    if (status === 'in_progress') {
      entry.pending = false;
      this.start(callId);
      return;
    }
    if (status === 'completed' || status === 'failed' || status === 'cancelled') {
      this.finish(callId);
    }
  }

  noteToolResult(callId: string): void {
    this.finish(callId);
  }

  /** Drop every task and timer; used when the backend is replaced or the session exits. */
  clear(): void {
    for (const entry of this.entries.values()) {
      this.cancelTimer(entry);
    }
    this.entries.clear();
    if (this.publishedJson !== '[]') {
      this.publishAll();
    }
  }

  private start(callId: string): void {
    const entry = this.entries.get(callId);
    if (!entry || entry.pending || entry.startedAt !== undefined || entry.timer || entry.published) {
      return;
    }
    entry.startedAt = this.now();
    if (entry.waitMs === 0) {
      this.publishEntry(entry);
      return;
    }
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      if (!this.entries.has(callId) || entry.pending) return;
      this.publishEntry(entry);
    }, entry.waitMs);
    entry.timer.unref?.();
  }

  private publishEntry(entry: Entry): void {
    if (entry.published) return;
    entry.published = true;
    this.publishAll();
  }

  private finish(callId: string): void {
    const entry = this.entries.get(callId);
    if (!entry) return;
    this.cancelTimer(entry);
    this.entries.delete(callId);
    if (entry.published) {
      this.publishAll();
    }
  }

  private cancelTimer(entry: Entry): void {
    if (!entry.timer) return;
    clearTimeout(entry.timer);
    entry.timer = undefined;
  }

  /** The tasks currently published as running (for an agent-state reset after adoption). */
  tasks(): AntigravityBackgroundTask[] {
    return [...this.entries.values()]
      .filter((entry) => entry.published && entry.startedAt !== undefined)
      .map((entry) => ({
        id: entry.id,
        type: 'shell' as const,
        status: 'running' as const,
        description: entry.description,
        ...(entry.command ? { command: entry.command } : {}),
        startedAt: entry.startedAt!,
      }))
      .sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id));
  }

  private publishAll(): void {
    const tasks = this.tasks();
    const json = JSON.stringify(tasks);
    if (json === this.publishedJson) return;
    this.publishedJson = json;
    this.publish(tasks);
  }
}
