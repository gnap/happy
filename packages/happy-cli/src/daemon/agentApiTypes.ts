/** Request/response protocol between the daemon HTTP routes and a live Happy Harness process. */
export type AgentApiRequest =
  | { op: 'bootstrap'; subagent?: string }
  | { op: 'messages'; before?: string; after?: string; limit?: number; omitToolData?: boolean; subagent?: string }
  | { op: 'send'; body: unknown; subagent?: string }
  | { op: 'answerQuestion'; body: unknown; subagent?: string }
  | { op: 'abort'; subagent?: string; expectedRunId?: string }
  | { op: 'getDraft'; subagent?: string }
  | { op: 'saveDraft'; body: unknown; subagent?: string }
  | { op: 'getMode'; subagent?: string }
  | { op: 'getPendingQuestion'; subagent?: string }
  | { op: 'retryFailedTurn'; subagent?: string; messageId: string; body?: unknown }
  | { op: 'switchAndContinue'; subagent?: string; messageId: string; body?: unknown }
  | { op: 'config' }
  | { op: 'patchConfig'; body: unknown }
  | { op: 'getAgent'; subagent?: string }
  | { op: 'readAgent'; body?: unknown; subagent?: string }
  | { op: 'archiveAgent'; body?: unknown; subagent?: string }
  | { op: 'unarchiveAgent'; body?: unknown; subagent?: string }
  | { op: 'reorderAgent'; body: unknown; subagent?: string }
  | { op: 'reorderSubtask'; body: unknown; subagent?: string }
  | { op: 'getActivity'; subagent?: string }
  | { op: 'getUsage'; subagent?: string }
  | { op: 'stopProcess'; processId: string; subagent?: string }
  | { op: 'compact'; subagent?: string }
  | { op: 'invokeSlashCommand'; name: string; body: unknown; subagent?: string };

export type AgentApiResponse =
  | { ok: true; result?: unknown }
  | { ok: false; error: string; reason?: 'absent' | 'conflict' | 'forbidden' | 'timeout' | 'unsupported' | 'error' | 'invalid' };
