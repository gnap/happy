/**
 * Durable local log of a session's messages.
 *
 * The CLI previously decrypted each incoming message, routed it to the agent loop and dropped
 * it, so there was no way to answer "what did this session say" without the server. This keeps
 * the *ciphertext* of both directions on disk, byte for byte as it crossed the wire, so a
 * reader gets exactly what the server holds and needs only the session key to read it.
 *
 * This is NOT a source of truth for "what does the server have". The outbox shrinks as flushes
 * succeed while this log only grows; they mean different things -- the outbox is "not yet
 * acknowledged by the server", the log is "everything this CLI has seen". Any reader that
 * treats this as authoritative about server state is wrong.
 *
 * Format is append-only JSONL, segmented by size. That differs from the outbox, which rewrites
 * wholesale, and the difference is structural rather than an inconsistency: the outbox has
 * removals, so it has a "current set" that must be self-consistent at every instant; a log has
 * no removals, and its worst case -- a torn tail -- is recoverable by truncation.
 *
 * The path scheme is a contract between two processes: the session process writes, the daemon
 * reads. It is versioned by `LOG_FORMAT_VERSION` for that reason.
 */

import { chmodSync, existsSync, mkdirSync, openSync, closeSync, readdirSync, readFileSync, readSync, statSync, truncateSync, unlinkSync, writeSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, join } from 'node:path';
import { configuration } from '@/configuration';
import { logger } from '@/ui/logger';

export const LOG_FORMAT_VERSION = 1;

const LOG_DIR = 'session-log';
/** Rotate on bytes: that is what actually matters, and the fd's size is free to check. */
const DEFAULT_SEGMENT_MAX_BYTES = 8 * 1024 * 1024;
const DEFAULT_KEEP_SEGMENTS = 8;
const DEFAULT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** Read lazily so tests can drive rotation without writing megabytes. */
function positiveEnvInt(name: string, fallback: number): number {
  const parsed = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export type SessionLogEntry = {
  /** Server message id, or the localId when the message is not yet acknowledged. */
  id: string;
  localId: string | null;
  dir: 'in' | 'out';
  /** When this CLI wrote the entry. Not an ordering key: NTP jumps and resumptions move it. */
  at: number;
  /** base64 ciphertext, stored verbatim. */
  c: string;
  /**
   * The sub-agent this entry belongs to, when it is not the main thread.
   *
   * Plaintext on purpose: the reader pages a sub-agent's stream on its own, and the daemon cannot
   * filter by an id that only exists inside the ciphertext. It is an opaque worker id, not content:
   * the text, the prompt and the result all stay encrypted. Absent on entries written before this
   * field existed and on every main-thread entry.
   */
  subagent?: string;
  /** The tool call that started that sub-agent, for linking the stream to its card. */
  taskCall?: string;
  /**
   * Plaintext display metadata for the sub-agent, mirrored beside the ciphertext.
   *
   * The daemon cannot decrypt, and the App's agents page must list a sub-agent even after the
   * process that ran it is gone. These are the same values the CLI publishes in
   * `agentState.subagents` except the launch prompt, which stays encrypted there and is never
   * mirrored here: the log is the durable copy of display metadata, agentState the live one.
   */
  description?: string;
  agentType?: string;
  status?: string;
  startModel?: string;
  model?: string;
  /**
   * The writer's identity and ordering stamp, mirrored as plaintext.
   *
   * `(site, n)` is already inside the ciphertext; this copy lets a reader notice a missing
   * counter without decrypting a page. A gap within one `site` is the gap signal. Absent on
   * entries written before the mirror existed, and on records whose writer does not stamp.
   */
  site?: string;
  n?: number;
};

/**
 * The stream identity a session record carries, written beside its ciphertext.
 *
 * `subagent` / `taskCall` say which sub-agent stream an entry belongs to; `site` / `n` are the
 * writer's own ordering stamp. Both are additive metadata for the reader: the daemon can filter
 * and gap-check without opening the ciphertext, and every field is already inside it as well, so a
 * record that arrived without these is not lost — it simply has no plaintext label.
 *
 * Session protocol payloads are `{role:'session', content: envelope}`; lifecycle envelopes wrap
 * the same envelope one level deeper as `content.data`; legacy agent records carry their stamp in
 * `content` and may also have a `data` object that is not an envelope. The content level is read
 * first for that reason, with `data` as the fallback the lifecycle shape needs.
 */
export function sessionLogIdentity(payload: unknown): {
  subagent?: string;
  taskCall?: string;
  site?: string;
  n?: number;
} {
  if (!payload || typeof payload !== 'object') {
    return {};
  }
  const record = payload as { role?: unknown; content?: unknown };
  const content = record.content && typeof record.content === 'object'
    ? record.content as Record<string, unknown>
    : record as Record<string, unknown>;
  const nested = content.data && typeof content.data === 'object' ? content.data as Record<string, unknown> : undefined;
  const value = (key: string): unknown => content[key] ?? nested?.[key];
  const text = (key: string): string | undefined => {
    const found = value(key);
    return typeof found === 'string' && found.length > 0 ? found : undefined;
  };
  const counter = value('n');
  const n = typeof counter === 'number' && Number.isInteger(counter) && counter >= 0 ? counter : undefined;
  const subagent = text('subagent');
  const taskCall = text('taskCall');
  const site = text('site');
  return {
    ...(subagent !== undefined ? { subagent } : {}),
    ...(taskCall !== undefined ? { taskCall } : {}),
    ...(site !== undefined ? { site } : {}),
    ...(n !== undefined ? { n } : {}),
  };
}

function logWarning(message: string, meta: Record<string, unknown>): void {
  try {
    logger.warn(`[session-log] ${message}`, meta);
  } catch {
    /* logging must never break the send path */
  }
}

/**
 * Keyed by tag *and* writer. Without the writer, the same tag resumed on a second machine with
 * a synced home directory would have two processes appending to one file, which corrupts it
 * irrecoverably. Merging across writers belongs at the reader, by message id.
 */
export function sessionLogDir(tag: string, site: string | undefined): string {
  const name = createHash('sha256').update(`${tag}:${site ?? ''}`).digest('hex').slice(0, 32);
  return join(configuration.happyHomeDir, LOG_DIR, name);
}

/** Segment names are zero-padded so lexicographic order is numeric order. */
function segmentPath(dir: string, index: number): string {
  return join(dir, `${String(index).padStart(10, '0')}.jsonl`);
}

function listSegments(dir: string): string[] {
  if (!existsSync(dir)) {
    return [];
  }
  try {
    return readdirSync(dir).filter((name) => name.endsWith('.jsonl')).sort();
  } catch {
    return [];
  }
}

/**
 * A crash mid-append leaves a partial final line; everything after it would then be
 * unreachable, so trim back to the last newline before appending. Checked on every append
 * rather than memoised: the check is a stat plus a one-byte read, and memoising would make
 * recovery depend on the write path never being shared, which is not worth the coupling.
 */
function truncateTornTail(path: string): void {
  if (!existsSync(path)) {
    return; // the first append creates it; nothing to repair
  }
  try {
    const size = statSync(path).size;
    if (size === 0) {
      return;
    }
    const fd = openSync(path, 'r');
    try {
      const tail = Buffer.alloc(1);
      readSync(fd, tail, 0, 1, size - 1);
      if (tail[0] === 0x0a) {
        return;
      }
    } finally {
      closeSync(fd);
    }
    // Walk back to the last newline and cut there, dropping the partial line.
    const whole = readFileSync(path);
    const lastNewline = whole.lastIndexOf(0x0a);
    truncateSync(path, lastNewline + 1);
    logWarning('dropped a torn trailing line left by a previous run', { path });
  } catch (error) {
    logWarning('failed to check for a torn trailing line', { path, error: String(error) });
  }
}

/**
 * Append one entry, returning the position *after* it — the same kind of boundary a read names, so
 * a reader that is being pushed entries can be told where the log now ends and skip a read it would
 * otherwise make just to find out that it is already up to date.
 */
export function appendSessionLog(tag: string, site: string | undefined, entry: SessionLogEntry): string | null {
  const dir = sessionLogDir(tag, site);
  try {
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
      chmodSync(dir, 0o700); // umask can narrow the mkdir mode
    }

    let segments = listSegments(dir);
    if (segments.length === 0) {
      segments = ['0000000000.jsonl'];
    }
    let active = join(dir, segments[segments.length - 1]);
    let rotated = false;

    // Rotate rather than rewrite: a rewrite at the cap would rewrite the whole log on the
    // hottest path in the process, once per appended message.
    if (existsSync(active) && statSync(active).size >= positiveEnvInt('HAPPY_SESSION_LOG_SEGMENT_BYTES', DEFAULT_SEGMENT_MAX_BYTES)) {
      const nextIndex = Number.parseInt(segments[segments.length - 1].slice(0, 10), 10) + 1;
      active = segmentPath(dir, nextIndex);
      rotated = true;
    }

    truncateTornTail(active);

    // One write of one complete line: a partial write is therefore always a partial tail.
    const line = `${JSON.stringify(entry)}\n`;
    const fd = openSync(active, 'a', 0o600);
    try {
      writeSync(fd, line);
    } finally {
      closeSync(fd);
    }

    // After the new segment exists, so the keep-count includes it.
    if (rotated) {
      pruneToKeepSegments(dir);
    }

    // The size is read back rather than assumed: a previous run may have left the segment at any
    // length, and this is the number a reader will compare its own position against.
    return `${segmentIndexOf(basename(active))}:${statSync(active).size}`;
  } catch (error) {
    // Losing a log line must never break sending or routing.
    logWarning('failed to append', { tag, error: String(error) });
    return null;
  }
}

function pruneToKeepSegments(dir: string): void {
  const segments = listSegments(dir);
  const keep = positiveEnvInt('HAPPY_SESSION_LOG_KEEP_SEGMENTS', DEFAULT_KEEP_SEGMENTS);
  for (const name of segments.slice(0, Math.max(0, segments.length - keep))) {
    try {
      unlinkSync(join(dir, name));
    } catch {
      /* ignore races */
    }
  }
}

export type SessionLogPage = {
  /** Oldest first, always — whichever direction the page was read in. */
  entries: SessionLogEntry[];
  /** Boundary after the last entry. Hand back as `since` to continue forward. */
  cursor: string;
  /** Boundary before the first entry. Hand back as `before` to read older. */
  older: string;
  /** There are entries after this page. */
  hasNewer: boolean;
  /** There are entries before this page. */
  hasOlder: boolean;
  /**
   * True when `since` could not be honoured — the log was pruned past it, or it was malformed —
   * so `entries` is the log from its start rather than a continuation. Only a forward read can
   * report it: a reader walking backwards is at the log's beginning, which `hasOlder` says.
   */
  reset: boolean;
};

/**
 * Projects a page of this log onto the conversation it records.
 *
 * This file records the wire in both directions, so one message appears twice: appended as `out`
 * under its local id when the session queues it, and again as `in` under the server id when the
 * server echoes it — same localId, same ciphertext, two entries. That is the right shape for a
 * traffic record and the wrong one for a history *reader*: shipping both copies doubles the bytes
 * on the wire, doubles what the client decrypts, and gives it two ids for one message.
 *
 * So the projection happens here, before the page leaves the machine. `localId` is the identity
 * both directions agree on, and the acknowledged copy (`id !== localId`, the echo carrying the
 * server id) is the one kept. Entries without a localId are passed through: they have no identity
 * to collapse on.
 *
 * A pair split across two pages is still two entries — each page can only collapse what it holds —
 * but the reader's own identity check closes that edge, and it can only ever be one entry per
 * side of a boundary.
 */
export function collapseSessionLogEntries(entries: SessionLogEntry[]): SessionLogEntry[] {
  const result: SessionLogEntry[] = [];
  const at = new Map<string, number>();
  for (const entry of entries) {
    if (!entry.localId) {
      result.push(entry);
      continue;
    }
    const index = at.get(entry.localId);
    if (index === undefined) {
      at.set(entry.localId, result.length);
      result.push(entry);
    } else {
      // Replaced in place: the surviving entry keeps the position of the first delivery, so the
      // page stays in log order. The joined stream identity survives from either copy: the writer
      // stamps the outbound entry from the plaintext envelope, and the echoed copy has only
      // ciphertext, so the preferred copy may be the one that cannot know these fields.
      const previous = result[index];
      const survivor = preferredEntry(entry, previous) ? entry : previous;
      const other = survivor === entry ? previous : entry;
      result[index] = withIdentityFrom(survivor, other);
    }
  }
  return result;
}

/** The acknowledged copy wins; between two of the same kind, the later write does. */
function preferredEntry(candidate: SessionLogEntry, current: SessionLogEntry): boolean {
  const candidateAcknowledged = candidate.id !== candidate.localId;
  const currentAcknowledged = current.id !== current.localId;
  if (candidateAcknowledged !== currentAcknowledged) {
    return candidateAcknowledged;
  }
  return candidate.at >= current.at;
}

/**
 * The preferred copy, with the plaintext identity only the other copy carries filled in.
 *
 * The two copies are the same record seen twice: one was written where the plaintext envelope was
 * in hand, the other is the server's echo, which has ciphertext only. Neither is "more right" about
 * the stream it belongs to, so the survivor takes whichever fields it is missing.
 */
function withIdentityFrom(preferred: SessionLogEntry, other: SessionLogEntry): SessionLogEntry {
  return {
    ...preferred,
    ...(preferred.subagent === undefined && other.subagent !== undefined ? { subagent: other.subagent } : {}),
    ...(preferred.taskCall === undefined && other.taskCall !== undefined ? { taskCall: other.taskCall } : {}),
    ...(preferred.site === undefined && other.site !== undefined ? { site: other.site } : {}),
    ...(preferred.n === undefined && other.n !== undefined ? { n: other.n } : {}),
  };
}

/**
 * How much one page may weigh. Sized for the *reader*, not for the log: a page travels over the
 * LAN or, worse, over the relay to a phone on cellular, and a reader that cannot finish a page
 * re-reads it forever. Small enough that one page is a short transfer, large enough that a long
 * log is not thousands of round trips.
 */
const DEFAULT_PAGE_MAX_BYTES = 1024 * 1024;

/**
 * A boundary in the log: `"<segmentIndex>:<byteOffset>"`, meaning *after* that byte, so 0 is the
 * start of the segment. The same value reads in either direction — `since=S:B` is everything after
 * the boundary, `before=S:B` is everything up to it — which is what lets a page be described by its
 * two edges and nothing else.
 *
 * Bytes rather than lines because the *writer* has to be able to name a position too: it knows how
 * large the segment was when it finished appending, and nothing else. A line number would mean
 * counting the whole file on the append path.
 */
type Anchor = { segment: number; byte: number };

/** Anything that is not a pair of integers is unusable, not "no anchor". */
function parseAnchor(value: string | undefined): Anchor | null {
  if (value === undefined) {
    return null;
  }
  const match = /^(\d+):(\d+)$/.exec(value);
  return match ? { segment: Number(match[1]), byte: Number(match[2]) } : null;
}

const formatAnchor = (anchor: Anchor): string => `${anchor.segment}:${anchor.byte}`;

/** Segments are named with a zero-padded index, so lexicographic order is numeric order. */
const segmentIndexOf = (name: string): number => Number.parseInt(name.slice(0, 10), 10);

/** A segment's bytes, or null when it cannot be read. Bytes, because the anchors count bytes. */
function readSegment(dir: string, name: string): Buffer | null {
  try {
    return readFileSync(join(dir, name));
  } catch {
    return null;
  }
}

/**
 * The segment's lines with the byte range each occupies, `end` being the byte *after* its newline —
 * which is the boundary a cursor names. Empty lines are skipped so a stray newline cannot become an
 * entry.
 */
function segmentLines(buffer: Buffer): { text: string; start: number; end: number }[] {
  const lines: { text: string; start: number; end: number }[] = [];
  let start = 0;
  while (start < buffer.length) {
    const newline = buffer.indexOf(0x0a, start);
    const end = newline === -1 ? buffer.length : newline + 1;
    const text = buffer.subarray(start, newline === -1 ? buffer.length : newline).toString('utf8');
    if (text !== '') {
      lines.push({ text, start, end });
    }
    start = end;
  }
  return lines;
}

export type SessionLogQuery = {
  tag: string;
  site: string | undefined;
  /** Read the entries after this boundary. */
  since?: string;
  /** Read the entries up to this boundary. Omit both to read the newest page. */
  before?: string;
  /**
   * Read one sub-agent's stream instead of the whole session's.
   *
   * The page is the same log, filtered by the plaintext id beside each entry; anchors are still
   * byte boundaries, so both directions and `hasOlder`/`hasNewer` keep working. A reader walking a
   * filtered stream may see an empty page when a long run of other entries lies between two
   * matching ones — the anchors still move, so the next read continues rather than repeating.
   */
  subagent?: string;
  /**
   * Read the main conversation without any sub-agent streams embedded in the same log.
   *
   * Agent API history projects this main thread. A busy sub-agent writes far more entries than
   * the conversation that started it; counting those entries against the reader's page budget
   * hides every earlier main-thread run.
   */
  mainThread?: boolean;
  maxBytes?: number;
  /**
   * How many entries a page may carry, newest first for a tail read.
   *
   * A page was bounded only by bytes, and a session with dense small envelopes answered a follow
   * read with ~550 entries (~600KB) while the client decrypted 150 of them — the rest were paid for
   * on the wire and thrown away.
   */
  maxEntries?: number;
};

/**
 * Reads one page of a session's log.
 *
 * Three reads, and they are the same walk in different directions:
 *
 * - `since` — everything after a boundary. This is following a session that is already open.
 * - `before` — everything up to a boundary. This is scrolling back.
 * - neither — the newest page, which is what a reader that has just opened a session wants: a
 *   reader that starts from its last position instead has to carry every entry written while it
 *   was away before it can show anything recent, and on a long session that never finishes.
 *
 * Going forward, reading stops at the first line that does not parse rather than skipping it: a
 * torn tail is benign, but a torn *middle* (delayed allocation losing a page) leaves a gap that
 * skipping would silently paper over, and the cursor is left before it so the next read retries.
 * Going backwards the same line has to be stepped over instead — stopping there would make every
 * older page unreachable — and the page simply does not contain it.
 *
 * Either walk also stops at `maxBytes`. A page leaves this process as one frame, and a frame can be
 * too large for the transport to carry at all; `hasNewer`/`hasOlder` say whether that is why it
 * ended, so the caller knows a page was cut rather than the log running out.
 */
export function readSessionLogPage(query: SessionLogQuery): SessionLogPage {
  const maxBytes = query.maxBytes ?? DEFAULT_PAGE_MAX_BYTES;
  const maxEntries = query.maxEntries !== undefined ? Math.max(1, query.maxEntries) : undefined;
  const dir = sessionLogDir(query.tag, query.site);
  const names = listSegments(dir);
  if (names.length === 0) {
    return { entries: [], cursor: '0:0', older: '0:0', hasNewer: false, hasOlder: false, reset: false };
  }
  const indices = names.map(segmentIndexOf);

  const since = parseAnchor(query.since);
  const pruned = since !== null && !indices.includes(since.segment);
  const reset = query.since !== undefined && (since === null || pruned);

  const before = parseAnchor(query.before);
  if (before !== null || (query.since === undefined && query.before === undefined)) {
    return readBackwards(dir, names, indices, before, maxBytes, maxEntries, query.subagent, query.mainThread === true);
  }
  return readForwards(dir, names, indices, since, reset, maxBytes, maxEntries, query.subagent, query.mainThread === true);
}

function matchesLogThread(entry: SessionLogEntry, subagent: string | undefined, mainThread: boolean): boolean {
  if (subagent !== undefined) return entry.subagent === subagent;
  if (mainThread) return entry.subagent === undefined || entry.subagent === null;
  return true;
}

function readForwards(
  dir: string,
  names: string[],
  indices: number[],
  since: Anchor | null,
  reset: boolean,
  maxBytes: number,
  maxEntries?: number,
  subagent?: string,
  mainThread = false,
): SessionLogPage {
  const firstIndex = indices[0];
  const from = reset || since === null ? firstIndex : since.segment;
  const fromByte = reset || since === null ? 0 : since.byte;

  const entries: SessionLogEntry[] = [];
  let bytes = 0;
  let cut = false;
  let torn = false;
  let firstLine: { segment: number; start: number } | null = null;
  let firstScanned: { segment: number; start: number } | null = null;
  let lastLine: { segment: number; end: number } | null = null;
  let lastScanned: { segment: number; end: number } | null = null;

  for (const name of names) {
    const index = segmentIndexOf(name);
    if (index < from || cut || torn) {
      continue;
    }
    const buffer = readSegment(dir, name);
    if (buffer === null) {
      break;
    }
    for (const line of segmentLines(buffer)) {
      // Only lines that *end* after the boundary: a boundary always names the end of a line, so a
      // line ending at or before it is one the reader already has.
      if (index === from && line.end <= fromByte) {
        continue;
      }
      let entry: SessionLogEntry;
      try {
        entry = JSON.parse(line.text) as SessionLogEntry;
      } catch {
        torn = true; // Torn middle: stop *before* it so the next read retries this line.
        break;
      }
      // A filtered stream still consumes the entries it does not want: the anchor has to move
      // past them, or the same range is asked for again forever. They cost no page bytes because
      // they are never sent.
      if (!matchesLogThread(entry, subagent, mainThread)) {
        firstScanned ??= { segment: index, start: line.start };
        lastScanned = { segment: index, end: line.end };
        continue;
      }
      const size = line.end - line.start;
      if (entries.length > 0 && (bytes + size > maxBytes || (maxEntries !== undefined && entries.length >= maxEntries))) {
        cut = true;
        break;
      }
      entries.push(entry);
      bytes += size;
      firstLine ??= { segment: index, start: line.start };
      firstScanned ??= { segment: index, start: line.start };
      lastLine = { segment: index, end: line.end };
      lastScanned = { segment: index, end: line.end };
    }
  }

  // A page that began at the very start of the log has nothing before it; anything else has the
  // entries the reader already holds, which is all `hasOlder` means here.
  const startedAt = reset || since === null ? { segment: firstIndex, byte: 0 } : since;
  // The cursor belongs after the last line that was read, including the ones a filter skipped:
  // an empty filtered page still has to say how far it got, or it never gets further.
  const endAnchor = lastLine ?? lastScanned;
  const anchor = endAnchor ? formatAnchor({ segment: endAnchor.segment, byte: endAnchor.end }) : formatAnchor(startedAt);
  const olderAnchor = firstLine ?? firstScanned;
  const beganAtStart = startedAt.segment === firstIndex && startedAt.byte === 0;
  return {
    entries,
    cursor: anchor,
    older: olderAnchor ? formatAnchor({ segment: olderAnchor.segment, byte: olderAnchor.start }) : anchor,
    hasNewer: cut || torn,
    hasOlder: !beganAtStart && (entries.length > 0 || lastScanned !== null),
    reset,
  };
}

function readBackwards(
  dir: string,
  names: string[],
  indices: number[],
  before: Anchor | null,
  maxBytes: number,
  maxEntries?: number,
  subagent?: string,
  mainThread = false,
): SessionLogPage {
  const lastIndex = indices[indices.length - 1];
  // No boundary means the newest page: start at the end of the last segment.
  const from = before ?? { segment: lastIndex, byte: Number.MAX_SAFE_INTEGER };

  const pages: { entry: SessionLogEntry; start: number; end: number; segment: number }[] = [];
  let bytes = 0;
  let cut = false;
  let exhausted = false;
  let firstScanned: { segment: number; byte: number } | null = null;

  for (let at = indices.length - 1; at >= 0 && !cut; at -= 1) {
    const index = indices[at];
    if (index > from.segment) {
      continue;
    }
    const buffer = readSegment(dir, names[at]);
    if (buffer === null) {
      break;
    }
    const limit = index === from.segment ? Math.min(from.byte, buffer.length) : buffer.length;
    const lines = segmentLines(buffer).filter((line) => line.end <= limit);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i];
      let entry: SessionLogEntry;
      try {
        entry = JSON.parse(line.text) as SessionLogEntry;
      } catch {
        continue; // Stepped over, not stopped at: an older page must stay reachable past it.
      }
      // Entries the filter does not want are consumed too — `older` has to walk past them, or a
      // sub-agent stream whose neighbours are dense never reaches its own older entries.
      if (!matchesLogThread(entry, subagent, mainThread)) {
        firstScanned = { segment: index, byte: line.start };
        continue;
      }
      const size = line.end - line.start;
      if (pages.length > 0 && (bytes + size > maxBytes || (maxEntries !== undefined && pages.length >= maxEntries))) {
        cut = true;
        break;
      }
      pages.push({ entry, start: line.start, end: line.end, segment: index });
      bytes += size;
      firstScanned = { segment: index, byte: line.start };
    }
    if (!cut && at === 0) {
      exhausted = true;
    }
  }

  pages.reverse(); // Oldest first, like every other page.
  const first = pages[0];
  const last = pages[pages.length - 1];
  const anchor = last
    ? formatAnchor({ segment: last.segment, byte: last.end })
    : formatAnchor({ segment: from.segment, byte: from.byte === Number.MAX_SAFE_INTEGER ? 0 : from.byte });
  const olderAnchor = first
    ? { segment: first.segment, byte: first.start }
    : firstScanned;
  return {
    entries: pages.map((page) => page.entry),
    cursor: anchor,
    older: olderAnchor ? formatAnchor(olderAnchor) : anchor,
    hasNewer: before !== null && hasNewerThan(dir, names, indices, from),
    hasOlder: cut || !exhausted,
    reset: false,
  };
}

/** Whether the log holds anything at or after `anchor`, for a backwards read's `hasNewer`. */
function hasNewerThan(dir: string, names: string[], indices: number[], anchor: Anchor): boolean {
  if (indices.some((index) => index > anchor.segment)) {
    return true;
  }
  const at = indices.indexOf(anchor.segment);
  if (at === -1) {
    return false;
  }
  const buffer = readSegment(dir, names[at]);
  return buffer !== null && buffer.length > anchor.byte;
}

/**
 * Read every entry, oldest segment first. Unbounded on purpose: this is the whole-log form, used
 * by tests and by callers that want the file rather than a view of it — a reader that is talking to
 * a client over a transport must page instead, which is what `readSessionLogPage` is for.
 */
export function readSessionLog(tag: string, site: string | undefined): SessionLogEntry[] {
  return readSessionLogPage({ tag, site, since: '0:0', maxBytes: Number.MAX_SAFE_INTEGER }).entries;
}

/** The tail read's size. Entries are kilobytes; this covers many without loading a segment. */
const LAST_ENTRY_TAIL_BYTES = 512 * 1024;

/**
 * Keyed by (tag, site), with the last segment's identity as the value's freshness stamp.
 *
 * The roster is rebuilt every few seconds and publishes each session's activity. Re-reading a
 * tail per session per publish would be a filesystem loop for rows that have not moved; the
 * stamp means an idle session costs one `stat`.
 */
const lastEntryAtCache = new Map<string, { stamp: string; at: number | undefined }>();

/**
 * When the session's log last gained an entry, for a reader that wants "last active".
 *
 * The roster publishes this beside `updatedAt`, but they answer different questions: `updatedAt`
 * moves on every session-state write (a heartbeat, a metadata mirror), while this moves only when
 * a message is appended. It reads the newest segment's tail and returns the last record's `at`,
 * the same local write time every log entry carries — no decryption, because the ciphertext is not
 * needed to know that the conversation moved.
 */
export function readSessionLogLastEntryAt(tag: string, site: string | undefined): number | undefined {
  const dir = sessionLogDir(tag, site);
  const names = listSegments(dir);
  if (names.length === 0) {
    return undefined;
  }
  const name = names[names.length - 1];
  const path = join(dir, name);
  let size: number;
  let mtimeMs: number;
  try {
    const stat = statSync(path);
    size = stat.size;
    mtimeMs = stat.mtimeMs;
  } catch {
    return undefined;
  }
  if (size === 0) {
    return undefined;
  }
  const cacheKey = `${dir}\u0000${name}`;
  const stamp = `${size}:${mtimeMs}`;
  const cached = lastEntryAtCache.get(cacheKey);
  if (cached && cached.stamp === stamp) {
    return cached.at;
  }
  const from = Math.max(0, size - LAST_ENTRY_TAIL_BYTES);
  const length = size - from;
  const buffer = Buffer.alloc(length);
  let fd: number | null = null;
  try {
    fd = openSync(path, 'r');
    readSync(fd, buffer, 0, length, from);
  } catch {
    return undefined;
  } finally {
    if (fd !== null) {
      closeSync(fd);
    }
  }
  const lines = buffer.toString('utf8').split('\n');
  let at: number | undefined;
  // The first line is partial when the tail did not begin at a line boundary; every line after it
  // is whole. Walking backwards means the partial line is only ever reached last.
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index].trim();
    if (line.length === 0) continue;
    try {
      const entry = JSON.parse(line) as { at?: unknown };
      if (typeof entry.at === 'number' && Number.isFinite(entry.at)) {
        at = entry.at;
        break;
      }
    } catch {
      continue;
    }
  }
  lastEntryAtCache.set(cacheKey, { stamp, at });
  return at;
}

/**
 * Reads one writer's counters in an inclusive range, by the log's own coordinates.
 *
 * This is the off-server addressing: `(site, n)` is stamped by the writer and mirrored beside the
 * ciphertext, so a reader that knows what it is missing can ask this machine for exactly that
 * interval. No server sequence is involved, and a machine with no such entries answers honestly —
 * an empty list — rather than sending the reader somewhere else to guess.
 *
 * A range is a bounded repair, not a page: it returns every matching entry (up to a cap), oldest
 * first, with the two directions' duplicate copies collapsed as `readSessionLogPage` does.
 */
export type SessionLogRangeQuery = {
  tag: string;
  /** The writer whose stream is being repaired; also the store's key for the log. */
  site: string | undefined;
  /** Inclusive first counter. */
  fromN: number;
  /** Inclusive last counter. */
  toN: number;
  /** A repair is bounded; a range that claims thousands is a bug, not a page. */
  maxEntries?: number;
};

const DEFAULT_RANGE_MAX_ENTRIES = 200;

export function readSessionLogRange(query: SessionLogRangeQuery): SessionLogEntry[] {
  const dir = sessionLogDir(query.tag, query.site);
  const maxEntries = Math.max(1, query.maxEntries ?? DEFAULT_RANGE_MAX_ENTRIES);
  const entries: SessionLogEntry[] = [];
  for (const name of listSegments(dir)) {
    const buffer = readSegment(dir, name);
    if (buffer === null) {
      continue;
    }
    for (const line of segmentLines(buffer)) {
      let entry: SessionLogEntry;
      try {
        entry = JSON.parse(line.text) as SessionLogEntry;
      } catch {
        continue;
      }
      // Only the writer's own mirrored stamp decides. A record without one predates the mirror
      // and cannot be addressed this way; it is not guessed at from its neighbours.
      if (entry.site !== query.site || entry.n === undefined) {
        continue;
      }
      if (entry.n < query.fromN || entry.n > query.toN) {
        continue;
      }
      entries.push(entry);
      if (entries.length >= maxEntries) {
        return collapseSessionLogEntries(entries);
      }
    }
  }
  return collapseSessionLogEntries(entries);
}

/** One sub-agent's stream, as the session's log knows it. */
export type SessionSubagentSummary = {
  subagent: string;
  taskCall?: string;
  /** How many log entries this stream has. */
  entries: number;
  /** Earliest and latest write times; see `at` on `SessionLogEntry` for why these are not order. */
  firstAt: number;
  lastAt: number;
  /** The latest plaintext metadata mirrored by the writer, not decrypted by the daemon. */
  description?: string;
  agentType?: string;
  status?: string;
  startModel?: string;
  model?: string;
};

/**
 * Every sub-agent this session's log has entries for, oldest stream first.
 *
 * A scan rather than an index: the log is bounded by its segments and this is asked once, when a
 * reader opens the list, not on the message path. Entries without an id are main-thread traffic
 * and are not listed. The `taskCall` is taken from the first entry that carries one, so a stream
 * started before its task call was known still gets linked as soon as any copy says which call it
 * belongs to.
 */
export function listSessionSubagents(query: { tag: string; site: string | undefined }): SessionSubagentSummary[] {
  const dir = sessionLogDir(query.tag, query.site);
  const bySubagent = new Map<string, SessionSubagentSummary>();
  for (const name of listSegments(dir)) {
    const buffer = readSegment(dir, name);
    if (buffer === null) {
      continue;
    }
    for (const line of segmentLines(buffer)) {
      let entry: SessionLogEntry;
      try {
        entry = JSON.parse(line.text) as SessionLogEntry;
      } catch {
        continue;
      }
      if (entry.subagent === undefined) {
        continue;
      }
      const existing = bySubagent.get(entry.subagent);
      if (existing === undefined) {
        bySubagent.set(entry.subagent, {
          subagent: entry.subagent,
          ...(entry.taskCall !== undefined ? { taskCall: entry.taskCall } : {}),
          entries: 1,
          firstAt: entry.at,
          lastAt: entry.at,
          ...(entry.description !== undefined && entry.description.length > 0 ? { description: entry.description } : {}),
          ...(entry.agentType !== undefined && entry.agentType.length > 0 ? { agentType: entry.agentType } : {}),
          ...(entry.status !== undefined && entry.status.length > 0 ? { status: entry.status } : {}),
          ...(entry.startModel !== undefined && entry.startModel.length > 0 ? { startModel: entry.startModel } : {}),
          ...(entry.model !== undefined && entry.model.length > 0 ? { model: entry.model } : {}),
        });
        continue;
      }
      existing.entries += 1;
      existing.firstAt = Math.min(existing.firstAt, entry.at);
      existing.lastAt = Math.max(existing.lastAt, entry.at);
      if (existing.taskCall === undefined && entry.taskCall !== undefined) {
        existing.taskCall = entry.taskCall;
      }
      if (entry.description !== undefined && entry.description.length > 0) {
        existing.description = entry.description;
      }
      if (entry.agentType !== undefined && entry.agentType.length > 0) {
        existing.agentType = entry.agentType;
      }
      if (entry.status !== undefined && entry.status.length > 0) {
        existing.status = entry.status;
      }
      if (entry.startModel !== undefined && entry.startModel.length > 0) {
        existing.startModel = entry.startModel;
      }
      if (entry.model !== undefined && entry.model.length > 0) {
        existing.model = entry.model;
      }
    }
  }
  return [...bySubagent.values()].sort((a, b) => a.firstAt - b.firstAt);
}

/**
 * Whether this tag has any log segments on disk.
 *
 * The daemon needs this to tell "no local log for this session" (the reader should fall back to
 * the server) from "a log that happens to be empty right now".
 */
export function hasSessionLog(tag: string, site: string | undefined): boolean {
  return listSegments(sessionLogDir(tag, site)).length > 0;
}

/**
 * The last time anything in this log directory changed.
 *
 * Appending to a segment updates the segment's mtime, not the directory's: a directory's mtime
 * only moves when entries are created, renamed or removed. Testing the directory alone therefore
 * made a session that kept appending to one segment for longer than the retention window look
 * abandoned, and the next process to start pruned its live log out from under it.
 */
function lastActivityMs(dir: string, dirMtimeMs: number): number {
  let latest = dirMtimeMs;
  for (const name of readdirSync(dir)) {
    try {
      const mtime = statSync(join(dir, name)).mtimeMs;
      if (mtime > latest) {
        latest = mtime;
      }
    } catch {
      /* ignore per-entry races */
    }
  }
  return latest;
}

/**
 * Drops whole log directories older than `maxAgeMs`, so a machine that has run many sessions
 * does not accumulate one directory per abandoned tag forever.
 */
export function pruneSessionLogs(opts: { maxAgeMs?: number; keepDir?: string } = {}): void {
  const maxAgeMs = opts.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  const root = join(configuration.happyHomeDir, LOG_DIR);
  const cutoff = Date.now() - maxAgeMs;

  try {
    if (!existsSync(root)) {
      return;
    }
    for (const name of readdirSync(root)) {
      const dir = join(root, name);
      if (dir === opts.keepDir) {
        continue;
      }
      try {
        if (lastActivityMs(dir, statSync(dir).mtimeMs) < cutoff) {
          // Only whole directories are removed, so a reader never sees a half-deleted log.
          readdirSync(dir).forEach((file) => {
            try {
              unlinkSync(join(dir, file));
            } catch {
              /* ignore */
            }
          });
          unlinkSync(dir);
        }
      } catch {
        /* ignore per-entry races */
      }
    }
  } catch (error) {
    logWarning('failed to prune log directories', { error: String(error) });
  }
}
