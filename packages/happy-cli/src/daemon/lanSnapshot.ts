/**
 * The version-gated session state a LAN socket reader needs on connect.
 *
 * A reader that opens `/lan/socket` is handed the daemon's mirrored session state so it can draw
 * rows without waiting for each session to emit a new update. The full mirror carries the encrypted
 * metadata and agentState of every session on the machine, which on a busy daemon is hundreds of
 * kilobytes — sent again on every reconnect even when the reader already holds all of it.
 *
 * A reader that says it can be given a delta (`?snapshot=deferred`) asks after the socket opens
 * with the versions it holds. The daemon then sends only the fields whose version is newer, plus
 * the tiny activity frames. An older reader keeps the immediate full snapshot exactly as before,
 * and an older daemon ignores the deferred flag and sends the full snapshot — both sides remain
 * compatible in either direction.
 */

import type { LanSessionSummary } from './lanServer';

/** What a reader already holds, keyed by any address a session can have on the daemon. */
export type LanSnapshotKnownVersions = Record<string, {
    metadataVersion?: number;
    agentStateVersion?: number;
}>;

export type LanSnapshotMirror = {
    metadata?: { version: number; value: string };
    agentState?: { version: number; value: string | null };
};

const MAX_KNOWN_KEYS = 5_000;
const MAX_KNOWN_KEY_LENGTH = 256;

/**
 * Parses the reader's version map out of an untrusted socket frame.
 *
 * The socket is already authenticated with the machine key, so this is a shape guard rather than
 * an authorization boundary. It still bounds the work: a malformed frame must not make the daemon
 * hold a huge map or compare non-numbers against versions.
 */
export function parseLanSnapshotKnown(value: unknown): LanSnapshotKnownVersions | undefined {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return undefined;
    }
    const known: LanSnapshotKnownVersions = {};
    let count = 0;
    for (const [id, raw] of Object.entries(value as Record<string, unknown>)) {
        if (count >= MAX_KNOWN_KEYS) break;
        if (!id || id.length > MAX_KNOWN_KEY_LENGTH) continue;
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
        const entry = raw as { metadataVersion?: unknown; agentStateVersion?: unknown };
        const row: { metadataVersion?: number; agentStateVersion?: number } = {};
        if (typeof entry.metadataVersion === 'number' && Number.isFinite(entry.metadataVersion) && entry.metadataVersion >= 0) {
            row.metadataVersion = entry.metadataVersion;
        }
        if (typeof entry.agentStateVersion === 'number' && Number.isFinite(entry.agentStateVersion) && entry.agentStateVersion >= 0) {
            row.agentStateVersion = entry.agentStateVersion;
        }
        if (row.metadataVersion !== undefined || row.agentStateVersion !== undefined) {
            known[id] = row;
            count += 1;
        }
    }
    return known;
}

/**
 * The part of one mirrored session state a reader with these versions does not already have.
 *
 * Versions only move forward, so an equal version is the same ciphertext. A field the reader did
 * not claim is always sent. An empty result means the reader needs no update frame for this
 * session at all; its activity frame, when present, is still sent separately.
 */
export function filterLanSnapshotState(
    state: LanSnapshotMirror,
    known: { metadataVersion?: number; agentStateVersion?: number } | undefined,
): LanSnapshotMirror {
    const metadata = state.metadata
        && !(known?.metadataVersion !== undefined && state.metadata.version <= known.metadataVersion)
        ? state.metadata
        : undefined;
    const agentState = state.agentState
        && !(known?.agentStateVersion !== undefined && state.agentState.version <= known.agentStateVersion)
        ? state.agentState
        : undefined;
    return {
        ...(metadata ? { metadata } : {}),
        ...(agentState ? { agentState } : {}),
    };
}

/**
 * The part of a session summary a reader with these versions already holds.
 *
 * The HTTP roster returns the same small row for every session — liveness, phase and names — so a
 * reader can reconcile additions and deletions without fetching the whole machine. What it does
 * not need again is the encrypted metadata/agentState it already opened at the reported versions.
 * Those fields alone are what make the roster hundreds of kilobytes; stripping them keeps the
 * list complete while making an unchanged machine's answer small.
 *
 * Each field is matched independently, and by any alias the row can have on the daemon: a
 * local-first row is keyed by uid while its server id is an attribute, and older readers know it
 * only by tag. A field the reader did not claim is always sent.
 */
export function filterLanSessionSummaries(
    sessions: readonly LanSessionSummary[],
    known: LanSnapshotKnownVersions | undefined,
): LanSessionSummary[] {
    if (!known) return [...sessions];
    return sessions.map((summary) => {
        let metadataVersion: number | undefined;
        let agentStateVersion: number | undefined;
        for (const key of [summary.happySessionId, summary.serverSessionId, summary.sessionUid, summary.tag]) {
            if (!key) continue;
            const entry = known[key];
            if (!entry) continue;
            if (entry.metadataVersion !== undefined && entry.metadataVersion > (metadataVersion ?? -1)) {
                metadataVersion = entry.metadataVersion;
            }
            if (entry.agentStateVersion !== undefined && entry.agentStateVersion > (agentStateVersion ?? -1)) {
                agentStateVersion = entry.agentStateVersion;
            }
        }
        if (metadataVersion === undefined && agentStateVersion === undefined) return summary;
        const omitMetadata = summary.metadata !== undefined
            && summary.metadataVersion !== undefined
            && metadataVersion !== undefined
            && summary.metadataVersion <= metadataVersion;
        const omitAgentState = summary.agentState !== undefined
            && summary.agentStateVersion !== undefined
            && agentStateVersion !== undefined
            && summary.agentStateVersion <= agentStateVersion;
        if (!omitMetadata && !omitAgentState) return summary;
        const filtered = { ...summary };
        if (omitMetadata) delete filtered.metadata;
        if (omitAgentState) delete filtered.agentState;
        return filtered;
    });
}
