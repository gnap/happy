/** Request/response protocol between the daemon HTTP routes and a live Happy Harness process. */
export type AgentApiRequest =
  | { op: 'bootstrap' }
  | { op: 'messages'; before?: string; after?: string; limit?: number; omitToolData?: boolean }
  | { op: 'send'; body: unknown }
  | { op: 'answerQuestion'; body: unknown }
  | { op: 'abort' };

export type AgentApiResponse =
  | { ok: true; result?: unknown }
  | { ok: false; error: string; reason?: 'absent' | 'forbidden' | 'timeout' | 'error' | 'invalid' };
