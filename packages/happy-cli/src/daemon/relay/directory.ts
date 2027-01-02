/**
 * What this machine publishes to the relay's directory.
 *
 * The relay is a hub: it holds every daemon that dialled in and republishes each daemon's own
 * summary, so an App can list a machine's sessions without asking it and without holding a
 * connection to it. What that directory answers is small on purpose — a session is on this machine,
 * and is it running — and the relay already narrows every published row to exactly these fields
 * (`directorySession` in `packages/happy-relay`) before it serves or broadcasts it.
 *
 * The narrowing has to happen *here*, on the sending side, for two reasons:
 *
 * - **What the relay drops, the wire still carried.** The full summary a LAN reader needs carries
 *   the encrypted metadata, the wrapped session key and the server's agent state — hundreds of
 *   kilobytes for a large roster. The relay discarded all of it on arrival while the daemon paid to
 *   send it, every five seconds, on the same connection that carries every request and response of
 *   the relay channel. On a thin uplink that queue delays the answers behind it, and the answers
 *   most sensitive to it are the ones an App cannot proceed without: the challenge and the stream
 *   open.
 * - **Deduplication only works if the content is stable.** The client republishes when the encoded
 *   list differs from the last one it sent. The full summary carries `lastHeartbeat`, which moves
 *   on every session beat, so "unchanged" never happened and a quiet machine still published on
 *   every tick. Nothing in a directory row changes while the machine is idle, so a settled machine
 *   now says nothing at all.
 *
 * An older relay that does not narrow yet is unaffected: it republishes what it is given, and every
 * App that reads the directory reads these fields (and only these) from it.
 *
 * `observedAt` is deliberately not published. It is a timestamp of when a fact was observed — and
 * for rows with no durable record it is simply `now` — so it moves on every publish without any
 * state changing. Including it made the encoded list differ every few seconds, forcing a relay
 * directory broadcast and an App `/machines` read each time; readers that need the timestamp get
 * it from the full LAN roster or a live update instead.
 */
import type { LanSessionSummary } from '../lanServer';

/** One session as the directory describes it. */
export type DirectorySession = Pick<
  LanSessionSummary,
  | 'happySessionId'
  | 'tag'
  // The lineage's public name, small and stable: a directory reader can follow a session across
  // the server id changing, and a deletion it records stays a deletion of the same conversation.
  | 'sessionUid'
  | 'isAlive'
  | 'origin'
  | 'restartingSince'
  // The machine's projection, so an App can draw a row — including one for a session that has no
  // server id yet — without opening a channel to ask. All of it is small and stable while idle.
  | 'phase'
  | 'generation'
  | 'observedGeneration'
  | 'reason'
  // The want beside the observation: whether the machine is still working on the row, and why it
  // stopped if it did. Small, and exactly what a directory reader needs to draw a stuck row.
  | 'desiredLifecycle'
  | 'divergence'
  // Whether the session requires the user's desktop session, and whether one is available now.
  // Small, and what lets a directory-only reader draw the requirement instead of losing it.
  | 'desktop'
  // The unified requirement/availability/activation comparison. Small; absent for sessions with
  // no declared requirements.
  | 'capabilities'
>;

/**
 * The directory rows for a roster, dropping everything the relay would not serve.
 *
 * A row with neither name is dropped too: a client addresses sessions by one or the other, so there
 * would be nothing it could ask for. The relay applies the same rule to whatever it is sent.
 */
export function directoryRows(summaries: readonly LanSessionSummary[]): DirectorySession[] {
  const rows: DirectorySession[] = [];
  for (const summary of summaries) {
    if (summary.happySessionId === undefined && summary.tag === undefined) {
      continue;
    }
    rows.push({
      ...(summary.happySessionId === undefined ? {} : { happySessionId: summary.happySessionId }),
      ...(summary.tag === undefined ? {} : { tag: summary.tag }),
      ...(summary.sessionUid === undefined ? {} : { sessionUid: summary.sessionUid }),
      isAlive: summary.isAlive,
      ...(summary.origin === undefined ? {} : { origin: summary.origin }),
      ...(summary.restartingSince === undefined ? {} : { restartingSince: summary.restartingSince }),
      ...(summary.phase === undefined ? {} : { phase: summary.phase }),
      ...(summary.generation === undefined ? {} : { generation: summary.generation }),
      ...(summary.observedGeneration === undefined ? {} : { observedGeneration: summary.observedGeneration }),
      ...(summary.reason === undefined ? {} : { reason: summary.reason }),
      ...(summary.desiredLifecycle === undefined ? {} : { desiredLifecycle: summary.desiredLifecycle }),
      ...(summary.divergence === undefined ? {} : { divergence: summary.divergence }),
      ...(summary.desktop === undefined ? {} : { desktop: summary.desktop }),
      ...(summary.capabilities === undefined ? {} : { capabilities: summary.capabilities }),
    });
  }
  return rows;
}
