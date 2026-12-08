import axios from 'axios';
import { existsSync } from 'node:fs';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { configuration, serverHttpsAgent } from '@/configuration';
import { encrypt, encodeBase64 } from '@/api/encryption';
import { readCredentials, readDaemonState, type PersistedSession } from '@/persistence';
import { readSessionKey as readPersistedSessionKey } from '@/api/sessionKeyPersistence';
import { sendA2aOverPeerSocket } from './peerSocket';

type SendA2AOptions = {
  title?: string;
};

/**
 * Agents that run an A2A inbox turn.
 *
 * Only Claude and the native Cursor runner implement the inbox turn controller: they pick an
 * unread trigger up, hand it to the agent, and mark it read. The ACP runners (agy, gemini,
 * cursor-acp) and Codex only ingest the trigger into the inbox, which leaves the message
 * unconsumed forever. A missing entry means a cloud session or an older daemon and keeps the
 * historical server path, because such a session may be Claude on a machine this one does not
 * track.
 */
const A2A_INBOX_TURN_AGENTS = new Set(['claude', 'cursor']);

export function agentConsumesA2AInbox(agent: string | undefined): boolean {
  if (!agent) {
    return true;
  }
  return A2A_INBOX_TURN_AGENTS.has(agent);
}

function findDaemonSessionEntry(
  state: Awaited<ReturnType<typeof readDaemonState>>,
  sessionId: string,
): PersistedSession | undefined {
  const sessions = state?.sessions ?? {};
  // A local-first session is stored under its local address, while callers address it by the
  // server id; look through both names before falling back to the stale agent key files. Without
  // this an ACP session (agy/gemini) picked up a cursor key and the trigger decrypted to null.
  return sessions[sessionId]
    ?? Object.values(sessions).find((entry) =>
      entry.serverSessionId === sessionId ||
      entry.sessionUid === sessionId ||
      entry.sessionId === sessionId,
    );
}

function getSessionKeyPrefix(agent?: string): 'cursor' | 'claude' | null {
  if (!agent) return null;
  if (agent === 'claude') return 'claude';
  if (agent === 'cursor' || agent === 'cursor-acp' || agent === 'acp-cursor') return 'cursor';
  return null;
}

export async function readDaemonSessionKey(sessionId: string): Promise<Uint8Array | null> {
  const state = await readDaemonState();
  const sessionEntry = findDaemonSessionEntry(state, sessionId);
  const agent = sessionEntry?.agent;
  const knownPrefix = getSessionKeyPrefix(agent);
  const cursorTagFallback = existsSync(join(configuration.happyHomeDir, 'cursor-session-tag'))
    ? readFileSync(join(configuration.happyHomeDir, 'cursor-session-tag'), 'utf8').trim()
    : '';
  // Primary: sessionId-keyed tag. Fallback: look up tag by directory from any session entry.
  const tag = sessionEntry?.sessionTag
    ?? Object.values(state?.sessions ?? {}).find(s => s.directory === sessionEntry?.directory)?.sessionTag
    ?? (knownPrefix !== 'claude' ? cursorTagFallback : '');
  // The CLI persists a data-key session's content key by tag (`session-key-<hash>`), and that is
  // the only copy for agents that never wrote the legacy `<agent>-session-key-<tag>` files — Codex
  // and Gemini, whose messages the old lookup therefore decrypted as garbage (null), silently
  // turning profile recovery into "no message with profileId meta".
  if (tag) {
    const persisted = readPersistedSessionKey(tag);
    if (persisted) {
      return persisted;
    }
  }

  const keyPrefixes = (() => {
    if (knownPrefix) return [knownPrefix];
    // Fall back to both known agent key families for older daemon state.
    return ['cursor', 'claude'] as const;
  })();

  const keyCandidates = keyPrefixes.flatMap((prefix) => [
    tag ? join(configuration.happyHomeDir, `${prefix}-session-key-${tag}`) : null,
    join(configuration.happyHomeDir, `${prefix}-session-key`),
  ]).filter((v): v is string => !!v);

  for (const keyPath of keyCandidates) {
    if (!existsSync(keyPath)) continue;
    const raw = readFileSync(keyPath, 'utf8').trim();
    if (!raw) continue;
    return new Uint8Array(Buffer.from(raw, 'base64'));
  }

  return null;
}

const readSessionKey = readDaemonSessionKey;


function normalizeA2AText(text: string, maxLength: number = 120): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, maxLength);
}

function buildA2ATriggerText(title: string | undefined, text: string): string {
  const heading = 'A2A inbox (1 unread).';
  const summaryTitle = title?.trim() || 'message';
  const summary = normalizeA2AText(text);
  return `${heading} 1. ${summaryTitle}: ${summary}`;
}

/**
 * Send an A2A message to a session: native peer socket when this machine has one, server
 * injection otherwise.
 *
 * The two paths differ in more than transport. The socket makes the text a peer turn in the
 * live Claude process, which is what another Claude session would have produced; the server
 * path is the older mechanism that writes an inbox snapshot and asks the CLI to open a turn.
 * The fallback stays because cloud sessions, non-Claude agents, sandboxed sessions, and Claude
 * versions without an inbox socket still need a way to receive A2A.
 */
export async function sendA2aMessage(sessionId: string, text: string, options: SendA2AOptions = {}): Promise<{ success: boolean; error?: string; messageId?: string; seq?: number; transport?: 'peer-socket' | 'server' }> {
  // A live Claude session on this machine has a peer inbox. Delivering there is the native path:
  // the text becomes a peer turn in that session and everything else (streaming, permissions,
  // history) is the session's own. It also needs no credentials and no server round-trip.
  try {
    if (await sendA2aOverPeerSocket(sessionId, text)) {
      return { success: true, transport: 'peer-socket' };
    }
  } catch {
    // The socket path is best-effort. Falling through keeps every target reachable.
  }

  // Refuse a delivery this machine knows will never be consumed. The server fallback writes a
  // trigger row; an agent without an inbox turn controller would leave it unread forever.
  const localAgent = findDaemonSessionEntry(await readDaemonState(), sessionId)?.agent;
  if (!agentConsumesA2AInbox(localAgent)) {
    return {
      success: false,
      error: `agent '${localAgent}' does not consume the A2A inbox; this message would never be read`,
    };
  }

  const credentials = await readCredentials();
  if (!credentials) {
    return { success: false, error: 'No CLI credentials found' };
  }

  const sessionKey = await readSessionKey(sessionId);
  if (!sessionKey) {
    const state = await readDaemonState();
    const agent = state?.sessions?.[sessionId]?.agent;
    return {
      success: false,
      error: `No session key found for ${sessionId}${agent ? ` (agent=${agent})` : ''}`,
    };
  }

  const inboxDir = join(configuration.happyHomeDir, 'a2a-inbox');
  mkdirSync(inboxDir, { recursive: true });
  const snapshotPath = join(inboxDir, `${sessionId}-${Date.now()}.json`);
  const snapshot = {
    sessionId,
    title: options.title?.trim() || 'A2A inbox (1 unread)',
    unreadCount: 1,
    messages: [{
      title: options.title?.trim() || null,
      text,
      preview: normalizeA2AText(text),
      createdAt: Date.now(),
    }],
  };
  writeFileSync(snapshotPath, JSON.stringify(snapshot, null, 2), 'utf8');

  const triggerText = `${buildA2ATriggerText(options.title, text)} Snapshot: ${snapshotPath}`;
  const localId = `${sessionId}-${Date.now()}`;
  const triggerMessage = {
    role: 'user' as const,
    localKey: localId,
    content: { type: 'text' as const, text: triggerText },
    meta: {
      sentFrom: 'cli',
      origin: 'a2a' as const,
      a2aTrigger: true,
    },
    a2aInboxMessage: {
      title: options.title?.trim() || null,
      text,
      createdAt: Date.now(),
    },
  };
  const response = await axios.post(
    `${configuration.serverUrl}/v3/sessions/${encodeURIComponent(sessionId)}/messages`,
    {
      messages: [
        {
          content: encodeBase64(encrypt(sessionKey, credentials.encryption.type, triggerMessage)),
          localId,
        },
      ],
    },
    {
      headers: {
        Authorization: `Bearer ${credentials.token}`,
        'Content-Type': 'application/json',
      },
      httpsAgent: serverHttpsAgent,
      timeout: 120000,
        // A real bound, unlike `timeout`: it also covers DNS and connection setup.
        signal: AbortSignal.timeout(120000),
    },
  );

  const messages = Array.isArray(response.data?.messages) ? response.data.messages : [];
  const message = messages[messages.length - 1] ?? null;
  return {
    success: true,
    messageId: message?.id,
    seq: message?.seq,
    transport: 'server',
  };
}
