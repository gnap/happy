/**
 * HTTP control server for daemon management
 * Provides endpoints for listing sessions, stopping sessions, and daemon shutdown
 */

import fastify, { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { serializerCompiler, validatorCompiler, ZodTypeProvider } from 'fastify-type-provider-zod';
import { logger } from '@/ui/logger';
import { Metadata } from '@/api/types';
import { TrackedSession, type SessionLifecycleResult, type SessionWebhookIdentity } from './types';
import { SpawnSessionOptions, SpawnSessionResult } from '@/modules/common/registerCommonHandlers';
import type { RestartSessionResult } from './types';
import { extractA2aText, extractA2aTitle } from '@/a2a/parse';
import { sendA2aMessage } from './sendA2aMessage';
import { legacyLifecycleEnabled } from './legacySurface';
import type { MemoryScopeInput } from '@/memory/scope';
import type { MemorySource } from '@/memory/model';
import { normalizeMemoryToolValue } from '@/memory/tools';

export function startDaemonControlServer({
  getChildren,
  getRecentlyExited,
  stopSession,
  stopSessionByPid,
  port,
  spawnSession,
  restartSession,
  deleteSession,
  archiveSession,
  requestShutdown,
  onHappySessionWebhook,
  onSessionEnding,
  onProxyConfig,
  memory,
}: {
  getChildren: () => TrackedSession[];
  getRecentlyExited: () => TrackedSession[];
  stopSession: (sessionId: string) => boolean;
  stopSessionByPid: (pid: number) => boolean;
  port: number;
  spawnSession: (options: SpawnSessionOptions) => Promise<SpawnSessionResult>;
  restartSession: (sessionId: string, sandboxConfig?: unknown, requiresDesktop?: boolean, expectGeneration?: number, mode?: 'wait' | 'accept', profile?: import('./types').RestartProfileAsk) => Promise<RestartSessionResult>;
  /** Remove a session from this machine and from the server. */
  deleteSession: (sessionId: string) => SessionLifecycleResult;
  /** Stop a session and keep it, marked archived. */
  archiveSession: (sessionId: string) => SessionLifecycleResult;
  requestShutdown: () => void;
  onHappySessionWebhook: (sessionId: string, metadata: Metadata, identity?: SessionWebhookIdentity) => void;
  onSessionEnding: (sessionId: string, pid: number, reason: string, exitCode?: number, archive?: boolean) => void;
  /**
   * A session's proxy route. `null` forgets it.
   *
   * The daemon serves a loopback HTTP proxy for sessions whose profile chose a route — a SOCKS5
   * hop, the relay, or both; this is how the session — which is where the profile is resolved —
   * tells the daemon where to send its requests. A route without `socks5` means the relay is the
   * egress and dials the targets itself. The daemon never learns the route any other way.
   */
  onProxyConfig: (token: string, config: { socks5?: string; viaRelay: boolean; only?: string[]; label?: string } | null) => void;
  /**
   * Local memory debugging surface over the daemon's loopback control server. All calls run in
   * the daemon's single resident MemoryService so debug writes share the same journal and events
   * as session requests.
   */
  memory?: {
    status: (target?: { scope?: MemoryScopeInput; sessionId?: string; sessionTag?: string }) => Record<string, unknown> | Promise<Record<string, unknown>>;
    graph: (options?: { truncated?: boolean }) => unknown | Promise<unknown>;
    entity: (entityId: string) => unknown | undefined | Promise<unknown | undefined>;
    journal: (options: { limit?: number; offset?: number }) => unknown[] | Promise<unknown[]>;
    request: (body: {
      scope?: MemoryScopeInput;
      sessionId?: string;
      sessionTag?: string;
      request: unknown;
      source?: MemorySource;
    }) => Promise<Record<string, unknown>>;
    createEntity?: (body: {
      scope?: MemoryScopeInput;
      sessionId?: string;
      sessionTag?: string;
      key?: string;
      type: string;
      name: string;
      source?: MemorySource;
    }) => Promise<Record<string, unknown>>;
  };
}): Promise<{ port: number; stop: () => Promise<void> }> {
  return new Promise((resolve) => {
    const app = fastify({
      logger: false // We use our own logger
    });

    // Set up Zod type provider
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    const typed = app.withTypeProvider<ZodTypeProvider>();

    // Session reports itself after creation
    typed.post('/session-started', {
      schema: {
        body: z.object({
          sessionId: z.string(),
          metadata: z.any(), // Metadata type from API
          sessionUid: z.string().optional(),
          sessionTag: z.string().optional(),
          serverSessionId: z.string().optional(),
          localFirst: z.boolean().optional(),
          adopted: z.boolean().optional(),
        }),
        response: {
          200: z.object({
            status: z.literal('ok')
          })
        }
      }
    }, async (request) => {
      const { sessionId, metadata, sessionUid, sessionTag, serverSessionId, localFirst, adopted } = request.body;

      logger.debug(`[CONTROL SERVER] Session started: ${sessionId}`);
      onHappySessionWebhook(sessionId, metadata, {
        ...(sessionUid !== undefined ? { sessionUid } : {}),
        ...(sessionTag !== undefined ? { sessionTag } : {}),
        ...(serverSessionId !== undefined ? { serverSessionId } : {}),
        ...(localFirst !== undefined ? { localFirst } : {}),
        ...(adopted !== undefined ? { adopted } : {}),
      });

      return { status: 'ok' as const };
    });

    typed.post('/a2a/:sessionId/message', {
      schema: {
        params: z.object({
          sessionId: z.string(),
        }),
        body: z.any(),
        response: {
          200: z.object({
            success: z.boolean(),
            messageId: z.string().optional(),
            seq: z.number().optional(),
            transport: z.enum(['peer-socket', 'server']).optional(),
          }),
          400: z.object({
            success: z.literal(false),
            error: z.string(),
          }),
          500: z.object({
            success: z.literal(false),
            error: z.string(),
          }),
        },
      }
    }, async (request, reply) => {
      const { sessionId } = request.params;
      const text = extractA2aText(request.body);
      const title = extractA2aTitle(request.body);

      if (!text) {
        reply.code(400);
        return { success: false as const, error: 'Missing message text' };
      }

      logger.debug(`[CONTROL SERVER] A2A forward request: ${sessionId}`);
      const result = await sendA2aMessage(sessionId, text, { title });
      if (!result.success) {
        reply.code(500);
        return { success: false as const, error: result.error ?? 'Failed to forward A2A message' };
      }

      return {
        success: true,
        messageId: result.messageId,
        seq: result.seq,
        transport: result.transport,
      };
    });

    const memoryBody = (body: unknown): Record<string, unknown> =>
      body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {};
    const memoryUnavailable = { ok: false as const, error: 'memory service is not available' };
    const parseMemoryTarget = (body: Record<string, unknown>) => {
      const scope = body.scope && typeof body.scope === 'object' && !Array.isArray(body.scope)
        ? body.scope as MemoryScopeInput
        : undefined;
      const sessionId = typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : undefined;
      const sessionTag = typeof body.sessionTag === 'string' && body.sessionTag.trim() ? body.sessionTag.trim() : undefined;
      if (!scope && !sessionId && !sessionTag) return undefined;
      return {
        ...(scope ? { scope } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(sessionTag ? { sessionTag } : {}),
      };
    };
    const parseMemorySource = (value: unknown): MemorySource | undefined | 'invalid' => {
      if (value === undefined) return undefined;
      const raw = memoryBody(value);
      if (
        (raw.kind !== 'system' && raw.kind !== 'agent' && raw.kind !== 'user')
        || (raw.id !== null && typeof raw.id !== 'string')
      ) {
        return 'invalid';
      }
      return { kind: raw.kind, id: raw.id as string | null };
    };

    // Local v0 read surface mirroring the LAN routes, for curl/desktop debugging on loopback.
    app.get('/v0/memory/graph', async (request, reply) => {
      if (!memory) return reply.code(503).send(memoryUnavailable);
      try {
        const query = request.query as { truncated?: string } | undefined;
        const truncated = query?.truncated === '1' || query?.truncated === 'true';
        return reply.send(await memory.graph({ truncated }));
      } catch (error) {
        reply.code(500);
        return reply.send({ error: error instanceof Error ? error.message : String(error) });
      }
    });

    app.get('/v0/memory/entities/:id', async (request, reply) => {
      if (!memory) return reply.code(503).send(memoryUnavailable);
      try {
        const { id } = request.params as { id: string };
        const detail = await memory.entity(id);
        if (detail === undefined) {
          return reply.code(404).send({ error: 'memory entity not found' });
        }
        return reply.send(detail);
      } catch (error) {
        reply.code(500);
        return reply.send({ error: error instanceof Error ? error.message : String(error) });
      }
    });

    app.post('/memory/status', async (request, reply) => {
      if (!memory) return reply.code(503).send(memoryUnavailable);
      try {
        const body = memoryBody(request.body);
        const scope = body.scope && typeof body.scope === 'object' && !Array.isArray(body.scope)
          ? body.scope as MemoryScopeInput
          : undefined;
        const sessionId = typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : undefined;
        const sessionTag = typeof body.sessionTag === 'string' && body.sessionTag.trim() ? body.sessionTag.trim() : undefined;
        return {
          ok: true as const,
          ...(await memory.status({ ...(scope ? { scope } : {}), ...(sessionId ? { sessionId } : {}), ...(sessionTag ? { sessionTag } : {}) })),
        };
      } catch (error) {
        reply.code(500);
        return { ok: false as const, error: error instanceof Error ? error.message : String(error) };
      }
    });

    app.post('/memory/graph', async (request, reply) => {
      if (!memory) return reply.code(503).send(memoryUnavailable);
      try {
        const body = memoryBody(request.body);
        return { ok: true as const, graph: await memory.graph({ truncated: body.truncated === true }) };
      } catch (error) {
        reply.code(500);
        return { ok: false as const, error: error instanceof Error ? error.message : String(error) };
      }
    });

    app.post('/memory/entity', async (request, reply) => {
      if (!memory) return reply.code(503).send(memoryUnavailable);
      try {
        const body = memoryBody(request.body);
        const entityId = typeof body.entityId === 'string' ? body.entityId.trim() : '';
        if (!entityId) return reply.code(400).send({ ok: false, error: 'entityId is required' });
        const detail = await memory.entity(entityId);
        if (!detail) return { ok: false as const, error: `Memory entity ${entityId} not found` };
        return { ok: true as const, entity: detail };
      } catch (error) {
        reply.code(500);
        return { ok: false as const, error: error instanceof Error ? error.message : String(error) };
      }
    });

    app.post('/memory/journal', async (request, reply) => {
      if (!memory) return reply.code(503).send(memoryUnavailable);
      try {
        const body = memoryBody(request.body);
        const limit = typeof body.limit === 'number' && Number.isFinite(body.limit)
          ? Math.max(1, Math.min(10_000, Math.floor(body.limit)))
          : 50;
        const offset = typeof body.offset === 'number' && Number.isFinite(body.offset)
          ? Math.max(0, Math.floor(body.offset))
          : 0;
        const entries = await memory.journal({ limit, offset });
        return { ok: true as const, limit, offset, entries };
      } catch (error) {
        reply.code(500);
        return { ok: false as const, error: error instanceof Error ? error.message : String(error) };
      }
    });

    // Additive local v0 write extensions (control server loopback; no LAN auth contract yet).
    app.post('/v0/memory/assertions', async (request, reply) => {
      if (!memory) return reply.code(503).send(memoryUnavailable);
      const body = memoryBody(request.body);
      const target = parseMemoryTarget(body);
      if (!target) {
        return reply.code(400).send({ ok: false, error: 'scope, sessionId or sessionTag is required' });
      }
      const subjectId = typeof body.subjectId === 'string' ? body.subjectId.trim() : '';
      if (!subjectId) return reply.code(400).send({ ok: false, error: 'subjectId is required' });
      let predicateId = typeof body.predicateId === 'string' && body.predicateId.trim()
        ? body.predicateId.trim()
        : undefined;
      let predicateName = typeof body.predicateName === 'string' && body.predicateName.trim()
        ? body.predicateName.trim()
        : undefined;
      const predicate = typeof body.predicate === 'string' ? body.predicate.trim() : '';
      if (!predicateId && !predicateName) {
        if (!predicate) return reply.code(400).send({ ok: false, error: 'predicate, predicateId or predicateName is required' });
        if (predicate.includes('/')) predicateName = predicate;
        else predicateId = predicate;
      }
      let value;
      try {
        value = normalizeMemoryToolValue(body.value);
      } catch (error) {
        return reply.code(400).send({ ok: false, error: error instanceof Error ? error.message : String(error) });
      }
      if (body.evidence !== undefined && body.evidence !== null && typeof body.evidence !== 'string') {
        return reply.code(400).send({ ok: false, error: 'evidence must be a string or null' });
      }
      const assertionScope = typeof body.assertionScope === 'string' && body.assertionScope.trim()
        ? body.assertionScope.trim()
        : undefined;
      if (body.assertionScope !== undefined && !assertionScope) {
        return reply.code(400).send({ ok: false, error: 'assertionScope must be a non-empty string' });
      }
      const source = parseMemorySource(body.source);
      if (source === 'invalid') return reply.code(400).send({ ok: false, error: 'invalid memory source' });
      try {
        return await memory.request({
          ...target,
          source: source ?? { kind: 'user', id: 'v0-api' },
          request: {
            op: 'remember',
            subjectId,
            ...(predicateId ? { predicateId } : {}),
            ...(predicateName ? { predicateName } : {}),
            value,
            ...(body.evidence !== undefined ? { evidence: body.evidence } : {}),
            ...(assertionScope ? { scope: assertionScope } : {}),
            ...(body.createPredicate !== undefined ? { createPredicate: body.createPredicate } : {}),
          },
        });
      } catch (error) {
        reply.code(500);
        return { ok: false as const, error: error instanceof Error ? error.message : String(error) };
      }
    });

    app.post('/v0/memory/retract', async (request, reply) => {
      if (!memory) return reply.code(503).send(memoryUnavailable);
      const body = memoryBody(request.body);
      const target = parseMemoryTarget(body);
      if (!target) {
        return reply.code(400).send({ ok: false, error: 'scope, sessionId or sessionTag is required' });
      }
      const assertionId = typeof body.assertionId === 'string' ? body.assertionId.trim() : '';
      if (!assertionId) return reply.code(400).send({ ok: false, error: 'assertionId is required' });
      if (body.evidence !== undefined && body.evidence !== null && typeof body.evidence !== 'string') {
        return reply.code(400).send({ ok: false, error: 'evidence must be a string or null' });
      }
      const source = parseMemorySource(body.source);
      if (source === 'invalid') return reply.code(400).send({ ok: false, error: 'invalid memory source' });
      try {
        return await memory.request({
          ...target,
          source: source ?? { kind: 'user', id: 'v0-api' },
          request: {
            op: 'retract',
            assertionId,
            ...(body.evidence !== undefined ? { evidence: body.evidence } : {}),
          },
        });
      } catch (error) {
        reply.code(500);
        return { ok: false as const, error: error instanceof Error ? error.message : String(error) };
      }
    });

    app.post('/v0/memory/entities', async (request, reply) => {
      if (!memory) return reply.code(503).send(memoryUnavailable);
      if (!memory.createEntity) return reply.code(503).send(memoryUnavailable);
      const body = memoryBody(request.body);
      const target = parseMemoryTarget(body);
      if (!target) {
        return reply.code(400).send({ ok: false, error: 'scope, sessionId or sessionTag is required' });
      }
      const type = typeof body.type === 'string' ? body.type.trim() : '';
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      if (!type || !name) return reply.code(400).send({ ok: false, error: 'type and name are required' });
      const key = typeof body.key === 'string' && body.key.trim() ? body.key.trim() : undefined;
      if (body.key !== undefined && !key) {
        return reply.code(400).send({ ok: false, error: 'key must be a non-empty string' });
      }
      const source = parseMemorySource(body.source);
      if (source === 'invalid') return reply.code(400).send({ ok: false, error: 'invalid memory source' });
      try {
        return await memory.createEntity({
          ...target,
          ...(key ? { key } : {}),
          type,
          name,
          ...(source ? { source } : {}),
        });
      } catch (error) {
        reply.code(500);
        return { ok: false as const, error: error instanceof Error ? error.message : String(error) };
      }
    });

    app.post('/memory/request', async (request, reply) => {
      if (!memory) return reply.code(503).send(memoryUnavailable);
      const body = memoryBody(request.body);
      const target = parseMemoryTarget(body);
      if (!target) {
        return reply.code(400).send({ ok: false, error: 'scope, sessionId or sessionTag is required' });
      }
      if (!body.request || typeof body.request !== 'object' || Array.isArray(body.request)) {
        return reply.code(400).send({ ok: false, error: 'request is required' });
      }
      const source = parseMemorySource(body.source);
      if (source === 'invalid') {
        return reply.code(400).send({ ok: false, error: 'invalid memory source' });
      }
      try {
        return await memory.request({
          ...target,
          request: body.request,
          ...(source ? { source } : {}),
        });
      } catch (error) {
        reply.code(500);
        return { ok: false as const, error: error instanceof Error ? error.message : String(error) };
      }
    });

    // List all tracked sessions (active + stopped-but-not-archived)
    typed.post('/list', {
      schema: {
        response: {
          200: z.object({
            children: z.array(z.object({
              startedBy: z.string(),
              happySessionId: z.string(),
              pid: z.number(),
              directory: z.string().optional(),
              sessionTag: z.string().optional(),
              agent: z.string().optional(),
              lastHeartbeat: z.number().optional(),
              isAlive: z.boolean(),
              exitReason: z.string().optional(),
              exitTime: z.number().optional(),
            }))
          })
        }
      }
    }, async () => {
      const children = getChildren();
      logger.debug(`[CONTROL SERVER] Listing ${children.length} sessions`);
      return {
        children: children
          .filter(child => child.happySessionId !== undefined)
          .map(child => {
            const isAlive = child.exitTime
              ? false
              : (() => { try { process.kill(child.pid, 0); return true; } catch { return false; } })();
            return {
              startedBy: child.startedBy,
              happySessionId: child.happySessionId!,
              pid: child.pid,
              directory: child.directory,
              sessionTag: child.sessionTag,
              agent: child.agent,
              lastHeartbeat: child.lastHeartbeat,
              isAlive,
              exitReason: child.exitReason,
              exitTime: child.exitTime,
            };
          })
      };
    });

    // Stop specific session (by sessionId from mapping, or by pid without mapping)
    typed.post('/stop-session', {
      schema: {
        body: z.object({
          sessionId: z.string().optional(),
          pid: z.number().int().positive().optional()
        }).refine((b) => (b.sessionId != null) !== (b.pid != null), { message: 'Provide exactly one of sessionId or pid' }),
        response: {
          200: z.object({
            success: z.boolean()
          })
        }
      }
    }, async (request) => {
      const { sessionId, pid } = request.body;

      const success = pid != null
        ? stopSessionByPid(pid)
        : stopSession(sessionId!);
      logger.debug(`[CONTROL SERVER] Stop session request: ${pid != null ? `pid=${pid}` : `sessionId=${sessionId}`} -> ${success}`);
      return { success };
    });

    // Spawn new session (optional agent + environmentVariables for restart-from-server with tag)
    typed.post('/spawn-session', {
      schema: {
        body: z.object({
          directory: z.string(),
          sessionId: z.string().optional(),
          agent: z.enum(['claude', 'codex', 'cursor', 'cursor-acp', 'gemini', 'agy', 'happy-agent']).optional(),
          environmentVariables: z.record(z.string()).optional(),
          resumeSessionTag: z.string().optional(),
          sandboxConfig: z.any().optional(),
          /** Whether this session's traffic goes through the relay. Absent means no. */
          proxyViaRelay: z.boolean().optional(),
          /** `accepted` answers when a process exists, not when it has registered. */
          expect: z.enum(['accepted']).optional(),
          /** The spec revision the caller observed; a restart may carry it. */
          generation: z.number().int().min(0).optional(),
        }),
        response: {
          200: z.object({
            success: z.boolean(),
            sessionId: z.string().optional(),
            approvedNewDirectoryCreation: z.boolean().optional(),
            // Additive: old callers read success/sessionId and ignore everything below.
            accepted: z.boolean().optional(),
            stage: z.string().optional(),
            ref: z.string().optional(),
            tag: z.string().optional(),
            sessionUid: z.string().optional(),
            generation: z.number().optional(),
            phase: z.string().optional(),
            directory: z.string().optional(),
            agent: z.string().optional(),
            machineId: z.string().optional(),
            createdAt: z.number().optional(),
            homeDir: z.string().optional(),
            projectPath: z.string().optional(),
            branchName: z.string().optional(),
            isWorktree: z.boolean().optional(),
            profileId: z.string().optional(),
            dataEncryptionKey: z.string().optional(),
            reason: z.string().optional(),
          }),
          409: z.object({
            success: z.boolean(),
            requiresUserApproval: z.boolean().optional(),
            actionRequired: z.string().optional(),
            directory: z.string().optional()
          }),
          500: z.object({
            success: z.boolean(),
            error: z.string().optional(),
            accepted: z.boolean().optional(),
            stage: z.string().optional(),
            ref: z.string().optional(),
            generation: z.number().optional(),
            phase: z.string().optional(),
            reason: z.string().optional(),
          })
        }
      }
    }, async (request, reply) => {
      const { directory, sessionId, agent, environmentVariables, resumeSessionTag, sandboxConfig, expect, generation, proxyViaRelay } = request.body;

      logger.debug(`[CONTROL SERVER] Spawn session request: dir=${directory}, sessionId=${sessionId || 'new'}, agent=${agent ?? 'default'}, sandbox=${sandboxConfig ? 'yes' : 'no'}, expect=${expect ?? 'blocking'}`);
      const result = await spawnSession({
        directory, sessionId, agent, environmentVariables, resumeSessionTag, sandboxConfig,
        ...(expect === 'accepted' ? { expectAccepted: true } : {}),
        ...(generation !== undefined ? { generation } : {}),
        ...(proxyViaRelay !== undefined ? { proxyViaRelay } : {}),
      });

      switch (result.type) {
        case 'success':
          // Check if sessionId exists, if not return error
          if (!result.sessionId) {
            reply.code(500);
            return {
              success: false,
              accepted: false,
              stage: 'failed',
              reason: 'no-session-id',
              error: 'Failed to spawn session: no session ID returned'
            };
          }
          return {
            success: true,
            sessionId: result.sessionId,
            approvedNewDirectoryCreation: true,
            // Additive: the blocking answer has always meant "registered", so the phase is
            // Running rather than Starting. Older callers see the same fields as before.
            accepted: true,
            stage: 'running',
            ref: result.sessionId,
            ...(result.tag ? { tag: result.tag } : {}),
            ...(result.generation !== undefined ? { generation: result.generation } : {}),
            phase: 'Running',
          };

        case 'accepted':
          // A process exists; the server has not named the session yet. `ref` is the tag because
          // that is the only name the session has at this point.
          return {
            success: true,
            accepted: true,
            stage: 'starting',
            ref: result.ref,
            tag: result.tag,
            ...(result.sessionUid ? { sessionUid: result.sessionUid } : {}),
            generation: result.generation,
            phase: result.phase,
            ...(result.directory ? { directory: result.directory } : {}),
            ...(result.agent ? { agent: result.agent } : {}),
            ...(result.machineId ? { machineId: result.machineId } : {}),
            ...(result.createdAt !== undefined ? { createdAt: result.createdAt } : {}),
            ...(result.homeDir ? { homeDir: result.homeDir } : {}),
            ...(result.projectPath ? { projectPath: result.projectPath } : {}),
            ...(result.branchName ? { branchName: result.branchName } : {}),
            ...(result.isWorktree !== undefined ? { isWorktree: result.isWorktree } : {}),
            ...(result.profileId ? { profileId: result.profileId } : {}),
            ...(result.dataEncryptionKey ? { dataEncryptionKey: result.dataEncryptionKey } : {}),
          };

        case 'requestToApproveDirectoryCreation':
          reply.code(409); // Conflict - user input needed
          return { 
            success: false,
            requiresUserApproval: true,
            actionRequired: 'CREATE_DIRECTORY',
            directory: result.directory
          };
        
        case 'error':
          reply.code(500);
          return { 
            success: false,
            accepted: false,
            stage: 'failed',
            reason: 'spawn-failed',
            error: result.errorMessage
          };
      }
    });

    // Restart a session: kill existing process and respawn reconnecting to same server session
    typed.post('/restart-session', {
      schema: {
        body: z.object({
          sessionId: z.string(),
          requiresDesktop: z.boolean().optional(),
          /** `accepted` answers when the machine has taken the restart, not when it finishes. */
          expect: z.enum(['accepted']).optional(),
          /** The generation the caller observed; a repeat is answered, not repeated. */
          generation: z.number().int().min(0).optional(),
          /** The profile the caller holds now, for a restart asked before the next message. */
          environmentVariables: z.record(z.string()).optional(),
          proxyViaRelay: z.boolean().optional(),
        }),
        response: {
          200: z.object({
            success: z.boolean(),
            newSessionId: z.string().optional(),
            error: z.string().optional(),
            // Additive: the shape older callers already read is unchanged above.
            accepted: z.boolean().optional(),
            stage: z.string().optional(),
            ref: z.string().optional(),
            generation: z.number().optional(),
            phase: z.string().optional(),
            reason: z.string().optional(),
            message: z.string().optional(),
          })
        }
      }
    }, async (request) => {
      const { sessionId, requiresDesktop, expect, generation, environmentVariables, proxyViaRelay } = request.body;
      logger.debug(`[CONTROL SERVER] Restart session request: ${sessionId}, expect=${expect ?? 'wait'}, generation=${generation ?? '-'}, profile=${environmentVariables !== undefined || proxyViaRelay !== undefined ? 'carried' : 'recovered'}`);
      return restartSession(
        sessionId,
        undefined,
        typeof requiresDesktop === 'boolean' ? requiresDesktop : undefined,
        generation,
        expect === 'accepted' ? 'accept' : 'wait',
        environmentVariables !== undefined || proxyViaRelay !== undefined
          ? {
              ...(environmentVariables !== undefined ? { environmentVariables } : {}),
              ...(proxyViaRelay !== undefined ? { proxyViaRelay } : {}),
            }
          : undefined,
      );
    });

    const sessionActionBody = {
      schema: {
        body: z.object({ sessionId: z.string() }),
        response: {
          200: z.object({ success: z.boolean() }),
          // The legacy route answers this once its surface is switched off, exactly as a build
          // that predates it would.
          404: z.object({ error: z.string() }),
        }
      }
    } as const;

    // Delete: stop the process, write the tombstone, replay the removal to the server.
    typed.post('/delete-session', sessionActionBody, async (request) => {
      const { sessionId } = request.body;
      logger.debug(`[CONTROL SERVER] Delete session request: ${sessionId}`);
      const result = deleteSession(sessionId);
      return { success: result.applied };
    });

    // Archive: stop the process and keep the session, marked archived.
    typed.post('/archive', sessionActionBody, async (request) => {
      const { sessionId } = request.body;
      logger.debug(`[CONTROL SERVER] Archive session request: ${sessionId}`);
      const result = archiveSession(sessionId);
      return { success: result.applied };
    });

    // The name the `happy daemon archive-session` command has always used. It has always meant a
    // deletion, so it stays one until that command is renamed; the route is the compatibility
    // surface, not a second operation.
    typed.post('/archive-session', sessionActionBody, async (request, reply) => {
      if (!legacyLifecycleEnabled()) {
        return reply.code(404).send({ error: 'this daemon does not serve the legacy archive-session route' });
      }
      const { sessionId } = request.body;
      // The command that has always used this route is local; there is no client version to read.
      // A removal gate counts the line and treats it as "an old caller is still here".
      logger.warn(`[CONTROL SERVER] Legacy archive-session route used (delete semantics): ${sessionId}`);
      const result = deleteSession(sessionId);
      return { success: result.applied };
    });

    // A session registers (or clears) the proxy route its profile selected. The rule that the
    // profile's traffic takes that route lives in the session; the daemon only holds the token ->
    // route table and never dials anything on its own initiative. A route with no SOCKS5 hop is
    // the relay-dials-the-target case; `socks5: null` with the relay off is how a session forgets
    // its route, so the two fields are read together.
    typed.post('/proxy-config', {
      schema: {
        body: z.object({
          token: z.string().min(1),
          socks5: z.string().nullable(),
          viaRelay: z.boolean(),
          /** The hosts this route covers; absent means every host. */
          only: z.array(z.string()).optional(),
          /** A session name for logs. Never the address, which is a credential. */
          label: z.string().optional(),
        }),
        response: {
          200: z.object({ status: z.literal('ok') })
        }
      }
    }, async (request) => {
      const { token, socks5, viaRelay, only, label } = request.body;
      const clearing = socks5 === null && !viaRelay;
      onProxyConfig(token, clearing
        ? null
        : { ...(socks5 !== null ? { socks5 } : {}), viaRelay, ...(only && only.length > 0 ? { only } : {}), ...(label ? { label } : {}) });
      // The address is a credential: log which way it goes, never what it is or the token.
      const route = clearing ? 'cleared' : socks5 === null ? 'set relay egress' : viaRelay ? 'set via relay' : 'set direct';
      logger.debug(`[CONTROL SERVER] Proxy route ${route}`);
      return { status: 'ok' as const };
    });

    // Session pre-announces its exit reason before dying
    typed.post('/session-ending', {
      schema: {
        body: z.object({
          sessionId: z.string(),
          pid: z.number().int().positive(),
          reason: z.string(),
          exitCode: z.number().int().optional(),
          archive: z.boolean().optional(),
        }),
        response: {
          200: z.object({ status: z.literal('ok') })
        }
      }
    }, async (request) => {
      const { sessionId, pid, reason, exitCode, archive } = request.body;
      logger.debug(`[CONTROL SERVER] Session ending: ${sessionId} PID ${pid} reason="${reason}" archive=${archive ?? false}`);
      onSessionEnding(sessionId, pid, reason, exitCode, archive);
      return { status: 'ok' as const };
    });

    // List recently exited sessions for post-mortem analysis
    typed.post('/list-history', {
      schema: {
        response: {
          200: z.object({
            recentlyExited: z.array(z.object({
              startedBy: z.string(),
              happySessionId: z.string().optional(),
              pid: z.number(),
              directory: z.string().optional(),
              agent: z.string().optional(),
              exitCode: z.number().nullable().optional(),
              exitSignal: z.string().nullable().optional(),
              exitTime: z.number().optional(),
              exitReason: z.string().optional(),
              lastHeartbeat: z.number().optional(),
            }))
          })
        }
      }
    }, async () => {
      const exited = getRecentlyExited();
      return {
        recentlyExited: exited.map(s => ({
          startedBy: s.startedBy,
          happySessionId: s.happySessionId,
          pid: s.pid,
          directory: s.directory,
          agent: s.agent,
          exitCode: s.exitCode,
          exitSignal: s.exitSignal,
          exitTime: s.exitTime,
          exitReason: s.exitReason,
          lastHeartbeat: s.lastHeartbeat,
        }))
      };
    });

    // Stop daemon
    typed.post('/stop', {
      schema: {
        response: {
          200: z.object({
            status: z.string()
          })
        }
      }
    }, async () => {
      logger.debug('[CONTROL SERVER] Stop daemon request received');

      // Give time for response to arrive
      setTimeout(() => {
        logger.debug('[CONTROL SERVER] Triggering daemon shutdown');
        requestShutdown();
      }, 50);

      return { status: 'stopping' };
    });

    app.listen({ port, host: '127.0.0.1' }, (err, address) => {
      if (err) {
        logger.debug('[CONTROL SERVER] Failed to start:', err);
        throw err;
      }

      const boundPort = parseInt(address.split(':').pop()!, 10);
      logger.debug(`[CONTROL SERVER] Started on port ${boundPort}`);

      resolve({
        port: boundPort,
        stop: async () => {
          logger.debug('[CONTROL SERVER] Stopping server');
          await app.close();
          logger.debug('[CONTROL SERVER] Server stopped');
        }
      });
    });
  });
}